"""Bereich Dateien der Entwicklerseite: VBR-MP3 in CBR 320 umwandeln, Originale anzeigen, Umwandlung zurücknehmen.

Die Umwandlung selbst steht in shared/mp3_conversion.py. Neue Dateien gehen wie beim Upload über den
Storage-Worker nach R2, die DB-Zeile ändert apply_audio_conversion() nur, wenn sie noch auf das Original zeigt.
"""

# Standardbibliothek
import asyncio
from contextlib import aclosing
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import logging
from pathlib import Path
import tempfile
import threading
from uuid import uuid4

# Pakete
from fastapi import APIRouter, BackgroundTasks, Depends
import httpx
from supabase import AsyncClient, PostgrestAPIError

# Eigene Dateien
from database import get_now_iso, translate_database_error
from errors import ApiError
from mp3_conversion import ConvertedMp3, Mp3ConversionFailed, convert_to_constant_bitrate
from queries import select_all
import sessions
from sessions import Session, extend_session, get_fresh_client, require_session_and_extend, require_session_without_extending
from storage import AUDIO_BUCKET, StoredFileMissing, list_all_files, list_files, stream_file, upload_file
from web import require_own_origin

# Gemeinsam
logger = logging.getLogger("zamaric")  # Logger der Entwicklerseite
router = APIRouter()  # Routen der MP3-Umwandlung, eingebunden in main.py

# Tabellen
TABLE_COLUMNS = {  # Gelesene Spalten je umgewandelter Tabelle
    "count_in": "id, song_id, path, sha256, duration_ms",
    "playback": "id, song_id, path, sha256, duration_ms",
}

# Grenzwerte
WORKER_COUNT = 2  # Dateien, die gleichzeitig umgewandelt werden
STOPPING_ERROR_CODES = {"unauthorized", "forbidden", "database_failed"}  # Fehlercodes mit Abbruch des ganzen Durchgangs
ROW_ERROR_CODES = {"rehearsal_mark_beyond_end", "invalid_conversion"}  # Fehler von apply_audio_conversion, die nur diese Datei betreffen
STORAGE_FAILURES_BEFORE_ABORT = 5  # Fehlgeschlagene Downloads bzw. Uploads in Folge bis zum Abbruch
MAXIMUM_STORAGE_BYTES = 9_500_000_000  # Obergrenze für R2 samt neuer Dateien, knapp unter den freien 10 GB
MAXIMUM_FAILURES = 200  # Obergrenze der Einträge in der Fehlerliste
ORIGINAL_RETENTION = timedelta(days=14)  # Aufbewahrung der Originale, wie in private.file_is_unused()
SOURCE_FILE_NAME = "source.mp3"  # Name des heruntergeladenen Originals im Arbeitsordner

# Laufzustand
mp3_conversion_progress = {  # Fortschritt des laufenden bzw. letzten Durchgangs
    "running": False,
    "total": 0,
    "done": 0,
    "converted": 0,
    "skipped": 0,
    "failed": 0,
    "finished_at": None,
    "aborted": None,
    "failures": [],
}


# Datenklassen
@dataclass
class ConversionBatch:
    session: Session  # Session, deren Token Downloads, Uploads und RPC-Aufrufe tragen
    song_names_by_id: dict[int, str]  # Songnamen für die Fehlerliste
    latest_rehearsal_mark_milliseconds_by_playback_id: dict[int, int]  # Spätester Buchstabe je Playback samt wartender Änderung ohne eigene MP3
    stored_bytes: int  # Belegter Speicher in R2 samt neu hochgeladener Dateien
    consecutive_download_failures: int = 0  # Fehlgeschlagene Downloads in Folge
    consecutive_upload_failures: int = 0  # Fehlgeschlagene Uploads in Folge


# Stand abfragen
@router.get("/api/mp3-conversion", dependencies=[Depends(require_session_without_extending)])
async def get_mp3_conversion() -> dict:
    """Gibt den Stand der MP3-Umwandlung zurück, ohne die Session zu verlängern"""
    return build_progress()


def build_progress() -> dict:
    """Gibt eine Kopie vom Stand der MP3-Umwandlung samt Fehlerliste zurück"""
    return {**mp3_conversion_progress, "failures": list(mp3_conversion_progress["failures"])}


@router.get("/api/mp3-conversion/originals")
async def get_kept_originals(session: Session = Depends(require_session_and_extend)) -> dict:
    client = await get_fresh_client(session)
    try:
        conversions = await select_all(
            client,
            "audio_conversion",
            "source_path, converted_at",
            ["id"],
            lambda query: query.not_.is_("source_path", "null").is_("reverted_at", "null"),
        )
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise translate_database_error(error) from None
    stored_bytes_by_name = {stored_file["name"]: stored_file["bytes"] for stored_file in await list_files(client, AUDIO_BUCKET)}
    oldest_kept_at = datetime.now(timezone.utc) - ORIGINAL_RETENTION
    kept_conversions = [
        conversion
        for conversion in conversions
        if conversion["source_path"] in stored_bytes_by_name and datetime.fromisoformat(conversion["converted_at"]) > oldest_kept_at
    ]
    first_converted_at = min((datetime.fromisoformat(conversion["converted_at"]) for conversion in kept_conversions), default=None)
    return {
        "count": len(kept_conversions),
        "bytes": sum(stored_bytes_by_name[conversion["source_path"]] for conversion in kept_conversions),
        "deletable_from": None if first_converted_at is None else (first_converted_at + ORIGINAL_RETENTION).isoformat(),
    }


# Umwandlung starten
@router.post("/api/mp3-conversion", status_code=202, dependencies=[Depends(require_own_origin)])
async def post_mp3_conversion(background_tasks: BackgroundTasks, session: Session = Depends(require_session_and_extend)) -> dict:
    if claim_mp3_conversion():
        background_tasks.add_task(run_mp3_conversion, session)
    return build_progress()


def claim_mp3_conversion() -> bool:
    if mp3_conversion_progress["running"]:
        return False
    mp3_conversion_progress.update(
        running=True, total=0, done=0, converted=0, skipped=0, failed=0, finished_at=None, aborted=None, failures=[]
    )
    return True


# Umwandlung zurücknehmen
@router.post("/api/mp3-conversion/revert", dependencies=[Depends(require_own_origin)])
async def post_mp3_conversion_revert(session: Session = Depends(require_session_and_extend)) -> dict:
    if mp3_conversion_progress["running"]:
        raise ApiError(409, "conversion_running")
    client = await get_fresh_client(session)
    try:
        reverted_count = (await client.rpc("revert_audio_conversions", {}).execute()).data
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise translate_database_error(error) from None
    logger.info("MP3-Umwandlung zurückgenommen: %d Dateien", reverted_count)
    return {"reverted": reverted_count}


# Durchgang
async def run_mp3_conversion(session: Session) -> None:
    progress = mp3_conversion_progress
    try:
        batch, queued_files = await load_batch(session)
        queue: asyncio.Queue[tuple[str, dict]] = asyncio.Queue()
        for queued_file in queued_files:
            queue.put_nowait(queued_file)
        await asyncio.gather(*(convert_queued_files(batch, queue) for _ in range(WORKER_COUNT)))
    except asyncio.CancelledError:
        progress["aborted"] = "cancelled"
        raise
    except Exception as error:
        stop_batch(error)
    finally:
        progress["running"] = False
        progress["finished_at"] = get_now_iso()
        logger.info(
            "MP3-Umwandlung: umgewandelt %d, übersprungen %d, fehlgeschlagen %d, erledigt %d von %d%s",
            progress["converted"],
            progress["skipped"],
            progress["failed"],
            progress["done"],
            progress["total"],
            "" if progress["aborted"] is None else f", abgebrochen ({progress['aborted']})",
        )


async def load_batch(session: Session) -> tuple[ConversionBatch, list[tuple[str, dict]]]:
    progress = mp3_conversion_progress
    client = await get_fresh_client(session)
    song_names_by_id = {song["id"]: song["name"] for song in await select_all(client, "song", "id, name", ["id"])}
    converted_paths = {conversion["converted_path"] for conversion in await select_all(client, "audio_conversion", "converted_path", ["id"])}
    rows_by_table = {
        table: await select_all(client, table, columns, ["id"], lambda query: query.not_.is_("path", "null"))
        for table, columns in TABLE_COLUMNS.items()
    }
    queued_files = [(table, row) for table, rows in rows_by_table.items() for row in rows if row["path"] not in converted_paths]
    already_converted_count = sum(len(rows) for rows in rows_by_table.values()) - len(queued_files)
    progress.update(total=already_converted_count + len(queued_files), done=already_converted_count, skipped=already_converted_count)
    if already_converted_count:
        logger.info("MP3-Umwandlung: %d Dateien schon umgewandelt", already_converted_count)
    batch = ConversionBatch(
        session=session,
        song_names_by_id=song_names_by_id,
        latest_rehearsal_mark_milliseconds_by_playback_id=await load_latest_rehearsal_mark_milliseconds(client),
        stored_bytes=sum(stored_file["bytes"] for stored_file in await list_all_files(client)),
    )
    return batch, queued_files


async def load_latest_rehearsal_mark_milliseconds(client: AsyncClient) -> dict[int, int]:
    rehearsal_marks = await select_all(client, "letter", "playback_id, position_ms", ["id"])
    pending_playbacks = await select_all(client, "playback", "id, replaces_id", ["id"], lambda query: query.is_("path", "null"))
    playback_ids_by_pending_id = {playback["id"]: playback["replaces_id"] for playback in pending_playbacks}
    latest_rehearsal_mark_milliseconds_by_playback_id: dict[int, int] = {}
    for rehearsal_mark in rehearsal_marks:
        playback_id = playback_ids_by_pending_id.get(rehearsal_mark["playback_id"], rehearsal_mark["playback_id"])
        latest_rehearsal_mark_milliseconds_by_playback_id[playback_id] = max(
            latest_rehearsal_mark_milliseconds_by_playback_id.get(playback_id, 0), rehearsal_mark["position_ms"]
        )
    return latest_rehearsal_mark_milliseconds_by_playback_id


async def convert_queued_files(batch: ConversionBatch, queue: asyncio.Queue[tuple[str, dict]]) -> None:
    progress = mp3_conversion_progress
    while progress["aborted"] is None and not queue.empty():
        table, row = queue.get_nowait()
        if batch.session.session_id not in sessions.open_sessions:
            progress["aborted"] = "session_ended"
            logger.info("MP3-Umwandlung abgebrochen, Session vorbei")
            return
        extend_session(batch.session)
        try:
            await convert_row(batch, table, row)
        except Exception as error:
            stop_batch(error)
            return
        progress["done"] += 1


def stop_batch(error: Exception) -> None:
    if isinstance(error, ApiError):
        reason = error.code
    elif isinstance(error, (PostgrestAPIError, httpx.HTTPError)):
        reason = "database_failed"
    else:
        reason = "unexpected"
    if mp3_conversion_progress["aborted"] is None:
        mp3_conversion_progress["aborted"] = reason
    logger.warning("MP3-Umwandlung abgebrochen (%s, %s)", reason, type(error).__name__)


async def convert_row(batch: ConversionBatch, table: str, row: dict) -> None:
    if not row["sha256"]:
        record_failure(batch, table, row, "sha256_missing")
        return
    with tempfile.TemporaryDirectory(prefix="mp3-conversion-", ignore_cleanup_errors=True) as folder_name:
        folder = Path(folder_name)
        source_path = folder / SOURCE_FILE_NAME
        try:
            source_sha256 = await download_to_file(await get_fresh_client(batch.session), row["path"], source_path)
        except ApiError as error:
            handle_storage_error(batch, table, row, error, is_upload=False)
            return
        batch.consecutive_download_failures = 0
        if source_sha256 != row["sha256"]:
            record_failure(batch, table, row, "sha256_mismatch")
            return
        latest_rehearsal_mark_milliseconds = (
            batch.latest_rehearsal_mark_milliseconds_by_playback_id.get(row["id"]) if table == "playback" else None
        )
        cancel_event = threading.Event()
        try:
            converted = await asyncio.to_thread(
                convert_to_constant_bitrate,
                source_path,
                folder,
                row["duration_ms"],
                latest_rehearsal_mark_milliseconds,
                cancel_event=cancel_event,
            )
        except asyncio.CancelledError:
            cancel_event.set()
            raise
        except Mp3ConversionFailed as error:
            record_failure(batch, table, row, error.reason, error.detail)
            return
        if converted is None:
            mp3_conversion_progress["skipped"] += 1
            logger.info("MP3 übersprungen: %s %s (CBR)", table, row["id"])
            return
        await store_conversion(batch, table, row, converted)


async def download_to_file(client: AsyncClient, name: str, path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("wb") as file:
        async with aclosing(stream_file(client, AUDIO_BUCKET, name)) as chunks:
            async for chunk in chunks:
                hasher.update(chunk)
                file.write(chunk)
    return hasher.hexdigest()


def handle_storage_error(batch: ConversionBatch, table: str, row: dict, error: ApiError, *, is_upload: bool) -> None:
    if error.code in STOPPING_ERROR_CODES:
        raise error
    is_missing = isinstance(error, StoredFileMissing)
    record_failure(batch, table, row, "file_missing" if is_missing else "storage_failed", error.detail)
    if is_missing:
        return
    if is_upload:
        batch.consecutive_upload_failures += 1
    else:
        batch.consecutive_download_failures += 1
    failure_count = max(batch.consecutive_download_failures, batch.consecutive_upload_failures)
    if failure_count >= STORAGE_FAILURES_BEFORE_ABORT and mp3_conversion_progress["aborted"] is None:
        mp3_conversion_progress["aborted"] = "storage_failed"
        logger.warning("MP3-Umwandlung abgebrochen, %d Storage-Fehler in Folge", failure_count)


async def store_conversion(batch: ConversionBatch, table: str, row: dict, converted: ConvertedMp3) -> None:
    content = converted.path.read_bytes()
    if batch.stored_bytes + len(content) > MAXIMUM_STORAGE_BYTES:
        if mp3_conversion_progress["aborted"] is None:
            mp3_conversion_progress["aborted"] = "storage_limit"
        logger.warning("MP3-Umwandlung abgebrochen, R2 hätte %d Bytes", batch.stored_bytes + len(content))
        return
    stored_name = f"{uuid4()}.mp3"
    try:
        await upload_file(await get_fresh_client(batch.session), AUDIO_BUCKET, stored_name, content, converted.sha256)
    except ApiError as error:
        handle_storage_error(batch, table, row, error, is_upload=True)
        return
    batch.consecutive_upload_failures = 0
    batch.stored_bytes += len(content)
    parameters = {
        "kind": table,
        "row_id": row["id"],
        "expected_path": row["path"],
        "converted_path": stored_name,
        "converted_sha256": converted.sha256,
        "converted_duration_ms": converted.duration_milliseconds,
        "source_sha256": row["sha256"],
    }
    try:
        await (await get_fresh_client(batch.session)).rpc("apply_audio_conversion", parameters).execute()
    except PostgrestAPIError as error:
        if error.message == "conflict":
            mp3_conversion_progress["skipped"] += 1
            logger.info("MP3 übersprungen: %s %s (Zeile geändert)", table, row["id"])
            return
        if error.message in ROW_ERROR_CODES:
            record_failure(batch, table, row, error.message, error.details)
            return
        raise translate_database_error(error) from None
    mp3_conversion_progress["converted"] += 1
    logger.info(
        "MP3 umgewandelt: %s %s, %s, Δ %+d ms, %.1f dB",
        table,
        row["id"],
        converted.gapless_case,
        converted.duration_milliseconds - row["duration_ms"],
        converted.signal_to_distortion_decibels,
    )


def record_failure(batch: ConversionBatch, table: str, row: dict, reason: str, detail: str | None = None) -> None:
    progress = mp3_conversion_progress
    progress["failed"] += 1
    if len(progress["failures"]) < MAXIMUM_FAILURES:
        progress["failures"].append(
            {"table_name": table, "row_id": row["id"], "song_name": batch.song_names_by_id.get(row["song_id"]), "reason": reason}
        )
    logger.warning("MP3 nicht umgewandelt: %s %s (%s)%s", table, row["id"], reason, f": {detail}" if detail else "")
