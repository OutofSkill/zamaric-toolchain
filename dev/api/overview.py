"""GET /api/overview: alles für die Startseite der Entwicklerseite in einer Antwort.

Die Teile werden gleichzeitig geholt und sind voneinander unabhängig: Jeder
kommt als {"data": …} oder {"error": "<code>"}. Fällt z. B. GitHub aus, zeigt
nur diese Kachel einen Fehler. Die Website fragt jede Minute ab, deshalb
verlängert der Endpunkt die Session nicht.
"""

# Standardbibliothek
import asyncio
from datetime import datetime, timedelta, timezone
import logging
import statistics
import time

# Pakete
from fastapi import APIRouter, Depends
import httpx
from postgrest.types import CountMethod
from supabase import AsyncClient, PostgrestAPIError

# Eigene Dateien
from config import settings
from database import MAXIMUM_CRON_RUNS, call_rpc, call_rpc_paged, get_now_iso, translate_database_error
from errors import ApiError
import monitor
import repo
from sessions import Session, get_fresh_client, require_session_without_extending
from storage import list_all_files

logger = logging.getLogger("zamaric")  # Logger der Entwicklerseite

router = APIRouter()  # Routen dieses Moduls

REPO_WEEK_COUNT = 12  # Zahl der Wochen in der Repo-Kachel
NOTIFICATION_COUNT = 3  # Zahl der Nachrichten in der Nachrichten-Kachel

# Damit hält ein hängender Teil die anderen nicht auf, und nginx (120 s) bricht nie die ganze Antwort ab
SECTION_TIMEOUT_SECONDS = 15  # Längste Wartezeit der Übersicht auf einen Teil

# Integrität und Speicher ändern sich selten und sind die teuersten Abfragen
SLOW_SECTION_CACHE_SECONDS = 5 * 60  # Gültigkeit der gemerkten langsamen Teile in Sekunden
slow_section_cache: dict[str, tuple[float, dict]] = {}  # Gemerkte langsame Teile: Name → (Zeitpunkt, Ergebnis)


# Endpunkt

# Verlängert die Session nicht, die Website fragt das jede Minute ab.
@router.get("/api/overview")
async def get_overview(session: Session = Depends(require_session_without_extending)) -> dict:
    # Ist Supabase gerade nicht erreichbar (Token nicht erneuerbar, aber nicht
    # abgelehnt), bekommen nur die Supabase-Teile den Fehler. Antwortzeit,
    # GitHub und Repo kommen trotzdem. Eine abgelehnte Session bleibt 401.
    try:
        client = await get_fresh_client(session)
    except ApiError as error:
        if error.code != "database_failed":
            raise
        logger.warning("Übersicht: Supabase-Teile → database_failed (%s)", error.detail)
        client = None

    def run_supabase_section(name: str, load):
        if client is None:
            return asyncio.sleep(0, {"error": "database_failed"})
        return run_section(name, lambda: load(client))

    section_names = (
        "latency",
        "storage_latency",
        "ci",
        "integrity",
        "cron",
        "content",
        "repo",
        "releases",
        "storage",
        "notifications",
    )
    section_results = await asyncio.gather(
        run_section("latency", summarize_latency),
        run_section("storage_latency", summarize_storage_latency),
        run_section("ci", summarize_ci),
        run_supabase_section("integrity", lambda client: load_with_cache("integrity", lambda: summarize_integrity(client))),
        run_supabase_section("cron", summarize_cron),
        run_supabase_section("content", summarize_content),
        run_section("repo", summarize_repo),
        run_supabase_section("releases", summarize_releases),
        run_supabase_section("storage", lambda client: load_with_cache("storage", lambda: summarize_storage(client))),
        run_supabase_section("notifications", summarize_notifications),
    )
    return {"generated_at": get_now_iso(), **dict(zip(section_names, section_results))}


# Teile ausführen

async def run_section(name: str, load) -> dict:
    """Führt einen Teil aus und packt das Ergebnis oder einen festen Fehlercode ein

    Details landen nur im Log, nie in der Antwort
    """
    try:
        return {"data": await asyncio.wait_for(load(), SECTION_TIMEOUT_SECONDS)}
    except TimeoutError:
        logger.warning("Übersicht: %s → timeout (%d s)", name, SECTION_TIMEOUT_SECONDS)
        return {"error": "timeout"}
    except ApiError as error:
        logger.warning("Übersicht: %s → %s%s", name, error.code, f" ({error.detail})" if error.detail else "")
        return {"error": error.code}
    except (PostgrestAPIError, httpx.HTTPError) as error:
        translated_error = translate_database_error(error)
        logger.warning("Übersicht: %s → %s (%s)", name, translated_error.code, type(error).__name__)
        return {"error": translated_error.code}
    except Exception as error:
        logger.error("Übersicht: %s → internal_error (%s)", name, type(error).__name__, exc_info=error)
        return {"error": "internal_error"}


async def load_with_cache(name: str, load) -> dict:
    """Lädt wie [load], merkt das Ergebnis aber SLOW_SECTION_CACHE_SECONDS lang

    Fehler werden nicht gemerkt
    """
    cache_entry = slow_section_cache.get(name)
    if cache_entry is not None and time.monotonic() - cache_entry[0] < SLOW_SECTION_CACHE_SECONDS:
        return cache_entry[1]
    loaded_section = await load()
    slow_section_cache[name] = (time.monotonic(), loaded_section)
    return loaded_section


# Antwortzeit

async def summarize_latency() -> dict:
    """Fasst die Messungen der Antwortzeit von Supabase zusammen"""
    return summarize_samples(list(monitor.supabase_samples))


async def summarize_storage_latency() -> dict:
    """Fasst die Messungen der Antwortzeit des Storage-Workers zusammen"""
    return summarize_samples(list(monitor.storage_samples))


def summarize_samples(samples: list[dict]) -> dict:
    reachable_milliseconds = [sample["ms"] for sample in samples if sample["ok"] and sample["ms"] is not None]
    return {
        "last": samples[-1] if samples else None,
        "down_since": find_down_since(samples),
        "median_ms": round(statistics.median(reachable_milliseconds)) if reachable_milliseconds else None,
        "failures": sum(1 for sample in samples if not sample["ok"]),
        "samples": len(samples),
    }


def find_down_since(samples: list[dict]) -> str | None:
    """Gibt den Zeitpunkt der ersten fehlgeschlagenen Messung der laufenden Ausfallserie zurück

    None, wenn die letzte Messung ok war
    """
    first_failed_at = None
    for sample in reversed(samples):
        if sample["ok"]:
            break
        first_failed_at = sample["at"]
    return first_failed_at


# GitHub und Repo

async def summarize_ci() -> dict:
    ci_status = await repo.load_ci()
    return {
        "configured": ci_status["configured"],
        "workflow": settings.github_workflow,
        "latest": ci_status["runs"][0] if ci_status["runs"] else None,
    }


async def summarize_repo() -> dict:
    head_commit_hash = await repo.read_current_head()
    commit_page = await repo.load_commits(head_commit_hash, 0, 1)
    commit_weeks = await repo.load_commit_weeks(head_commit_hash, REPO_WEEK_COUNT)
    return {
        "head": head_commit_hash,
        "fetched_at": repo.read_fetched_at(),
        "latest": commit_page["commits"][0] if commit_page["commits"] else None,
        "this_week": commit_weeks[-1]["commits"] if commit_weeks else 0,
        "last_week": commit_weeks[-2]["commits"] if len(commit_weeks) > 1 else 0,
        "weeks": commit_weeks,
    }


# Supabase

async def summarize_integrity(client: AsyncClient) -> dict:
    findings = await call_rpc_paged(
        client, "integrity_report", ["check_name", "table_name", "row_id", "song_id", "detail"], {"files": await list_all_files(client)}
    )
    return {
        "errors": sum(1 for finding in findings if finding["severity"] == "error"),
        "warnings": sum(1 for finding in findings if finding["severity"] == "warning"),
    }


async def summarize_cron(client: AsyncClient) -> dict:
    """Gibt den letzten Lauf und die Zahl der Fehlschläge der letzten 24 Stunden zurück

    cron_runs liefert die neuesten zuerst
    """
    runs = await call_rpc(client, "cron_runs", {"max_rows": MAXIMUM_CRON_RUNS})
    failure_window_start = datetime.now(timezone.utc) - timedelta(hours=24)
    failed_run_count = sum(
        1
        for run in runs
        if run["status"] == "failed" and run["started_at"] and datetime.fromisoformat(run["started_at"]) >= failure_window_start
    )
    return {"latest": runs[0] if runs else None, "failed_24h": failed_run_count}


async def summarize_content(client: AsyncClient) -> dict:
    """Zählt die Zeilen für die Inhalt-Kachel, Admins sehen über RLS auch wartende

    Playbacks, Noten und Einzähler zählen nur sichtbare Zeilen, wartende
    Änderungen (release_at gesetzt) wären sonst doppelt gezählt
    """
    filter_visible = lambda query: query.is_("release_at", "null")
    song_count, pending_song_count, playback_count, sheet_music_count, count_in_count, category_count = await asyncio.gather(
        count_rows(client, "song"),
        count_rows(client, "song", lambda query: query.gt("release_at", get_now_iso())),
        count_rows(client, "playback", filter_visible),
        count_rows(client, "sheet_music", filter_visible),
        count_rows(client, "count_in", filter_visible),
        count_rows(client, "category"),
    )
    return {
        "songs": song_count,
        "pending_songs": pending_song_count,
        "playbacks": playback_count,
        "sheet_music": sheet_music_count,
        "count_ins": count_in_count,
        "categories": category_count,
    }


async def count_rows(client: AsyncClient, table: str, filter_query=None) -> int:
    """Zählt Zeilen, ohne sie zu laden (HEAD-Anfrage mit count=exact)"""
    query = client.table(table).select("id", count=CountMethod.exact, head=True)
    if filter_query is not None:
        query = filter_query(query)
    return (await query.execute()).count or 0


async def summarize_releases(client: AsyncClient) -> dict:
    """Gibt die nächste wartende Freigabe und die Zahl der weiteren zurück"""
    pending_releases = await call_rpc_paged(client, "pending_releases", ["release_at", "song_id"])
    return {"next": pending_releases[0] if pending_releases else None, "more": max(0, len(pending_releases) - 1)}


async def summarize_storage(client: AsyncClient) -> dict:
    """Gibt die Belegung je Bucket und die Summe aller Buckets in Bytes zurück"""
    buckets = await call_rpc(client, "storage_usage", {"files": await list_all_files(client)})
    return {"buckets": buckets, "total_bytes": sum(bucket["total_bytes"] or 0 for bucket in buckets)}


async def summarize_notifications(client: AsyncClient) -> dict:
    """Gibt die neuesten NOTIFICATION_COUNT Nachrichten zurück"""
    return {"latest": await call_rpc(client, "notification_feed", {"max_rows": NOTIFICATION_COUNT})}
