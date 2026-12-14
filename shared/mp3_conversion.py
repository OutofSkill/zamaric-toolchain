# Standardbibliothek
from array import array
from contextlib import suppress
from dataclasses import dataclass, replace
import hashlib
import math
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from typing import BinaryIO, Literal, NamedTuple

# Pakete
from mutagen import MutagenError
from mutagen.id3 import COMM, ID3, ID3NoHeaderError

# Eigene Dateien
from file_content import InvalidFileContent, read_mp3_duration_milliseconds
from mp3_bitrate_scan import (
    MPEG1_SAMPLES_PER_FRAME,
    InvalidMp3Frames,
    Mp3BitrateScan,
    find_first_frame,
    read_frame_header,
    scan_mp3_bitrates,
    skip_id3v2_tags,
)

# Zeitachse
DECODER_DELAY_SAMPLES = 529  # Verzögerung jedes MP3-Decoders vor dem ersten Sample
LAME_ENCODER_DELAY_SAMPLES = 576  # Encoder-Delay von LAME vor dem ersten Sample
RAW_TIMELINE_OFFSET_SAMPLES = LAME_ENCODER_DELAY_SAMPLES + DECODER_DELAY_SAMPLES  # Roh-Samples vor dem ersten Musik-Sample einer LAME-Datei
KNOWN_ENCODER_PREFIXES = ("LAME", "Lavf", "Lavc")  # Encoder-Kennungen, deren Delay und Padding Player auswerten
TARGET_ENCODER_IDENTIFIER = "LAME3.100"  # Encoder-Kennung im LAME-Tag der umgewandelten Datei
ITUNES_GAPLESS_DESCRIPTION = "iTunSMPB"  # Beschreibung des COMM-Frames mit den iTunes-Gapless-Angaben
ITUNES_GAPLESS_PATTERN = re.compile(r" [0-9A-Fa-f]{8} ([0-9A-Fa-f]{8}) ([0-9A-Fa-f]{8}) ([0-9A-Fa-f]{16})")  # iTunSMPB-Anfang wie bei ExoPlayer
ITUNES_GAPLESS_TRAILING_FIELDS = 8  # Leere Felder hinter der Sample-Zahl im iTunSMPB-Text
MAXIMUM_LEAD_IN_PEAK = 0.001  # Höchster Pegel (−60 dBFS) im Anfang, den die Umwandlung abschneidet

# Umwandlung
TARGET_KILOBITS_PER_SECOND = 320  # Bitrate der umgewandelten Datei
MINIMUM_SAMPLE_RATE = 32000  # Kleinste Abtastrate mit MPEG-1-Frames, nur dort bleibt die Zeitachse exakt
FFMPEG_COMMAND = ("nice", "-n", "10", "ffmpeg")  # Aufruf von ffmpeg mit niedriger Priorität
FFMPEG_TIMEOUT_SECONDS = 300  # Höchstdauer eines ffmpeg-Durchgangs
WATCH_INTERVAL_SECONDS = 0.1  # Abstand, in dem Zeitgrenze und Abbruch geprüft werden
BYTES_PER_SAMPLE = 4  # Länge eines f32le-Samples je Kanal
READ_CHUNK_BYTES = 64 * 1024  # Lesegröße beim Weiterreichen der Roh-Samples
SHA256_CHUNK_BYTES = 1024 * 1024  # Lesegröße beim Berechnen der Prüfsumme
LOG_TAIL_BYTES = 400  # Ende des ffmpeg-Logs, das in die Fehlermeldung kommt
OUTPUT_FILE_NAME = "converted.mp3"  # Name der umgewandelten Datei im Arbeitsordner
LOG_FILE_NAME = "ffmpeg.log"  # Name des ffmpeg-Logs im Arbeitsordner

# Prüfung
COMPARISON_WINDOW_SAMPLES = 8192  # Länge eines Vergleichsfensters je Kanal
COMPARISON_WINDOW_COUNT = 3  # Höchstzahl der Vergleichsfenster, die lautesten des Originals
COMPARISON_OFFSETS = (1, 48, 529, 576, 1105)  # Versätze in Samples, die schlechter passen müssen als 0
COMPARISON_MARGIN_SAMPLES = max(COMPARISON_OFFSETS)  # Rand um jedes Vergleichsfenster der umgewandelten Datei
MINIMUM_SIGNAL_TO_DISTORTION_DECIBELS = 10  # Mindestabstand von Signal zu Abweichung bei Versatz 0
MAXIMUM_DURATION_DIFFERENCE_MILLISECONDS = 100  # Größte erlaubte Abweichung der neuen Länge von der alten

GaplessCase = Literal["lame", "itunes", "none"]  # Quelle der Gapless-Angaben des Originals


@dataclass(frozen=True)
class ItunesGapless:
    priming: int  # Samples vorn, die der Player überspringt
    padding: int  # Samples hinten, die der Player abschneidet
    sample_count: int  # Hörbare Samples


@dataclass(frozen=True)
class ConversionPlan:
    gapless_case: GaplessCase  # Quelle der Gapless-Angaben des Originals
    should_write_xing: bool  # Ob ffmpeg einen Info-Kopf mit LAME-Tag schreibt
    first_audible_sample: int  # Erstes Roh-Sample, das ein Player vom Original spielt
    end_sample: int | None  # Erstes nicht mehr übernommenes Roh-Sample des Originals, None bis zum Ende
    timeline_shift_samples: int  # Versatz der Roh-Samples der neuen Datei gegenüber dem Original, nur bei iTunes-Priming unter 576
    itunes_gapless: ItunesGapless | None  # iTunSMPB-Angaben des Originals, die neue Datei bekommt sie um den Versatz angepasst
    sample_rate: int  # Abtastrate in Hz
    channel_count: int  # Anzahl der Kanäle
    source_frame_count: int  # Musik-Frames des Originals

    @property
    def encoder_start_sample(self) -> int:
        """Erstes Roh-Sample des Originals, das der Encoder bekommt"""
        return RAW_TIMELINE_OFFSET_SAMPLES - self.timeline_shift_samples


@dataclass(frozen=True)
class ConvertedMp3:
    path: Path  # Umgewandelte Datei im Arbeitsordner
    sha256: str  # SHA-256 der umgewandelten Datei
    duration_milliseconds: int  # Länge der umgewandelten Datei laut mutagen
    gapless_case: GaplessCase  # Quelle der Gapless-Angaben des Originals
    signal_to_distortion_decibels: float  # Abstand von Signal zu Abweichung bei Versatz 0


class Mp3ConversionFailed(Exception):
    def __init__(self, reason: str, detail: str | None = None) -> None:
        super().__init__(reason)
        self.reason = reason  # fester Grund für Log und Fehlerliste, z. B. gapless_unsupported
        self.detail = detail  # Zusatztext nur fürs Log, z. B. das Ende des ffmpeg-Logs


class ComparisonWindow(NamedTuple):
    energy: float  # Summe der quadrierten Samples
    index: int  # Lage im Raster der Vergleichsfenster
    content: bytes  # Roh-Samples des Originals als f32le


class LoudestWindows:
    def __init__(self, first_byte: int, window_bytes: int, window_count: int) -> None:
        self.first_byte = first_byte  # Anfang des ersten Fensters im Stream
        self.window_bytes = window_bytes  # Länge eines Fensters
        self.window_count = window_count  # Fenster im Raster, ohne Überlappung
        self.completed_count = 0  # Schon ganz gelesene Fenster
        self.current_window = bytearray()  # Inhalt des angefangenen Fensters
        self.kept_windows: list[ComparisonWindow] = []  # Bisher lauteste Fenster, lautestes zuerst

    def add_chunk(self, chunk: bytes, chunk_start: int) -> None:
        grid_end = self.first_byte + self.window_count * self.window_bytes
        self.current_window += slice_range(chunk, chunk_start, self.first_byte, grid_end)
        while len(self.current_window) >= self.window_bytes:
            window = bytes(self.current_window[: self.window_bytes])
            del self.current_window[: self.window_bytes]
            self.keep_if_loud(window)

    def keep_if_loud(self, window: bytes) -> None:
        samples = read_samples(window)
        self.kept_windows.append(ComparisonWindow(math.sumprod(samples, samples), self.completed_count, window))
        self.kept_windows.sort(key=lambda kept_window: kept_window.energy, reverse=True)
        del self.kept_windows[COMPARISON_WINDOW_COUNT:]
        self.completed_count += 1

    def select_windows(self) -> list[ComparisonWindow]:
        """Gibt die lautesten Fenster in zeitlicher Reihenfolge zurück"""
        return sorted(self.kept_windows, key=lambda kept_window: kept_window.index)


class ByteRanges:
    def __init__(self, ranges: list[tuple[int, int]]) -> None:
        self.ranges = ranges  # Gesuchte Bytebereiche [Anfang, Ende) im Stream
        self.contents = [bytearray() for _ in ranges]  # Bisher gelesener Inhalt je Bereich

    def add_chunk(self, chunk: bytes, chunk_start: int) -> None:
        """Hängt die Teile von [chunk] an, die in einen der Bereiche fallen"""
        for content, (start, end) in zip(self.contents, self.ranges, strict=True):
            content += slice_range(chunk, chunk_start, start, end)

    @property
    def is_complete(self) -> bool:
        """Ob jeder Bereich ganz gelesen ist"""
        return all(len(content) == end - start for content, (start, end) in zip(self.contents, self.ranges, strict=True))


# Umwandlung


def convert_to_constant_bitrate(
    source_path: Path,
    folder: Path,
    source_duration_milliseconds: int,
    latest_rehearsal_mark_milliseconds: int | None,
    ffmpeg_command: tuple[str, ...] = FFMPEG_COMMAND,
    cancel_event: threading.Event | None = None,
) -> ConvertedMp3 | None:
    if cancel_event is None:
        cancel_event = threading.Event()
    source_scan = scan_file(source_path, "invalid_mp3")
    if not source_scan.is_variable_bitrate:
        return None
    plan = plan_conversion(source_scan, read_itunes_gapless(source_path))
    output_path = folder / OUTPUT_FILE_NAME
    window_starts, reference_windows = encode_file(source_path, output_path, plan, ffmpeg_command, cancel_event)
    output_scan = scan_file(output_path, "output_mismatch")
    check_output_format(output_scan, plan)
    if plan.gapless_case == "none":
        output_scan = fit_frame_count(output_path, output_scan, plan)
    expected_itunes_gapless = None
    if plan.itunes_gapless is not None:
        expected_itunes_gapless = adjust_itunes_gapless(plan.itunes_gapless, plan, output_scan)
        write_itunes_gapless(output_path, expected_itunes_gapless)
    check_gapless_info(output_path, output_scan, plan, expected_itunes_gapless)
    converted_windows = decode_windows(output_path, plan, window_starts, ffmpeg_command, cancel_event)
    signal_to_distortion = check_offset(reference_windows, converted_windows, plan.channel_count)
    duration_milliseconds = measure_duration(output_path)
    expected_duration_milliseconds = find_expected_duration(source_scan, source_duration_milliseconds)
    if abs(duration_milliseconds - expected_duration_milliseconds) > MAXIMUM_DURATION_DIFFERENCE_MILLISECONDS:
        raise Mp3ConversionFailed("length_mismatch", f"{expected_duration_milliseconds} ms → {duration_milliseconds} ms")
    if latest_rehearsal_mark_milliseconds is not None and latest_rehearsal_mark_milliseconds > duration_milliseconds:
        raise Mp3ConversionFailed("rehearsal_mark_beyond_end")
    return ConvertedMp3(
        path=output_path,
        sha256=compute_file_sha256(output_path),
        duration_milliseconds=duration_milliseconds,
        gapless_case=plan.gapless_case,
        signal_to_distortion_decibels=signal_to_distortion,
    )


def scan_file(path: Path, failure_reason: str) -> Mp3BitrateScan:
    try:
        with path.open("rb") as file:
            return scan_mp3_bitrates(file)
    except InvalidMp3Frames as error:
        raise Mp3ConversionFailed(failure_reason, str(error)) from None


def plan_conversion(scan: Mp3BitrateScan, itunes_gapless: ItunesGapless | None) -> ConversionPlan:
    if scan.sample_rate < MINIMUM_SAMPLE_RATE:
        raise Mp3ConversionFailed("sample_rate_unsupported", f"{scan.sample_rate} Hz")
    raw_sample_count = scan.frame_count * MPEG1_SAMPLES_PER_FRAME
    lame_tag = scan.lame_tag
    gapless_case: GaplessCase = "none"
    first_audible_sample = 0
    end_sample = None
    timeline_shift_samples = 0
    if lame_tag is not None and lame_tag.identifier.startswith(KNOWN_ENCODER_PREFIXES):
        sample_count = raw_sample_count - lame_tag.delay - lame_tag.padding
        if lame_tag.delay != LAME_ENCODER_DELAY_SAMPLES or sample_count <= 0:
            raise Mp3ConversionFailed("gapless_unsupported", f"{lame_tag.identifier}, Delay {lame_tag.delay}")
        if itunes_gapless is not None and (itunes_gapless.priming != lame_tag.delay or itunes_gapless.sample_count != sample_count):
            raise Mp3ConversionFailed("gapless_unsupported", "LAME-Tag und iTunSMPB widersprechen sich")
        gapless_case = "lame"
        first_audible_sample = RAW_TIMELINE_OFFSET_SAMPLES
        end_sample = RAW_TIMELINE_OFFSET_SAMPLES + sample_count
    elif lame_tag is not None and (lame_tag.delay or lame_tag.padding):
        raise Mp3ConversionFailed("gapless_unsupported", f"unbekannter Encoder {lame_tag.identifier}")
    elif itunes_gapless is not None:
        gapless_case = "itunes"
        first_audible_sample = itunes_gapless.priming + DECODER_DELAY_SAMPLES
        end_sample = first_audible_sample + itunes_gapless.sample_count
        timeline_shift_samples = max(LAME_ENCODER_DELAY_SAMPLES - itunes_gapless.priming, 0)
        if itunes_gapless.sample_count <= 0 or end_sample > raw_sample_count:
            raise Mp3ConversionFailed("gapless_unsupported", "iTunSMPB passt nicht zur Länge")
    return ConversionPlan(
        gapless_case=gapless_case,
        should_write_xing=gapless_case == "lame",
        first_audible_sample=first_audible_sample,
        end_sample=end_sample,
        timeline_shift_samples=timeline_shift_samples,
        itunes_gapless=itunes_gapless,
        sample_rate=scan.sample_rate,
        channel_count=1 if scan.is_mono else 2,
        source_frame_count=scan.frame_count,
    )


def encode_file(
    source_path: Path,
    output_path: Path,
    plan: ConversionPlan,
    ffmpeg_command: tuple[str, ...],
    cancel_event: threading.Event,
) -> tuple[list[int], list[bytes]]:
    sample_bytes = BYTES_PER_SAMPLE * plan.channel_count
    first_window_start, window_count = find_window_grid(plan)
    loudest_windows = LoudestWindows(first_window_start * sample_bytes, COMPARISON_WINDOW_SAMPLES * sample_bytes, window_count)
    lead_in_start = min(plan.first_audible_sample, plan.encoder_start_sample)
    lead_in = ByteRanges([(lead_in_start * sample_bytes, plan.encoder_start_sample * sample_bytes)])
    forward_range = (plan.encoder_start_sample * sample_bytes, sys.maxsize if plan.end_sample is None else plan.end_sample * sample_bytes)
    commands = [[*ffmpeg_command, *build_decode_arguments(source_path)], [*ffmpeg_command, *build_ffmpeg_arguments(plan, output_path)]]
    decoded_bytes = run_ffmpeg(commands, output_path.parent / LOG_FILE_NAME, [loudest_windows, lead_in], cancel_event, forward_range)
    if plan.end_sample is not None and decoded_bytes < forward_range[1]:
        raise Mp3ConversionFailed("length_mismatch", "Original kürzer als seine Gapless-Angaben")
    if not output_path.exists() or loudest_windows.completed_count < window_count:
        raise Mp3ConversionFailed("ffmpeg_failed", "Ausgabe fehlt oder ist zu kurz")
    check_lead_in(bytes(lead_in.contents[0]))
    selected_windows = loudest_windows.select_windows()
    window_starts = [first_window_start + window.index * COMPARISON_WINDOW_SAMPLES for window in selected_windows]
    return window_starts, [window.content for window in selected_windows]


def find_window_grid(plan: ConversionPlan) -> tuple[int, int]:
    comparison_end = plan.end_sample if plan.end_sample is not None else plan.source_frame_count * MPEG1_SAMPLES_PER_FRAME
    first_start = plan.encoder_start_sample + COMPARISON_MARGIN_SAMPLES
    window_count = (comparison_end - COMPARISON_MARGIN_SAMPLES - first_start) // COMPARISON_WINDOW_SAMPLES
    if window_count < 1:
        raise Mp3ConversionFailed("too_short")
    return first_start, window_count


def build_decode_arguments(path: Path) -> list[str]:
    """Gibt die ffmpeg-Argumente zurück, die [path] ohne Kürzung als f32le auf stdout dekodieren"""
    return ["-nostdin", "-loglevel", "error", "-flags2", "+skip_manual", "-i", str(path), "-map", "0:a:0", "-f", "f32le", "-"]


def build_ffmpeg_arguments(plan: ConversionPlan, output_path: Path) -> list[str]:
    arguments = ["-nostdin", "-loglevel", "error", "-f", "f32le", "-ar", str(plan.sample_rate), "-ac", str(plan.channel_count), "-i", "-"]
    arguments += ["-map_metadata", "-1", "-c:a", "libmp3lame", "-b:a", f"{TARGET_KILOBITS_PER_SECOND}k", "-threads", "1"]
    arguments += ["-write_xing", "1" if plan.should_write_xing else "0"]
    if plan.should_write_xing:
        arguments += ["-metadata:s:a:0", f"encoder={TARGET_ENCODER_IDENTIFIER}"]
    return [*arguments, "-id3v2_version", "3", str(output_path)]


def check_lead_in(lead_in: bytes) -> None:
    peak = max((abs(sample) for sample in read_samples(lead_in)), default=0.0)
    if peak > MAXIMUM_LEAD_IN_PEAK:
        raise Mp3ConversionFailed("leading_audio_cut", f"{20 * math.log10(peak):.1f} dBFS vor Sample {RAW_TIMELINE_OFFSET_SAMPLES}")


def check_output_format(output_scan: Mp3BitrateScan, plan: ConversionPlan) -> None:
    has_expected_format = (
        output_scan.bitrates == frozenset({TARGET_KILOBITS_PER_SECOND})
        and output_scan.sample_rate == plan.sample_rate
        and output_scan.is_mono == (plan.channel_count == 1)
    )
    if not has_expected_format:
        raise Mp3ConversionFailed("output_mismatch", f"{sorted(output_scan.bitrates)} kbit/s, {output_scan.sample_rate} Hz")


def fit_frame_count(output_path: Path, output_scan: Mp3BitrateScan, plan: ConversionPlan) -> Mp3BitrateScan:
    if output_scan.frame_count < plan.source_frame_count:
        raise Mp3ConversionFailed("frame_count_mismatch", f"{plan.source_frame_count} → {output_scan.frame_count} Frames")
    if output_scan.frame_count == plan.source_frame_count:
        return output_scan
    cut_surplus_frames(output_path, plan.source_frame_count)
    return scan_file(output_path, "output_mismatch")


def cut_surplus_frames(output_path: Path, frame_count: int) -> None:
    mp3_bytes = output_path.read_bytes()
    position = find_first_frame(mp3_bytes, skip_id3v2_tags(mp3_bytes))
    for _ in range(frame_count):
        header = read_frame_header(mp3_bytes, position)
        if header is None:
            raise Mp3ConversionFailed("output_mismatch", "Frames nicht lückenlos")
        position += header.frame_bytes
    with output_path.open("r+b") as file:
        file.truncate(position)


def adjust_itunes_gapless(itunes_gapless: ItunesGapless, plan: ConversionPlan, output_scan: Mp3BitrateScan) -> ItunesGapless:
    priming = itunes_gapless.priming + plan.timeline_shift_samples
    padding = output_scan.frame_count * MPEG1_SAMPLES_PER_FRAME - priming - itunes_gapless.sample_count
    if padding < 0:
        raise Mp3ConversionFailed("gapless_unsupported", "negatives Padding")
    return replace(itunes_gapless, priming=priming, padding=padding)


def check_gapless_info(
    output_path: Path,
    output_scan: Mp3BitrateScan,
    plan: ConversionPlan,
    expected_itunes_gapless: ItunesGapless | None,
) -> None:
    itunes_gapless = read_itunes_gapless(output_path)
    lame_tag = output_scan.lame_tag
    if plan.gapless_case == "lame":
        expected_sample_count = plan.end_sample - RAW_TIMELINE_OFFSET_SAMPLES
        is_expected = (
            itunes_gapless == expected_itunes_gapless
            and lame_tag is not None
            and lame_tag.identifier == TARGET_ENCODER_IDENTIFIER
            and lame_tag.delay == LAME_ENCODER_DELAY_SAMPLES
            and output_scan.frame_count * MPEG1_SAMPLES_PER_FRAME - lame_tag.delay - lame_tag.padding == expected_sample_count
        )
    else:
        is_expected = not output_scan.has_bitrate_header and itunes_gapless == expected_itunes_gapless
    if not is_expected:
        raise Mp3ConversionFailed("output_mismatch", f"Gapless-Angaben fehlen: {lame_tag}, {itunes_gapless}")


def decode_windows(
    output_path: Path,
    plan: ConversionPlan,
    window_starts: list[int],
    ffmpeg_command: tuple[str, ...],
    cancel_event: threading.Event,
) -> list[bytes]:
    sample_bytes = BYTES_PER_SAMPLE * plan.channel_count
    converted_starts = [start + plan.timeline_shift_samples for start in window_starts]
    windows = ByteRanges(
        [
            ((start - COMPARISON_MARGIN_SAMPLES) * sample_bytes, (start + COMPARISON_WINDOW_SAMPLES + COMPARISON_MARGIN_SAMPLES) * sample_bytes)
            for start in converted_starts
        ]
    )
    commands = [[*ffmpeg_command, *build_decode_arguments(output_path)]]
    run_ffmpeg(commands, output_path.parent / LOG_FILE_NAME, [windows], cancel_event)
    if not windows.is_complete:
        raise Mp3ConversionFailed("output_mismatch", "Ausgabe kürzer als das Original")
    return [bytes(content) for content in windows.contents]


def check_offset(reference_windows: list[bytes], converted_windows: list[bytes], channel_count: int) -> float:
    reference_samples = [read_samples(window) for window in reference_windows]
    converted_samples = [read_samples(window) for window in converted_windows]
    signal_to_distortion = measure_signal_to_distortion(reference_samples, converted_samples, 0, channel_count)
    for offset in COMPARISON_OFFSETS:
        for signed_offset in (offset, -offset):
            shifted_signal_to_distortion = measure_signal_to_distortion(reference_samples, converted_samples, signed_offset, channel_count)
            if shifted_signal_to_distortion >= signal_to_distortion:
                raise Mp3ConversionFailed("offset_mismatch", f"Versatz {signed_offset} passt mindestens so gut wie 0")
    if signal_to_distortion < MINIMUM_SIGNAL_TO_DISTORTION_DECIBELS:
        raise Mp3ConversionFailed("offset_mismatch", f"{signal_to_distortion:.1f} dB bei Versatz 0")
    return signal_to_distortion


def read_samples(window: bytes) -> array:
    samples = array("f")
    samples.frombytes(window)
    return samples


def measure_signal_to_distortion(
    reference_windows: list[array],
    converted_windows: list[array],
    offset_samples: int,
    channel_count: int,
) -> float:
    signal_energy = 0.0
    distortion_energy = 0.0
    shift = (COMPARISON_MARGIN_SAMPLES + offset_samples) * channel_count
    for reference, converted in zip(reference_windows, converted_windows, strict=True):
        shifted = converted[shift : shift + len(reference)]
        signal_energy += math.fsum(sample * sample for sample in reference)
        distortion_energy += math.fsum((sample - other) ** 2 for sample, other in zip(reference, shifted, strict=True))
    if signal_energy == 0:
        return -math.inf
    if distortion_energy == 0:
        return math.inf
    return 10 * math.log10(signal_energy / distortion_energy)


def measure_duration(output_path: Path) -> int:
    try:
        with output_path.open("rb") as file:
            return read_mp3_duration_milliseconds(file)
    except InvalidFileContent as error:
        raise Mp3ConversionFailed("output_mismatch", str(error)) from None


def find_expected_duration(source_scan: Mp3BitrateScan, source_duration_milliseconds: int) -> int:
    """Gibt die Länge zurück, die die umgewandelte Datei haben muss
    Ohne Xing- oder VBRI-Kopf hat mutagen die Länge in der DB nur geschätzt, dann zählen die Frames"""
    frame_duration_milliseconds = round(source_scan.frame_count * MPEG1_SAMPLES_PER_FRAME * 1000 / source_scan.sample_rate)
    return source_duration_milliseconds if source_scan.has_bitrate_header else frame_duration_milliseconds


def compute_file_sha256(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as file:
        while chunk := file.read(SHA256_CHUNK_BYTES):
            hasher.update(chunk)
    return hasher.hexdigest()


# Gapless-Angaben


def read_itunes_gapless(path: Path) -> ItunesGapless | None:
    try:
        tags = ID3(path)
    except ID3NoHeaderError:
        return None
    except MutagenError as error:
        raise Mp3ConversionFailed("gapless_unsupported", f"ID3 nicht lesbar: {error}") from None
    texts = {frame.text[0] for frame in tags.getall("COMM") if frame.desc == ITUNES_GAPLESS_DESCRIPTION and frame.text}
    if not texts:
        return None
    match = ITUNES_GAPLESS_PATTERN.match(texts.pop())
    if match is None or texts:
        raise Mp3ConversionFailed("gapless_unsupported", "iTunSMPB ungültig oder mehrfach")
    return ItunesGapless(priming=int(match[1], 16), padding=int(match[2], 16), sample_count=int(match[3], 16))


def write_itunes_gapless(path: Path, itunes_gapless: ItunesGapless) -> None:
    try:
        tags = ID3(path)
    except ID3NoHeaderError:
        tags = ID3()
    tags.delall(f"COMM:{ITUNES_GAPLESS_DESCRIPTION}")
    tags.add(COMM(encoding=0, lang="eng", desc=ITUNES_GAPLESS_DESCRIPTION, text=[format_itunes_gapless(itunes_gapless)]))
    tags.save(path, v2_version=3)


def format_itunes_gapless(itunes_gapless: ItunesGapless) -> str:
    """Gibt den iTunSMPB-Text mit Priming, Padding und Sample-Zahl in Hex zurück"""
    fields = f" 00000000 {itunes_gapless.priming:08X} {itunes_gapless.padding:08X} {itunes_gapless.sample_count:016X}"
    return fields + " 00000000" * ITUNES_GAPLESS_TRAILING_FIELDS


# ffmpeg


def run_ffmpeg(
    commands: list[list[str]],
    log_path: Path,
    collectors: list[LoudestWindows | ByteRanges],
    cancel_event: threading.Event,
    forward_range: tuple[int, int] | None = None,
) -> int:
    if cancel_event.is_set():
        raise Mp3ConversionFailed("cancelled")
    with log_path.open("wb") as log_file:
        processes = start_processes(commands, log_file)
        is_finished = threading.Event()
        has_timed_out = threading.Event()
        watcher = threading.Thread(target=watch_processes, args=(processes, cancel_event, is_finished, has_timed_out))
        watcher.start()
        try:
            decoded_bytes = pump_samples(processes, collectors, forward_range)
        finally:
            exit_codes = [process.wait() for process in processes]
            is_finished.set()
            watcher.join()
    if cancel_event.is_set():
        raise Mp3ConversionFailed("cancelled")
    if has_timed_out.is_set():
        raise Mp3ConversionFailed("ffmpeg_timeout")
    if any(exit_codes):
        raise Mp3ConversionFailed("ffmpeg_failed", read_log_tail(log_path))
    return decoded_bytes


def start_processes(commands: list[list[str]], log_file: BinaryIO) -> list[subprocess.Popen]:
    processes: list[subprocess.Popen] = []
    try:
        for index, command in enumerate(commands):
            is_encoder = index > 0
            processes.append(
                subprocess.Popen(
                    command,
                    stdin=subprocess.PIPE if is_encoder else subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL if is_encoder else subprocess.PIPE,
                    stderr=log_file,
                )
            )
    except OSError as error:
        stop_processes(processes)
        for process in processes:
            process.communicate()
        raise Mp3ConversionFailed("ffmpeg_failed", f"ffmpeg nicht startbar: {error}") from None
    return processes


def watch_processes(
    processes: list[subprocess.Popen],
    cancel_event: threading.Event,
    is_finished: threading.Event,
    has_timed_out: threading.Event,
) -> None:
    deadline = time.monotonic() + FFMPEG_TIMEOUT_SECONDS
    while not is_finished.wait(WATCH_INTERVAL_SECONDS):
        if time.monotonic() >= deadline:
            has_timed_out.set()
        if has_timed_out.is_set() or cancel_event.is_set():
            stop_processes(processes)
            return


def stop_processes(processes: list[subprocess.Popen]) -> None:
    """Beendet alle noch laufenden [processes] sofort"""
    for process in processes:
        process.kill()


def pump_samples(
    processes: list[subprocess.Popen],
    collectors: list[LoudestWindows | ByteRanges],
    forward_range: tuple[int, int] | None,
) -> int:
    decoded = processes[0].stdout
    encoder_input = processes[-1].stdin if forward_range is not None else None
    position = 0
    try:
        while chunk := decoded.read(READ_CHUNK_BYTES):
            if encoder_input is not None:
                encoder_input.write(slice_range(chunk, position, *forward_range))
            for collector in collectors:
                collector.add_chunk(chunk, position)
            position += len(chunk)
        if encoder_input is not None:
            encoder_input.close()
    except BrokenPipeError:
        stop_processes(processes)
    except BaseException:
        stop_processes(processes)
        raise
    finally:
        decoded.close()
        if encoder_input is not None:
            with suppress(BrokenPipeError):
                encoder_input.close()
    return position


def slice_range(chunk: bytes, chunk_start: int, start: int, end: int) -> bytes:
    """Gibt den Teil von [chunk] zurück, der im Bytebereich [start, end) des ganzen Streams liegt"""
    return chunk[max(start - chunk_start, 0) : max(end - chunk_start, 0)]


def read_log_tail(log_path: Path) -> str:
    """Gibt das Ende des ffmpeg-Logs für die Fehlermeldung zurück"""
    return log_path.read_bytes()[-LOG_TAIL_BYTES:].decode("utf-8", "replace").strip()
