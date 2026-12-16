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

SHARED_FOLDER = Path(__file__).resolve().parents[1]  # Ordner von storage.py
DESCRIPTION = "audio/8f14e45f.mp3"  # Beschreibung der Datei im Log
WORKER_REJECTIONS = [  # Status und Text, mit denen der Storage-Worker eine Audiodatei ablehnt
    (422, "MP3 mit variabler Bitrate"),
    (422, "Ungültige MP3-Datei"),
    (413, "Datei zu groß"),
]


class CheckWorkerResponseTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.storage_module = import_with_stub_modules(  # storage.py mit Ersatz für httpx, Supabase, config und Sessions
            "storage", SHARED_FOLDER, build_stub_modules()
        )

    def test_rejected_upload_passes_the_worker_text_through(self):
        for status, message in WORKER_REJECTIONS:
            with self.subTest(status=status, message=message):
                error = self.check(StubResponse(status, build_error_body(message)))
                self.assertEqual((error.status, error.code), (status, "storage_rejected"))
                self.assertEqual(error.response_fields, {"message": message})
                self.assertEqual(error.detail, f"{DESCRIPTION}: Status {status} {message}")

    def test_rejection_without_a_readable_text_stays_a_generic_storage_failure(self):
        bodies = {
            "kein JSON": b"<html>Bad Request</html>",
            "ohne error": b'{"message": "MP3 mit variabler Bitrate"}',
            "error keine Zeichenkette": b'{"error": 422}',
            "error leer": b'{"error": ""}',
            "error zu lang": build_error_body("x" * 201),
            "Liste": b'["MP3 mit variabler Bitrate"]',
        }
        for label, body in bodies.items():
            with self.subTest(label):
                self.assert_generic_failure(StubResponse(422, body), 422)
        self.assert_generic_failure(StubResponse(413, build_error_body("Datei zu groß"), is_read=False), 413)

    def test_other_failures_keep_their_mapping(self):
        cases = [
            (401, ApiError, 401, "unauthorized"),
            (403, ApiError, 403, "forbidden"),
            (404, self.storage_module.StoredFileMissing, 502, "storage_failed"),
            (409, ApiError, 502, "storage_failed"),
            (502, ApiError, 502, "storage_failed"),
        ]
        for worker_status, error_type, status, code in cases:
            with self.subTest(worker_status=worker_status):
                error = self.check(StubResponse(worker_status, b'{"error": "Datei existiert schon"}'))
                self.assertIsInstance(error, error_type)
                self.assertEqual((error.status, error.code, error.response_fields), (status, code, {}))
                self.assertNotIn("Datei existiert schon", error.detail)

    def test_successful_response_passes(self):
        """Prüft, dass eine erfolgreiche Antwort auch mit error-Text keine Ablehnung auslöst"""
        self.storage_module.check_worker_response(StubResponse(201, b'{"error": "MP3 mit variabler Bitrate"}'), DESCRIPTION)

    def assert_generic_failure(self, response: "StubResponse", worker_status: int) -> None:
        error = self.check(response)
        self.assertEqual((error.status, error.code, error.response_fields), (502, "storage_failed", {}))
        self.assertEqual(error.detail, f"{DESCRIPTION}: Status {worker_status}")

    def check(self, response: "StubResponse") -> ApiError:
        with self.assertRaises(ApiError) as context:
            self.storage_module.check_worker_response(response, DESCRIPTION)
        return context.exception


class StubResponse:
    def __init__(self, status_code: int, body: bytes, *, is_read: bool = True) -> None:
        self.status_code = status_code  # HTTP-Status der Worker-Antwort
        self.is_success = 200 <= status_code < 300  # Merker wie httpx.Response.is_success
        self.body = body  # Rohinhalt der Antwort
        self.is_read = is_read  # Merker, ob der Inhalt schon gelesen ist, bei einem Stream vor dem Lesen nicht

    def json(self):
        if not self.is_read:
            raise StubResponseNotRead()
        return json.loads(self.body)


class StubResponseNotRead(RuntimeError):
    pass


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
        "config": build_module("config", settings=types.SimpleNamespace(storage_url="https://storage.invalid")),
        "httpx": build_module(
            "httpx",
            AsyncClient=object,
            HTTPError=type("HTTPError", (Exception,), {}),
            Response=StubResponse,
            ResponseNotRead=StubResponseNotRead,
        ),
        "sessions": build_module("sessions", renew_auth_session=None),
        "supabase": build_module("supabase", AsyncClient=object),
    }


def build_module(name: str, **attributes) -> types.ModuleType:
    module = types.ModuleType(name)
    module.__dict__.update(attributes)
    return module


def build_error_body(message: str) -> bytes:
    """Baut den Inhalt einer Fehlerantwort wie createErrorResponse im Storage-Worker"""
    return json.dumps({"error": message}).encode()
