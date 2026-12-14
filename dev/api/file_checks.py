# Standardbibliothek
import asyncio
from contextlib import aclosing
from dataclasses import dataclass
import hashlib
import json
import logging
import sqlite3
import tempfile
from typing import Literal

# Pakete
from fastapi import APIRouter, BackgroundTasks, Depends
import httpx
from pydantic import BaseModel, ConfigDict, Field
from supabase import AsyncClient, PostgrestAPIError

# Eigene Dateien
from board import run_in_transaction
from database import get_now_iso
from errors import ApiError
from file_content import PDF_END_WINDOW_BYTES, PDF_START, InvalidFileContent, has_pdf_end, is_pdf_start, read_mp3_duration_milliseconds
from mp3_bitrate_scan import InvalidMp3Frames, Mp3BitrateScan, scan_mp3_bitrates
from queries import select_all
import sessions
from sessions import Session, get_fresh_client, require_session_and_extend, require_session_without_extending
from sha256_backfill import FILE_TABLES
from storage import StoredFileMissing, stream_file
from web import require_own_origin

# Gemeinsam
logger = logging.getLogger("zamaric")  # Logger der Entwicklerseite
router = APIRouter()  # Routen der Dateiprüfungen, eingebunden in main.py

# Prüfungen und Tabellen
SHA256_CHECK = "sha256_mismatch"  # Prüfname für den Prüfsummenvergleich R2 gegen DB
MP3_CHECK = "mp3_invalid"  # Prüfname für lesbare MP3 mit passender Länge
VARIABLE_BITRATE_CHECK = "mp3_variable_bitrate"  # Prüfname für MP3 mit wechselnder Bitrate (VBR)
PDF_CHECK = "pdf_invalid"  # Prüfname für PDF-Anfang und PDF-Ende
TABLES_BY_CHECK = {  # Geprüfte Tabellen je Dateiprüfung
    SHA256_CHECK: ("count_in", "playback", "sheet_music"),
    MP3_CHECK: ("count_in", "playback"),
    VARIABLE_BITRATE_CHECK: ("count_in", "playback"),
    PDF_CHECK: ("sheet_music",),
}
FileCheckName = Literal["sha256_mismatch", "mp3_invalid", "mp3_variable_bitrate", "pdf_invalid"]  # Erlaubte Prüfnamen im Request

TABLE_COLUMNS = {  # Gelesene Spalten je Tabelle
    "count_in": "id, song_id, path, sha256, duration_ms, release_at",
    "playback": "id, song_id, path, sha256, duration_ms, release_at",
    "sheet_music": "id, song_id, path, sha256, release_at",
}

# Grenzwerte
STOPPING_ERROR_CODES = {"unauthorized", "forbidden", "database_failed"}  # Fehlercodes mit Abbruch des ganzen Durchgangs
STORAGE_FAILURES_BEFORE_ABORT = 5  # Nicht abrufbare Dateien in Folge bis zum Abbruch
DURATION_TOLERANCE_MILLISECONDS = 50  # Erlaubte Abweichung der MP3-Länge von der DB
MAXIMUM_SPOOL_BYTES = 16 * 1024 * 1024  # Größe der temporären Datei im Speicher, darüber auf Platte

# Laufzustand
file_check_progress = {  # Fortschritt des laufenden bzw. letzten Durchgangs
    "running": False,
    "checks": [],
    "total": 0,
    "done": 0,
    "failed": 0,
    "finished_at": None,
    "aborted": None,
    "last_run_results": {},
}

file_check_results: dict[str, dict] = {}  # Letztes vollständiges Ergebnis je Prüfung
has_loaded_results = False  # Ladezustand der Ergebnisse aus SQLite
results_lock = asyncio.Lock()  # Lock gegen doppeltes Laden der Ergebnisse


# Datenklassen
class FileCheckRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")  # Strenge Typen, keine Zusatzfelder
    checks: list[FileCheckName] = Field(min_length=1, max_length=len(TABLES_BY_CHECK))  # Gewählte Dateiprüfungen


@dataclass
class FileInspection:
    sha256: str  # Prüfsumme der Datei in R2
    first_bytes: bytes  # Erste Bytes für den PDF-Anfang
    last_bytes: bytes  # Letzte Bytes für das PDF-Ende
    duration_milliseconds: int | None  # Gemessene MP3-Länge, None ohne Messung oder bei Fehler
    mp3_error: str | None  # Fehlertext beim Lesen der MP3
    bitrate_scan: Mp3BitrateScan | None  # Bitraten der MP3-Frames, None ohne Scan oder bei Fehler
    bitrate_error: str | None  # Fehlertext beim Lesen der MP3-Frames


# Stand abfragen
@router.get("/api/file-checks", dependencies=[Depends(require_session_without_extending)])
async def get_file_checks() -> dict:
    """Gibt Fortschritt, letzten Durchgang und gespeicherte Ergebnisse der Dateiprüfungen zurück"""
    return await build_file_check_state()


async def build_file_check_state() -> dict:
    await load_results()
    return {
        **file_check_progress,
        "checks": list(file_check_progress["checks"]),
        "last_run_results": dict(file_check_progress["last_run_results"]),
        "results": dict(file_check_results),
    }


async def load_results() -> None:
    global has_loaded_results
    if has_loaded_results:
        return

    def read_stored_results(connection: sqlite3.Connection) -> list[tuple[str, str]]:
        """Liest Prüfname und Ergebnis-JSON aller gespeicherten Dateiprüfungen aus SQLite"""
        rows = connection.execute("select check_name, result from file_check_result").fetchall()
        return [(row["check_name"], row["result"]) for row in rows]

    async with results_lock:
        if has_loaded_results:
            return
        try:
            result_rows = await run_in_transaction(read_stored_results)
            stored_results = {
                check_name: json.loads(result_json)
                for check_name, result_json in result_rows
                if check_name in TABLES_BY_CHECK
            }
        except Exception as error:
            logger.warning("Ergebnisse der Dateiprüfungen nicht geladen (%s)", type(error).__name__)
            return
        for check_name, stored_result in stored_results.items():
            file_check_results.setdefault(check_name, stored_result)
        has_loaded_results = True


# Prüfungen starten
@router.post("/api/file-checks", status_code=202, dependencies=[Depends(require_own_origin)])
async def post_file_checks(
    body: FileCheckRequest, background_tasks: BackgroundTasks, session: Session = Depends(require_session_and_extend)
) -> dict:
    if claim_file_checks(list(dict.fromkeys(body.checks))):
        background_tasks.add_task(run_file_checks, session)
    return await build_file_check_state()


def claim_file_checks(checks: list[str]) -> bool:
    if file_check_progress["running"]:
        return False
    file_check_progress.update(
        running=True, checks=checks, total=0, done=0, failed=0, finished_at=None, aborted=None, last_run_results={}
    )
    return True


# Durchgang
async def run_file_checks(session: Session) -> None:
    progress = file_check_progress
    checks = list(progress["checks"])
    counts = {check: {"total": 0, "checked": 0, "skipped": 0, "failed": 0, "missing": 0} for check in checks}
    findings: dict[str, list[dict]] = {check: [] for check in checks}
    try:
        client = await get_fresh_client(session)
        songs_by_id = {row["id"]: row for row in await select_all(client, "song", "id, name, release_at", ["id"])}
        files_to_check = await collect_files_to_check(session, checks, counts)
        progress["total"] = len(files_to_check)
        consecutive_failures = 0
        for table, bucket, row, row_checks in files_to_check:
            if session.session_id not in sessions.open_sessions:
                progress["aborted"] = "session_ended"
                logger.info("Dateiprüfungen abgebrochen, Session vorbei")
                return
            try:
                inspection = await inspect_file(
                    await get_fresh_client(session),
                    bucket,
                    row["path"],
                    MP3_CHECK in row_checks,
                    VARIABLE_BITRATE_CHECK in row_checks,
                )
            except ApiError as error:
                if error.code in STOPPING_ERROR_CODES:
                    raise
                progress["failed"] += 1
                is_missing = isinstance(error, StoredFileMissing)
                for check in row_checks:
                    counts[check]["failed"] += 1
                    if is_missing:
                        counts[check]["missing"] += 1
                if not is_missing:
                    consecutive_failures += 1
                    logger.warning("Datei für %s %s nicht geprüft (%s)", table, row["id"], error.code)
            else:
                consecutive_failures = 0
                song = songs_by_id.get(row["song_id"], {})
                for check in row_checks:
                    counts[check]["checked"] += 1
                    finding = apply_check(check, row, inspection)
                    if finding is None:
                        continue
                    severity, detail = finding
                    findings[check].append(
                        {
                            "check_name": check,
                            "severity": severity,
                            "table_name": table,
                            "row_id": row["id"],
                            "song_id": row["song_id"],
                            "song_name": song.get("name"),
                            "song_release_at": song.get("release_at"),
                            "release_at": row["release_at"],
                            "bucket": bucket,
                            "path": row["path"],
                            "detail": detail,
                        }
                    )
            progress["done"] += 1
            if consecutive_failures >= STORAGE_FAILURES_BEFORE_ABORT:
                progress["aborted"] = "storage_failed"
                logger.warning("Dateiprüfungen abgebrochen, %d Dateien in Folge nicht abrufbar", consecutive_failures)
                return
    except asyncio.CancelledError:
        progress["aborted"] = "cancelled"
        raise
    except Exception as error:
        if isinstance(error, ApiError):
            progress["aborted"] = error.code
        elif isinstance(error, (PostgrestAPIError, httpx.HTTPError)):
            progress["aborted"] = "database_failed"
        else:
            progress["aborted"] = "unexpected"
        reason = error.code if isinstance(error, ApiError) else type(error).__name__
        logger.warning("Dateiprüfungen fehlgeschlagen (%s)", reason)
    finally:
        progress["running"] = False
        finished_at = get_now_iso()
        progress["finished_at"] = finished_at
        run_results = {
            check: {
                "finished_at": finished_at,
                "complete": progress["aborted"] is None
                and counts[check]["checked"] + counts[check]["missing"] == counts[check]["total"],
                "aborted": progress["aborted"],
                **counts[check],
                "findings": findings[check],
            }
            for check in checks
        }
        progress["last_run_results"] = run_results
        for check, check_result in run_results.items():
            logger.info(
                "Dateiprüfung %s: geprüft %d von %d, nicht abrufbar %d (davon fehlen in R2 %d), übersprungen %d, Funde %d%s",
                check,
                check_result["checked"],
                check_result["total"],
                check_result["failed"],
                check_result["missing"],
                check_result["skipped"],
                len(check_result["findings"]),
                "" if check_result["complete"] else ", unvollständig",
            )
        complete_results = {check: check_result for check, check_result in run_results.items() if check_result["complete"]}
        if complete_results:
            file_check_results.update(complete_results)
            try:
                await save_results(complete_results)
            except Exception as error:
                logger.warning("Ergebnisse der Dateiprüfungen nicht gespeichert (%s)", type(error).__name__)


async def collect_files_to_check(
    session: Session, checks: list[str], counts: dict[str, dict]
) -> list[tuple[str, str, dict, list[str]]]:
    files_to_check = []
    for table, bucket in FILE_TABLES:
        table_checks = [check for check in checks if table in TABLES_BY_CHECK[check]]
        if not table_checks:
            continue
        rows = await select_all(
            await get_fresh_client(session),
            table,
            TABLE_COLUMNS[table],
            ["id"],
            lambda query: query.not_.is_("path", "null"),
        )
        for row in rows:
            if SHA256_CHECK in table_checks and not row["sha256"]:
                counts[SHA256_CHECK]["skipped"] += 1
            row_checks = [check for check in table_checks if check != SHA256_CHECK or row["sha256"]]
            for check in row_checks:
                counts[check]["total"] += 1
            if row_checks:
                files_to_check.append((table, bucket, row, row_checks))
    return files_to_check


async def inspect_file(
    client: AsyncClient, bucket: str, name: str, should_measure_mp3: bool, should_scan_bitrates: bool
) -> FileInspection:
    hasher = hashlib.sha256()
    first_bytes = b""
    last_bytes = b""
    should_spool = should_measure_mp3 or should_scan_bitrates
    with tempfile.SpooledTemporaryFile(max_size=MAXIMUM_SPOOL_BYTES) as spool:
        async with aclosing(stream_file(client, bucket, name)) as chunks:
            async for chunk in chunks:
                hasher.update(chunk)
                if len(first_bytes) < len(PDF_START):
                    first_bytes = (first_bytes + chunk)[: len(PDF_START)]
                last_bytes = (last_bytes + chunk)[-PDF_END_WINDOW_BYTES:]
                if should_spool:
                    spool.write(chunk)
        duration_milliseconds = None
        mp3_error = None
        if should_measure_mp3:
            spool.seek(0)
            try:
                duration_milliseconds = await asyncio.to_thread(read_mp3_duration_milliseconds, spool)
            except InvalidFileContent as error:
                mp3_error = str(error)
        bitrate_scan = None
        bitrate_error = None
        if should_scan_bitrates:
            spool.seek(0)
            try:
                bitrate_scan = await asyncio.to_thread(scan_mp3_bitrates, spool)
            except InvalidMp3Frames as error:
                bitrate_error = str(error)
    return FileInspection(hasher.hexdigest(), first_bytes, last_bytes, duration_milliseconds, mp3_error, bitrate_scan, bitrate_error)


def apply_check(check: str, row: dict, inspection: FileInspection) -> tuple[str, str] | None:
    if check == SHA256_CHECK:
        if inspection.sha256 != row["sha256"]:
            return "error", f"R2 {inspection.sha256[:12]}, DB {row['sha256'][:12]}"
        return None
    if check == MP3_CHECK:
        if inspection.mp3_error is not None:
            return "error", f"MP3 {inspection.mp3_error}"
        if abs(inspection.duration_milliseconds - row["duration_ms"]) > DURATION_TOLERANCE_MILLISECONDS:
            return "warning", f"gemessen {inspection.duration_milliseconds} ms, DB {row['duration_ms']} ms"
        return None
    if check == VARIABLE_BITRATE_CHECK:
        if inspection.bitrate_error is not None:
            return "error", f"MP3 {inspection.bitrate_error}"
        scan = inspection.bitrate_scan
        if not scan.is_variable_bitrate:
            return None
        header_note = "" if scan.has_bitrate_header else ", ohne Xing-Kopf"
        return "warning", f"VBR, Ø {scan.average_kilobits_per_second} kbit/s, {min(scan.bitrates)}–{max(scan.bitrates)} kbit/s{header_note}"
    if not is_pdf_start(inspection.first_bytes):
        return "error", "beginnt nicht mit %PDF"
    if not has_pdf_end(inspection.last_bytes):
        return "error", "endet nicht mit %%EOF"
    return None


async def save_results(complete_results: dict[str, dict]) -> None:
    def write_results(connection: sqlite3.Connection) -> None:
        for check_name, check_result in complete_results.items():
            connection.execute(
                "insert into file_check_result (check_name, result, finished_at) values (?, ?, ?) "
                "on conflict (check_name) do update set result = excluded.result, finished_at = excluded.finished_at",
                (check_name, json.dumps(check_result, ensure_ascii=False), check_result["finished_at"]),
            )

    await run_in_transaction(write_results)
