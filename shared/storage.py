# Standardbibliothek
from collections.abc import AsyncIterator
from urllib.parse import quote

# Pakete
import httpx
from supabase import AsyncClient

# Eigene Dateien
from config import settings
from errors import ApiError
from sessions import renew_auth_session

AUDIO_BUCKET = "audio"  # Bucket für Playbacks und Einzähler (MP3)
SHEET_MUSIC_BUCKET = "sheet_music"  # Bucket für Noten (PDF)

LONG_TIMEOUT_SECONDS = 300  # Standard-Timeout für Up- und Downloads in Sekunden
SHORT_TIMEOUT_SECONDS = 30  # Timeout für Listen, Löschen und Streams in Sekunden
DELETE_BATCH_SIZE = 100  # Dateinamen pro Löschanfrage, Obergrenze des Workers
USER_AGENT = "zamaric-toolchain/1.0"  # User-Agent für Anfragen an den Storage-Worker
REJECTION_STATUSES = frozenset({413, 422})  # Worker-Status, deren Text die Website als Grund der Ablehnung zeigt
MAXIMUM_REJECTION_MESSAGE_LENGTH = 200  # Höchstlänge eines durchgereichten Worker-Texts, längere gelten als unlesbar


class StoredFileMissing(ApiError):
    def __init__(self, description: str) -> None:
        super().__init__(502, "storage_failed", f"{description}: Status 404")


# Dateien

async def upload_file(supabase_client: AsyncClient, bucket: str, name: str, content: bytes, sha256: str) -> None:
    await send_worker_request(
        supabase_client,
        "PUT",
        build_file_path(bucket, name),
        f"{bucket}/{name}",
        extra_headers={"X-Content-SHA256": sha256},
        content=content,
    )


def build_file_path(bucket: str, name: str) -> str:
    """Baut den Worker-Pfad `/<bucket>/<name>`, der Name ist komplett URL-kodiert (auch `/`)"""
    return f"/{bucket}/{quote(name, safe='')}"


async def download_file(supabase_client: AsyncClient, bucket: str, name: str) -> bytes:
    """Lädt eine Datei aus dem Bucket und gibt ihren Inhalt zurück"""
    return (await send_worker_request(supabase_client, "GET", build_file_path(bucket, name), f"{bucket}/{name}")).content


async def stream_file(supabase_client: AsyncClient, bucket: str, name: str) -> AsyncIterator[bytes]:
    description = f"{bucket}/{name}"
    request_headers = await build_worker_headers(supabase_client)
    try:
        async with create_worker_http_client(SHORT_TIMEOUT_SECONDS) as http_client:
            async with http_client.stream("GET", build_file_path(bucket, name), headers=request_headers) as response:
                check_worker_response(response, description)
                async for chunk in response.aiter_bytes():
                    yield chunk
    except httpx.HTTPError as error:
        raise ApiError(502, "storage_failed", f"{description}: {type(error).__name__}") from None


async def list_all_files(supabase_client: AsyncClient) -> list[dict]:
    """Gibt die Dateilisten beider Buckets hintereinander zurück, erst Audio, dann Noten"""
    return await list_files(supabase_client, AUDIO_BUCKET) + await list_files(supabase_client, SHEET_MUSIC_BUCKET)


async def list_files(supabase_client: AsyncClient, bucket: str) -> list[dict]:
    response = await send_worker_request(
        supabase_client, "GET", f"/list/{bucket}", f"Liste {bucket}", timeout_seconds=SHORT_TIMEOUT_SECONDS
    )
    return read_response_field(response, "files", f"Liste {bucket}")


def read_response_field(response: httpx.Response, field_name: str, description: str):
    try:
        return response.json()[field_name]
    except (ValueError, KeyError, TypeError):
        raise ApiError(502, "storage_failed", f"{description}: Antwort ohne {field_name}") from None


async def delete_files(supabase_client: AsyncClient, bucket: str, names: list[str]) -> list[str]:
    deleted_names: list[str] = []
    for batch_start in range(0, len(names), DELETE_BATCH_SIZE):
        batch_names = names[batch_start : batch_start + DELETE_BATCH_SIZE]
        response = await send_worker_request(
            supabase_client,
            "POST",
            "/delete",
            f"Löschen in {bucket}",
            timeout_seconds=SHORT_TIMEOUT_SECONDS,
            json={"bucket": bucket, "names": batch_names},
        )
        deleted_names += read_response_field(response, "deleted", f"Löschen in {bucket}")
    return deleted_names


# Worker-Anfragen

async def send_worker_request(
    supabase_client: AsyncClient,
    method: str,
    path: str,
    description: str,
    extra_headers: dict[str, str] | None = None,
    timeout_seconds: float = LONG_TIMEOUT_SECONDS,
    **request_options,
) -> httpx.Response:
    request_headers = await build_worker_headers(supabase_client, extra_headers)
    try:
        async with create_worker_http_client(timeout_seconds) as http_client:
            response = await http_client.request(method, path, headers=request_headers, **request_options)
    except httpx.HTTPError as error:
        raise ApiError(502, "storage_failed", f"{description}: {type(error).__name__}") from None
    check_worker_response(response, description)
    return response


async def build_worker_headers(
    supabase_client: AsyncClient, extra_headers: dict[str, str] | None = None
) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {await get_access_token(supabase_client)}",
        "User-Agent": USER_AGENT,
        **(extra_headers or {}),
    }


async def get_access_token(supabase_client: AsyncClient) -> str:
    auth_session = await renew_auth_session(supabase_client)
    if auth_session is None:
        raise ApiError(401, "unauthorized", "Kein Token für den Storage-Worker")
    return auth_session.access_token


def create_worker_http_client(timeout_seconds: float) -> httpx.AsyncClient:
    """Erzeugt einen httpx-Client mit der Storage-URL als Basis"""
    return httpx.AsyncClient(base_url=settings.storage_url.rstrip("/"), timeout=timeout_seconds)


def check_worker_response(response: httpx.Response, description: str) -> None:
    if response.status_code == 401:
        raise ApiError(401, "unauthorized", f"{description}: Storage-Worker lehnt Token ab")
    if response.status_code == 403:
        raise ApiError(403, "forbidden", f"{description}: kein Admin")
    if response.status_code == 404:
        raise StoredFileMissing(description)
    rejection_message = read_rejection_message(response) if response.status_code in REJECTION_STATUSES else None
    if rejection_message is not None:
        raise ApiError(
            response.status_code,
            "storage_rejected",
            f"{description}: Status {response.status_code} {rejection_message}",
            response_fields={"message": rejection_message},
        )
    if not response.is_success:
        raise ApiError(502, "storage_failed", f"{description}: Status {response.status_code}")


def read_rejection_message(response: httpx.Response) -> str | None:
    try:
        message = response.json().get("error")
    except (ValueError, AttributeError, httpx.ResponseNotRead):
        return None
    return message if isinstance(message, str) and 0 < len(message) <= MAXIMUM_REJECTION_MESSAGE_LENGTH else None
