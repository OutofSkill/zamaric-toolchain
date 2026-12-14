"""Login, Sessions und Login-Sperre.

Der Browser bekommt nur eine zufällige Session-ID als Cookie. Access- und
Refresh-Token bleiben hier im Speicher, je Session in einem eigenen
Supabase-Client.
"""

# Standardbibliothek
from dataclasses import dataclass
import logging
import secrets
import time

# Pakete
from fastapi import Request
import httpx
from supabase import (
    AsyncClient,
    AsyncClientOptions,
    AuthApiError,
    AuthError,
    AuthRetryableError,
    AuthUnknownError,
    acreate_client,
)

# Eigene Dateien
from config import settings
from errors import ApiError

logger = logging.getLogger("zamaric")  # Gemeinsamer Logger „zamaric“

COOKIE_NAME = "session"  # Name des Session-Cookies

MAXIMUM_FAILED_LOGINS = 5  # Falsche Passwörter bis zur Login-Sperre
LOCK_SECONDS = 5 * 60  # Dauer der Login-Sperre in Sekunden


@dataclass
class Session:
    session_id: str  # Zufällige ID aus dem Cookie
    client: AsyncClient  # Eigener Supabase-Client mit Access- und Refresh-Token
    last_used_at: float  # Zeitpunkt der letzten Aktivität (time.monotonic)

    def is_idle(self) -> bool:
        """Prüft, ob die Session länger als `session_idle_minutes` nicht benutzt wurde"""
        return time.monotonic() - self.last_used_at > settings.session_idle_minutes * 60


# Liegt nur im Speicher: Ein Neustart des Containers meldet alle ab.
# Deshalb darf uvicorn nur mit einem Worker laufen (siehe Dockerfile).
open_sessions: dict[str, Session] = {}  # Offene Sessions je Session-ID aus dem Cookie


class LoginGuard:
    """Zählt falsche Passwörter und sperrt den Login danach eine Weile

    Es gibt nur einen Account, deshalb zählt die Sperre für alle Anfragen
    gemeinsam und nicht pro Gerät.
    """

    def __init__(self) -> None:
        self.failed_attempts = 0  # Falsche Passwörter seit der letzten Sperre bzw. dem letzten Login
        self.locked_until = 0.0  # Ende der Sperre (time.monotonic)

    def check(self) -> None:
        """Wirft 429 too_many_attempts, solange der Login gesperrt ist"""
        if time.monotonic() < self.locked_until:
            raise ApiError(429, "too_many_attempts", "Login gesperrt")

    def record_failure(self) -> None:
        self.failed_attempts += 1
        if self.failed_attempts >= MAXIMUM_FAILED_LOGINS:
            self.locked_until = time.monotonic() + LOCK_SECONDS
            self.failed_attempts = 0

    def record_success(self) -> None:
        """Setzt den Zähler falscher Passwörter nach einem gelungenen Login zurück"""
        self.failed_attempts = 0


login_guard = LoginGuard()  # Einzige Login-Sperre für alle Anfragen


# Login

async def login(password: str) -> str:
    """Meldet ADMIN_EMAIL mit dem Passwort bei Supabase an und gibt die neue Session-ID zurück"""
    login_guard.check()
    remove_idle_sessions()

    client = await acreate_client(
        settings.supabase_url,
        settings.supabase_publishable_key,
        options=AsyncClientOptions(
            # Kein Timer im Hintergrund: get_fresh_client() erneuert den Token
            # vor jedem Aufruf, wenn er bald abläuft.
            auto_refresh_token=False,
            # Tokens nur im Speicher dieses Clients, nie auf der Platte.
            persist_session=False,
        ),
    )
    try:
        await client.auth.sign_in_with_password({"email": settings.admin_email, "password": password})
    except AuthApiError as error:
        if error.status == 429:
            raise ApiError(429, "too_many_attempts", "Supabase hat den Login gesperrt") from None
        if error.code == "invalid_credentials":
            login_guard.record_failure()
            raise ApiError(401, "invalid_credentials") from None
        raise
    except (AuthRetryableError, httpx.HTTPError) as error:
        # Supabase nicht erreichbar oder 502/503/504: kein falsches Passwort
        raise ApiError(502, "database_failed", f"Login: {type(error).__name__}") from None

    login_guard.record_success()
    session_id = secrets.token_urlsafe(32)
    open_sessions[session_id] = Session(session_id, client, time.monotonic())
    logger.info("Login erfolgreich")
    return session_id


def remove_idle_sessions() -> None:
    """Entfernt alle Sessions, die länger als `session_idle_minutes` nicht benutzt wurden"""
    for idle_session_id in [session_id for session_id, session in open_sessions.items() if session.is_idle()]:
        del open_sessions[idle_session_id]


async def logout(session: Session) -> None:
    """Beendet die Session hier und bei Supabase"""
    open_sessions.pop(session.session_id, None)
    try:
        # "local" meldet nur diese Sitzung ab. Der Standard "global" würde den
        # Account auch auf allen anderen Geräten abmelden.
        await session.client.auth.sign_out({"scope": "local"})
    except Exception as error:
        logger.warning("Abmelden bei Supabase fehlgeschlagen (%s)", type(error).__name__)


# Session-Prüfung

def require_session_and_extend(request: Request) -> Session:
    """Gibt als FastAPI-Abhängigkeit die Session zum Cookie zurück, sonst 401

    Zählt als Aktivität und verlängert die Session.
    """
    session = require_session_without_extending(request)
    extend_session(session)
    return session


def extend_session(session: Session) -> None:
    """Verlängert [session], als hätte der Browser gerade eine Anfrage geschickt"""
    session.last_used_at = time.monotonic()


def require_session_without_extending(request: Request) -> Session:
    """Gibt als FastAPI-Abhängigkeit die Session zum Cookie zurück, sonst 401

    Verlängert die Session nicht. Für die regelmäßige Prüfung der Website,
    damit ein offener Tab die Session nicht ewig am Leben hält.
    """
    session_id = request.cookies.get(COOKIE_NAME)
    session = open_sessions.get(session_id) if session_id else None
    if session is None:
        raise ApiError(401, "unauthorized")
    if session.is_idle():
        open_sessions.pop(session.session_id, None)
        raise ApiError(401, "unauthorized", "Session abgelaufen")
    return session


# Token-Erneuerung

async def get_fresh_client(session: Session) -> AsyncClient:
    """Gibt den Supabase-Client der Session mit gültigem Access-Token zurück

    Lehnt Supabase die Erneuerung ab (z. B. Refresh-Token widerrufen), ist die Session vorbei.
    Ist Supabase nicht erreichbar, bleibt sie bestehen und der Aufruf scheitert mit database_failed.
    """
    if await renew_auth_session(session.client) is None:
        open_sessions.pop(session.session_id, None)
        raise ApiError(401, "unauthorized", "Token nicht erneuerbar")
    return session.client


async def renew_auth_session(client: AsyncClient):
    try:
        return await client.auth.get_session()
    except (AuthRetryableError, AuthUnknownError, httpx.HTTPError, ValueError) as error:
        raise ApiError(502, "database_failed", f"Token-Erneuerung: {type(error).__name__}") from None
    except AuthApiError as error:
        if error.status == 429 or error.status >= 500:
            raise ApiError(502, "database_failed", f"Token-Erneuerung: Status {error.status}") from None
        logger.warning("Token-Erneuerung abgelehnt (%s)", error.code)
        return None
    except AuthError as error:
        logger.warning("Token-Erneuerung abgelehnt (%s)", type(error).__name__)
        return None
