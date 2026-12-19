"""GET /api/reference: Nachschlagedaten, gegen die die Website den Song-Ordner prüft, dazu Warteliste und Wartezeit."""

# Pakete
import httpx
from supabase import AsyncClient, PostgrestAPIError

# Eigene Dateien
from errors import ApiError
from queries import load_pending_releases, select_all


async def load_reference(client: AsyncClient) -> dict:
    try:
        return {
            "categories": await select_all(client, "category", "id, name", ["position", "id"]),
            "levels": await select_all(client, "level", "id, name", ["id"]),
            "instruments": await select_all(client, "instrument", "id, name, transposition", ["id"]),
            "parts": await select_all(client, "part", "id, name, transposition", ["id"]),
            "instrument_parts": await select_all(client, "instrument_part", "part_id, instrument_id", ["part_id", "instrument_id"]),
            # Admins sehen hier alle Songs, wartende und freigegebene. Die
            # Zeitpunkte braucht die Website für "Zuletzt hochgeladen", die ID
            # zum Ändern eines Songs.
            "songs": await select_all(client, "song", "id, category_id, name, created_at, release_at", ["id"]),
            "pending_releases": await load_pending_releases(client),
            "is_release_delay_active": await load_release_delay_state(client),
        }
    except (PostgrestAPIError, httpx.HTTPError) as error:
        raise ApiError(502, "database_failed", str(error)) from None


async def load_release_delay_state(client: AsyncClient) -> bool:
    is_delay_active = (await client.rpc("is_release_delay_active", {}).execute()).data
    if not isinstance(is_delay_active, bool):
        raise ApiError(502, "database_failed", "is_release_delay_active ohne Ergebnis")
    return is_delay_active
