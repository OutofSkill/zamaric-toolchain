"""Bereich Board der Entwicklerseite: Spalten mit Karten, ähnlich wie bei Padlet.

Das Board liegt nicht in Supabase, sondern in einer SQLite-Datei auf dem Pi
(BOARD_DATA_DIR, im Docker-Volume board-data). Es gehört zur Entwicklerseite,
nicht zur App, und funktioniert auch, wenn Supabase nicht erreichbar ist.
Einmal am Tag entsteht daneben eine Sicherung in backups/.

Jeder Zugriff öffnet eine eigene Verbindung in einem Thread (asyncio.to_thread)
und läuft hinter einem Lock in einer Transaktion. Es gibt nur einen Worker
(siehe Dockerfile), der Lock reicht also gegen gleichzeitige Verschiebungen.
"""

# Standardbibliothek
import asyncio
import contextlib
from datetime import UTC, datetime
import logging
from pathlib import Path
import sqlite3
import threading
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

# Pakete
from fastapi import APIRouter, Depends, Path as PathParameter, Response
from pydantic import AfterValidator, BaseModel, ConfigDict, Field

# Eigene Dateien
from config import settings
from errors import ApiError
from sessions import Session, require_session_and_extend
from web import require_own_origin

# Logger und API
logger = logging.getLogger("zamaric")  # Logger der Entwicklerseite

router = APIRouter()  # Routen des Boards, eingebunden in main.py

# Session als Parameter jedes Endpunkts, nicht am Router: So prüft FastAPI
# zuerst den Origin (dependencies der Route) und erst dann die Session, wie
# im Rest der API.
SessionRequired = Annotated[Session, Depends(require_session_and_extend)]  # Pflicht-Session, verlängert bei jedem Aufruf

# Eingabeprüfung
# Die Farbe eines Zettels ist seine Priorität, von Rot (höchste) bis Blau. Die alten
# Farben kann noch ein Tab schicken, der seit vor der Umwandlung offen ist.
DEFAULT_CARD_COLOR = "blue"  # Priorität neuer Karten
LEGACY_CARD_COLORS = ("default", "purple")  # Frühere Farben ohne Priorität, werden zu Blau


def convert_legacy_color(color: str) -> str:
    """Macht aus einer früheren Farbe ohne Priorität die Standardpriorität"""
    return DEFAULT_CARD_COLOR if color in LEGACY_CARD_COLORS else color


CardColor = Annotated[  # Typ einer Kartenfarbe, frühere Farben kommen als Blau an
    Literal["red", "orange", "yellow", "green", "blue", "default", "purple"], AfterValidator(convert_legacy_color)
]

# NUL würde SQLite außerdem beim Zählen der Länge abschneiden.
TEXT_PATTERN = r"^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$"  # Text ohne Steuerzeichen außer Tab, Zeilenumbruch und Wagenrücklauf

# Größere IDs lehnt die API mit 422 ab.
MAXIMUM_ID = 2**63 - 1  # Größte ID, die SQLite speichern kann
RowId = Annotated[int, Field(ge=1, le=MAXIMUM_ID)]  # ID einer Zeile im JSON-Body
ColumnIdPath = Annotated[int, PathParameter(ge=1, le=MAXIMUM_ID)]  # Spalten-ID aus dem Pfad
CardIdPath = Annotated[int, PathParameter(ge=1, le=MAXIMUM_ID)]  # Karten-ID aus dem Pfad

# Datei und Schema
DATABASE_FILE_NAME = "board.sqlite3"  # Name der SQLite-Datei im Datenordner
BUSY_TIMEOUT_MILLISECONDS = 5000  # Wartezeit einer Verbindung auf eine gesperrte Datei

# Schema-Stände, gespeichert in "pragma user_version". Eine spätere Änderung
# kommt als neuer Eintrag ans Ende (Version 2, 3, …) und läuft genau einmal.
# autoincrement: Eine gelöschte ID wird nie neu vergeben. Sonst träfe ein Tab
# mit altem Stand nach dem Löschen der höchsten ID eine neue, fremde Karte.
SCHEMA_STEPS = [  # SQL je Schema-Stand
    """
    create table board_column (
        id integer primary key autoincrement,
        title text not null check (length(title) between 1 and 200),
        position integer not null,
        created_at text not null,
        updated_at text not null
    );
    create table board_card (
        id integer primary key autoincrement,
        column_id integer not null references board_column (id) on delete cascade,
        title text not null default '' check (length(title) <= 200),
        body text not null default '' check (length(body) <= 20000),
        color text not null default 'default' check (color in ('default', 'red', 'orange', 'yellow', 'green', 'blue', 'purple')),
        position integer not null,
        created_at text not null,
        updated_at text not null
    );
    create index board_card_column_id_position_index on board_card (column_id, position);
    """,
    """
    create table hidden_finding (
        key text primary key check (length(key) = 64),
        check_name text not null check (length(check_name) between 1 and 64),
        hidden_at text not null
    );
    create table file_check_result (
        check_name text primary key check (length(check_name) between 1 and 64),
        result text not null check (json_valid(result)),
        finished_at text not null
    );
    """,
    """
    create table if not exists latency_sample (
        target text not null check (length(target) between 1 and 32),
        measured_at text not null,
        milliseconds integer check (milliseconds is null or milliseconds >= 0),
        is_reachable integer not null check (is_reachable in (0, 1)),
        primary key (target, measured_at)
    ) without rowid;
    """,
    """
    update board_card set color = 'blue' where color in ('default', 'purple');
    """,
]
SCHEMA_VERSION = len(SCHEMA_STEPS)  # Schema-Stand, den dieser Code kennt
COLOR_CONVERSION_VERSION = 4  # Schema-Stand, der die früheren Farben umwandelt, davor entsteht eine eigene Sicherung

database_lock = threading.Lock()  # Lock für jeden Zugriff auf die Board-Datei
is_schema_ready = False  # Merker, ob ensure_schema schon durchgelaufen ist
color_conversion_backup_path: Path | None = None  # In diesem Prozess geschriebene Sicherung vor der Umwandlung der Farben

# Einstellungen der Sicherung
BACKUP_FOLDER_NAME = "backups"  # Name des Sicherungsordners im Datenordner
BACKUPS_TO_KEEP = 14  # Anzahl der Tagessicherungen, die liegen bleiben
# Stündlich statt alle 24 Stunden, damit Zeitumstellung, Laufzeit der Sicherung
# oder eine beim Booten noch falsche Uhr keinen Tag auslassen.
BACKUP_CHECK_INTERVAL_SECONDS = 60 * 60  # Abstand der Prüfung, ob es für heute schon eine Sicherung gibt

backup_task: asyncio.Task | None = None  # Laufende Sicherungsschleife


# Fehler und Anfragen
class SchemaTooNew(RuntimeError):
    """Die Datei hat einen neueren Schema-Stand, als dieser Code kennt"""


class ColumnRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")  # Strenge Typen, keine unbekannten Felder
    title: str = Field(min_length=1, max_length=200, pattern=TEXT_PATTERN)  # Titel der Spalte


class ColumnMoveRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")  # Strenge Typen, keine unbekannten Felder
    index: int = Field(ge=0)  # Zielposition ab 0, bei zu großem Wert das Ende


class CardCreateRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")  # Strenge Typen, keine unbekannten Felder
    column_id: RowId  # Spalte der neuen Karte
    title: str = Field(default="", max_length=200, pattern=TEXT_PATTERN)  # Titel der Karte
    body: str = Field(default="", max_length=20000, pattern=TEXT_PATTERN)  # Text der Karte
    color: CardColor = DEFAULT_CARD_COLOR  # Farbe der Karte


class CardUpdateRequest(BaseModel):
    """Jedes Feld ist freiwillig: Was fehlt, bleibt, wie es ist"""

    model_config = ConfigDict(strict=True, extra="forbid")  # Strenge Typen, keine unbekannten Felder
    title: str | None = Field(default=None, max_length=200, pattern=TEXT_PATTERN)  # Neuer Titel der Karte, bei None unverändert
    body: str | None = Field(default=None, max_length=20000, pattern=TEXT_PATTERN)  # Neuer Text der Karte, bei None unverändert
    color: CardColor | None = None  # Neue Farbe der Karte, bei None unverändert


class CardMoveRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")  # Strenge Typen, keine unbekannten Felder
    column_id: RowId  # Zielspalte, auch eine andere als bisher
    index: int = Field(ge=0)  # Zielposition ab 0, bei zu großem Wert das Ende


# Gemeinsam

def get_now_iso() -> str:
    """Gibt die aktuelle Zeit in UTC als ISO-8601-Text zurück"""
    return datetime.now(UTC).isoformat()


def build_card_json(card_row: sqlite3.Row) -> dict:
    return {
        "id": card_row["id"],
        "title": card_row["title"],
        "body": card_row["body"],
        "color": card_row["color"],
        "updated_at": card_row["updated_at"],
    }


def build_column_json(column_row: sqlite3.Row) -> dict:
    """Baut das JSON einer Spalte ohne Karten"""
    return {"id": column_row["id"], "title": column_row["title"]}


def require_row(row: sqlite3.Row | None, row_label: str) -> sqlite3.Row:
    if row is None:
        raise ApiError(404, "not_found", f"{row_label} gibt es nicht")
    return row


def renumber_positions(connection: sqlite3.Connection, table_name: str, ordered_ids: list[int]) -> None:
    """Setzt position auf den Index in [ordered_ids], nur wo sie abweicht

    updated_at bleibt unverändert.
    """
    for index, row_id in enumerate(ordered_ids):
        connection.execute(f"update {table_name} set position = ? where id = ? and position <> ?", (index, row_id, index))


# Datei und Verbindungen

async def run_in_transaction(work):
    """Führt [work] in einem eigenen Thread unter dem Lock in einer Transaktion aus und gibt sein Ergebnis zurück"""
    return await asyncio.to_thread(run_locked, work)


def run_locked(work):
    """Führt [work] mit einer neuen Verbindung in einer Transaktion aus

    Bei einem Fehler wird alles zurückgerollt.
    """
    with database_lock:
        ensure_schema()
        connection = connect()
        try:
            connection.execute("begin immediate")
            try:
                work_result = work(connection)
            except BaseException:
                # Manche Fehler (z. B. volle Platte) rollen in SQLite schon selbst
                # zurück. Ein zweites rollback würde den eigentlichen Fehler überdecken.
                if connection.in_transaction:
                    connection.execute("rollback")
                raise
            connection.execute("commit")
            return work_result
        finally:
            connection.close()


def ensure_schema() -> None:
    """Legt Ordner und Datei an und bringt das Schema auf SCHEMA_VERSION, nur unter dem Lock aufrufen

    Jeder fehlende Schritt aus SCHEMA_STEPS läuft in einer eigenen Transaktion und setzt danach user_version.
    Vor der Umwandlung der Farben wird eine vorhandene Datei gesichert, ohne diese Sicherung läuft kein Schritt.
    Ist die Datei neuer als dieser Code (z. B. nach dem Zurückspielen eines älteren Images), wird nichts geschrieben.
    """
    global is_schema_ready
    if is_schema_ready:
        return
    get_data_folder().mkdir(parents=True, exist_ok=True)
    connection = connect()
    try:
        # WAL bleibt in der Datei gespeichert und gilt danach für jede Verbindung
        connection.execute("pragma journal_mode = wal")
        stored_version = connection.execute("pragma user_version").fetchone()[0]
        if stored_version > SCHEMA_VERSION:
            logger.error("Board-Datei hat Schema %d, dieser Code kennt nur %d. Nichts geschrieben.", stored_version, SCHEMA_VERSION)
            raise SchemaTooNew(f"Schema {stored_version} > {SCHEMA_VERSION}")
        if 0 < stored_version < COLOR_CONVERSION_VERSION:
            back_up_before_color_conversion(connection)
        for step_version, schema_step in enumerate(SCHEMA_STEPS[stored_version:], start=stored_version + 1):
            connection.execute("begin immediate")
            try:
                for statement in schema_step.split(";"):
                    if statement.strip():
                        connection.execute(statement)
                connection.execute(f"pragma user_version = {step_version}")
            except BaseException:
                if connection.in_transaction:
                    connection.execute("rollback")
                raise
            connection.execute("commit")
            logger.info("Board-Schema auf Stand %d gebracht", step_version)
    finally:
        connection.close()
    is_schema_ready = True


def back_up_before_color_conversion(source_connection: sqlite3.Connection) -> None:
    global color_conversion_backup_path
    if color_conversion_backup_path is not None and color_conversion_backup_path.exists():
        return
    backup_folder = get_backup_folder()
    backup_folder.mkdir(parents=True, exist_ok=True)
    backup_path = backup_folder / f"before-schema-{COLOR_CONVERSION_VERSION}-{get_berlin_now():%Y-%m-%d-%H%M%S}.sqlite3"
    write_backup(source_connection, backup_path)
    color_conversion_backup_path = backup_path
    logger.info("Board vor der Umwandlung der Farben gesichert: %s", backup_path.name)


def write_backup(source_connection: sqlite3.Connection, backup_path: Path) -> None:
    partial_backup_path = backup_path.with_name(f"{backup_path.name}.part")
    # Ein Rest eines abgebrochenen Versuchs würde backup() blockieren
    partial_backup_path.unlink(missing_ok=True)
    try:
        with contextlib.closing(sqlite3.connect(partial_backup_path)) as destination_connection:
            source_connection.backup(destination_connection)
            # Die Sicherung als einzelne Datei ohne -wal/-shm, auch wenn sie später geöffnet wird
            destination_connection.execute("pragma journal_mode = delete")
        partial_backup_path.replace(backup_path)
    finally:
        partial_backup_path.unlink(missing_ok=True)
        partial_backup_path.with_name(f"{partial_backup_path.name}-journal").unlink(missing_ok=True)


def get_backup_folder() -> Path:
    """Gibt den Sicherungsordner im Datenordner zurück"""
    return get_data_folder() / BACKUP_FOLDER_NAME


def get_berlin_now() -> datetime:
    """Gibt die aktuelle Zeit in Berlin zurück"""
    return datetime.now(ZoneInfo("Europe/Berlin"))


def connect() -> sqlite3.Connection:
    """Öffnet eine neue Verbindung ohne automatische Transaktionen, Zeilen als dict-artige Rows"""
    connection = sqlite3.connect(get_database_path(), isolation_level=None)
    connection.row_factory = sqlite3.Row
    connection.execute(f"pragma busy_timeout = {BUSY_TIMEOUT_MILLISECONDS}")
    connection.execute("pragma foreign_keys = on")
    return connection


def get_database_path() -> Path:
    """Gibt den Pfad der Board-Datei im Datenordner zurück"""
    return get_data_folder() / DATABASE_FILE_NAME


def get_data_folder() -> Path:
    """Gibt den Datenordner des Boards aus BOARD_DATA_DIR zurück"""
    return Path(settings.board_data_dir)


# Board lesen

@router.get("/api/board")
async def get_board(session: SessionRequired) -> dict:
    def select_board(connection: sqlite3.Connection) -> dict:
        column_rows = connection.execute("select id, title from board_column order by position, id").fetchall()
        card_rows = connection.execute(
            "select id, column_id, title, body, color, updated_at from board_card order by column_id, position, id"
        ).fetchall()
        cards_by_column_id: dict[int, list[dict]] = {}
        for card_row in card_rows:
            cards_by_column_id.setdefault(card_row["column_id"], []).append(build_card_json(card_row))
        return {
            "columns": [
                {**build_column_json(column_row), "cards": cards_by_column_id.get(column_row["id"], [])}
                for column_row in column_rows
            ]
        }

    return await run_in_transaction(select_board)


# Spalten

@router.post("/api/board/columns", status_code=201, dependencies=[Depends(require_own_origin)])
async def post_column(column_request: ColumnRequest, session: SessionRequired) -> dict:
    def insert_column(connection: sqlite3.Connection) -> dict:
        now_iso = get_now_iso()
        cursor = connection.execute(
            "insert into board_column (title, position, created_at, updated_at) "
            "values (?, (select coalesce(max(position) + 1, 0) from board_column), ?, ?)",
            (column_request.title, now_iso, now_iso),
        )
        column_row = connection.execute("select id, title from board_column where id = ?", (cursor.lastrowid,)).fetchone()
        return {**build_column_json(column_row), "cards": []}

    return await run_in_transaction(insert_column)


@router.patch("/api/board/columns/{column_id}", dependencies=[Depends(require_own_origin)])
async def patch_column(column_id: ColumnIdPath, column_request: ColumnRequest, session: SessionRequired) -> dict:
    def update_column_title(connection: sqlite3.Connection) -> dict:
        # updated_at nur, wenn sich der Titel wirklich ändert
        connection.execute(
            "update board_column set title = ?, updated_at = case when title is not ? then ? else updated_at end "
            "where id = ?",
            (column_request.title, column_request.title, get_now_iso(), column_id),
        )
        column_row = connection.execute("select id, title from board_column where id = ?", (column_id,)).fetchone()
        return build_column_json(require_row(column_row, f"Spalte {column_id}"))

    return await run_in_transaction(update_column_title)


# Die Karten der Spalte fallen per "on delete cascade" mit weg.
@router.delete("/api/board/columns/{column_id}", status_code=204, dependencies=[Depends(require_own_origin)])
async def delete_column(column_id: ColumnIdPath, session: SessionRequired) -> Response:
    def delete_column_row(connection: sqlite3.Connection) -> None:
        if connection.execute("delete from board_column where id = ?", (column_id,)).rowcount == 0:
            raise ApiError(404, "not_found", f"Spalte {column_id} gibt es nicht")
        remaining_column_ids = [row["id"] for row in connection.execute("select id from board_column order by position, id")]
        renumber_positions(connection, "board_column", remaining_column_ids)

    await run_in_transaction(delete_column_row)
    return Response(status_code=204)


# Verschiebt eine Spalte an index (ab 0, zu groß heißt ans Ende) und nummeriert
# alle Spalten lückenlos neu.
@router.post("/api/board/columns/{column_id}/move", status_code=204, dependencies=[Depends(require_own_origin)])
async def move_column(column_id: ColumnIdPath, move_request: ColumnMoveRequest, session: SessionRequired) -> Response:
    def reorder_columns(connection: sqlite3.Connection) -> None:
        require_row(connection.execute("select id from board_column where id = ?", (column_id,)).fetchone(), f"Spalte {column_id}")
        ordered_column_ids = [
            row["id"]
            for row in connection.execute("select id from board_column where id <> ? order by position, id", (column_id,))
        ]
        ordered_column_ids.insert(min(move_request.index, len(ordered_column_ids)), column_id)
        renumber_positions(connection, "board_column", ordered_column_ids)

    await run_in_transaction(reorder_columns)
    return Response(status_code=204)


# Karten

@router.post("/api/board/cards", status_code=201, dependencies=[Depends(require_own_origin)])
async def post_card(card_request: CardCreateRequest, session: SessionRequired) -> dict:
    def insert_card(connection: sqlite3.Connection) -> dict:
        require_row(
            connection.execute("select id from board_column where id = ?", (card_request.column_id,)).fetchone(),
            f"Spalte {card_request.column_id}",
        )
        now_iso = get_now_iso()
        cursor = connection.execute(
            "insert into board_card (column_id, title, body, color, position, created_at, updated_at) "
            "values (?, ?, ?, ?, (select coalesce(max(position) + 1, 0) from board_card where column_id = ?), ?, ?)",
            (
                card_request.column_id,
                card_request.title,
                card_request.body,
                card_request.color,
                card_request.column_id,
                now_iso,
                now_iso,
            ),
        )
        card_row = connection.execute(
            "select id, title, body, color, updated_at from board_card where id = ?", (cursor.lastrowid,)
        ).fetchone()
        return build_card_json(card_row)

    return await run_in_transaction(insert_card)


@router.patch("/api/board/cards/{card_id}", dependencies=[Depends(require_own_origin)])
async def patch_card(card_id: CardIdPath, card_request: CardUpdateRequest, session: SessionRequired) -> dict:
    def update_card(connection: sqlite3.Connection) -> dict:
        # In SQLite sehen alle Ausdrücke in SET die alten Werte der Zeile.
        # updated_at ändert sich deshalb nur, wenn Titel, Text oder Farbe neu sind.
        connection.execute(
            "update board_card set "
            "updated_at = case when title is not coalesce(?, title) or body is not coalesce(?, body) "
            "or color is not coalesce(?, color) then ? else updated_at end, "
            "title = coalesce(?, title), body = coalesce(?, body), color = coalesce(?, color) "
            "where id = ?",
            (
                card_request.title,
                card_request.body,
                card_request.color,
                get_now_iso(),
                card_request.title,
                card_request.body,
                card_request.color,
                card_id,
            ),
        )
        card_row = connection.execute(
            "select id, title, body, color, updated_at from board_card where id = ?", (card_id,)
        ).fetchone()
        return build_card_json(require_row(card_row, f"Karte {card_id}"))

    return await run_in_transaction(update_card)


@router.delete("/api/board/cards/{card_id}", status_code=204, dependencies=[Depends(require_own_origin)])
async def delete_card(card_id: CardIdPath, session: SessionRequired) -> Response:
    def delete_card_row(connection: sqlite3.Connection) -> None:
        card_row = require_row(
            connection.execute("select column_id from board_card where id = ?", (card_id,)).fetchone(), f"Karte {card_id}"
        )
        connection.execute("delete from board_card where id = ?", (card_id,))
        remaining_card_ids = [
            remaining_card_row["id"]
            for remaining_card_row in connection.execute(
                "select id from board_card where column_id = ? order by position, id", (card_row["column_id"],)
            )
        ]
        renumber_positions(connection, "board_card", remaining_card_ids)

    await run_in_transaction(delete_card_row)
    return Response(status_code=204)


# Verschiebt eine Karte an index (ab 0, zu groß heißt ans Ende) in column_id,
# auch in eine andere Spalte. Ziel- und alte Spalte werden lückenlos neu nummeriert.
@router.post("/api/board/cards/{card_id}/move", status_code=204, dependencies=[Depends(require_own_origin)])
async def move_card(card_id: CardIdPath, move_request: CardMoveRequest, session: SessionRequired) -> Response:
    def relocate_card(connection: sqlite3.Connection) -> None:
        card_row = require_row(
            connection.execute("select column_id from board_card where id = ?", (card_id,)).fetchone(), f"Karte {card_id}"
        )
        require_row(
            connection.execute("select id from board_column where id = ?", (move_request.column_id,)).fetchone(),
            f"Spalte {move_request.column_id}",
        )
        source_column_id = card_row["column_id"]
        connection.execute("update board_card set column_id = ? where id = ?", (move_request.column_id, card_id))
        target_card_ids = [
            target_card_row["id"]
            for target_card_row in connection.execute(
                "select id from board_card where column_id = ? and id <> ? order by position, id",
                (move_request.column_id, card_id),
            )
        ]
        target_card_ids.insert(min(move_request.index, len(target_card_ids)), card_id)
        renumber_positions(connection, "board_card", target_card_ids)
        if source_column_id != move_request.column_id:
            source_card_ids = [
                source_card_row["id"]
                for source_card_row in connection.execute(
                    "select id from board_card where column_id = ? order by position, id", (source_column_id,)
                )
            ]
            renumber_positions(connection, "board_card", source_card_ids)

    await run_in_transaction(relocate_card)
    return Response(status_code=204)


# Sicherung

def start_backups() -> None:
    global backup_task
    if backup_task is not None and not backup_task.done():
        return
    backup_task = asyncio.create_task(run_backups(), name="board-backup")


async def run_backups() -> None:
    """Prüft beim Start und danach stündlich, ob es für heute eine Sicherung gibt

    Fehler landen nur im Log.
    """
    while True:
        try:
            created_backup_path = await asyncio.to_thread(back_up_once)
            if created_backup_path is not None:
                logger.info("Board gesichert: %s", created_backup_path.name)
        except Exception as error:
            logger.error("Board nicht gesichert (%s)", type(error).__name__, exc_info=error)
        await asyncio.sleep(BACKUP_CHECK_INTERVAL_SECONDS)


def back_up_once() -> Path | None:
    """Sichert die Datei nach backups/board-JJJJ-MM-TT.sqlite3 (Datum in Berlin), falls es für heute noch keine gibt

    Über die Backup-API von SQLite, also auch bei laufenden Zugriffen in sich stimmig.
    Danach bleiben nur die neuesten BACKUPS_TO_KEEP Sicherungen liegen.
    """
    backup_folder = get_backup_folder()
    todays_backup_path = backup_folder / f"board-{get_berlin_now():%Y-%m-%d}.sqlite3"
    created_backup_path = None
    with database_lock:
        ensure_schema()
        backup_folder.mkdir(parents=True, exist_ok=True)
        if not todays_backup_path.exists():
            source_connection = connect()
            try:
                write_backup(source_connection, todays_backup_path)
            finally:
                source_connection.close()
            created_backup_path = todays_backup_path
        # .part-Reste früherer Tage, z. B. nach einem Absturz zwischen Sichern und Umbenennen
        for leftover_pattern in ("board-*.sqlite3.part", "before-schema-*.sqlite3.part"):
            for leftover_path in backup_folder.glob(leftover_pattern):
                if leftover_path.name != f"{todays_backup_path.name}.part":
                    leftover_path.unlink(missing_ok=True)
    # Die Namen enthalten das Datum, alphabetisch ist also auch zeitlich sortiert
    for old_backup_path in sorted(backup_folder.glob("board-*.sqlite3"))[:-BACKUPS_TO_KEEP]:
        old_backup_path.unlink(missing_ok=True)
    return created_backup_path


async def stop_backups() -> None:
    global backup_task
    if backup_task is None:
        return
    backup_task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await backup_task
    backup_task = None
