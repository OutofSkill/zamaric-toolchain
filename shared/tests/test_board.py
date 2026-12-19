# Standardbibliothek
from datetime import datetime
import importlib
from pathlib import Path
import sqlite3
import sys
import tempfile
import types
import unittest
from unittest import mock

# Pakete
from pydantic import ValidationError

DEV_API_FOLDER = Path(__file__).resolve().parents[2] / "dev" / "api"  # Ordner von board.py
OLD_COLORS = ("default", "red", "orange", "yellow", "green", "blue", "purple")  # Alle Farben vor der Umwandlung
CONVERTED_COLORS = ("blue", "red", "orange", "yellow", "green", "blue", "blue")  # Dieselben Karten danach
OLD_TIME = "2026-11-01T10:00:00+00:00"  # Zeitpunkt aller Zeilen der alten Datei
VERSION_BEFORE_CONVERSION = 3  # Schema-Stand vor der Umwandlung der Farben


class BoardTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.data_folder = Path(self.enterContext(tempfile.TemporaryDirectory()))  # Datenordner des Boards
        self.board_module = import_board_module(self.data_folder)  # Frisch geladenes board.py wie nach einem Neustart
        self.enterContext(mock.patch.object(self.board_module, "logger"))

    async def test_all_seven_old_colors_are_converted_without_losing_anything(self):
        self.create_old_board_file()
        rows_before = self.read_rows(self.board_path)
        self.board_module.run_locked(lambda connection: None)
        rows_after = self.read_rows(self.board_path)
        self.assertEqual(rows_after["columns"], rows_before["columns"])
        self.assertEqual([row["color"] for row in rows_after["cards"]], list(CONVERTED_COLORS))
        self.assertEqual([drop_color(row) for row in rows_after["cards"]], [drop_color(row) for row in rows_before["cards"]])
        self.assertEqual(self.read_version(self.board_path), self.board_module.SCHEMA_VERSION)

    async def test_state_before_the_conversion_is_backed_up(self):
        self.create_old_board_file()
        rows_before = self.read_rows(self.board_path)
        self.board_module.run_locked(lambda connection: None)
        [backup_path] = self.backup_folder.glob("before-schema-4-*.sqlite3")
        self.assertEqual(self.read_rows(backup_path), rows_before)
        self.assertEqual(self.read_version(backup_path), VERSION_BEFORE_CONVERSION)

    async def test_backup_survives_the_daily_rotation(self):
        self.create_old_board_file()
        self.board_module.run_locked(lambda connection: None)
        for day in range(1, 21):
            (self.backup_folder / f"board-2026-10-{day:02}.sqlite3").touch()
        self.board_module.back_up_once()
        self.assertEqual(len(list(self.backup_folder.glob("board-*.sqlite3"))), self.board_module.BACKUPS_TO_KEEP)
        self.assertEqual(len(list(self.backup_folder.glob("before-schema-4-*.sqlite3"))), 1)

    async def test_every_conversion_keeps_its_own_backup(self):
        for moment in (datetime(2026, 12, 19, 9, 5, 7), datetime(2026, 12, 19, 18, 0, 0)):
            self.board_path.unlink(missing_ok=True)
            self.create_old_board_file()
            restarted_module = import_board_module(self.data_folder)
            with mock.patch.object(restarted_module, "logger"), mock.patch.object(restarted_module, "get_berlin_now", return_value=moment):
                restarted_module.run_locked(lambda connection: None)
        backup_names = sorted(path.name for path in self.backup_folder.iterdir())
        self.assertEqual(backup_names, ["before-schema-4-2026-12-19-090507.sqlite3", "before-schema-4-2026-12-19-180000.sqlite3"])

    async def test_failing_conversion_is_backed_up_only_once(self):
        self.create_old_board_file()
        rows_before = self.read_rows(self.board_path)
        moments = [datetime(2026, 12, 19, 9, 5, second) for second in range(3)]
        broken_steps = (*self.board_module.SCHEMA_STEPS[:VERSION_BEFORE_CONVERSION], "update missing_table set color = 'blue'")
        with mock.patch.object(self.board_module, "SCHEMA_STEPS", broken_steps), mock.patch.object(self.board_module, "get_berlin_now", side_effect=moments):
            for moment in moments:
                with self.assertRaises(sqlite3.OperationalError):
                    self.board_module.run_locked(lambda connection: None)
        self.assertEqual([path.name for path in self.backup_folder.iterdir()], ["before-schema-4-2026-12-19-090500.sqlite3"])
        self.board_module.run_locked(lambda connection: None)
        [backup_path] = self.backup_folder.iterdir()
        self.assertEqual(self.read_rows(backup_path), rows_before)
        self.assertEqual(self.read_version(self.board_path), self.board_module.SCHEMA_VERSION)

    async def test_deleted_backup_is_written_again_before_the_next_attempt(self):
        self.create_old_board_file()
        rows_before = self.read_rows(self.board_path)
        broken_steps = (*self.board_module.SCHEMA_STEPS[:VERSION_BEFORE_CONVERSION], "update missing_table set color = 'blue'")
        with mock.patch.object(self.board_module, "SCHEMA_STEPS", broken_steps), self.assertRaises(sqlite3.OperationalError):
            self.board_module.run_locked(lambda connection: None)
        [deleted_backup_path] = self.backup_folder.iterdir()
        deleted_backup_path.unlink()
        self.board_module.run_locked(lambda connection: None)
        [backup_path] = self.backup_folder.iterdir()
        self.assertEqual(self.read_rows(backup_path), rows_before)

    async def test_interrupted_backup_leaves_no_leftover_and_is_repeated(self):
        self.create_old_board_file()
        with mock.patch.object(Path, "replace", autospec=True, side_effect=fail_with_journal_left):
            for attempt_number in range(2):
                with self.assertRaises(OSError):
                    self.board_module.run_locked(lambda connection: None)
        self.assertEqual(list(self.backup_folder.iterdir()), [])
        self.assertEqual(self.read_version(self.board_path), VERSION_BEFORE_CONVERSION)
        self.board_module.run_locked(lambda connection: None)
        self.assertEqual(len(list(self.backup_folder.glob("before-schema-4-*.sqlite3"))), 1)

    async def test_leftovers_of_interrupted_backups_are_removed(self):
        self.create_old_board_file()
        self.backup_folder.mkdir()
        for name in ("board-2026-10-01.sqlite3.part", "before-schema-4-2026-10-01-120000.sqlite3.part"):
            (self.backup_folder / name).touch()
        self.board_module.back_up_once()
        self.assertEqual(list(self.backup_folder.glob("*.part")), [])
        self.assertEqual(len(list(self.backup_folder.glob("before-schema-4-*.sqlite3"))), 1)

    async def test_second_start_changes_nothing(self):
        self.create_old_board_file()
        self.board_module.run_locked(lambda connection: None)
        rows_after_first_start = self.read_rows(self.board_path)
        backup_names = sorted(path.name for path in self.backup_folder.iterdir())
        restarted_module = import_board_module(self.data_folder)
        with mock.patch.object(restarted_module, "logger"):
            restarted_module.run_locked(lambda connection: None)
        self.assertEqual(self.read_rows(self.board_path), rows_after_first_start)
        self.assertEqual(sorted(path.name for path in self.backup_folder.iterdir()), backup_names)

    async def test_failed_backup_leaves_the_old_file_unchanged(self):
        self.create_old_board_file()
        rows_before = self.read_rows(self.board_path)
        with mock.patch.object(self.board_module, "write_backup", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.board_module.run_locked(lambda connection: None)
        self.assertEqual(self.read_rows(self.board_path), rows_before)
        self.assertEqual(self.read_version(self.board_path), VERSION_BEFORE_CONVERSION)

    async def test_new_file_needs_no_backup(self):
        self.board_module.run_locked(lambda connection: None)
        self.assertEqual(self.read_version(self.board_path), self.board_module.SCHEMA_VERSION)
        self.assertFalse(self.backup_folder.exists())

    async def test_new_cards_are_blue_and_old_tabs_keep_working(self):
        column = await self.create_column()
        for sent_fields, stored_color in [({}, "blue"), ({"color": "default"}, "blue"), ({"color": "purple"}, "blue"), ({"color": "red"}, "red")]:
            with self.subTest(sent_fields=sent_fields):
                card = await self.create_card(column["id"], **sent_fields)
                self.assertEqual(card["color"], stored_color)

    async def test_old_tab_updates_text_with_an_old_color(self):
        column = await self.create_column()
        card = await self.create_card(column["id"], color="red")
        update_request = self.board_module.CardUpdateRequest(title="Neu", body="Neuer Text", color="purple")
        updated_card = await self.board_module.patch_card(card["id"], update_request, None)
        self.assertEqual((updated_card["title"], updated_card["body"], updated_card["color"]), ("Neu", "Neuer Text", "blue"))

    async def test_priority_change_keeps_text_and_position(self):
        column = await self.create_column()
        cards = [await self.create_card(column["id"], title=title) for title in ("A", "B", "C")]
        await self.board_module.patch_card(cards[1]["id"], self.board_module.CardUpdateRequest(color="red"), None)
        [loaded_column] = (await self.board_module.get_board(None))["columns"]
        self.assertEqual([(card["title"], card["color"]) for card in loaded_column["cards"]], [("A", "blue"), ("B", "red"), ("C", "blue")])
        self.assertEqual(loaded_column["cards"][1]["body"], "Text")

    async def test_empty_update_changes_nothing(self):
        column = await self.create_column()
        card = await self.create_card(column["id"], color="green")
        self.assertEqual(await self.board_module.patch_card(card["id"], self.board_module.CardUpdateRequest(), None), card)

    async def test_unknown_color_is_rejected(self):
        """Prüft, dass eine Farbe, die es nie gab, weiter abgelehnt wird"""
        with self.assertRaises(ValidationError):
            self.board_module.CardCreateRequest(column_id=1, title="A", color="pink")

    @property
    def board_path(self) -> Path:
        """Gibt den Pfad der Board-Datei zurück"""
        return self.data_folder / self.board_module.DATABASE_FILE_NAME

    @property
    def backup_folder(self) -> Path:
        """Gibt den Ordner der Sicherungen zurück"""
        return self.data_folder / self.board_module.BACKUP_FOLDER_NAME

    async def create_column(self) -> dict:
        """Legt eine Spalte über den Endpunkt an"""
        return await self.board_module.post_column(self.board_module.ColumnRequest(title="Player"), None)

    async def create_card(self, column_id: int, title: str = "Karte", **fields) -> dict:
        """Legt eine Karte mit festem Text über den Endpunkt an"""
        return await self.board_module.post_card(self.board_module.CardCreateRequest(column_id=column_id, title=title, body="Text", **fields), None)

    def create_old_board_file(self) -> None:
        connection = sqlite3.connect(self.board_path)
        for schema_step in self.board_module.SCHEMA_STEPS[:VERSION_BEFORE_CONVERSION]:
            connection.executescript(schema_step)
        connection.execute(f"pragma user_version = {VERSION_BEFORE_CONVERSION}")
        for column_id in (1, 2):
            connection.execute("insert into board_column values (?, ?, ?, ?, ?)", (column_id, f"Spalte {column_id}", column_id - 1, OLD_TIME, OLD_TIME))
        for index, color in enumerate(OLD_COLORS):
            connection.execute(
                "insert into board_card values (?, ?, ?, ?, ?, ?, ?, ?)",
                (index + 1, index % 2 + 1, f"Titel {color}", f"Text {color}", color, index // 2, OLD_TIME, OLD_TIME),
            )
        connection.commit()
        connection.close()

    def read_rows(self, database_path: Path) -> dict[str, list[dict]]:
        connection = sqlite3.connect(database_path)
        connection.row_factory = sqlite3.Row
        try:
            return {
                "columns": [dict(row) for row in connection.execute("select * from board_column order by id")],
                "cards": [dict(row) for row in connection.execute("select * from board_card order by id")],
            }
        finally:
            connection.close()

    def read_version(self, database_path: Path) -> int:
        connection = sqlite3.connect(database_path)
        try:
            return connection.execute("pragma user_version").fetchone()[0]
        finally:
            connection.close()


def fail_with_journal_left(partial_path: Path, target_path: Path) -> None:
    """Scheitert wie bei voller Platte und lässt die Journal-Datei von SQLite liegen"""
    partial_path.with_name(f"{partial_path.name}-journal").touch()
    raise OSError("disk full")


def drop_color(row: dict) -> dict:
    """Gibt die Zeile ohne ihre Farbe zurück"""
    return {name: value for name, value in row.items() if name != "color"}


def import_board_module(data_folder: Path) -> types.ModuleType:
    stub_modules = {
        "config": build_module("config", settings=types.SimpleNamespace(board_data_dir=str(data_folder))),
        "sessions": build_module("sessions", Session=object, require_session_and_extend=lambda: None),
        "web": build_module("web", require_own_origin=lambda: None),
    }
    replaced_modules = {name: sys.modules.pop(name, None) for name in ["board", *stub_modules]}
    sys.modules.update(stub_modules)
    try:
        with mock.patch.object(sys, "path", [str(DEV_API_FOLDER), *sys.path]):
            return importlib.import_module("board")
    finally:
        for name, replaced_module in replaced_modules.items():
            sys.modules.pop(name, None)
            if replaced_module is not None:
                sys.modules[name] = replaced_module


def build_module(name: str, **attributes) -> types.ModuleType:
    module = types.ModuleType(name)
    module.__dict__.update(attributes)
    return module
