"""Einstellungen von Container 2, gelesen aus den Umgebungsvariablen (siehe .env.example)."""

# Pakete
from pydantic_settings import BaseSettings


class Settings(BaseSettings):

    # Supabase und Storage
    # Supabase-Adresse und Publishable Key sind kein Secret, der Key steckt auch in der App.
    supabase_url: str  # Adresse des Supabase-Projekts
    supabase_publishable_key: str  # Publishable Key des Supabase-Projekts
    storage_url: str  # Adresse des Storage-Workers

    # Website und Anmeldung
    # Im Browser wird nur das Passwort eingegeben.
    admin_email: str  # E-Mail des einzigen Accounts, mit dem sich das Upload-Tool anmeldet
    session_idle_minutes: int = 120  # Minuten ohne Anfrage, nach denen eine Session endet
    # Gebraucht für die Origin-Prüfung und für das Secure-Flag am Cookie.
    public_origin: str  # Eigene Adresse der Website, z. B. http://zamaric-upload.netbird.cloud

    @property
    def needs_secure_cookie(self) -> bool:
        """Ob das Session-Cookie das Secure-Flag braucht, weil die Website über HTTPS läuft"""
        return self.public_origin.startswith("https://")


# Fehlt eine Variable, bricht der Container hier beim Start mit einer Meldung ab.
settings = Settings()  # Einstellungen aus den Umgebungsvariablen
