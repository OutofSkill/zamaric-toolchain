"""POST /api/upload und POST /api/update: Song prüfen, Dateien in die Buckets laden, Zeilen eintragen.

Das Aufräumen im Bucket danach liegt in shared/file_cleanup.py.

Neue Songs trägt import_song ein, Änderungen an bestehenden update_song. Die
Schritte entsprechen dem Ablauf in der README (Upload-Tool → POST /api/upload).
"""

# Standardbibliothek
import asyncio
import hashlib
import logging
import os
from pathlib import Path
import re
import shutil
import tempfile
import uuid

# Pakete
from fastapi import Request
import httpx
from pydantic import BaseModel, TypeAdapter, ValidationError
from starlette.datastructures import UploadFile  # request.form() liefert Starlettes UploadFile, nicht die Unterklasse von FastAPI
from starlette.exceptions import HTTPException
from supabase import PostgrestAPIError

# Eigene Dateien
from errors import ApiError
from file_content import PDF_END_WINDOW_BYTES, PDF_START, InvalidFileContent, has_pdf_end, is_pdf_start, read_mp3_duration_milliseconds
from manifest import UpdateManifest, UploadManifest
from mp3_conversion import ConvertedMp3, Mp3ConversionFailed, convert_to_constant_bitrate
from sessions import Session, get_fresh_client
from storage import AUDIO_BUCKET, SHEET_MUSIC_BUCKET, upload_file

logger = logging.getLogger("upload")  # Logger der Upload-API

# Obergrenzen, siehe README → Sicherheit. Die Grenze für die ganze Anfrage
# (500 MB) setzt nginx in Container 1, bevor die Anfrage hier ankommt.
MAXIMUM_FILES = 300  # Höchstzahl der Dateien pro Anfrage
MAXIMUM_SHEET_MUSIC_FILE_BYTES = 50 * 1024 * 1024  # Höchstgröße einer Noten-PDF (50 MB)
MAXIMUM_AUDIO_FILE_BYTES = 30 * 1024 * 1024  # Höchstgröße einer MP3 (30 MB), wie im Storage-Worker
MAXIMUM_FIELD_BYTES = 1024 * 1024  # Höchstgröße der Textfelder manifest und paths

STATUS_BY_DATABASE_ERROR = {  # HTTP-Status je Fehler von import_song und update_song (raise exception '<code>')
    "song_exists": 409,
    "invalid_manifest": 422,
    "forbidden": 403,
}
DATABASE_ERROR_CODE_PATTERN = re.compile(r"[0-9A-Z]{5}|PGRST.+")  # Fehlercodes, die Postgres (SQLSTATE) und PostgREST selbst melden

PATH_LIST_ADAPTER = TypeAdapter(list[str])  # Prüfer für das Textfeld paths
SOURCE_FILE_NAME = "source.mp3"  # Name der hochgeladenen MP3 im Arbeitsordner der Umwandlung
MAXIMUM_SPOOLED_FILE_BYTES = 1024 * 1024  # Größe, ab der die umgewandelte MP3 wie bei Starlette auf die Platte wandert
UNEXPECTED_CONVERSION_REASON = "unexpected"  # Grund für Ausnahmen außerhalb der Umwandlung, etwa beim Kopieren
TECHNICAL_CONVERSION_REASONS = frozenset({"ffmpeg_failed", "ffmpeg_timeout", "cancelled", UNEXPECTED_CONVERSION_REASON})  # Gründe, bei denen nicht die Datei schuld ist
RECORD_ATTEMPT_COUNT = 2  # Anzahl der Versuche, die Umwandlungen in audio_conversion einzutragen
RECORD_RETRY_DELAY_SECONDS = 2  # Wartezeit vor dem nächsten Eintragsversuch, damit kurze Aussetzer vorbei sind
RELEASE_DATE_TIMEOUT_SECONDS = 10  # Höchstdauer beim Lesen der Freigabe eines neuen Songs


# Neuer Song

async def upload_song(request: Request, session: Session) -> str | None:
    """Nimmt einen neuen Song entgegen und gibt seine Freigabe zurück, None, wenn sie sich nicht lesen ließ
    Schritt 1 (Session prüfen) hat FastAPI schon über require_session_and_extend erledigt"""
    return await receive_form(request, UploadManifest, lambda manifest, files_by_path: import_files(session, manifest, files_by_path))


async def import_files(session: Session, manifest: UploadManifest, files_by_path: dict[str, UploadFile]) -> str | None:
    duration_by_path = measure_files(manifest, files_by_path)
    sha256_by_path = {path: compute_sha256(file) for path, file in files_by_path.items()}
    source_sha256_by_path = await convert_variable_bitrate_files(manifest, files_by_path, duration_by_path, sha256_by_path)
    stored_name_by_path = await store_files(session, manifest, files_by_path, sha256_by_path)

    # Schritt 7: alle Zeilen in einer Transaktion eintragen
    payload = {
        "category_id": manifest.category_id,
        "song_name": manifest.song_name,
        "release_at": manifest.release_at.isoformat() if manifest.release_at else None,
        "publisher_name": manifest.publisher_name,
        "publisher_url": manifest.publisher_url,
        **build_file_entries(manifest, stored_name_by_path, duration_by_path, sha256_by_path),
    }
    song_id = await call_database(session, "import_song", payload)
    logger.info("Song %r hochgeladen (ID %s, %d Dateien)", manifest.song_name, song_id, len(stored_name_by_path))
    await record_audio_conversions(session, stored_name_by_path, source_sha256_by_path)
    return await load_release_at(session, song_id)


async def load_release_at(session: Session, song_id: int) -> str | None:
    try:
        async with asyncio.timeout(RELEASE_DATE_TIMEOUT_SECONDS):
            client = await get_fresh_client(session)
            rows = (await client.table("song").select("release_at").eq("id", song_id).execute()).data
        return rows[0]["release_at"]
    except Exception as error:
        logger.warning("Freigabe von Song ID %s nicht gelesen (%s)", song_id, describe_database_error(error))
        return None


# Änderung

async def update_song(request: Request, session: Session) -> str:
    """Nimmt eine Änderung an einem bestehenden Song entgegen
    Gibt den Zeitpunkt zurück, ab dem sie in der App sichtbar ist"""
    return await receive_form(request, UpdateManifest, lambda manifest, files_by_path: update_files(session, manifest, files_by_path))


async def update_files(session: Session, manifest: UpdateManifest, files_by_path: dict[str, UploadFile]) -> str:
    duration_by_path = measure_files(manifest, files_by_path)
    sha256_by_path = {path: compute_sha256(file) for path, file in files_by_path.items()}
    source_sha256_by_path = await convert_variable_bitrate_files(manifest, files_by_path, duration_by_path, sha256_by_path)
    stored_name_by_path = await store_files(session, manifest, files_by_path, sha256_by_path)

    payload = {
        "song_id": manifest.song_id,
        "release_at": manifest.release_at.isoformat() if manifest.release_at else None,
        "publisher_name": manifest.publisher_name,
        "publisher_url": manifest.publisher_url,
        **build_file_entries(manifest, stored_name_by_path, duration_by_path, sha256_by_path),
    }
    release_at = await call_database(session, "update_song", payload)
    logger.info("Song ID %s geändert (%d Dateien, sichtbar ab %s)", manifest.song_id, len(stored_name_by_path), release_at)
    await record_audio_conversions(session, stored_name_by_path, source_sha256_by_path)
    return release_at


# Gemeinsam

async def receive_form(request: Request, manifest_model: type[BaseModel], on_form_read):
    try:
        form_context = request.form(max_files=MAXIMUM_FILES, max_fields=10, max_part_size=MAXIMUM_FIELD_BYTES)
        async with form_context as form:
            manifest, files_by_path = read_form(form, manifest_model)
            try:
                return await on_form_read(manifest, files_by_path)
            except ApiError as error:
                error.song_label = getattr(manifest, "song_name", None) or f"ID {manifest.song_id}"
                raise
    except HTTPException as error:
        # Starlette meldet Verstöße gegen die Grenzen von request.form() als
        # HTTPException 400. Zu viele oder zu große Teile sind "too_large",
        # alles andere ist ein kaputtes Formular.
        if "Too many files" in str(error.detail) or "exceeded maximum size" in str(error.detail):
            raise ApiError(413, "too_large", str(error.detail)) from None
        raise ApiError(422, "invalid_manifest", str(error.detail)) from None


def read_form(form, manifest_model: type[BaseModel]) -> tuple[BaseModel, dict[str, UploadFile]]:
    """Schritte 2 und 3: Manifest prüfen und jeder Datei ihren Pfad zuordnen."""
    manifest_text = form.get("manifest")
    paths_text = form.get("paths")
    files = form.getlist("files")
    if not isinstance(manifest_text, str) or not isinstance(paths_text, str):
        raise ApiError(422, "invalid_manifest", "Feld manifest oder paths fehlt")
    if not all(isinstance(file, UploadFile) for file in files):
        raise ApiError(422, "invalid_manifest", "Feld files enthält Text statt einer Datei")

    try:
        manifest = manifest_model.model_validate_json(manifest_text)
        paths = PATH_LIST_ADAPTER.validate_json(paths_text)
    except ValidationError as error:
        raise ApiError(422, "invalid_manifest", str(error)) from None

    # Der Dateiname der Felder files wird nicht ausgewertet. Die Zuordnung
    # läuft nur über die Reihenfolge in paths.
    if len(paths) != len(files):
        raise ApiError(422, "invalid_manifest", f"{len(paths)} Pfade, aber {len(files)} Dateien")
    if len(set(paths)) != len(paths):
        raise ApiError(422, "unexpected_file", "Pfad in paths doppelt")
    expected_paths = set(manifest.list_all_paths())
    missing_paths = expected_paths - set(paths)
    unexpected_paths = set(paths) - expected_paths
    if missing_paths:
        raise ApiError(422, "missing_file", f"fehlt: {sorted(missing_paths)[0]!r}")
    if unexpected_paths:
        raise ApiError(422, "unexpected_file", f"nicht im Manifest: {sorted(unexpected_paths)[0]!r}")

    files_by_path = dict(zip(paths, files))
    sheet_music_paths = {sheet_music_entry.path for sheet_music_entry in manifest.sheet_music}
    for path, file in files_by_path.items():
        maximum_bytes = MAXIMUM_SHEET_MUSIC_FILE_BYTES if path in sheet_music_paths else MAXIMUM_AUDIO_FILE_BYTES
        if (file.size or 0) > maximum_bytes:
            raise ApiError(413, "too_large", f"{path!r} ist größer als {maximum_bytes // (1024 * 1024)} MB")
    return manifest, files_by_path


def measure_files(manifest: UploadManifest | UpdateManifest, files_by_path: dict[str, UploadFile]) -> dict[str, int]:
    """Schritte 4 und 5: erst alles prüfen und messen, dann hochladen. So
    hinterlässt eine kaputte Datei keine schon hochgeladenen Dateien im Bucket."""
    duration_by_path = {}
    for count_in in manifest.count_ins:
        duration_by_path[count_in.path] = measure_mp3_duration(count_in.path, files_by_path[count_in.path])
    for playback in manifest.playbacks:
        # Ohne path bleibt die MP3, die Buchstaben prüft dann update_song gegen ihre Länge
        if playback.path is None:
            continue
        duration_by_path[playback.path] = measure_mp3_duration(playback.path, files_by_path[playback.path])
        for rehearsal_mark in playback.letters:
            if rehearsal_mark.position_ms > duration_by_path[playback.path]:
                raise ApiError(
                    422, "invalid_manifest", f"Buchstabe {rehearsal_mark.name!r} hinter dem Ende von {playback.path!r}"
                )
    for sheet_music in manifest.sheet_music:
        check_pdf(sheet_music.path, files_by_path[sheet_music.path])
    return duration_by_path


def measure_mp3_duration(path: str, file: UploadFile) -> int:
    """Liest die MP3 mit mutagen und gibt ihre Länge in Millisekunden zurück."""
    try:
        return read_mp3_duration_milliseconds(file.file)
    except InvalidFileContent as error:
        raise ApiError(422, "invalid_file_content", f"{path!r} {error}") from None
    finally:
        file.file.seek(0)


def check_pdf(path: str, file: UploadFile) -> None:
    start_bytes = file.file.read(len(PDF_START))
    file.file.seek(0, os.SEEK_END)
    file.file.seek(max(0, file.file.tell() - PDF_END_WINDOW_BYTES))
    end_bytes = file.file.read()
    file.file.seek(0)
    if not is_pdf_start(start_bytes):
        raise ApiError(422, "invalid_file_content", f"{path!r} beginnt nicht mit %PDF")
    if not has_pdf_end(end_bytes):
        raise ApiError(422, "invalid_file_content", f"{path!r} endet nicht mit %%EOF")


def compute_sha256(file: UploadFile) -> str:
    """Prüfsumme der Datei. Container 2 rechnet sie selbst, statt der Website zu glauben."""
    hasher = hashlib.sha256()
    for chunk in iter(lambda: file.file.read(1024 * 1024), b""):
        hasher.update(chunk)
    file.file.seek(0)
    return hasher.hexdigest()


async def convert_variable_bitrate_files(
    manifest: UploadManifest | UpdateManifest,
    files_by_path: dict[str, UploadFile],
    duration_by_path: dict[str, int],
    sha256_by_path: dict[str, str],
) -> dict[str, str]:
    latest_rehearsal_mark_milliseconds_by_path: dict[str, int | None] = {count_in.path: None for count_in in manifest.count_ins}
    for playback in manifest.playbacks:
        if playback.path is not None:
            latest_rehearsal_mark_milliseconds_by_path[playback.path] = max(
                (rehearsal_mark.position_ms for rehearsal_mark in playback.letters), default=None
            )
    source_sha256_by_path = {}
    failures: list[tuple[str, str, str | None]] = []
    for path, latest_rehearsal_mark_milliseconds in latest_rehearsal_mark_milliseconds_by_path.items():
        try:
            converted = await asyncio.to_thread(
                convert_uploaded_file, files_by_path[path], duration_by_path[path], latest_rehearsal_mark_milliseconds
            )
        except Mp3ConversionFailed as error:
            failures.append((path, error.reason, error.detail))
            continue
        except Exception as error:
            logger.exception("MP3 nicht umgewandelt: %r", path)
            failures.append((path, UNEXPECTED_CONVERSION_REASON, type(error).__name__))
            continue
        if converted is None:
            continue
        logger.info("MP3 umgewandelt: %r, %s, Δ %+d ms", path, converted.gapless_case, converted.duration_milliseconds - duration_by_path[path])
        converted_size = files_by_path[path].size
        if converted_size > MAXIMUM_AUDIO_FILE_BYTES:
            failures.append((path, "converted_too_large", f"{converted_size} Bytes"))
            continue
        source_sha256_by_path[path] = sha256_by_path[path]
        sha256_by_path[path] = converted.sha256
        duration_by_path[path] = converted.duration_milliseconds
    if failures:
        raise build_conversion_error(failures)
    return source_sha256_by_path


def build_conversion_error(failures: list[tuple[str, str, str | None]]) -> ApiError:
    failed_files = [{"path": path, "reason": reason, "is_technical": reason in TECHNICAL_CONVERSION_REASONS} for path, reason, _ in failures]
    has_technical_failure = any(failed_file["is_technical"] for failed_file in failed_files)
    status, code = (503, "conversion_failed") if has_technical_failure else (422, "unconvertible_mp3")
    detail = "; ".join(f"{path!r} {reason}: {reason_detail}" for path, reason, reason_detail in failures)
    return ApiError(status, code, detail, response_fields={"files": failed_files})


def convert_uploaded_file(file: UploadFile, duration_milliseconds: int, latest_rehearsal_mark_milliseconds: int | None) -> ConvertedMp3 | None:
    with tempfile.TemporaryDirectory(prefix="mp3-conversion-", ignore_cleanup_errors=True) as folder_name:
        folder = Path(folder_name)
        source_path = folder / SOURCE_FILE_NAME
        try:
            with source_path.open("wb") as source_file:
                shutil.copyfileobj(file.file, source_file)
        finally:
            file.file.seek(0)
        converted = convert_to_constant_bitrate(source_path, folder, duration_milliseconds, latest_rehearsal_mark_milliseconds)
        if converted is not None:
            replace_file_content(file, converted.path)
        return converted


def replace_file_content(file: UploadFile, content_path: Path) -> None:
    replacement = tempfile.SpooledTemporaryFile(max_size=MAXIMUM_SPOOLED_FILE_BYTES)
    try:
        with content_path.open("rb") as content_file:
            shutil.copyfileobj(content_file, replacement)
    except BaseException:
        replacement.close()
        raise
    replaced_file = file.file
    file.file = replacement
    file.size = replacement.tell()
    replacement.seek(0)
    replaced_file.close()


async def store_files(
    session: Session,
    manifest: UploadManifest | UpdateManifest,
    files_by_path: dict[str, UploadFile],
    sha256_by_path: dict[str, str],
) -> dict[str, str]:
    """Schritt 6: Dateien hochladen. Im Bucket heißen sie nur <uuid>.mp3 bzw.
    <uuid>.pdf, der Pfad aus dem Ordner des Partners taucht dort nicht auf."""
    stored_name_by_path = {}
    for count_in in manifest.count_ins:
        stored_name_by_path[count_in.path] = await store_file(
            session, AUDIO_BUCKET, files_by_path[count_in.path], sha256_by_path[count_in.path]
        )
    for playback in manifest.playbacks:
        if playback.path is not None:
            stored_name_by_path[playback.path] = await store_file(
                session, AUDIO_BUCKET, files_by_path[playback.path], sha256_by_path[playback.path]
            )
    for sheet_music in manifest.sheet_music:
        stored_name_by_path[sheet_music.path] = await store_file(
            session, SHEET_MUSIC_BUCKET, files_by_path[sheet_music.path], sha256_by_path[sheet_music.path]
        )
    return stored_name_by_path


async def store_file(session: Session, bucket: str, file: UploadFile, sha256: str) -> str:
    """Lädt eine Datei unter einem zufälligen Namen hoch und gibt den Namen zurück."""
    stored_name = f"{uuid.uuid4()}.mp3" if bucket == AUDIO_BUCKET else f"{uuid.uuid4()}.pdf"

    # Den Content-Type setzt der Storage-Worker selbst, nie den aus der Anfrage
    client = await get_fresh_client(session)
    await upload_file(client, bucket, stored_name, await file.read(), sha256)
    return stored_name


def build_file_entries(
    manifest: UploadManifest | UpdateManifest,
    stored_name_by_path: dict[str, str],
    duration_by_path: dict[str, int],
    sha256_by_path: dict[str, str],
) -> dict:
    """Einzähler, Playbacks und Noten für die DB: Pfade durch die Namen im Bucket
    ersetzt, Längen gemessen, Prüfsummen gerechnet. Ein Playback ohne path
    behält seine MP3, update_song übernimmt dann Länge und Prüfsumme."""
    return {
        "count_ins": [
            {
                "path": stored_name_by_path[count_in.path],
                "name": count_in.name,
                "duration_ms": duration_by_path[count_in.path],
                "sha256": sha256_by_path[count_in.path],
            }
            for count_in in manifest.count_ins
        ],
        "playbacks": [
            {
                "path": stored_name_by_path[playback.path] if playback.path else None,
                "type": playback.type,
                "duration_ms": duration_by_path[playback.path] if playback.path else None,
                "sha256": sha256_by_path[playback.path] if playback.path else None,
                "instrument_mode": playback.instrument_mode,
                "instrument_ids": playback.instrument_ids,
                "letters": [rehearsal_mark.model_dump() for rehearsal_mark in playback.letters],
            }
            for playback in manifest.playbacks
        ],
        "sheet_music": [
            {
                "path": stored_name_by_path[sheet_music.path],
                "part_id": sheet_music.part_id,
                "level_id": sheet_music.level_id,
                "sha256": sha256_by_path[sheet_music.path],
            }
            for sheet_music in manifest.sheet_music
        ],
    }


async def call_database(session: Session, function_name: str, payload: dict):
    client = await get_fresh_client(session)
    try:
        response = await client.rpc(function_name, {"payload": payload}).execute()
    except PostgrestAPIError as error:
        http_status = STATUS_BY_DATABASE_ERROR.get(error.message)
        if http_status is None:
            has_database_answered = DATABASE_ERROR_CODE_PATTERN.fullmatch(str(error.code)) is not None
            raise ApiError(502, "database_failed" if has_database_answered else "database_unclear", describe_database_error(error)) from None
        raise ApiError(http_status, error.message, f"{error.message}: {error.details}") from None
    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout) as error:
        raise ApiError(502, "database_failed", describe_database_error(error)) from None
    except httpx.HTTPError as error:
        raise ApiError(502, "database_unclear", describe_database_error(error)) from None
    return response.data


async def record_audio_conversions(session: Session, stored_name_by_path: dict[str, str], source_sha256_by_path: dict[str, str]) -> None:
    if not source_sha256_by_path:
        return
    conversions = [{"path": stored_name_by_path[path], "source_sha256": source_sha256} for path, source_sha256 in source_sha256_by_path.items()]
    for attempt in range(1, RECORD_ATTEMPT_COUNT + 1):
        if attempt > 1:
            await asyncio.sleep(RECORD_RETRY_DELAY_SECONDS)
        try:
            client = await get_fresh_client(session)
            recorded_count = (await client.rpc("record_audio_conversions", {"conversions": conversions}).execute()).data
        except Exception as error:
            logger.warning("Umwandlungen nicht eingetragen, Versuch %d von %d (%s)", attempt, RECORD_ATTEMPT_COUNT, describe_database_error(error))
            continue
        if recorded_count != len(conversions):
            logger.warning("Umwandlungen nur teilweise eingetragen: %s von %d, Versuch %d", recorded_count, len(conversions), attempt)
        return


def describe_database_error(error: Exception) -> str:
    if isinstance(error, PostgrestAPIError):
        return f"{error.code} {error.message}: {error.details}"
    if isinstance(error, httpx.HTTPError):
        return f"{type(error).__name__}: {error}"
    if isinstance(error, ApiError):
        return f"{error.code}: {error.detail}"
    return type(error).__name__
