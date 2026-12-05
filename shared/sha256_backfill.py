"""Prüfsummen für Dateien, die vor der Migration song_update hochgeladen wurden.

Datei aus dem Bucket laden, hashen, über set_file_sha256 eintragen. Das
Upload-Tool macht das beim Laden eines Songs (GET /api/songs/{id}), die
Entwicklerseite auf Knopfdruck für alle Zeilen ohne Prüfsumme.
"""

# Standardbibliothek
import hashlib
import logging

# Pakete
from supabase import AsyncClient

# Eigene Dateien
from storage import AUDIO_BUCKET, SHEET_MUSIC_BUCKET, download_file

logger = logging.getLogger("zamaric")  # Gemeinsamer Logger „zamaric“

FILE_TABLES = (("count_in", AUDIO_BUCKET), ("playback", AUDIO_BUCKET), ("sheet_music", SHEET_MUSIC_BUCKET))  # Tabellen mit Dateispalte und ihr Bucket


def filter_missing_sha256(query):
    """Schränkt [query] auf Zeilen mit Datei, aber ohne Prüfsumme ein"""
    return query.is_("sha256", "null").not_.is_("path", "null")


async def backfill_sha256(client: AsyncClient, table: str, bucket: str, row: dict) -> None:
    if row["sha256"] or not row["path"]:
        return
    content = await download_file(client, bucket, row["path"])
    row["sha256"] = hashlib.sha256(content).hexdigest()
    await client.rpc("set_file_sha256", {"kind": table, "row_id": row["id"], "hash": row["sha256"]}).execute()
    logger.info("Prüfsumme nachgetragen: %s %s", table, row["id"])
