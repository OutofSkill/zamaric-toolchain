"""GET /api/git/*, /api/readme und /api/ci: Commit-Verlauf, Statistik, README und GitHub-Status.

Gezeigt wird das App-Repo zamaric. Es liegt auf dem Pi und wird dort automatisch
gepullt. Container 2 bekommt nur dessen .git schreibgeschützt eingehängt
(settings.git_dir), keinen Arbeitsbaum. So sieht er keine lokalen Dateien wie
config/test_account.json.

Alle git-Befehle lesen nur und laufen ohne Shell mit fester Argumentliste.
Ergebnisse werden je HEAD-Hash im Speicher gehalten: Nach dem nächsten Pull
ändert sich der Hash und alles wird einmal neu berechnet.
"""

# Standardbibliothek
import asyncio
from collections import Counter
from datetime import UTC, date, datetime, timedelta
import logging
import os
import re
import time
from typing import Annotated
from zoneinfo import ZoneInfo

# Pakete
from fastapi import APIRouter, Depends, Query
import httpx

# Eigene Dateien
from config import settings
from errors import ApiError
from sessions import require_session_and_extend

logger = logging.getLogger("zamaric")  # Logger der Entwicklerseite

router = APIRouter(dependencies=[Depends(require_session_and_extend)])  # Routen dieses Moduls, nur mit gültiger Session

GIT_TIMEOUT_SECONDS = 15  # Obergrenze für einen git-Aufruf in Sekunden
GIT_STATISTICS_TIMEOUT_SECONDS = 60  # Obergrenze für die Statistik, die einmal den ganzen HEAD-Baum liest

FIELD_SEPARATOR = "\x1f"  # Unit Separator zwischen den Feldern eines Commits in git log
RECORD_SEPARATOR = "\x1e"  # Record Separator vor jedem Commit in git log
COMMIT_TYPE_PATTERN = re.compile(r"^([a-z]+)(?:\([^)]*\))?!?:")  # Präfix eines Commit-Betreffs wie "feat:", "fix(player):" oder "feat!:"
COMMIT_FORMAT = (  # git-log-Format je Commit: Hash, Kurz-Hash, Autor, Zeit, Betreff, Text, danach numstat
    f"{RECORD_SEPARATOR}%H{FIELD_SEPARATOR}%h{FIELD_SEPARATOR}%an{FIELD_SEPARATOR}%aI"
    f"{FIELD_SEPARATOR}%s{FIELD_SEPARATOR}%b{FIELD_SEPARATOR}"
)

MAXIMUM_BLOB_BYTES = 2 * 1024 * 1024  # Größte Datei, die die Statistik liest; größere werden nur gezählt
BINARY_SNIFF_BYTES = 8000  # Bytes vom Dateianfang, die entscheiden, ob eine Datei binär ist
STATISTICS_WEEK_COUNT = 52  # Zahl der Wochen im Commit-Verlauf der Statistik
HOT_FILES_DAYS = 90  # Zeitraum in Tagen für die meistgeänderten Dateien
HOT_FILES_COUNT = 15  # Zahl der meistgeänderten Dateien
WEEK_TIME_ZONE = ZoneInfo("Europe/Berlin")  # Zeitzone der Wochen: Montag 00:00 deutscher Zeit, nicht UTC

LANGUAGE_BY_EXTENSION = {  # Sprache je Dateiendung
    "dart": "Dart",
    "py": "Python",
    "sql": "SQL",
    "js": "JavaScript",
    "mjs": "JavaScript",
    "ts": "TypeScript",
    "css": "CSS",
    "html": "HTML",
    "md": "Markdown",
    "yml": "YAML",
    "yaml": "YAML",
    "sh": "Shell",
    "pl": "Perl",
    "swift": "Swift",
    "m": "Objective-C",
    "mm": "Objective-C",
    "c": "C/C++",
    "cc": "C/C++",
    "cpp": "C/C++",
    "h": "C/C++",
    "cmake": "CMake",
    "pbxproj": "Xcode",
    "xcconfig": "Xcode",
    "xcsettings": "Xcode",
    "xcscheme": "Xcode",
    "xcworkspacedata": "Xcode",
    "entitlements": "Xcode",
    "storyboard": "Xcode",
    "xib": "Xcode",
    "kt": "Kotlin",
    "kts": "Kotlin",
    "gradle": "Gradle",
    "json": "JSON",
    "xml": "XML",
    "plist": "XML",
    "svg": "SVG",
    "conf": "Konfiguration",
    "toml": "Konfiguration",
    "properties": "Konfiguration",
    "lock": "Konfiguration",
    "metadata": "Konfiguration",
    "txt": "Text",
    "png": "Bilder",
    "jpg": "Bilder",
    "jpeg": "Bilder",
    "gif": "Bilder",
    "webp": "Bilder",
    "ico": "Bilder",
    "ttf": "Schriften",
    "otf": "Schriften",
    "woff": "Schriften",
    "woff2": "Schriften",
    "mp3": "Audio",
    "wav": "Audio",
    "pdf": "PDF",
}

LANGUAGE_BY_FILE_NAME = {  # Sprache je vollständigem Dateinamen in Kleinbuchstaben
    "dockerfile": "Docker",
    "makefile": "Shell",
    "cmakelists.txt": "CMake",
    ".gitignore": "Konfiguration",
    ".dockerignore": "Konfiguration",
    ".metadata": "Konfiguration",
}

OTHER_LANGUAGE = "Andere"  # Sprache für Dateien ohne bekannte Endung

GITHUB_API_URL = "https://api.github.com"  # Basis-URL der GitHub-API
GITHUB_TIMEOUT_SECONDS = 10  # Obergrenze für eine GitHub-Abfrage in Sekunden
GITHUB_CACHE_SECONDS = 120  # Gültigkeit der GitHub-Antwort, länger als der Takt der Übersicht (60 s)
GITHUB_RUN_COUNT = 15  # Zahl der abgefragten Workflow-Läufe

statistics_lock = asyncio.Lock()  # Sperre, damit gleichzeitige Anfragen die Statistik nur einmal berechnen
ci_cache: tuple[float, dict] | None = None  # Zeitpunkt aus time.monotonic() und Antwort der letzten erfolgreichen GitHub-Abfrage
ci_lock = asyncio.Lock()  # Sperre, damit gleichzeitige Anfragen GitHub nur einmal abfragen


class HeadCache:
    """Merkt sich Ergebnisse zum aktuellen HEAD und vergisst alles bei einem neuen"""

    def __init__(self, maximum_entries: int = 64) -> None:
        self.head: str | None = None  # HEAD, zu dem die Einträge gehören
        self.entries: dict = {}  # Gemerkte Ergebnisse je Schlüssel
        self.maximum_entries = maximum_entries  # Höchstzahl der Einträge, darüber wird alles geleert

    def get(self, head: str, key):
        if head != self.head:
            self.head = head
            self.entries.clear()
        return self.entries.get(key)

    def put(self, head: str, key, entry) -> None:
        if head != self.head:
            self.head = head
            self.entries.clear()
        if len(self.entries) >= self.maximum_entries:
            self.entries.clear()
        self.entries[key] = entry


head_cache = HeadCache()  # Ergebnisse zum aktuellen HEAD


# Git

async def run_git(*git_arguments: str, standard_input: bytes | None = None, timeout: float = GIT_TIMEOUT_SECONDS) -> bytes:
    """Führt einen lesenden git-Befehl gegen settings.git_dir aus und gibt stdout zurück

    safe.directory=*, weil das eingehängte .git einem anderen Nutzer gehört; core.quotePath=false
    lässt Umlaute in Pfaden unverändert; GIT_OPTIONAL_LOCKS=0, damit git nebenbei nichts schreibt
    """
    if not os.path.isdir(settings.git_dir):
        raise ApiError(503, "repo_unavailable", f"{settings.git_dir} fehlt")
    command = ["git", "-c", "safe.directory=*", "-c", "core.quotePath=false", f"--git-dir={settings.git_dir}", *git_arguments]
    environment = {**os.environ, "GIT_OPTIONAL_LOCKS": "0", "GIT_TERMINAL_PROMPT": "0"}
    try:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdin=asyncio.subprocess.PIPE if standard_input is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=environment,
        )
    except OSError as error:
        raise ApiError(503, "repo_unavailable", f"git nicht startbar ({type(error).__name__})") from None
    try:
        standard_output, standard_error = await asyncio.wait_for(process.communicate(standard_input), timeout)
    except TimeoutError:
        process.kill()
        await process.wait()
        raise ApiError(503, "repo_unavailable", f"git {git_arguments[0]} nach {timeout} s abgebrochen") from None
    if process.returncode != 0:
        error_text = standard_error.decode("utf-8", "replace").strip()[:300]
        raise ApiError(503, "repo_unavailable", f"git {git_arguments[0]} → {process.returncode}: {error_text}")
    return standard_output


async def read_current_head() -> str:
    """Liest den Commit-Hash von HEAD"""
    return (await run_git("rev-parse", "--verify", "HEAD")).decode().strip()


def read_fetched_at() -> str | None:
    """Liest den Zeitpunkt des letzten Pulls auf dem Pi aus der Änderungszeit von FETCH_HEAD"""
    try:
        modified_timestamp = os.stat(os.path.join(settings.git_dir, "FETCH_HEAD")).st_mtime
    except OSError:
        return None
    return datetime.fromtimestamp(modified_timestamp, UTC).isoformat()


# Commits

@router.get("/api/git/commits")
async def get_commits(
    skip: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict:
    head = await read_current_head()
    page = await load_commits(head, skip, limit)
    return {"head": head, "fetched_at": read_fetched_at(), **page}


async def load_commits(head: str, skip: int, limit: int) -> dict:
    cached_page = head_cache.get(head, ("commits", skip, limit))
    if cached_page is not None:
        return cached_page
    total = head_cache.get(head, "total")
    if total is None:
        total = int((await run_git("rev-list", "--count", head)).decode().strip())
        head_cache.put(head, "total", total)
    log_output = await run_git(
        "log", f"--format={COMMIT_FORMAT}", "--numstat", f"--skip={skip}", "-n", str(limit), head
    )
    page = {"total": total, "commits": parse_commits(log_output.decode("utf-8", "replace"))}
    head_cache.put(head, ("commits", skip, limit), page)
    return page


def parse_commits(output: str) -> list[dict]:
    """Zerlegt die Ausgabe von git log mit COMMIT_FORMAT und --numstat in Commits"""
    commits = []
    for record in output.split(RECORD_SEPARATOR):
        if not record.strip():
            continue
        commit_fields = record.split(FIELD_SEPARATOR)
        if len(commit_fields) < 7:
            logger.warning("Commit-Eintrag nicht lesbar (%d Felder)", len(commit_fields))
            continue
        commit_hash, short_commit_hash, author, authored_at, subject, body, numstat = commit_fields[:7]
        changed_files = insertions = deletions = 0
        for line in numstat.splitlines():
            numstat_fields = line.split("\t", 2)
            if len(numstat_fields) != 3:
                continue
            changed_files += 1
            # Binärdateien haben "-" statt Zeilenzahlen
            if numstat_fields[0].isdigit():
                insertions += int(numstat_fields[0])
            if numstat_fields[1].isdigit():
                deletions += int(numstat_fields[1])
        commits.append(
            {
                "hash": commit_hash,
                "short": short_commit_hash,
                "author": author,
                "date": convert_to_utc(authored_at),
                "subject": subject,
                "body": body.strip(),
                "files": changed_files,
                "insertions": insertions,
                "deletions": deletions,
            }
        )
    return commits


def convert_to_utc(iso_time: str) -> str:
    """Rechnet eine ISO-Zeit von git mit Zeitzone des Autors in eine ISO-Zeit in UTC um"""
    return datetime.fromisoformat(iso_time).astimezone(UTC).isoformat()


# Statistik

@router.get("/api/git/stats")
async def get_statistics() -> dict:
    """Liefert die Statistik zum aktuellen HEAD samt Commits pro Woche"""
    head = await read_current_head()
    return {**await load_statistics(head), "weeks": await load_commit_weeks(head)}


async def load_statistics(head: str) -> dict:
    cached_statistics = head_cache.get(head, "stats")
    if cached_statistics is not None:
        return cached_statistics
    async with statistics_lock:
        cached_statistics = head_cache.get(head, "stats")
        if cached_statistics is not None:
            return cached_statistics
        start_time = time.monotonic()
        history_output = await run_git(
            "log", f"--format=%aI{FIELD_SEPARATOR}%an{FIELD_SEPARATOR}%s", head, timeout=GIT_STATISTICS_TIMEOUT_SECONDS
        )
        statistics = {
            "head": head,
            **summarize_history(history_output.decode("utf-8", "replace")),
            "languages": await summarize_languages(head),
            "hot_files": await load_hot_files(head),
        }
        head_cache.put(head, "stats", statistics)
        logger.info("Repo-Statistik für %s berechnet (%d ms)", head[:7], (time.monotonic() - start_time) * 1000)
        return statistics


def summarize_history(output: str) -> dict:
    """Ermittelt Autoren, erste und letzte Commit-Zeit und Commit-Typen aus git log

    Die Wochen stehen in list_weeks(), weil sie vom heutigen Datum abhängen
    und nicht mit dem HEAD gecacht werden dürfen
    """
    commits_per_author = Counter()
    commits_per_type = Counter()
    commit_times = []
    for line in output.splitlines():
        history_fields = line.split(FIELD_SEPARATOR, 2)
        if len(history_fields) != 3:
            continue
        authored_at, author, subject = history_fields
        moment = datetime.fromisoformat(authored_at).astimezone(UTC)
        commit_times.append(moment)
        commits_per_author[author] += 1
        commits_per_type[detect_commit_type(subject)] += 1
    return {
        "total_commits": len(commit_times),
        "first_commit_at": min(commit_times).isoformat() if commit_times else None,
        "last_commit_at": max(commit_times).isoformat() if commit_times else None,
        "authors": [
            {"name": author_name, "commits": commit_count}
            for author_name, commit_count in commits_per_author.most_common()
        ],
        "types": [
            {"type": commit_type, "commits": commit_count}
            for commit_type, commit_count in commits_per_type.most_common()
        ],
    }


def detect_commit_type(subject: str) -> str:
    """Liest den Typ aus dem Präfix eines Commit-Betreffs wie „feat:“, sonst „other“"""
    prefix_match = COMMIT_TYPE_PATTERN.match(subject.strip().lower())
    return prefix_match.group(1) if prefix_match else "other"


async def summarize_languages(head: str) -> list[dict]:
    """Zählt Dateien und Zeilen je Sprache im HEAD-Baum, ohne Arbeitsbaum"""
    blobs = parse_tree(await run_git("ls-tree", "-r", "-l", "-z", head))
    readable_object_ids = sorted(
        {object_id for blob_path, object_id, size in blobs if size is not None and size <= MAXIMUM_BLOB_BYTES}
    )
    contents = {}
    if readable_object_ids:
        batch_output = await run_git(
            "cat-file",
            "--batch",
            standard_input=("\n".join(readable_object_ids) + "\n").encode(),
            timeout=GIT_STATISTICS_TIMEOUT_SECONDS,
        )
        contents = parse_batch(batch_output)

    files_per_language = Counter()
    lines_per_language = Counter()
    for blob_path, object_id, size in blobs:
        language = detect_language(blob_path)
        files_per_language[language] += 1
        content = contents.get(object_id)
        # Binärdateien und zu große Dateien zählen nur als Datei
        if content is None or b"\0" in content[:BINARY_SNIFF_BYTES]:
            continue
        lines_per_language[language] += count_lines(content)

    summary = [
        {"language": language, "files": file_count, "lines": lines_per_language.get(language, 0)}
        for language, file_count in files_per_language.items()
    ]
    summary.sort(key=lambda language_entry: (-language_entry["lines"], -language_entry["files"], language_entry["language"]))
    return summary


def parse_tree(output: bytes) -> list[tuple[str, str, int | None]]:
    """Zerlegt die Ausgabe von git ls-tree -r -l -z in (Pfad, Objekt, Größe)

    Liefert nur Dateien, keine Submodule
    """
    blobs = []
    for raw_entry in output.split(b"\0"):
        if not raw_entry:
            continue
        metadata, separator, raw_path = raw_entry.partition(b"\t")
        metadata_fields = metadata.split()
        if len(metadata_fields) != 4 or metadata_fields[1] != b"blob":
            continue
        size = int(metadata_fields[3]) if metadata_fields[3].isdigit() else None
        blobs.append((raw_path.decode("utf-8", "replace"), metadata_fields[2].decode(), size))
    return blobs


def parse_batch(output: bytes) -> dict[str, bytes]:
    """Zerlegt die Ausgabe von git cat-file --batch in Objekt → Inhalt"""
    contents = {}
    position = 0
    while position < len(output):
        line_end = output.find(b"\n", position)
        if line_end == -1:
            break
        header = output[position:line_end].split()
        position = line_end + 1
        if len(header) != 3:
            # "<objekt> missing": kein Inhalt, keine Leerzeile dahinter
            continue
        size = int(header[2])
        contents[header[0].decode()] = output[position : position + size]
        # Nach dem Inhalt folgt ein Zeilenumbruch
        position += size + 1
    return contents


def detect_language(path: str) -> str:
    file_name = path.rsplit("/", 1)[-1].lower()
    if file_name in LANGUAGE_BY_FILE_NAME:
        return LANGUAGE_BY_FILE_NAME[file_name]
    extension = os.path.splitext(file_name)[1]
    return LANGUAGE_BY_EXTENSION.get(extension.lstrip("."), OTHER_LANGUAGE)


def count_lines(content: bytes) -> int:
    if not content:
        return 0
    return content.count(b"\n") + (0 if content.endswith(b"\n") else 1)


async def load_hot_files(head: str) -> list[dict]:
    """Ermittelt die in den letzten HOT_FILES_DAYS Tagen am häufigsten geänderten Dateien"""
    log_output = await run_git("log", f"--since={HOT_FILES_DAYS} days ago", "--format=", "--name-only", head)
    change_counts = Counter(line for line in log_output.decode("utf-8", "replace").splitlines() if line.strip())
    return [{"path": path, "changes": change_count} for path, change_count in change_counts.most_common(HOT_FILES_COUNT)]


async def load_commit_weeks(head: str, week_count: int = STATISTICS_WEEK_COUNT) -> list[dict]:
    """Zählt die Commits pro Woche, die laufende Woche zuletzt

    Gecacht wird nur die Zählung je HEAD. Die Liste entsteht bei jedem Aufruf mit dem heutigen
    Datum, damit „diese Woche“ nach einem Wochenwechsel ohne neuen Commit stimmt
    """
    commits_per_week = head_cache.get(head, "week_counts")
    if commits_per_week is None:
        log_output = await run_git("log", "--format=%aI", head, timeout=GIT_STATISTICS_TIMEOUT_SECONDS)
        commits_per_week = count_commits_per_week(log_output.decode("utf-8", "replace"))
        head_cache.put(head, "week_counts", commits_per_week)
    return list_weeks(commits_per_week, datetime.now(WEEK_TIME_ZONE).date(), week_count)


def count_commits_per_week(log_output: str) -> Counter:
    """Zählt die Commits pro Wochenbeginn aus der Ausgabe von `git log --format=%aI`"""
    commits_per_week = Counter()
    for line in log_output.splitlines():
        if line.strip():
            moment = datetime.fromisoformat(line.strip()).astimezone(WEEK_TIME_ZONE)
            commits_per_week[get_week_start(moment.date())] += 1
    return commits_per_week


def get_week_start(day: date) -> date:
    """Gibt den Montag der Woche von [day] zurück, [day] ist ein Datum in WEEK_TIME_ZONE"""
    return day - timedelta(days=day.weekday())


def list_weeks(commits_per_week: Counter, today: date, week_count: int) -> list[dict]:
    """Listet die letzten [week_count] Wochen bis einschließlich der laufenden lückenlos auf"""
    newest_monday = get_week_start(today)
    return [
        {"week_start": monday.isoformat(), "commits": commits_per_week.get(monday, 0)}
        for monday in (newest_monday - timedelta(weeks=weeks_back) for weeks_back in range(week_count - 1, -1, -1))
    ]


# README

@router.get("/api/readme")
async def get_readme() -> dict:
    head = await read_current_head()
    markdown = head_cache.get(head, "readme")
    if markdown is None:
        markdown = (await run_git("show", f"{head}:README.md")).decode("utf-8", "replace")
        head_cache.put(head, "readme", markdown)
    return {"head": head, "markdown": markdown}


# GitHub Actions

@router.get("/api/ci")
async def get_ci() -> dict:
    """Liefert die letzten Workflow-Läufe von GitHub Actions und die Jobs des neuesten"""
    return await load_ci()


async def load_ci() -> dict:
    global ci_cache
    if not settings.github_token:
        return {"configured": False, "runs": [], "latest_jobs": []}
    async with ci_lock:
        if ci_cache is not None and time.monotonic() - ci_cache[0] < GITHUB_CACHE_SECONDS:
            return ci_cache[1]
        repository = settings.github_repository
        async with httpx.AsyncClient(timeout=GITHUB_TIMEOUT_SECONDS) as client:
            runs_response = await get_from_github(
                client, f"/repos/{repository}/actions/workflows/{settings.github_workflow}/runs?per_page={GITHUB_RUN_COUNT}"
            )
            runs = [simplify_run(run) for run in runs_response.get("workflow_runs") or []]
            latest_jobs = []
            if runs:
                jobs_response = await get_from_github(client, f"/repos/{repository}/actions/runs/{runs[0]['id']}/jobs")
                latest_jobs = [simplify_job(job) for job in jobs_response.get("jobs") or []]
        ci_status = {"configured": True, "runs": runs, "latest_jobs": latest_jobs}
        ci_cache = (time.monotonic(), ci_status)
        return ci_status


async def get_from_github(client: httpx.AsyncClient, path: str) -> dict:
    """Ruft [path] per GET bei der GitHub-API ab

    Fehler nennen nur Pfad und Status, nie den Token
    """
    try:
        response = await client.get(f"{GITHUB_API_URL}{path}", headers=build_github_headers())
    except httpx.HTTPError as error:
        raise ApiError(502, "github_failed", f"{path}: {type(error).__name__}") from None
    if response.status_code != 200:
        raise ApiError(502, "github_failed", f"{path} → {response.status_code}")
    try:
        return response.json()
    except ValueError:
        raise ApiError(502, "github_failed", f"{path}: keine JSON-Antwort") from None


def build_github_headers() -> dict[str, str]:
    return {
        "Authorization": f"Bearer {settings.github_token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }


def simplify_run(run: dict) -> dict:
    return {
        "id": run.get("id"),
        "status": run.get("status"),
        "conclusion": run.get("conclusion"),
        "branch": run.get("head_branch"),
        "commit": run.get("head_sha"),
        "title": run.get("display_title"),
        "event": run.get("event"),
        "started_at": run.get("run_started_at"),
        "updated_at": run.get("updated_at"),
        "url": run.get("html_url"),
    }


def simplify_job(job: dict) -> dict:
    return {
        "name": job.get("name"),
        "status": job.get("status"),
        "conclusion": job.get("conclusion"),
        "steps": [
            {"name": step.get("name"), "status": step.get("status"), "conclusion": step.get("conclusion")}
            for step in job.get("steps") or []
        ],
    }
