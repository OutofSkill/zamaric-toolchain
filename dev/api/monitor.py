"""GET /api/latency: Antwortzeit von Supabase und vom Speicher, gemessen vom Pi aus.

Ein Hintergrund-Task fragt jede Minute /auth/v1/health ab, ohne Anmeldung und
nur mit dem Publishable Key, so wie die App prüft, ob der Server erreichbar
ist. Gleichzeitig fragt er /health/storage des Storage-Workers ab, der dafür
R2 anfragt. Die Messwerte der letzten 24 Stunden liegen nur im Speicher: Ein Neustart
von Container 2 leert den Verlauf.

main.py startet den Task im lifespan mit start() und beendet ihn mit stop().
"""

# Standardbibliothek
import asyncio
from collections import deque
from collections.abc import Callable
import contextlib
from dataclasses import dataclass, field
from datetime import UTC, datetime
import logging
import time

# Pakete
from fastapi import APIRouter, Depends
import httpx

# Eigene Dateien
from config import settings
from sessions import require_session_without_extending
from storage import USER_AGENT

logger = logging.getLogger("zamaric")  # Logger der Entwicklerseite

router = APIRouter()  # Routen dieses Moduls

INTERVAL_SECONDS = 60  # Abstand zwischen zwei Messungen in Sekunden
TIMEOUT_SECONDS = 10  # Obergrenze für eine Anfrage in Sekunden
MAXIMUM_SAMPLES = 24 * 60  # Messungen je Ziel: 24 Stunden bei einer Messung pro Minute

latency_task: asyncio.Task | None = None  # Laufender Mess-Task, None solange keiner läuft


@dataclass
class Target:
    label: str  # Name des Ziels im Log
    url: str  # Adresse des Health-Endpunkts
    headers: dict[str, str]  # Header der Anfrage
    reachability_check: Callable[[int], bool]  # Prüfung, ob ein Statuscode als erreichbar gilt
    samples: deque[dict] = field(default_factory=lambda: deque(maxlen=MAXIMUM_SAMPLES))  # Messungen der letzten 24 Stunden
    # Für das Log: nur Wechsel zwischen erreichbar und nicht erreichbar melden,
    # nicht jede einzelne Messung
    was_reachable: bool | None = None  # Erreichbarkeit bei der letzten Messung, None vor der ersten


supabase_target = Target(  # Messziel Supabase, ohne Anmeldung
    label="Supabase",
    url=f"{settings.supabase_url}/auth/v1/health",
    headers={"apikey": settings.supabase_publishable_key},
    reachability_check=lambda status: status < 500,
)
storage_target = Target(  # Messziel Storage-Worker, der dafür R2 anfragt
    label="Speicher",
    url=f"{settings.storage_url.rstrip('/')}/health/storage",
    headers={"User-Agent": USER_AGENT},
    reachability_check=lambda status: status == 200,
)
targets = (supabase_target, storage_target)  # Alle Ziele, die gemessen werden
supabase_samples = supabase_target.samples  # Messungen von Supabase
storage_samples = storage_target.samples  # Messungen des Speichers


# Lebenszyklus

def start() -> None:
    global latency_task
    if latency_task is not None and not latency_task.done():
        return
    latency_task = asyncio.create_task(measure_periodically(), name="latency-monitor")


async def stop() -> None:
    global latency_task
    if latency_task is None:
        return
    latency_task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await latency_task
    latency_task = None


# Messung

async def measure_periodically() -> None:
    """Misst im Takt von INTERVAL_SECONDS, bis der Task abgebrochen wird

    Ein unerwarteter Fehler beendet die Schleife nicht, er landet nur im Log.
    """
    async with httpx.AsyncClient(timeout=TIMEOUT_SECONDS) as client:
        while True:
            start_time = time.monotonic()
            await asyncio.gather(*(measure_and_record(client, target) for target in targets))
            await asyncio.sleep(max(0.0, INTERVAL_SECONDS - (time.monotonic() - start_time)))


async def measure_and_record(client: httpx.AsyncClient, target: Target) -> None:
    try:
        record(target, await measure(client, target))
    except Exception as error:
        logger.error("Antwortzeit nicht gemessen: %s (%s)", target.label, type(error).__name__, exc_info=error)


async def measure(client: httpx.AsyncClient, target: Target) -> dict:
    """Misst die Antwortzeit eines Ziels einmal

    Erreichbar heißt: reachability_check des Ziels nimmt den Statuscode an.
    """
    measured_at = datetime.now(UTC).isoformat()
    start_time = time.perf_counter()
    try:
        response = await client.get(target.url, headers=target.headers)
    except httpx.HTTPError as error:
        return {"at": measured_at, "ms": None, "ok": False, "reason": type(error).__name__}
    latency_milliseconds = round((time.perf_counter() - start_time) * 1000)
    is_reachable = target.reachability_check(response.status_code)
    return {
        "at": measured_at,
        "ms": latency_milliseconds,
        "ok": is_reachable,
        "reason": None if is_reachable else f"Status {response.status_code}",
    }


def record(target: Target, sample: dict) -> None:
    reason = sample.pop("reason")
    target.samples.append(sample)
    if sample["ok"] == target.was_reachable:
        return
    if not sample["ok"]:
        logger.warning("%s nicht erreichbar (%s)", target.label, reason)
    elif target.was_reachable is not None:
        logger.info("%s wieder erreichbar (%d ms)", target.label, sample["ms"])
    target.was_reachable = sample["ok"]


# Endpunkt

# Verlängert die Session nicht, die Website fragt das regelmäßig ab.
@router.get("/api/latency", dependencies=[Depends(require_session_without_extending)])
async def get_latency() -> dict:
    """Gibt den Messabstand und die Messungen von Supabase und Speicher zurück"""
    return {"interval_seconds": INTERVAL_SECONDS, "samples": list(supabase_samples), "storage_samples": list(storage_samples)}
