# Standardbibliothek
import asyncio
import errno
import hashlib
import importlib
from pathlib import Path
import random
import shutil
import sys
import tempfile
import types
import unittest
from unittest import mock

# Pakete
from starlette.datastructures import UploadFile

# Eigene Dateien
from mp3_conversion import ConvertedMp3

UPLOAD_API_FOLDER = Path(__file__).resolve().parents[2] / "upload" / "api"  # Ordner von upload.py
SPOOLED_FILE_BYTES = 1024 * 1024  # Größe, ab der Starlette eine hochgeladene Datei auf die Platte legt
SOURCE_CONTENT = bytes(range(256)) * 8192  # Inhalt der hochgeladenen VBR-MP3, mit 2 MiB auf der Platte
SOURCE_SHA256 = hashlib.sha256(SOURCE_CONTENT).hexdigest()  # Prüfsumme der hochgeladenen VBR-MP3
SOURCE_DURATION_MILLISECONDS = 1000  # Länge der hochgeladenen VBR-MP3 laut Manifest
CONVERTED_DURATION_MILLISECONDS = 1026  # Länge der umgewandelten Datei laut mutagen
IN_MEMORY_OUTPUT_BYTES = 900 * 1024  # Größe einer umgewandelten Datei, die im Speicher bleibt
ON_DISK_OUTPUT_BYTES = 5 * 1024 * 1024  # Größe einer umgewandelten Datei, die auf die Platte wandert


class ConvertUploadedFileTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.upload_module = import_with_stub_modules(  # upload.py mit Ersatz für Supabase, R2 und Sessions
            "upload", UPLOAD_API_FOLDER, build_stub_modules()
        )

    def setUp(self):
        self.failing_copy_number = 0  # Nummer der Kopie, die mittendrin an voller Platte scheitert, 0 für keine
        self.copy_destinations: list = []  # Ziele aller Kopien in Aufrufreihenfolge
        self.converted_content = b""  # Inhalt, den die Umwandlung schreibt
        self.conversion_calls: list[tuple[str, int | None]] = []  # Prüfsumme der Quelle und spätester Buchstabe je Umwandlung
        self.enterContext(mock.patch.object(shutil, "copyfileobj", self.copy_until_disk_is_full))
        self.enterContext(mock.patch.object(self.upload_module, "convert_to_constant_bitrate", self.write_converted_file))
        self.enterContext(mock.patch.object(self.upload_module, "logger"))

    def test_failing_source_copy_rewinds_the_upload(self):
        self.failing_copy_number = 1
        upload_file = self.build_upload_file()
        original_file = upload_file.file
        with self.assertRaises(OSError) as context:
            self.upload_module.convert_uploaded_file(upload_file, SOURCE_DURATION_MILLISECONDS, None)
        self.assertEqual(context.exception.errno, errno.ENOSPC)
        self.assertEqual(self.conversion_calls, [])
        self.assert_upload_unchanged(upload_file, original_file)

    def test_failing_copy_back_keeps_the_upload(self):
        self.failing_copy_number = 2
        for output_bytes in (IN_MEMORY_OUTPUT_BYTES, ON_DISK_OUTPUT_BYTES):
            with self.subTest(output_bytes=output_bytes):
                self.copy_destinations.clear()
                self.converted_content = build_converted_content(output_bytes)
                upload_file = self.build_upload_file()
                original_file = upload_file.file
                with self.assertRaises(OSError) as context:
                    self.upload_module.convert_uploaded_file(upload_file, SOURCE_DURATION_MILLISECONDS, None)
                self.assertEqual(context.exception.errno, errno.ENOSPC)
                self.assertTrue(self.copy_destinations[-1].closed)
                self.assert_upload_unchanged(upload_file, original_file)

    def test_copy_back_replaces_the_upload_and_closes_the_original(self):
        for output_bytes, is_in_memory in ((IN_MEMORY_OUTPUT_BYTES, True), (ON_DISK_OUTPUT_BYTES, False)):
            with self.subTest(output_bytes=output_bytes):
                self.converted_content = build_converted_content(output_bytes)
                upload_file = self.build_upload_file()
                original_file = upload_file.file
                converted = self.upload_module.convert_uploaded_file(upload_file, SOURCE_DURATION_MILLISECONDS, None)
                self.assertIsNot(upload_file.file, original_file)
                self.assertTrue(original_file.closed)
                self.assertEqual(upload_file._in_memory, is_in_memory)
                self.assertEqual(upload_file.file.tell(), 0)
                self.assertEqual(upload_file.size, output_bytes)
                content = upload_file.file.read()
                self.assertEqual(content, self.converted_content)
                self.assertEqual(hashlib.sha256(content).hexdigest(), converted.sha256)

    def test_failing_copy_back_keeps_only_that_file_unconverted(self):
        self.failing_copy_number = 2
        self.converted_content = build_converted_content(IN_MEMORY_OUTPUT_BYTES)
        converted_sha256 = hashlib.sha256(self.converted_content).hexdigest()
        count_in_file = self.build_upload_file()
        original_count_in_file = count_in_file.file
        playback_file = self.build_upload_file()
        manifest = types.SimpleNamespace(
            count_ins=[types.SimpleNamespace(path="count_in.mp3")],
            playbacks=[types.SimpleNamespace(path="playback.mp3", letters=[types.SimpleNamespace(position_ms=500)])],
        )
        files_by_path = {"count_in.mp3": count_in_file, "playback.mp3": playback_file}
        duration_by_path = dict.fromkeys(files_by_path, SOURCE_DURATION_MILLISECONDS)
        sha256_by_path = dict.fromkeys(files_by_path, SOURCE_SHA256)
        source_sha256_by_path = asyncio.run(
            self.upload_module.convert_variable_bitrate_files(manifest, files_by_path, duration_by_path, sha256_by_path)
        )
        self.assertEqual(self.conversion_calls, [(SOURCE_SHA256, None), (SOURCE_SHA256, 500)])
        self.assertEqual(source_sha256_by_path, {"playback.mp3": SOURCE_SHA256})
        self.assertEqual(sha256_by_path, {"count_in.mp3": SOURCE_SHA256, "playback.mp3": converted_sha256})
        self.assertEqual(duration_by_path, {"count_in.mp3": SOURCE_DURATION_MILLISECONDS, "playback.mp3": CONVERTED_DURATION_MILLISECONDS})
        self.assert_upload_unchanged(count_in_file, original_count_in_file)
        self.assertEqual(hashlib.sha256(playback_file.file.read()).hexdigest(), converted_sha256)

    def build_upload_file(self) -> UploadFile:
        spooled_file = tempfile.SpooledTemporaryFile(max_size=SPOOLED_FILE_BYTES)
        self.addCleanup(spooled_file.close)
        spooled_file.write(SOURCE_CONTENT)
        spooled_file.seek(0)
        upload_file = UploadFile(spooled_file, size=len(SOURCE_CONTENT))
        self.addCleanup(lambda: upload_file.file.close())
        return upload_file

    def assert_upload_unchanged(self, upload_file: UploadFile, original_file) -> None:
        self.assertIs(upload_file.file, original_file)
        self.assertFalse(original_file.closed)
        self.assertEqual(original_file.tell(), 0)
        self.assertEqual(upload_file.size, len(SOURCE_CONTENT))
        self.assertEqual(hashlib.sha256(original_file.read()).hexdigest(), SOURCE_SHA256)

    def copy_until_disk_is_full(self, source, destination, length: int = 0) -> None:
        self.copy_destinations.append(destination)
        content = source.read()
        if len(self.copy_destinations) != self.failing_copy_number:
            destination.write(content)
            return
        destination.write(content[: len(content) // 2])
        raise OSError(errno.ENOSPC, "No space left on device")

    def write_converted_file(
        self, source_path: Path, folder: Path, duration_milliseconds: int, latest_rehearsal_mark_milliseconds: int | None
    ) -> ConvertedMp3:
        self.conversion_calls.append((hashlib.sha256(source_path.read_bytes()).hexdigest(), latest_rehearsal_mark_milliseconds))
        converted_path = folder / "converted.mp3"
        converted_path.write_bytes(self.converted_content)
        sha256 = hashlib.sha256(self.converted_content).hexdigest()
        return ConvertedMp3(converted_path, sha256, CONVERTED_DURATION_MILLISECONDS, "lame", 30.0)


class RecordAudioConversionsTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.upload_module = import_with_stub_modules(  # upload.py mit Ersatz für Supabase, R2 und Sessions
            "upload", UPLOAD_API_FOLDER, build_stub_modules()
        )

    def setUp(self):
        self.client = mock.MagicMock()  # Supabase-Client, dessen RPC-Ergebnisse der Test vorgibt
        self.enterContext(mock.patch.object(self.upload_module, "get_fresh_client", mock.AsyncMock(return_value=self.client)))
        self.logger = self.enterContext(mock.patch.object(self.upload_module, "logger"))  # Ersatz-Logger, dessen Warnungen der Test liest
        self.asyncio_sleep = mock.AsyncMock()  # Ersatz für asyncio.sleep, damit die Pause vor dem zweiten Versuch nicht wirklich wartet
        self.enterContext(mock.patch.object(self.upload_module, "asyncio", types.SimpleNamespace(sleep=self.asyncio_sleep)))

    async def test_failed_recording_is_retried_once(self):
        self.client.rpc.return_value.execute = mock.AsyncMock(
            side_effect=[StubPostgrestApiError("57014", "canceling statement due to statement timeout"), types.SimpleNamespace(data=1)]
        )
        await self.record_one_conversion()
        self.assertEqual(self.client.rpc.call_count, 2)
        self.asyncio_sleep.assert_awaited_once_with(self.upload_module.RECORD_RETRY_DELAY_SECONDS)
        conversions = [{"path": "stored.mp3", "source_sha256": SOURCE_SHA256}]
        self.assertEqual(self.client.rpc.call_args.args, ("record_audio_conversions", {"conversions": conversions}))
        self.assertEqual(
            self.read_warnings(),
            ["Umwandlungen nicht eingetragen, Versuch 1 von 2 (57014 canceling statement due to statement timeout: None)"],
        )

    async def test_two_failed_recordings_log_their_causes_without_raising(self):
        self.client.rpc.return_value.execute = mock.AsyncMock(
            side_effect=[StubPostgrestApiError("42501", "permission denied for table audio_conversion"), StubHttpError("timed out")]
        )
        await self.record_one_conversion()
        self.assertEqual(self.client.rpc.call_count, 2)
        self.asyncio_sleep.assert_awaited_once_with(self.upload_module.RECORD_RETRY_DELAY_SECONDS)
        self.assertEqual(
            self.read_warnings(),
            [
                "Umwandlungen nicht eingetragen, Versuch 1 von 2 (42501 permission denied for table audio_conversion: None)",
                "Umwandlungen nicht eingetragen, Versuch 2 von 2 (StubHttpError: timed out)",
            ],
        )

    async def test_successful_first_recording_neither_waits_nor_warns(self):
        self.client.rpc.return_value.execute = mock.AsyncMock(return_value=types.SimpleNamespace(data=1))
        await self.record_one_conversion()
        self.assertEqual(self.client.rpc.call_count, 1)
        self.asyncio_sleep.assert_not_awaited()
        self.assertEqual(self.read_warnings(), [])

    async def test_partial_recording_names_the_attempt(self):
        self.client.rpc.return_value.execute = mock.AsyncMock(
            side_effect=[StubHttpError("read timed out"), types.SimpleNamespace(data=0)]
        )
        await self.record_one_conversion()
        self.assertEqual(
            self.read_warnings(),
            [
                "Umwandlungen nicht eingetragen, Versuch 1 von 2 (StubHttpError: read timed out)",
                "Umwandlungen nur teilweise eingetragen: 0 von 1, Versuch 2",
            ],
        )

    async def record_one_conversion(self) -> None:
        """Trägt eine umgewandelte Datei mit der Prüfsumme ihres Originals ein"""
        await self.upload_module.record_audio_conversions(object(), {"playback.mp3": "stored.mp3"}, {"playback.mp3": SOURCE_SHA256})

    def read_warnings(self) -> list[str]:
        """Gibt die Warnungen des Ersatz-Loggers als fertigen Text zurück"""
        return [call.args[0] % call.args[1:] for call in self.logger.warning.call_args_list]


class StubHttpError(Exception):
    pass


class StubPostgrestApiError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code  # SQLSTATE von PostgREST
        self.message = message  # Fehlermeldung von PostgREST
        self.details = None  # Zusatzangaben von PostgREST, bei diesen Fehlern wie in echt leer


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
        "httpx": build_module("httpx", HTTPError=StubHttpError),
        "sessions": build_module("sessions", Session=object, get_fresh_client=None),
        "storage": build_module("storage", AUDIO_BUCKET="audio", SHEET_MUSIC_BUCKET="sheet_music", upload_file=None),
        "supabase": build_module("supabase", PostgrestAPIError=StubPostgrestApiError),
    }


def build_module(name: str, **attributes) -> types.ModuleType:
    module = types.ModuleType(name)
    module.__dict__.update(attributes)
    return module


def build_converted_content(byte_count: int) -> bytes:
    """Gibt [byte_count] zufällige Bytes zurück, die sich vom Original unterscheiden"""
    return random.Random(byte_count).randbytes(byte_count)
