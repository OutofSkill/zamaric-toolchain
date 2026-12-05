"""Das Manifest, das die Website mit dem Upload schickt, und seine Regeln.

Die Website prüft dasselbe schon, aber wer eine Session hat, kann sie umgehen.
Deshalb prüft Container 2 hier noch einmal alles, was die Daten in der DB
kaputt machen könnte. import_song sichert die Regeln ein drittes Mal ab.
"""

# Standardbibliothek
import re
from typing import Annotated, Literal
import unicodedata

# Pakete
from pydantic import AfterValidator, AwareDatetime, BaseModel, ConfigDict, Field, field_validator, model_validator

MAXIMUM_NAME_LENGTH = 100  # Höchstlänge eines Namens wie in private.is_clean_name()
REHEARSAL_MARK_PATTERN = re.compile(r"[A-Z]|[0-9]+|D\.S\.|D\.C\.|Coda")  # Gleiche Regel wie letter_name_check in der DB
MAXIMUM_URL_LENGTH = 2000  # Höchstlänge des Verlagslinks wie in song_publisher_url_check

# Gleiche Regel wie song_publisher_url_check in der DB: nur https, eine
# Domain (keine IP, kein Port, kein "name@" davor) und danach nur sichtbare
# ASCII-Zeichen. So kommt kein javascript:, kein unsichtbares Zeichen und
# keine Domain mit ähnlich aussehenden fremden Buchstaben in die App.
PUBLISHER_URL_PATTERN = re.compile(  # Erlaubte Form des Verlagslinks
    r"https://([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]*[A-Za-z0-9]([/?#][!-~]*)?"
)


def check_clean_name(name: str) -> str:
    """Prüft einen Namen nach derselben Regel wie private.is_clean_name() in der DB"""
    if name == "":
        raise ValueError("ist leer")
    if len(name) > MAXIMUM_NAME_LENGTH:
        raise ValueError(f"ist länger als {MAXIMUM_NAME_LENGTH} Zeichen")
    if name != name.strip():
        raise ValueError("hat Leerzeichen am Anfang oder Ende")
    # Cc = Steuerzeichen, Cf = Formatzeichen (z. B. Leerzeichen ohne Breite)
    if any(unicodedata.category(character) in ("Cc", "Cf") for character in name):
        raise ValueError("enthält ein unsichtbares Zeichen")
    return name


CleanName = Annotated[str, AfterValidator(check_clean_name)]  # Name ohne Leerzeichen am Rand und ohne unsichtbare Zeichen


def check_publisher_url(url: str) -> str:
    if len(url) > MAXIMUM_URL_LENGTH:
        raise ValueError(f"ist länger als {MAXIMUM_URL_LENGTH} Zeichen")
    if not PUBLISHER_URL_PATTERN.fullmatch(url):
        raise ValueError("ist kein erlaubter https-Link")
    return url


PublisherUrl = Annotated[str, AfterValidator(check_publisher_url)]  # Geprüfter https-Link zu den Verlagsnoten


def check_path(path: str, folder: str, extension: str) -> str:
    """Prüft, ob der Pfad zur Art der Datei passt; er dient nur der Zuordnung zur Datei"""
    if not path.startswith(folder) or not path.lower().endswith(extension):
        raise ValueError(f"muss mit {folder!r} beginnen und auf {extension!r} enden")
    return path


AudioPath = Annotated[str, AfterValidator(lambda path: check_path(path, "Playbacks/", ".mp3"))]  # Pfad einer MP3 unter Playbacks/
PdfPath = Annotated[str, AfterValidator(lambda path: check_path(path, "Noten/", ".pdf"))]  # Pfad einer PDF unter Noten/


class StrictModel(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")  # Strenge Prüfung ohne Umwandlung ("3" keine Zahl) und ohne unbekannte Felder


class RehearsalMark(StrictModel):
    name: str  # Name des Buchstabens, z. B. A, 12, D.S. oder Coda
    position_ms: int = Field(ge=0)  # Position im Playback in ms
    count_in: CleanName  # Name des zugehörigen Einzählers

    @field_validator("name")
    @classmethod
    def check_name(cls, name: str) -> str:
        if not REHEARSAL_MARK_PATTERN.fullmatch(name):
            raise ValueError(f"Buchstabe {name!r} ist ungültig")
        return name


class CountIn(StrictModel):
    path: AudioPath  # Pfad der MP3 im Song-Ordner
    name: CleanName  # Name des Einzählers
    duration_ms: int  # Länge in ms, beim Upload durch die mit mutagen gemessene ersetzt


class PlaybackFields(StrictModel):
    """Was ein neues und ein geändertes Playback gemeinsam haben."""

    type: CleanName  # Variante, z. B. Normal oder langsamer
    duration_ms: int  # Länge in ms, beim Upload durch die mit mutagen gemessene ersetzt
    instrument_mode: Literal["all", "only", "except"]  # Art der Sichtbarkeit für Instrumente
    instrument_ids: list[int]  # Instrumente zu instrument_mode, leer bei "all"
    letters: list[RehearsalMark]  # Buchstaben, streng aufsteigend nach Position

    @model_validator(mode="after")
    def check_instruments_and_rehearsal_marks(self) -> "PlaybackFields":
        if (self.instrument_mode == "all") != (len(self.instrument_ids) == 0):
            raise ValueError(f"instrument_ids passen nicht zu instrument_mode bei {self.type!r}")
        if len(set(self.instrument_ids)) != len(self.instrument_ids):
            raise ValueError(f"Instrument doppelt bei {self.type!r}")
        positions = [rehearsal_mark.position_ms for rehearsal_mark in self.letters]
        if any(later <= earlier for earlier, later in zip(positions, positions[1:])):
            raise ValueError(f"Buchstaben nicht streng aufsteigend bei {self.type!r}")
        return self


class Playback(PlaybackFields):
    path: AudioPath  # Pfad der MP3 im Song-Ordner


class ChangedPlayback(PlaybackFields):
    path: AudioPath | None  # Pfad der neuen MP3, null = unveränderte MP3


class SheetMusic(StrictModel):
    path: PdfPath  # Pfad der PDF im Song-Ordner
    part_id: int  # Stimme der Noten
    level_id: int  # Level der Noten


class UploadManifest(StrictModel):
    category_id: int  # Kategorie des neuen Songs
    song_name: CleanName  # Name des neuen Songs
    release_at: AwareDatetime | None  # Freigabe mit Zeitzone, null = frühestmögliche Freigabe
    publisher_name: CleanName | None  # Verlag, freiwillig (null = keine Angabe)
    publisher_url: PublisherUrl | None  # Link zu den Verlagsnoten, freiwillig (null = keine Angabe)
    count_ins: list[CountIn]  # Alle Einzähler des Songs
    playbacks: list[Playback]  # Alle Playbacks des Songs
    sheet_music: list[SheetMusic]  # Alle Noten des Songs

    @model_validator(mode="after")
    def check_song(self) -> "UploadManifest":
        if not self.playbacks and not self.sheet_music:
            raise ValueError("weder Playbacks noch Noten")

        # Einmalig im Song, ohne Rücksicht auf Groß-/Kleinschreibung wie die
        # unique-Indizes auf lower(...) in der DB
        if has_duplicates([playback.type.lower() for playback in self.playbacks]):
            raise ValueError("type doppelt")
        if has_duplicates([count_in.name.lower() for count_in in self.count_ins]):
            raise ValueError("Einzähler doppelt")
        if has_duplicates([(sheet_music_entry.part_id, sheet_music_entry.level_id) for sheet_music_entry in self.sheet_music]):
            raise ValueError("Noten mit gleicher Stimme und gleichem Level doppelt")
        if has_duplicates(self.list_all_paths()):
            raise ValueError("Pfad doppelt")

        count_in_names = {count_in.name.lower() for count_in in self.count_ins}
        for playback in self.playbacks:
            for rehearsal_mark in playback.letters:
                if rehearsal_mark.count_in.lower() not in count_in_names:
                    raise ValueError(f"Einzähler {rehearsal_mark.count_in!r} fehlt bei {playback.type!r}")
        return self

    def list_all_paths(self) -> list[str]:
        return [
            *(count_in.path for count_in in self.count_ins),
            *(playback.path for playback in self.playbacks),
            *(sheet_music_entry.path for sheet_music_entry in self.sheet_music),
        ]


class UpdateManifest(StrictModel):
    """Änderung an einem bestehenden Song. Die Listen enthalten nur neue und
    geänderte Einträge, alles andere bleibt, wie es ist. update_song in der DB
    ordnet sie den bestehenden Zeilen zu und prüft die Einzähler der Buchstaben,
    denn die können auch zu unveränderten Einzählern gehören."""

    song_id: int  # ID des bestehenden Songs
    release_at: AwareDatetime | None  # Freigabe mit Zeitzone, null = frühestmögliche Freigabe
    publisher_name: CleanName | None  # Verlag, freiwillig (null = keine Angabe)
    publisher_url: PublisherUrl | None  # Link zu den Verlagsnoten, freiwillig (null = keine Angabe)
    count_ins: list[CountIn]  # Neue und geänderte Einzähler
    playbacks: list[ChangedPlayback]  # Neue und geänderte Playbacks
    sheet_music: list[SheetMusic]  # Neue und geänderte Noten

    @model_validator(mode="after")
    def check_changes(self) -> "UpdateManifest":
        if has_duplicates([playback.type.lower() for playback in self.playbacks]):
            raise ValueError("type doppelt")
        if has_duplicates([count_in.name.lower() for count_in in self.count_ins]):
            raise ValueError("Einzähler doppelt")
        if has_duplicates([(sheet_music_entry.part_id, sheet_music_entry.level_id) for sheet_music_entry in self.sheet_music]):
            raise ValueError("Noten mit gleicher Stimme und gleichem Level doppelt")
        if has_duplicates(self.list_all_paths()):
            raise ValueError("Pfad doppelt")
        return self

    def list_all_paths(self) -> list[str]:
        return [
            *(count_in.path for count_in in self.count_ins),
            *(playback.path for playback in self.playbacks if playback.path is not None),
            *(sheet_music_entry.path for sheet_music_entry in self.sheet_music),
        ]


def has_duplicates(values: list) -> bool:
    """Prüft, ob in [values] ein Wert mehrfach vorkommt"""
    return len(set(values)) != len(values)
