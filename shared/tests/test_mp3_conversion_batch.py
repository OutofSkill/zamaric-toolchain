# Standardbibliothek
import asyncio
import hashlib
import importlib
from pathlib import Path
import sys
import types
import unittest
from unittest import mock

# Eigene Dateien
from errors import ApiError
from mp3_conversion import ConvertedMp3, Mp3ConversionFailed

DEV_API_FOLDER = Path(__file__).resolve().parents[2] / "dev" / "api"  # Ordner von mp3_conversion_batch.py
SESSION_ID = "test-session"  # ID der offenen Session des Durchgangs
SOURCE_CONTENT = b"source"  # Inhalt jedes heruntergeladenen Originals
OTHER_CONTENT = b"other"  # Inhalt eines Downloads, der nicht zur gespeicherten Prüfsumme passt
CONVERTED_CONTENT = b"converted"  # Inhalt jeder umgewandelten Datei
FAILURE_COUNT_BEFORE_ABORT = 5  # Storage-Fehler in Folge, mit denen der Durchgang abbricht
UPLOAD_FAILURE = ("downloaded", "converted", "server_error")  # Zeile, deren Upload an einem Serverfehler scheitert
UPLOAD_SUCCESS = ("downloaded", "converted", "uploaded")  # Zeile, die umgewandelt und hochgeladen wird
DOWNLOAD_FAILURE = ("server_error", None, None)  # Zeile, deren Download an einem Serverfehler scheitert
MISSING_FILE = ("missing", None, None)  # Zeile, deren Original in R2 fehlt (404)
SHA256_MISMATCH = ("mismatched", None, None)  # Zeile, deren Download nicht zur gespeicherten Prüfsumme passt
CONSTANT_BITRATE = ("downloaded", "constant_bitrate", None)  # Zeile mit CBR-Original, die übersprungen wird
CONVERSION_FAILURE = ("downloaded", "failed", None)  # Zeile, deren Umwandlung scheitert


class StorageFailureCountTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.batch_module = import_with_stub_modules(  # mp3_conversion_batch.py mit Ersatz für Supabase, R2 und Sessions
            "mp3_conversion_batch", DEV_API_FOLDER, build_stub_modules()
        )

    def setUp(self):
        self.download_outcomes: list[str] = []  # Geplante Ergebnisse der Downloads in Aufrufreihenfolge
        self.conversion_outcomes: list[str] = []  # Geplante Ergebnisse der Umwandlungen in Aufrufreihenfolge
        self.upload_outcomes: list[str] = []  # Geplante Ergebnisse der Uploads in Aufrufreihenfolge
        self.progress = self.batch_module.mp3_conversion_progress  # Fortschritt des Durchgangs, nach jedem Test zurückgesetzt
        self.enterContext(mock.patch.dict(self.progress))
        self.assertTrue(self.batch_module.claim_mp3_conversion())
        client = mock.MagicMock()
        client.rpc.return_value.execute = mock.AsyncMock()
        self.enterContext(mock.patch.object(self.batch_module, "get_fresh_client", mock.AsyncMock(return_value=client)))
        self.enterContext(mock.patch.object(self.batch_module, "stream_file", self.stream_scripted_file))
        self.enterContext(mock.patch.object(self.batch_module, "upload_file", self.upload_scripted_file))
        self.enterContext(mock.patch.object(self.batch_module, "convert_to_constant_bitrate", self.convert_scripted_file))
        self.enterContext(mock.patch.object(self.batch_module, "logger"))

    async def test_upload_outage_aborts_after_five_failures(self):
        batch = await self.convert_rows([UPLOAD_FAILURE] * FAILURE_COUNT_BEFORE_ABORT + [UPLOAD_SUCCESS] * 3)
        self.assertEqual(self.progress["aborted"], "storage_failed")
        self.assertEqual(self.progress["done"], FAILURE_COUNT_BEFORE_ABORT)
        self.assertEqual(self.progress["converted"], 0)
        self.assertEqual(batch.consecutive_upload_failures, FAILURE_COUNT_BEFORE_ABORT)

    async def test_four_upload_failures_in_a_row_do_not_abort(self):
        failures_below_limit = [UPLOAD_FAILURE] * (FAILURE_COUNT_BEFORE_ABORT - 1)
        batch = await self.convert_rows([*failures_below_limit, UPLOAD_SUCCESS, *failures_below_limit, UPLOAD_SUCCESS])
        self.assertIsNone(self.progress["aborted"])
        self.assertEqual(self.progress["done"], 2 * FAILURE_COUNT_BEFORE_ABORT)
        self.assertEqual(self.progress["converted"], 2)
        self.assertEqual(batch.consecutive_upload_failures, 0)

    async def test_download_outage_aborts_after_five_failures(self):
        batch = await self.convert_rows([DOWNLOAD_FAILURE] * FAILURE_COUNT_BEFORE_ABORT + [UPLOAD_SUCCESS])
        self.assertEqual(self.progress["aborted"], "storage_failed")
        self.assertEqual(self.progress["done"], FAILURE_COUNT_BEFORE_ABORT)
        self.assertEqual(batch.consecutive_download_failures, FAILURE_COUNT_BEFORE_ABORT)

    async def test_upload_failures_add_up_across_download_failures(self):
        batch = await self.convert_rows([DOWNLOAD_FAILURE, UPLOAD_FAILURE] * FAILURE_COUNT_BEFORE_ABORT + [UPLOAD_SUCCESS])
        self.assertEqual(self.progress["aborted"], "storage_failed")
        self.assertEqual(self.progress["done"], 2 * FAILURE_COUNT_BEFORE_ABORT)
        self.assertEqual(batch.consecutive_download_failures, 0)
        self.assertEqual(batch.consecutive_upload_failures, FAILURE_COUNT_BEFORE_ABORT)

    async def test_download_and_upload_failures_are_counted_apart(self):
        failures_below_limit = [DOWNLOAD_FAILURE] * (FAILURE_COUNT_BEFORE_ABORT - 1)
        batch = await self.convert_rows([*failures_below_limit, UPLOAD_FAILURE, *failures_below_limit, UPLOAD_SUCCESS])
        self.assertIsNone(self.progress["aborted"])
        self.assertEqual(self.progress["done"], 2 * FAILURE_COUNT_BEFORE_ABORT)
        self.assertEqual(self.progress["converted"], 1)
        self.assertEqual(batch.consecutive_download_failures, 0)
        self.assertEqual(batch.consecutive_upload_failures, 0)

    async def test_skipped_and_failed_rows_keep_counting_upload_failures(self):
        failures_below_limit = [UPLOAD_FAILURE] * (FAILURE_COUNT_BEFORE_ABORT - 1)
        steps = [*failures_below_limit, CONSTANT_BITRATE, SHA256_MISMATCH, CONVERSION_FAILURE, UPLOAD_FAILURE, UPLOAD_SUCCESS]
        batch = await self.convert_rows(steps)
        self.assertEqual(self.progress["aborted"], "storage_failed")
        self.assertEqual(self.progress["done"], FAILURE_COUNT_BEFORE_ABORT + 3)
        self.assertEqual(self.progress["skipped"], 1)
        self.assertEqual(
            [failure["reason"] for failure in self.progress["failures"]],
            ["storage_failed"] * (FAILURE_COUNT_BEFORE_ABORT - 1) + ["sha256_mismatch", "too_short", "storage_failed"],
        )
        self.assertEqual(batch.consecutive_upload_failures, FAILURE_COUNT_BEFORE_ABORT)

    async def test_missing_files_count_as_neither_download_nor_upload_failure(self):
        batch = await self.convert_rows([MISSING_FILE] * (2 * FAILURE_COUNT_BEFORE_ABORT) + [UPLOAD_SUCCESS])
        self.assertIsNone(self.progress["aborted"])
        self.assertEqual(self.progress["done"], 2 * FAILURE_COUNT_BEFORE_ABORT + 1)
        self.assertEqual(self.progress["converted"], 1)
        self.assertEqual({failure["reason"] for failure in self.progress["failures"]}, {"file_missing"})
        self.assertEqual(batch.consecutive_download_failures, 0)

    async def test_missing_file_keeps_counting_download_failures(self):
        failures_below_limit = [DOWNLOAD_FAILURE] * (FAILURE_COUNT_BEFORE_ABORT - 1)
        batch = await self.convert_rows([*failures_below_limit, MISSING_FILE, DOWNLOAD_FAILURE, UPLOAD_SUCCESS])
        self.assertEqual(self.progress["aborted"], "storage_failed")
        self.assertEqual(self.progress["done"], FAILURE_COUNT_BEFORE_ABORT + 1)
        self.assertEqual(batch.consecutive_download_failures, FAILURE_COUNT_BEFORE_ABORT)

    async def convert_rows(self, steps: list[tuple[str, str | None, str | None]]):
        for download_outcome, conversion_outcome, upload_outcome in steps:
            self.download_outcomes.append(download_outcome)
            if download_outcome == "downloaded":
                self.conversion_outcomes.append(conversion_outcome)
            if conversion_outcome == "converted":
                self.upload_outcomes.append(upload_outcome)
        batch = self.batch_module.ConversionBatch(
            session=types.SimpleNamespace(session_id=SESSION_ID),
            song_names_by_id={},
            latest_rehearsal_mark_milliseconds_by_playback_id={},
            stored_bytes=0,
        )
        queue = asyncio.Queue()
        for row_id in range(len(steps)):
            queue.put_nowait(("playback", build_row(row_id)))
        await self.batch_module.convert_queued_files(batch, queue)
        return batch

    async def stream_scripted_file(self, client, bucket: str, name: str):
        outcome = self.download_outcomes.pop(0)
        if outcome == "server_error":
            raise build_server_error()
        if outcome == "missing":
            raise StubStoredFileMissing(f"{bucket}/{name}")
        yield SOURCE_CONTENT if outcome == "downloaded" else OTHER_CONTENT

    async def upload_scripted_file(self, client, bucket: str, name: str, content: bytes, sha256: str) -> None:
        """Wirft wie der Storage-Worker einen Serverfehler, wenn der nächste Upload scheitern soll"""
        if self.upload_outcomes.pop(0) == "server_error":
            raise build_server_error()

    def convert_scripted_file(
        self,
        source_path: Path,
        folder: Path,
        duration_milliseconds: int,
        latest_rehearsal_mark_milliseconds: int | None,
        cancel_event,
    ) -> ConvertedMp3 | None:
        outcome = self.conversion_outcomes.pop(0)
        if outcome == "constant_bitrate":
            return None
        if outcome == "failed":
            raise Mp3ConversionFailed("too_short")
        converted_path = folder / "converted.mp3"
        converted_path.write_bytes(CONVERTED_CONTENT)
        return ConvertedMp3(converted_path, hashlib.sha256(CONVERTED_CONTENT).hexdigest(), duration_milliseconds, "lame", 30.0)


class StubStoredFileMissing(ApiError):
    def __init__(self, description: str) -> None:
        super().__init__(502, "storage_failed", f"{description}: Status 404")


def import_with_stub_modules(module_name: str, folder: Path, stub_modules: dict[str, types.ModuleType]) -> types.ModuleType:
    replaced_modules = {name: sys.modules.pop(name, None) for name in [module_name, *stub_modules]}
    sys.modules.update(stub_modules)
    try:
        with mock.patch.object(sys, "path", [str(folder), *sys.path]):
            return importlib.import_module(module_name)
    finally:
        for name, replaced_module in replaced_modules.items():
            sys.modules.pop(name, None)
            if replaced_module is not None:
                sys.modules[name] = replaced_module


def build_stub_modules() -> dict[str, types.ModuleType]:
    return {
        "database": build_module("database", get_now_iso=None, translate_database_error=None),
        "httpx": build_module("httpx", HTTPError=type("HTTPError", (Exception,), {})),
        "queries": build_module("queries", select_all=None),
        "sessions": build_module(
            "sessions",
            Session=object,
            open_sessions={SESSION_ID: None},
            extend_session=lambda session: None,
            get_fresh_client=None,
            require_session_and_extend=lambda: None,
            require_session_without_extending=lambda: None,
        ),
        "storage": build_module(
            "storage",
            AUDIO_BUCKET="audio",
            StoredFileMissing=StubStoredFileMissing,
            list_all_files=None,
            list_files=None,
            stream_file=None,
            upload_file=None,
        ),
        "supabase": build_module("supabase", AsyncClient=object, PostgrestAPIError=type("PostgrestAPIError", (Exception,), {})),
        "web": build_module("web", require_own_origin=lambda: None),
    }


def build_module(name: str, **attributes) -> types.ModuleType:
    module = types.ModuleType(name)
    module.__dict__.update(attributes)
    return module


def build_row(row_id: int) -> dict:
    """Gibt eine Playback-Zeile zurück, deren Prüfsumme zum Original passt"""
    return {"id": row_id, "song_id": 1, "path": f"{row_id}.mp3", "sha256": hashlib.sha256(SOURCE_CONTENT).hexdigest(), "duration_ms": 1000}


def build_server_error() -> ApiError:
    """Gibt den Fehler zurück, den storage.py bei Status 503 des Storage-Workers wirft"""
    return ApiError(502, "storage_failed", "Status 503")
