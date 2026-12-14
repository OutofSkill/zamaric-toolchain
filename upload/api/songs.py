"""GET /api/songs/{song_id}: der sichtbare Stand eines Songs, gegen den die Website beim Ändern vergleicht.

Dateien, die vor der Migration song_update hochgeladen wurden, haben noch
keine Prüfsumme. Die wird hier einmal nachgetragen (shared/sha256_backfill.py).
Für alle Zeilen ohne Prüfsumme auf einmal gibt es den Knopf auf der
Entwicklerseite.
"""

# Pakete
import httpx
from supabase import AsyncClient, PostgrestAPIError

# Eigene Dateien
from errors import ApiError
from queries import select_all
from sha256_backfill import AUDIO_BUCKET, SHEET_MUSIC_BUCKET, backfill_sha256


async def load_song(client: AsyncClient, song_id: int) -> dict:
    try:
        songs = await select_all(
            client, "song", "id, release_at, publisher_name, publisher_url", ["id"], lambda query: query.eq("id", song_id)
        )
        if not songs:
            raise ApiError(404, "not_found", f"Song {song_id} gibt es nicht")
        count_ins = await select_all(client, "count_in", "id, name, path, duration_ms, sha256", ["id"], build_visible_rows_filter(song_id))
        playbacks = await select_all(
            client, "playback", "id, type, path, duration_ms, sha256, instrument_mode", ["id"], build_visible_rows_filter(song_id)
        )
        sheet_music_rows = await select_all(client, "sheet_music", "id, part_id, level_id, path, sha256", ["id"], build_visible_rows_filter(song_id))
        playback_ids = [playback["id"] for playback in playbacks]
        filter_by_playback_ids = lambda query: query.in_("playback_id", playback_ids)
        rehearsal_marks = await select_all(client, "letter", "playback_id, name, position_ms, count_in_id", ["playback_id", "position_ms"], filter_by_playback_ids) if playback_ids else []
        display_playbacks = await select_all(client, "display_playback", "playback_id, instrument_id", ["playback_id", "instrument_id"], filter_by_playback_ids) if playback_ids else []
        pending_release_at = await load_pending_release_at(client, song_id)

        for count_in in count_ins:
            await backfill_sha256(client, "count_in", AUDIO_BUCKET, count_in)
        for playback in playbacks:
            await backfill_sha256(client, "playback", AUDIO_BUCKET, playback)
        for sheet_music in sheet_music_rows:
            await backfill_sha256(client, "sheet_music", SHEET_MUSIC_BUCKET, sheet_music)
        source_sha256_by_path = await load_source_sha256_by_path(client, [row["path"] for row in [*count_ins, *playbacks]])
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise ApiError(502, "database_failed", str(error)) from None

    count_in_names = {count_in["id"]: count_in["name"] for count_in in count_ins}
    return {
        "song_id": song_id,
        "release_at": songs[0]["release_at"],
        "pending_release_at": pending_release_at,
        "publisher_name": songs[0]["publisher_name"],
        "publisher_url": songs[0]["publisher_url"],
        "count_ins": [
            {
                "name": count_in["name"],
                "duration_ms": count_in["duration_ms"],
                "sha256": source_sha256_by_path.get(count_in["path"], count_in["sha256"]),
            }
            for count_in in count_ins
        ],
        "playbacks": [
            {
                "type": playback["type"],
                "duration_ms": playback["duration_ms"],
                "sha256": source_sha256_by_path.get(playback["path"], playback["sha256"]),
                "instrument_mode": playback["instrument_mode"],
                "instrument_ids": [display_playback["instrument_id"] for display_playback in display_playbacks if display_playback["playback_id"] == playback["id"]],
                "letters": [
                    {"name": rehearsal_mark["name"], "position_ms": rehearsal_mark["position_ms"], "count_in": count_in_names.get(rehearsal_mark["count_in_id"])}
                    for rehearsal_mark in rehearsal_marks
                    if rehearsal_mark["playback_id"] == playback["id"]
                ],
            }
            for playback in playbacks
        ],
        "sheet_music": [{"part_id": sheet_music["part_id"], "level_id": sheet_music["level_id"], "sha256": sheet_music["sha256"]} for sheet_music in sheet_music_rows],
    }


def build_visible_rows_filter(song_id: int):
    """Gibt den Abfragefilter auf die sichtbaren Zeilen eines Songs zurück

    Wartende Änderungen haben release_at und fallen heraus.
    """
    return lambda query: query.eq("song_id", song_id).is_("release_at", "null")


async def load_pending_release_at(client: AsyncClient, song_id: int) -> str | None:
    """Lädt den Zeitpunkt einer schon wartenden Änderung, sonst None"""
    for table in ("count_in", "playback", "sheet_music"):
        rows = (
            await client.table(table)
            .select("release_at")
            .eq("song_id", song_id)
            .not_.is_("release_at", "null")
            .limit(1)
            .execute()
        ).data
        if rows:
            return rows[0]["release_at"]
    return None


async def load_source_sha256_by_path(client: AsyncClient, paths: list[str]) -> dict[str, str]:
    if not paths:
        return {}
    conversions = await select_all(
        client,
        "audio_conversion",
        "converted_path, source_sha256",
        ["id"],
        lambda query: query.in_("converted_path", paths).is_("reverted_at", "null"),
    )
    return {conversion["converted_path"]: conversion["source_sha256"] for conversion in conversions}
