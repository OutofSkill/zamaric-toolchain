"""GET /api/latency: Antwortzeit von Supabase und vom Speicher, gemessen vom Pi aus.

Ein Hintergrund-Task fragt jede Minute /auth/v1/health ab, ohne Anmeldung und
nur mit dem Publishable Key, so wie die App prüft, ob der Server erreichbar
ist. Gleichzeitig fragt er /health/storage des Storage-Workers ab, der dafür
R2 anfragt. Die Messwerte der letzten 24 Stunden liegen im Speicher. Stündlich, beim
Login und beim Beenden schreibt save_samples sie zusätzlich nach latency_sample
(SQLite), ein Neustart lädt sie zurück.

main.py startet den Task im lifespan mit start() und beendet ihn mit stop().
"""

# Standardbibliothek
import asyncio
from collections import deque
from collections.abc import Callable
import contextlib
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
import logging
import sqlite3
import time

# Pakete
from fastapi import APIRouter, Depends
import httpx

# Eigene Dateien
from board import run_in_transaction
from config import settings
from sessions import require_session_without_extending
from storage import USER_AGENT

logger = logging.getLogger("zamaric")  # Logger der Entwicklerseite

router = APIRouter()  # Routen dieses Moduls

INTERVAL_SECONDS = 60  # Abstand zwischen zwei Messungen in Sekunden
TIMEOUT_SECONDS = 10  # Obergrenze für eine Anfrage in Sekunden
MAXIMUM_SAMPLES = 24 * 60  # Messungen je Ziel: 24 Stunden bei einer Messung pro Minute
SAMPLE_RETENTION = timedelta(seconds=INTERVAL_SECONDS * MAXIMUM_SAMPLES)  # Aufbewahrung im Ringpuffer und in latency_sample
SAVE_INTERVAL_SECONDS = 60 * 60  # Abstand zwischen zwei Speicherungen in latency_sample

latency_task: asyncio.Task | None = None  # Laufender Mess-Task, None solange keiner läuft
save_lock = asyncio.Lock()  # Sperre gegen gleichzeitiges Speichern (Stunde, Login, Beenden)


@dataclass
class Target:
    label: str  # Name des Ziels im Log
    key: str  # Name des Ziels in der Tabelle latency_sample
    url: str  # Adresse des Health-Endpunkts
    headers: dict[str, str]  # Header der Anfrage
    reachability_check: Callable[[int], bool]  # Prüfung, ob ein Statuscode als erreichbar gilt
    samples: deque[dict] = field(default_factory=lambda: deque(maxlen=MAXIMUM_SAMPLES))  # Messungen der letzten 24 Stunden
    unsaved_samples: deque[dict] = field(default_factory=lambda: deque(maxlen=MAXIMUM_SAMPLES))  # Noch nicht in latency_sample
    # Für das Log: nur Wechsel zwischen erreichbar und nicht erreichbar melden,
    # nicht jede einzelne Messung
    was_reachable: bool | None = None  # Erreichbarkeit bei der letzten Messung, None vor der ersten
    did_last_save_fail: bool = False  # Merker, damit ein Speicherfehler nur einmal im Log landet


supabase_target = Target(  # Messziel Supabase, ohne Anmeldung
    label="Supabase",
    key="supabase",
    url=f"{settings.supabase_url}/auth/v1/health",
    headers={"apikey": settings.supabase_publishable_key},
    reachability_check=lambda status: status < 500,
)
storage_target = Target(  # Messziel Storage-Worker, der dafür R2 anfragt
    label="Speicher",
    key="storage",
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
    await save_samples()


# Messung

async def measure_periodically() -> None:
    """Misst im Takt von INTERVAL_SECONDS, bis der Task abgebrochen wird

    Ein unerwarteter Fehler beendet die Schleife nicht, er landet nur im Log.
    """
    await load_samples()
    next_save_time = time.monotonic() + SAVE_INTERVAL_SECONDS
    async with httpx.AsyncClient(timeout=TIMEOUT_SECONDS) as client:
        while True:
            start_time = time.monotonic()
            await asyncio.gather(*(measure_and_record(client, target) for target in targets))
            if time.monotonic() >= next_save_time:
                await save_samples()
                next_save_time = time.monotonic() + SAVE_INTERVAL_SECONDS
            await asyncio.sleep(max(0.0, INTERVAL_SECONDS - (time.monotonic() - start_time)))


async def load_samples() -> None:
    now = datetime.now(UTC)
    cutoff = (now - SAMPLE_RETENTION).isoformat()

    def read_samples(connection: sqlite3.Connection) -> list[sqlite3.Row]:
        return connection.execute(
            "select target, measured_at, milliseconds, is_reachable from latency_sample"
            " where measured_at >= ? and measured_at <= ? order by measured_at",
            (cutoff, now.isoformat()),
        ).fetchall()

    try:
        rows = await run_in_transaction(read_samples)
    except Exception as error:
        logger.warning("Messungen nicht geladen (%s)", type(error).__name__)
        return
    targets_by_key = {target.key: target for target in targets}
    for row in rows:
        target = targets_by_key.get(row["target"])
        if target is not None:
            target.samples.append({"at": row["measured_at"], "ms": row["milliseconds"], "ok": bool(row["is_reachable"])})
    logger.info("Messungen geladen: %d", len(rows))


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
    target.unsaved_samples.append(sample)
    cutoff = (datetime.fromisoformat(sample["at"]) - SAMPLE_RETENTION).isoformat()
    while target.samples[0]["at"] < cutoff:
        target.samples.popleft()
    if sample["ok"] == target.was_reachable:
        return
    if not sample["ok"]:
        logger.warning("%s nicht erreichbar (%s)", target.label, reason)
    elif target.was_reachable is not None:
        logger.info("%s wieder erreichbar (%d ms)", target.label, sample["ms"])
    target.was_reachable = sample["ok"]


# Speichern

async def save_samples() -> None:
    async with save_lock:
        for target in targets:
            await save_target_samples(target)


async def save_target_samples(target: Target) -> None:
    pending_samples = list(target.unsaved_samples)
    if not pending_samples:
        return
    cutoff = (datetime.fromisoformat(pending_samples[-1]["at"]) - SAMPLE_RETENTION).isoformat()
    rows = [(target.key, sample["at"], sample["ms"], int(sample["ok"])) for sample in pending_samples]

    def write_samples(connection: sqlite3.Connection) -> None:
        connection.executemany(
            "insert into latency_sample (target, measured_at, milliseconds, is_reachable) values (?, ?, ?, ?)"
            " on conflict (target, measured_at) do nothing",
            rows,
        )
        connection.execute("delete from latency_sample where target = ? and measured_at < ?", (target.key, cutoff))

    try:
        await run_in_transaction(write_samples)
    except Exception as error:
        if not target.did_last_save_fail:
            logger.warning("Messungen nicht gespeichert: %s (%s)", target.label, type(error).__name__)
        target.did_last_save_fail = True
        return
    for saved_sample in pending_samples:
        if target.unsaved_samples and target.unsaved_samples[0] is saved_sample:
            target.unsaved_samples.popleft()
    if target.did_last_save_fail:
        logger.info("%s: Messungen werden wieder gespeichert", target.label)
    target.did_last_save_fail = False


# Endpunkt

# Verlängert die Session nicht, die Website fragt das regelmäßig ab.
@router.get("/api/latency", dependencies=[Depends(require_session_without_extending)])
async def get_latency() -> dict:
    """Gibt den Messabstand und die Messungen von Supabase und Speicher zurück"""
    return {"interval_seconds": INTERVAL_SECONDS, "samples": list(supabase_samples), "storage_samples": list(storage_samples)}
