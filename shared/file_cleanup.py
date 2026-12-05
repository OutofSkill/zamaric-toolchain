"""Aufräumen im Bucket: Dateien löschen, auf die keine Zeile mehr zeigt (unused_files).

Die Dateiliste kommt aus R2 über den Storage-Worker. Gelöscht wird nur über
den Worker, der vor dem Löschen selbst noch einmal unused_files() fragt.
"""

# Standardbibliothek
import logging

# Pakete
import httpx
from supabase import PostgrestAPIError

# Eigene Dateien
from errors import ApiError
from sessions import Session, get_fresh_client
from storage import delete_files, list_all_files

logger = logging.getLogger("zamaric")  # Logger der Toolchain


async def remove_unused_files(session: Session) -> int:
    """Löscht alle unbenutzten Dateien und gibt ihre Zahl zurück

    Ein Fehler kommt als ApiError mit festem Code zurück.
    """
    client = await get_fresh_client(session)
    stored_files = await list_all_files(client)
    try:
        unused_rows = (await client.rpc("unused_files", {"files": stored_files}).execute()).data or []
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise ApiError(502, "database_failed", str(error)) from None
    unused_names_by_bucket: dict[str, list[str]] = {}
    for unused_row in unused_rows:
        unused_names_by_bucket.setdefault(unused_row["bucket"], []).append(unused_row["name"])
    removed_count = 0
    for bucket, unused_names in unused_names_by_bucket.items():
        removed_count += len(await delete_files(client, bucket, unused_names))
    if removed_count:
        logger.info("%d unbenutzte Dateien im Bucket gelöscht", removed_count)
    return removed_count


async def remove_unused_files_in_background(session: Session) -> None:
    """Führt remove_unused_files als Hintergrund-Task nach einer Antwort aus

    Ein Fehler landet nur im Log, beim nächsten Upload wird es erneut versucht.
    """
    try:
        await remove_unused_files(session)
    except Exception as error:
        reason = error.code if isinstance(error, ApiError) else type(error).__name__
        logger.warning("Aufräumen im Bucket fehlgeschlagen (%s)", reason)
