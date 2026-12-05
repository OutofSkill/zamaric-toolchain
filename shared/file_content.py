# Standardbibliothek
import struct
from typing import BinaryIO

# Pakete
from mutagen import MutagenError
from mutagen.mp3 import MP3

PDF_START = b"%PDF"  # Signatur am Anfang einer PDF
PDF_END = b"%%EOF"  # Endmarke einer PDF
PDF_END_WINDOW_BYTES = 1024  # Länge des Dateiendes in Bytes, in dem die Endmarke stehen muss


class InvalidFileContent(ValueError):
    pass


def read_mp3_duration_milliseconds(file: BinaryIO) -> int:
    try:
        audio = MP3(file)
    except (MutagenError, struct.error, ValueError, IndexError, OverflowError, EOFError) as error:
        raise InvalidFileContent(f"nicht lesbar: {error}") from None
    duration_milliseconds = round(audio.info.length * 1000)
    if duration_milliseconds <= 0:
        raise InvalidFileContent("hat keine Länge")
    return duration_milliseconds


def is_pdf_start(start: bytes) -> bool:
    """Prüft, ob [start] mit der PDF-Signatur beginnt"""
    return start.startswith(PDF_START)


def has_pdf_end(tail: bytes) -> bool:
    """Prüft, ob die Endmarke in den letzten PDF_END_WINDOW_BYTES Bytes von [tail] steht"""
    return PDF_END in tail[-PDF_END_WINDOW_BYTES:]
