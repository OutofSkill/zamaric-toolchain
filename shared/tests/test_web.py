# Standardbibliothek
import importlib
import json
from pathlib import Path
import sys
import types
import unittest
from unittest import mock

# Eigene Dateien
from errors import ApiError

SHARED_FOLDER = Path(__file__).resolve().parents[1]  # Ordner von web.py
ERROR_PATH = "/api/test-error"  # Pfad der Test-Route, die den vorbereiteten Fehler wirft
LOG_DETAIL = "'Playbacks/Alba - Normal.mp3' ffmpeg_timeout: None"  # Fehlertext, der nur ins Log darf
FAILED_FILES = [  # Zusatzangabe wie bei einer abgelehnten Umwandlung
    {"path": "Playbacks/Alba - Einzähler.mp3", "reason": "leading_audio_cut", "is_technical": False},
    {"path": "Playbacks/Alba - Normal.mp3", "reason": "ffmpeg_timeout", "is_technical": True},
]


class ApiErrorResponseTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.web_module = import_with_stub_modules(  # web.py mit Ersatz für config und sessions
            "web", SHARED_FOLDER, build_stub_modules()
        )

    def setUp(self):
        self.logger = self.enterContext(mock.patch.object(self.web_module, "logger"))  # Ersatz-Logger, dessen Aufrufe der Test liest
        self.raised_error: ApiError | None = None  # Fehler, den die Test-Route wirft
        self.app = self.web_module.create_app()  # App mit der Fehlerbehandlung aus web.py
        self.app.add_api_route(ERROR_PATH, self.raise_error, methods=["POST"])

    async def test_response_fields_are_added_to_the_error_code(self):
        self.raised_error = ApiError(503, "conversion_failed", LOG_DETAIL, response_fields={"files": FAILED_FILES})
        status, body = await self.request_error()
        self.assertEqual(status, 503)
        self.assertEqual(body, {"files": FAILED_FILES, "error": "conversion_failed"})
        logged_message = self.logger.warning.call_args.args[0] % self.logger.warning.call_args.args[1:]
        self.assertIn(LOG_DETAIL, logged_message)

    async def test_error_code_wins_over_a_response_field_of_the_same_name(self):
        """Prüft, dass ein Zusatzfeld error den festen Fehlercode nicht überschreibt"""
        self.raised_error = ApiError(422, "unconvertible_mp3", response_fields={"error": "other"})
        self.assertEqual(await self.request_error(), (422, {"error": "unconvertible_mp3"}))

    async def test_error_without_response_fields_answers_with_the_code_only(self):
        """Prüft, dass ein Fehler ohne Zusatzfelder nur den Code in der Antwort hat"""
        self.raised_error = ApiError(409, "song_exists", LOG_DETAIL)
        self.assertEqual(await self.request_error(), (409, {"error": "song_exists"}))

    async def request_error(self) -> tuple[int, dict]:
        receive = mock.AsyncMock(return_value={"type": "http.request", "body": b"", "more_body": False})
        send = mock.AsyncMock()
        await self.app(build_request_scope(), receive, send)
        messages = [call.args[0] for call in send.await_args_list]
        response_start = next(message for message in messages if message["type"] == "http.response.start")
        body = b"".join(message.get("body", b"") for message in messages if message["type"] == "http.response.body")
        return response_start["status"], json.loads(body)

    async def raise_error(self) -> None:
        """Wirft den Fehler, den der Test vorbereitet hat"""
        raise self.raised_error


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
        "config": build_module("config", settings=types.SimpleNamespace(public_origin="http://testserver", needs_secure_cookie=False)),
        "sessions": build_module(
            "sessions",
            COOKIE_NAME="session",
            Session=object,
            require_session_and_extend=lambda: None,
            require_session_without_extending=lambda: None,
        ),
    }


def build_module(name: str, **attributes) -> types.ModuleType:
    module = types.ModuleType(name)
    module.__dict__.update(attributes)
    return module


def build_request_scope() -> dict:
    return {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": ERROR_PATH,
        "raw_path": ERROR_PATH.encode(),
        "root_path": "",
        "query_string": b"",
        "headers": [],
        "client": ("127.0.0.1", 50000),
        "server": ("testserver", 80),
    }
