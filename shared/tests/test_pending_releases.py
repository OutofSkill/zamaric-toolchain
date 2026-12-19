# Standardbibliothek
import importlib
from pathlib import Path
import sys
import types
import unittest
from unittest import mock

# Eigene Dateien
from errors import ApiError

REPOSITORY_FOLDER = Path(__file__).resolve().parents[2]  # Wurzel der Toolchain
PAGE_SIZE = 1000  # Höchstzahl der Zeilen, die Supabase je Abfrage liefert


class StubDatabaseError(Exception):
    pass


class StubQuery:
    def __init__(self, result):
        self.result = result  # Zeilen oder einzelner Wert der Antwort, bei einer Exception wird sie geworfen
        self.order_columns: list[str] = []  # Spalten der Sortierung in Aufrufreihenfolge

    def select(self, columns: str) -> "StubQuery":
        """Nimmt die Spalten entgegen, ohne sie auszuwerten"""
        return self

    def order(self, column: str) -> "StubQuery":
        """Merkt sich eine Spalte der Sortierung"""
        self.order_columns.append(column)
        return self

    def range(self, first_index: int, last_index: int) -> "StubQuery":
        """Schneidet die Zeilen wie PostgREST aus, beide Grenzen eingeschlossen"""
        if not isinstance(self.result, Exception):
            self.result = self.result[first_index : last_index + 1]
        return self

    async def execute(self) -> types.SimpleNamespace:
        if isinstance(self.result, Exception):
            raise self.result
        return types.SimpleNamespace(data=self.result)


class StubClient:
    def __init__(self, results_by_function: dict):
        self.results_by_function = results_by_function  # Ergebnis je RPC-Funktion
        self.rpc_queries: list[StubQuery] = []  # Alle RPC-Abfragen in Aufrufreihenfolge

    def rpc(self, function: str, parameters: dict) -> StubQuery:
        query = StubQuery(self.results_by_function[function])
        self.rpc_queries.append(query)
        return query

    def table(self, table: str) -> StubQuery:
        """Gibt für jede Tabelle eine leere Abfrage zurück"""
        return StubQuery([])


class PendingReleasesTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        with ReplacedModules(build_stub_modules(), ["queries", "reference", "database", "overview"]):
            cls.reference_module = import_from("reference", REPOSITORY_FOLDER / "upload" / "api")  # reference.py des Upload-Tools
            cls.overview_module = import_from("overview", REPOSITORY_FOLDER / "dev" / "api")  # overview.py der Entwicklerseite

    async def test_reference_contains_pending_releases_and_delay_state(self):
        pending_releases = [build_pending_release(1), build_pending_release(2)]
        for is_delay_active in (False, True):
            with self.subTest(is_delay_active=is_delay_active):
                client = StubClient({"pending_releases": pending_releases, "is_release_delay_active": is_delay_active})
                reference = await self.reference_module.load_reference(client)
                self.assertEqual(reference["pending_releases"], pending_releases)
                self.assertIs(reference["is_release_delay_active"], is_delay_active)

    async def test_reference_rejects_a_missing_delay_state(self):
        client = StubClient({"pending_releases": [], "is_release_delay_active": None})
        with self.assertRaises(ApiError) as raised:
            await self.reference_module.load_reference(client)
        self.assertEqual((raised.exception.status, raised.exception.code), (502, "database_failed"))

    async def test_reference_reports_a_refused_function_as_database_error(self):
        client = StubClient({"pending_releases": StubDatabaseError("forbidden"), "is_release_delay_active": False})
        with self.assertRaises(ApiError) as raised:
            await self.reference_module.load_reference(client)
        self.assertEqual(raised.exception.code, "database_failed")

    async def test_overview_returns_the_whole_list(self):
        pending_releases = [build_pending_release(song_id) for song_id in range(PAGE_SIZE + 5)]
        client = StubClient({"pending_releases": pending_releases})
        self.assertEqual(await self.overview_module.summarize_releases(client), {"pending": pending_releases})
        self.assertEqual(len(client.rpc_queries), 2)
        self.assertEqual(client.rpc_queries[0].order_columns, ["release_at", "song_id"])

    async def test_overview_returns_an_empty_list(self):
        """Prüft, dass eine leere Warteliste als leere Liste ankommt"""
        self.assertEqual(await self.overview_module.summarize_releases(StubClient({"pending_releases": []})), {"pending": []})


class ReplacedModules:
    def __init__(self, stub_modules: dict[str, types.ModuleType], removed_names: list[str]):
        self.patched_modules = mock.patch.dict(sys.modules, stub_modules)  # Setzt am Ende auch neu geladene Module zurück
        self.removed_names = removed_names  # Module, die frisch geladen werden sollen

    def __enter__(self) -> None:
        self.patched_modules.start()
        for name in self.removed_names:
            sys.modules.pop(name, None)

    def __exit__(self, *error_details) -> None:
        """Stellt sys.modules wieder her"""
        self.patched_modules.stop()


def import_from(module_name: str, folder: Path) -> types.ModuleType:
    """Importiert ein Modul aus [folder], ohne den Suchpfad dauerhaft zu ändern"""
    with mock.patch.object(sys, "path", [str(folder), *sys.path]):
        return importlib.import_module(module_name)


def build_pending_release(song_id: int) -> dict:
    return {
        "song_id": song_id,
        "song_name": f"Song {song_id}",
        "category_name": "Konzert",
        "release_at": "2026-12-21T03:00:00+00:00",
        "is_new_song": True,
        "count_ins": 1,
        "playbacks": 2,
        "sheet_music": 3,
    }


def build_stub_modules() -> dict[str, types.ModuleType]:
    return {
        "config": build_module("config", settings=types.SimpleNamespace(github_workflow="analyze.yml")),
        "file_cleanup": build_module("file_cleanup", remove_unused_files=None),
        "httpx": build_module("httpx", HTTPError=type("HTTPError", (Exception,), {})),
        "monitor": build_module("monitor"),
        "postgrest": build_module("postgrest"),
        "postgrest.types": build_module("postgrest.types", CountMethod=None),
        "repo": build_module("repo"),
        "sessions": build_module(
            "sessions",
            Session=object,
            get_fresh_client=None,
            require_session_and_extend=lambda: None,
            require_session_without_extending=lambda: None,
        ),
        "sha256_backfill": build_module("sha256_backfill", FILE_TABLES=[], backfill_sha256=None, filter_missing_sha256=None),
        "storage": build_module("storage", list_all_files=None),
        "supabase": build_module("supabase", AsyncClient=object, PostgrestAPIError=StubDatabaseError),
        "web": build_module("web", require_own_origin=lambda: None),
    }


def build_module(name: str, **attributes) -> types.ModuleType:
    module = types.ModuleType(name)
    module.__dict__.update(attributes)
    return module
