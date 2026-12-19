# Standardbibliothek
import asyncio
import errno
import hashlib
import importlib
import io
import json
from pathlib import Path
import random
import shutil
import sys
import tempfile
import types
import unittest
from unittest import mock

# Pakete
from starlette.datastructures import FormData, UploadFile

# Eigene Dateien
from errors import ApiError
from mp3_conversion import ConvertedMp3, Mp3ConversionFailed

UPLOAD_API_FOLDER = Path(__file__).resolve().parents[2] / "upload" / "api"  # Ordner von upload.py
COUNT_IN_PATH = "Playbacks/Alba - Einzähler.mp3"  # Pfad des Einzählers im Ordner des Partners
PLAYBACK_PATH = "Playbacks/Alba - Normal.mp3"  # Pfad des Playbacks im Ordner des Partners
SHEET_MUSIC_PATH = "Noten/Alba - Trompete.pdf"  # Pfad der Noten im Ordner des Partners
COUNT_IN_CONTENT = b"count-in"  # Inhalt des Einzählers im Ablauf-Test
PLAYBACK_CONTENT = b"playback"  # Inhalt des Playbacks im Ablauf-Test
CONVERTED_CONTENT = b"converted"  # Inhalt der umgewandelten Datei im Ablauf-Test
PDF_CONTENT = b"%PDF-1.4\n%%EOF\n"  # Kleinste PDF, die die Inhaltsprüfung besteht
SPOOLED_FILE_BYTES = 1024 * 1024  # Größe, ab der Starlette eine hochgeladene Datei auf die Platte legt
SOURCE_CONTENT = bytes(range(256)) * 8192  # Inhalt der hochgeladenen VBR-MP3, mit 2 MiB auf der Platte
SOURCE_SHA256 = hashlib.sha256(SOURCE_CONTENT).hexdigest()  # Prüfsumme der hochgeladenen VBR-MP3
SOURCE_DURATION_MILLISECONDS = 1000  # Länge der hochgeladenen VBR-MP3 laut Manifest
CONVERTED_DURATION_MILLISECONDS = 1026  # Länge der umgewandelten Datei laut mutagen
IN_MEMORY_OUTPUT_BYTES = 900 * 1024  # Größe einer umgewandelten Datei, die im Speicher bleibt
ON_DISK_OUTPUT_BYTES = 5 * 1024 * 1024  # Größe einer umgewandelten Datei, die auf die Platte wandert
MAXIMUM_AUDIO_FILE_BYTES = 30 * 1024 * 1024  # Höchstgröße einer MP3, dieselbe wie im Storage-Worker
MAXIMUM_SHEET_MUSIC_FILE_BYTES = 50 * 1024 * 1024  # Höchstgröße einer Noten-PDF
RELEASE_AT = "2026-12-24T03:00:00+00:00"  # Freigabe des neuen Songs laut Supabase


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

    def test_failing_copy_back_keeps_the_file_converts_the_rest_and_refuses_the_request(self):
        self.failing_copy_number = 2
        self.converted_content = build_converted_content(IN_MEMORY_OUTPUT_BYTES)
        count_in_file = self.build_upload_file()
        original_count_in_file = count_in_file.file
        manifest = types.SimpleNamespace(
            count_ins=[types.SimpleNamespace(path=COUNT_IN_PATH)],
            playbacks=[types.SimpleNamespace(path=PLAYBACK_PATH, letters=[types.SimpleNamespace(position_ms=500)])],
        )
        files_by_path = {COUNT_IN_PATH: count_in_file, PLAYBACK_PATH: self.build_upload_file()}
        duration_by_path = dict.fromkeys(files_by_path, SOURCE_DURATION_MILLISECONDS)
        sha256_by_path = dict.fromkeys(files_by_path, SOURCE_SHA256)
        with self.assertRaises(ApiError) as context:
            asyncio.run(self.upload_module.convert_variable_bitrate_files(manifest, files_by_path, duration_by_path, sha256_by_path))
        self.assertEqual((context.exception.status, context.exception.code), (503, "conversion_failed"))
        self.assertEqual(
            context.exception.response_fields, {"files": [{"path": COUNT_IN_PATH, "reason": "unexpected", "is_technical": True}]}
        )
        self.assertEqual(self.conversion_calls, [(SOURCE_SHA256, None), (SOURCE_SHA256, 500)])
        self.assertEqual((sha256_by_path[COUNT_IN_PATH], duration_by_path[COUNT_IN_PATH]), (SOURCE_SHA256, SOURCE_DURATION_MILLISECONDS))
        self.assert_upload_unchanged(count_in_file, original_count_in_file)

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


class ReadFormSizeLimitTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.upload_module = import_with_stub_modules(  # upload.py mit Ersatz für Supabase, R2 und Sessions
            "upload", UPLOAD_API_FOLDER, build_stub_modules()
        )

    def test_mp3_over_the_audio_limit_is_refused(self):
        for path in (COUNT_IN_PATH, PLAYBACK_PATH):
            with self.subTest(path=path):
                size_by_path = {COUNT_IN_PATH: MAXIMUM_AUDIO_FILE_BYTES, PLAYBACK_PATH: MAXIMUM_AUDIO_FILE_BYTES, SHEET_MUSIC_PATH: 1, path: MAXIMUM_AUDIO_FILE_BYTES + 1}
                self.assert_too_large(size_by_path, f"{path!r} ist größer als 30 MB")

    def test_sheet_music_over_its_own_limit_is_refused(self):
        """Prüft, dass Noten erst über 50 MB mit too_large abgelehnt werden"""
        size_by_path = {COUNT_IN_PATH: 1, PLAYBACK_PATH: 1, SHEET_MUSIC_PATH: MAXIMUM_SHEET_MUSIC_FILE_BYTES + 1}
        self.assert_too_large(size_by_path, f"{SHEET_MUSIC_PATH!r} ist größer als 50 MB")

    def test_files_at_their_limits_pass(self):
        """Prüft, dass MP3 bis 30 MB und Noten bis 50 MB durchgehen"""
        self.read_form_with_sizes({COUNT_IN_PATH: MAXIMUM_AUDIO_FILE_BYTES, PLAYBACK_PATH: MAXIMUM_AUDIO_FILE_BYTES, SHEET_MUSIC_PATH: MAXIMUM_SHEET_MUSIC_FILE_BYTES})

    def assert_too_large(self, size_by_path: dict[str, int], detail: str) -> None:
        with self.assertRaises(ApiError) as context:
            self.read_form_with_sizes(size_by_path)
        self.assertEqual((context.exception.status, context.exception.code, context.exception.detail), (413, "too_large", detail))

    def read_form_with_sizes(self, size_by_path: dict[str, int]) -> None:
        form = FormData(
            [
                ("manifest", json.dumps(build_manifest(is_update=False))),
                ("paths", json.dumps(list(size_by_path))),
                *(("files", UploadFile(io.BytesIO(), size=size)) for size in size_by_path.values()),
            ]
        )
        self.upload_module.read_form(form, self.upload_module.UploadManifest)


class ConversionGateTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.upload_module = import_with_stub_modules(  # upload.py mit Ersatz für Supabase, R2 und Sessions
            "upload", UPLOAD_API_FOLDER, build_stub_modules()
        )

    def setUp(self):
        self.conversion_outcomes: list = []  # Geplante Ergebnisse der Umwandlungen in Aufrufreihenfolge, None für CBR
        self.client = mock.MagicMock()  # Supabase-Client, dessen RPC-Aufrufe der Test mitliest
        self.client.rpc.return_value.execute = mock.AsyncMock(return_value=types.SimpleNamespace(data=1))
        self.read_song_rows = mock.AsyncMock(return_value=types.SimpleNamespace(data=[{"release_at": RELEASE_AT}]))  # Ersatz für die Abfrage der Freigabe
        self.client.table.return_value.select.return_value.eq.return_value.execute = self.read_song_rows
        self.upload_file = mock.AsyncMock()  # Ersatz für den Upload über den Storage-Worker
        self.enterContext(mock.patch.object(self.upload_module, "get_fresh_client", mock.AsyncMock(return_value=self.client)))
        self.enterContext(mock.patch.object(self.upload_module, "upload_file", self.upload_file))
        self.enterContext(mock.patch.object(self.upload_module, "read_mp3_duration_milliseconds", mock.Mock(return_value=SOURCE_DURATION_MILLISECONDS)))
        self.enterContext(mock.patch.object(self.upload_module, "convert_to_constant_bitrate", self.convert_scripted_file))
        self.logger = self.enterContext(mock.patch.object(self.upload_module, "logger"))  # Ersatz-Logger, dessen Aufrufe der Test liest

    async def test_unconvertible_playback_refuses_the_upload_before_storing(self):
        self.conversion_outcomes = [None, Mp3ConversionFailed("gapless_unsupported", "unbekannter Encoder GOGO")]
        await self.assert_refused(
            is_update=False, status=422, code="unconvertible_mp3", failed_files=[(PLAYBACK_PATH, "gapless_unsupported", False)]
        )

    async def test_unconvertible_count_in_refuses_the_update_before_storing(self):
        self.conversion_outcomes = [Mp3ConversionFailed("leading_audio_cut", "-12.0 dBFS vor Sample 1105"), None]
        await self.assert_refused(
            is_update=True, status=422, code="unconvertible_mp3", failed_files=[(COUNT_IN_PATH, "leading_audio_cut", False)]
        )

    async def test_technical_conversion_failure_asks_to_try_again_later(self):
        cases = [
            (Mp3ConversionFailed("ffmpeg_timeout"), "ffmpeg_timeout"),
            (OSError(errno.ENOSPC, "No space left on device"), "unexpected"),
        ]
        for error, reason in cases:
            with self.subTest(error=type(error).__name__):
                self.conversion_outcomes = [None, error]
                await self.assert_refused(is_update=False, status=503, code="conversion_failed", failed_files=[(PLAYBACK_PATH, reason, True)])
        self.logger.exception.assert_called_once()

    async def test_two_unconvertible_files_are_both_reported(self):
        self.conversion_outcomes = [
            Mp3ConversionFailed("leading_audio_cut", "-12.0 dBFS vor Sample 1105"),
            Mp3ConversionFailed("gapless_unsupported", "unbekannter Encoder GOGO"),
        ]
        await self.assert_refused(
            is_update=False,
            status=422,
            code="unconvertible_mp3",
            failed_files=[(COUNT_IN_PATH, "leading_audio_cut", False), (PLAYBACK_PATH, "gapless_unsupported", False)],
        )

    async def test_technical_and_unconvertible_failures_are_both_reported_as_temporary(self):
        self.conversion_outcomes = [Mp3ConversionFailed("ffmpeg_failed", "Ausgabe fehlt"), Mp3ConversionFailed("invalid_mp3")]
        await self.assert_refused(
            is_update=True,
            status=503,
            code="conversion_failed",
            failed_files=[(COUNT_IN_PATH, "ffmpeg_failed", True), (PLAYBACK_PATH, "invalid_mp3", False)],
        )

    async def test_converted_file_over_the_size_limit_refuses_the_upload_before_storing(self):
        self.enterContext(mock.patch.object(self.upload_module, "MAXIMUM_AUDIO_FILE_BYTES", len(CONVERTED_CONTENT) - 1))
        self.conversion_outcomes = [None, "converted"]
        await self.assert_refused(
            is_update=False, status=422, code="unconvertible_mp3", failed_files=[(PLAYBACK_PATH, "converted_too_large", False)]
        )

    async def test_converted_file_exactly_at_the_size_limit_is_stored(self):
        self.enterContext(mock.patch.object(self.upload_module, "MAXIMUM_AUDIO_FILE_BYTES", len(CONVERTED_CONTENT)))
        self.conversion_outcomes = [None, "converted"]
        await self.store_song(is_update=False)
        self.assertEqual([call.args[3] for call in self.upload_file.await_args_list], [COUNT_IN_CONTENT, CONVERTED_CONTENT, PDF_CONTENT])
        self.assertEqual(self.client.rpc.call_args_list[0].args[0], "import_song")

    async def test_successful_conversion_is_discarded_when_another_file_fails(self):
        self.conversion_outcomes = ["converted", Mp3ConversionFailed("length_mismatch", "1000 statt 900 ms")]
        await self.assert_refused(
            is_update=False, status=422, code="unconvertible_mp3", failed_files=[(PLAYBACK_PATH, "length_mismatch", False)]
        )

    async def test_constant_bitrate_file_stays_and_converted_file_replaces_its_original(self):
        self.conversion_outcomes = [None, "converted"]
        await self.store_song(is_update=False)
        self.assertEqual([call.args[3] for call in self.upload_file.await_args_list], [COUNT_IN_CONTENT, CONVERTED_CONTENT, PDF_CONTENT])
        function_name, parameters = self.client.rpc.call_args_list[0].args
        self.assertEqual(function_name, "import_song")
        self.assertEqual(parameters["payload"]["count_ins"][0]["sha256"], hashlib.sha256(COUNT_IN_CONTENT).hexdigest())
        converted_playback = parameters["payload"]["playbacks"][0]
        self.assertEqual(converted_playback["sha256"], hashlib.sha256(CONVERTED_CONTENT).hexdigest())
        self.assertEqual(converted_playback["duration_ms"], CONVERTED_DURATION_MILLISECONDS)
        function_name, parameters = self.client.rpc.call_args_list[1].args
        self.assertEqual(function_name, "record_audio_conversions")
        self.assertEqual([conversion["source_sha256"] for conversion in parameters["conversions"]], [hashlib.sha256(PLAYBACK_CONTENT).hexdigest()])

    async def test_new_song_returns_its_release_date(self):
        self.conversion_outcomes = [None, None]
        self.client.rpc.return_value.execute.return_value = types.SimpleNamespace(data=42)
        self.read_song_rows.return_value = types.SimpleNamespace(data=[{"release_at": RELEASE_AT}])
        self.assertEqual(await self.store_song(is_update=False), RELEASE_AT)
        self.client.table.assert_called_once_with("song")
        self.client.table.return_value.select.return_value.eq.assert_called_once_with("id", 42)

    async def test_unreadable_release_date_keeps_the_upload_successful(self):
        for outcome in (StubHttpError("timed out"), StubPostgrestApiError("57014", "statement timeout"), types.SimpleNamespace(data=[])):
            with self.subTest(outcome=type(outcome).__name__):
                self.conversion_outcomes = [None, None]
                self.read_song_rows.side_effect = [outcome]
                self.logger.warning.reset_mock()
                self.assertIsNone(await self.store_song(is_update=False))
                self.logger.warning.assert_called_once()

    async def test_session_ending_after_the_import_keeps_the_upload_successful(self):
        self.conversion_outcomes = [None, None]
        self.upload_module.get_fresh_client.side_effect = self.get_client_until_import
        self.assertIsNone(await self.store_song(is_update=False))
        self.client.rpc.assert_called_once()
        self.read_song_rows.assert_not_awaited()

    async def test_connection_lost_while_importing_is_reported_as_unclear(self):
        await self.assert_connection_error(StubHttpError("read timed out"), "database_unclear")

    async def test_answer_without_a_database_code_is_reported_as_unclear(self):
        for code in (504, "504", "200", None):
            with self.subTest(code=code):
                await self.assert_connection_error(StubPostgrestApiError(code, "JSON could not be generated"), "database_unclear")

    async def test_error_from_the_database_is_reported_as_failed(self):
        for code in ("57014", "P0001", "PGRST003"):
            with self.subTest(code=code):
                await self.assert_connection_error(StubPostgrestApiError(code, "statement timeout"), "database_failed")

    async def test_connection_that_never_opened_is_reported_as_failed(self):
        for error_class in (StubConnectError, StubConnectTimeout, StubPoolTimeout):
            with self.subTest(error=error_class.__name__):
                await self.assert_connection_error(error_class("no connection"), "database_failed")

    async def test_hanging_release_date_is_given_up(self):
        self.enterContext(mock.patch.object(self.upload_module, "RELEASE_DATE_TIMEOUT_SECONDS", 0.01))
        self.conversion_outcomes = [None, None]
        self.read_song_rows.side_effect = asyncio.Event().wait
        self.assertIsNone(await self.store_song(is_update=False))

    async def assert_refused(self, *, is_update: bool, status: int, code: str, failed_files: list[tuple[str, str, bool]]) -> None:
        with self.assertRaises(ApiError) as context:
            await self.store_song(is_update=is_update)
        self.assertEqual((context.exception.status, context.exception.code), (status, code))
        expected_files = [{"path": path, "reason": reason, "is_technical": is_technical} for path, reason, is_technical in failed_files]
        self.assertEqual(context.exception.response_fields, {"files": expected_files})
        self.assertEqual(self.conversion_outcomes, [])
        self.upload_file.assert_not_awaited()
        self.client.rpc.assert_not_called()

    async def get_client_until_import(self, session: object) -> mock.MagicMock:
        if self.client.rpc.called:
            raise ApiError(401, "unauthorized")
        return self.client

    async def assert_connection_error(self, error: Exception, code: str) -> None:
        self.client.rpc.return_value.execute.side_effect = error
        for is_update in (False, True):
            with self.subTest(is_update=is_update):
                self.conversion_outcomes = [None, None]
                with self.assertRaises(ApiError) as context:
                    await self.store_song(is_update=is_update)
                self.assertEqual((context.exception.status, context.exception.code), (502, code))

    async def store_song(self, *, is_update: bool) -> str | None:
        files_by_path = {
            COUNT_IN_PATH: self.build_upload_file(COUNT_IN_CONTENT),
            PLAYBACK_PATH: self.build_upload_file(PLAYBACK_CONTENT),
            SHEET_MUSIC_PATH: self.build_upload_file(PDF_CONTENT),
        }
        manifest_model = self.upload_module.UpdateManifest if is_update else self.upload_module.UploadManifest
        manifest = manifest_model.model_validate(build_manifest(is_update=is_update))
        process_files = self.upload_module.update_files if is_update else self.upload_module.import_files
        return await process_files(object(), manifest, files_by_path)

    def build_upload_file(self, content: bytes) -> UploadFile:
        spooled_file = tempfile.SpooledTemporaryFile(max_size=SPOOLED_FILE_BYTES)
        self.addCleanup(spooled_file.close)
        spooled_file.write(content)
        spooled_file.seek(0)
        upload_file = UploadFile(spooled_file, size=len(content))
        self.addCleanup(lambda: upload_file.file.close())
        return upload_file

    def convert_scripted_file(
        self, source_path: Path, folder: Path, duration_milliseconds: int, latest_rehearsal_mark_milliseconds: int | None
    ) -> ConvertedMp3 | None:
        outcome = self.conversion_outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        if outcome is None:
            return None
        converted_path = folder / "converted.mp3"
        converted_path.write_bytes(CONVERTED_CONTENT)
        return ConvertedMp3(converted_path, hashlib.sha256(CONVERTED_CONTENT).hexdigest(), CONVERTED_DURATION_MILLISECONDS, "lame", 30.0)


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


class StubConnectError(StubHttpError):
    pass


class StubConnectTimeout(StubHttpError):
    pass


class StubPoolTimeout(StubHttpError):
    pass


class StubPostgrestApiError(Exception):
    def __init__(self, code: str | int | None, message: str) -> None:
        super().__init__(message)
        self.code = code  # SQLSTATE von PostgREST, bei unlesbarer Antwort der HTTP-Status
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
        "httpx": build_module(
            "httpx", HTTPError=StubHttpError, ConnectError=StubConnectError, ConnectTimeout=StubConnectTimeout, PoolTimeout=StubPoolTimeout
        ),
        "sessions": build_module("sessions", Session=object, get_fresh_client=None),
        "storage": build_module("storage", AUDIO_BUCKET="audio", SHEET_MUSIC_BUCKET="sheet_music", upload_file=None),
        "supabase": build_module("supabase", PostgrestAPIError=StubPostgrestApiError),
    }


def build_module(name: str, **attributes) -> types.ModuleType:
    module = types.ModuleType(name)
    module.__dict__.update(attributes)
    return module


def build_manifest(*, is_update: bool) -> dict:
    playback = {
        "path": PLAYBACK_PATH,
        "type": "Normal",
        "duration_ms": SOURCE_DURATION_MILLISECONDS,
        "instrument_mode": "all",
        "instrument_ids": [],
        "letters": [{"name": "A", "position_ms": 500, "count_in": "Einzähler"}],
    }
    shared_fields = {
        "release_at": None,
        "publisher_name": None,
        "publisher_url": None,
        "count_ins": [{"path": COUNT_IN_PATH, "name": "Einzähler", "duration_ms": SOURCE_DURATION_MILLISECONDS}],
        "sheet_music": [{"path": SHEET_MUSIC_PATH, "part_id": 1, "level_id": 1}],
    }
    if is_update:
        unchanged_playback = {**playback, "path": None, "type": "Langsam", "letters": []}
        return {**shared_fields, "song_id": 7, "playbacks": [unchanged_playback, playback]}
    return {**shared_fields, "category_id": 1, "song_name": "Alba", "playbacks": [playback]}


def build_converted_content(byte_count: int) -> bytes:
    """Gibt [byte_count] zufällige Bytes zurück, die sich vom Original unterscheiden"""
    return random.Random(byte_count).randbytes(byte_count)
