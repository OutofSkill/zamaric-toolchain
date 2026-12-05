"""Bereich Datenbank der Entwicklerseite: Integrität, Inhalt, Dateien, Prüfsummen nachtragen, Speicher, Freigaben, Cron, Nachrichten.

Die Abfragen laufen über RPC-Funktionen der Migrationen dev_site und content_checks. Sie prüfen
selbst, dass ein Admin aufruft, und lesen nur. Ausnahme ist das Nachtragen der Prüfsummen
(select_all und set_file_sha256). Gelöscht wird nur über POST /api/files/cleanup, und dort über
den Storage-Worker, nie per SQL.
"""

# Standardbibliothek
from datetime import datetime, timezone
import logging

# Pakete
from fastapi import APIRouter, BackgroundTasks, Depends
import httpx
from supabase import AsyncClient, PostgrestAPIError

# Eigene Dateien
from errors import ApiError
from file_cleanup import remove_unused_files
from queries import PAGE_SIZE, select_all
import sessions
from sessions import Session, get_fresh_client, require_session_and_extend, require_session_without_extending
from sha256_backfill import FILE_TABLES, backfill_sha256, filter_missing_sha256
from storage import list_all_files
from web import require_own_origin

logger = logging.getLogger("zamaric")  # Logger der Toolchain

router = APIRouter()  # Routen des Bereichs Datenbank

MAXIMUM_LARGEST_FILES = 20  # Obergrenze der größten Dateien in GET /api/storage
MAXIMUM_CRON_RUNS = 50  # Obergrenze der Cron-Läufe in den Übersichten
MAXIMUM_NOTIFICATIONS = 200  # Obergrenze der Nachrichten in GET /api/notifications

sha256_backfill_progress = {"running": False, "total": 0, "done": 0, "failed": 0}  # Stand des einzigen Prüfsummen-Nachtrags


# Gemeinsam

def translate_database_error(error: Exception) -> ApiError:
    """Übersetzt einen Fehler von Supabase in einen festen Code für den Browser

    Die Funktionen der Migration werfen 'forbidden' bzw. 'not_found'. 42501 ist eine von RLS abgelehnte
    Zeile, 23503 ein Verweis auf eine Zeile, die es nicht gibt (z. B. eine gelöschte Spalte).
    """
    if isinstance(error, PostgrestAPIError):
        if error.message == "forbidden" or error.code == "42501":
            return ApiError(403, "forbidden", str(error))
        if error.message == "not_found" or error.code == "23503":
            return ApiError(404, "not_found", str(error))
    return ApiError(502, "database_failed", str(error))


async def call_rpc_paged(client: AsyncClient, function: str, order_by: list[str], parameters: dict | None = None) -> list[dict]:
    """Ruft eine RPC-Funktion auf und liest ihr Ergebnis Seite für Seite

    Supabase liefert auch hier höchstens 1000 Zeilen pro Abfrage. Die feste
    Sortierung sorgt dafür, dass beim Blättern keine Zeile doppelt kommt oder fehlt.
    """
    rows = []
    while True:
        query = client.rpc(function, parameters or {})
        for column in order_by:
            query = query.order(column)
        page = (await query.range(len(rows), len(rows) + PAGE_SIZE - 1).execute()).data or []
        rows.extend(page)
        if len(page) < PAGE_SIZE:
            return rows


async def call_rpc(client: AsyncClient, function: str, parameters: dict | None = None) -> list[dict]:
    """Ruft eine RPC-Funktion mit eigener Obergrenze (max_rows) auf, ohne Blättern"""
    return (await client.rpc(function, parameters or {}).execute()).data or []


def get_now_iso() -> str:
    """Gibt die aktuelle Zeit in UTC als ISO-8601-Text zurück"""
    return datetime.now(timezone.utc).isoformat()


# Integrität, Inhalt, Dateien

@router.get("/api/integrity")
async def get_integrity(session: Session = Depends(require_session_and_extend)) -> dict:
    client = await get_fresh_client(session)
    files = await list_all_files(client)
    try:
        findings = await call_rpc_paged(
            client, "integrity_report", ["check_name", "table_name", "row_id", "song_id", "detail"], {"files": files}
        )
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise translate_database_error(error) from None
    return {"checked_at": get_now_iso(), "findings": findings}


@router.get("/api/content")
async def get_content(session: Session = Depends(require_session_and_extend)) -> dict:
    client = await get_fresh_client(session)
    try:
        snapshot = (await client.rpc("content_snapshot", {}).execute()).data
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise translate_database_error(error) from None
    if not isinstance(snapshot, dict):
        raise ApiError(502, "database_failed", "content_snapshot ohne Ergebnis")
    return snapshot


@router.get("/api/files")
async def get_files(session: Session = Depends(require_session_and_extend)) -> dict:
    client = await get_fresh_client(session)
    files = await list_all_files(client)
    try:
        unused = await call_rpc_paged(client, "unused_files", ["bucket", "name"], {"files": files})
        missing = await call_rpc_paged(client, "missing_files", ["table_name", "row_id"], {"files": files})
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise translate_database_error(error) from None
    return {"unused": unused, "missing": missing}


@router.post("/api/files/cleanup", dependencies=[Depends(require_own_origin)])
async def post_files_cleanup(session: Session = Depends(require_session_and_extend)) -> dict:
    """Löscht die ungenutzten Dateien über den Storage-Worker

    Er löscht nur Dateien, die unused_files(files) auch meldet.
    """
    removed = await remove_unused_files(session)
    return {"removed": removed}


# Prüfsummen nachtragen

@router.get("/api/checksums", dependencies=[Depends(require_session_without_extending)])
async def get_sha256_backfill_progress() -> dict:
    """Gibt eine Kopie vom Stand des Prüfsummen-Nachtrags zurück

    Verlängert die Session nicht, die Website fragt das alle paar Sekunden ab.
    """
    return dict(sha256_backfill_progress)


# Startet das Nachtragen fehlender Prüfsummen im Hintergrund. Läuft schon
# eins, kommt einfach dessen Stand zurück.
@router.post("/api/checksums", status_code=202, dependencies=[Depends(require_own_origin)])
async def post_sha256_backfill(background_tasks: BackgroundTasks, session: Session = Depends(require_session_and_extend)) -> dict:
    if claim_sha256_backfill():
        background_tasks.add_task(backfill_missing_sha256, session)
    return dict(sha256_backfill_progress)


def claim_sha256_backfill() -> bool:
    """Reserviert den nächsten Durchgang und gibt False zurück, wenn schon einer läuft

    Läuft vor der Antwort auf POST /api/checksums, damit die Website beim
    ersten Abfragen schon sieht, dass etwas läuft.
    """
    if sha256_backfill_progress["running"]:
        return False
    sha256_backfill_progress.update(running=True, total=0, done=0, failed=0)
    return True


async def backfill_missing_sha256(session: Session) -> None:
    """Trägt alle fehlenden Prüfsummen nach, Datei für Datei, damit nie mehr als eine im Speicher liegt

    Braucht vorher True von claim_sha256_backfill() und läuft nach der Antwort an den Browser. Fehlt eine Datei
    im Bucket, kommt sie beim nächsten Durchgang wieder dran. Endet mit der Session, Fehler landen nur im Log.
    """
    progress = sha256_backfill_progress
    try:
        all_rows_without_sha256 = []
        for table, bucket in FILE_TABLES:
            table_rows_without_sha256 = await select_all(
                await get_fresh_client(session), table, "id, path, sha256", ["id"], filter_missing_sha256
            )
            all_rows_without_sha256.extend((table, bucket, row) for row in table_rows_without_sha256)
        progress["total"] = len(all_rows_without_sha256)
        for table, bucket, row in all_rows_without_sha256:
            if session.session_id not in sessions.open_sessions:
                logger.info("Prüfsummen nachtragen abgebrochen, Session vorbei")
                return
            try:
                await backfill_sha256(await get_fresh_client(session), table, bucket, row)
            except (ApiError, PostgrestAPIError, httpx.HTTPError) as error:
                if isinstance(error, ApiError) and error.code == "unauthorized":
                    raise
                progress["failed"] += 1
                reason = error.code if isinstance(error, ApiError) else type(error).__name__
                logger.warning("Prüfsumme für %s %s nicht nachgetragen (%s)", table, row["id"], reason)
            progress["done"] += 1
    except Exception as error:
        logger.warning("Prüfsummen nachtragen fehlgeschlagen (%s)", type(error).__name__)
    finally:
        progress["running"] = False
        if progress["done"]:
            logger.info(
                "Prüfsummen nachgetragen: %d, fehlgeschlagen: %d",
                progress["done"] - progress["failed"],
                progress["failed"],
            )


# Speicher

@router.get("/api/storage")
async def get_storage(session: Session = Depends(require_session_and_extend)) -> dict:
    client = await get_fresh_client(session)
    files = await list_all_files(client)
    try:
        buckets = await call_rpc(client, "storage_usage", {"files": files})
        largest = await call_rpc(client, "largest_files", {"files": files, "max_rows": MAXIMUM_LARGEST_FILES})
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise translate_database_error(error) from None
    return {"buckets": buckets, "largest": largest}


# Freigaben

@router.get("/api/releases")
async def get_releases(session: Session = Depends(require_session_and_extend)) -> dict:
    client = await get_fresh_client(session)
    try:
        pending = await call_rpc_paged(client, "pending_releases", ["release_at", "song_id"])
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise translate_database_error(error) from None
    return {"pending": pending}


# Cron

@router.get("/api/cron")
async def get_cron(session: Session = Depends(require_session_and_extend)) -> dict:
    client = await get_fresh_client(session)
    try:
        runs = await call_rpc(client, "cron_runs", {"max_rows": MAXIMUM_CRON_RUNS})
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise translate_database_error(error) from None
    return {"runs": runs}


# Nachrichten

@router.get("/api/notifications")
async def get_notifications(session: Session = Depends(require_session_and_extend)) -> dict:
    client = await get_fresh_client(session)
    try:
        notifications = await call_rpc(client, "notification_feed", {"max_rows": MAXIMUM_NOTIFICATIONS})
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise translate_database_error(error) from None
    return {"notifications": notifications}
