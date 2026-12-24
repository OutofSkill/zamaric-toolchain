"""Bereich Dateien der Entwicklerseite: aufbewahrte Originale der MP3-Umwandlung anzeigen.

Umwandeln und Zurücknehmen gehen nur noch im SQL-Editor (README von zamaric-backend → Umwandlung in CBR 320).
"""

# Standardbibliothek
from datetime import datetime, timedelta, timezone

# Pakete
from fastapi import APIRouter, Depends
import httpx
from supabase import PostgrestAPIError

# Eigene Dateien
from database import translate_database_error
from queries import select_all
from sessions import Session, get_fresh_client, require_session_and_extend
from storage import AUDIO_BUCKET, list_files

# Gemeinsam
router = APIRouter()  # Route der aufbewahrten Originale, eingebunden in main.py

# Grenzwerte
ORIGINAL_RETENTION = timedelta(days=14)  # Aufbewahrung der Originale, wie in private.file_is_unused()


# Originale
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
