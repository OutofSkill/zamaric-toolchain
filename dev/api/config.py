"""Einstellungen der Entwicklerseite, gelesen aus den Umgebungsvariablen (siehe .env.example)."""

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
    admin_email: str  # E-Mail des Admin-Accounts, mit dem sich die Entwicklerseite anmeldet
    # Gebraucht für die Origin-Prüfung und für das Secure-Flag am Cookie.
    public_origin: str  # Eigene Adresse der Website, z. B. http://zamaric-dev.netbird.cloud
    session_idle_minutes: int = 120  # Minuten ohne Anfrage, nach denen eine Session endet

    @property
    def needs_secure_cookie(self) -> bool:
        """Ob das Session-Cookie das Secure-Flag braucht, weil die Website über HTTPS läuft"""
        return self.public_origin.startswith("https://")

    # Repo und CI
    # Nur .git, kein Arbeitsbaum: So sieht der Container weder .env-Dateien noch Song-Ordner.
    git_dir: str = "/repo.git"  # .git des Repos auf dem Pi, schreibgeschützt eingehängt
    github_repository: str = "OutofSkill/zamaric"  # GitHub-Repo für den Status der Actions
    # Leer: Der CI-Bereich zeigt "nicht eingerichtet".
    github_token: str = ""  # Fine-grained Token, nur Lesen: Actions und Metadata, nur dieses Repo
    github_workflow: str = "analyze.yml"  # Workflow, dessen Läufe angezeigt werden

    # Board
    # Im Container das Docker-Volume board-data.
    board_data_dir: str = "/data"  # Ordner für das Board (SQLite-Datei) und seine täglichen Sicherungen


# Fehlt eine Variable, bricht der Container hier beim Start mit einer Meldung ab.
settings = Settings()  # Einstellungen aus den Umgebungsvariablen
