# Standardbibliothek
import json
import math
from pathlib import Path
import sys
import time

SAMPLES_PER_FRAME = 1152  # Samples je MPEG-1-Layer-III-Frame
LAME_DELAY = 576  # Encoder-Delay, das im LAME-Tag steht
DECODER_DELAY = 529  # Verzögerung des Decoders vor dem ersten Sample
RAW_TIMELINE_OFFSET = LAME_DELAY + DECODER_DELAY  # Encoder- und Decoder-Delay vor dem ersten Sample
BYTES_PER_SAMPLE = 4  # Länge eines f32le-Samples
FRAME_HEADER_BYTES = 4  # Länge eines MPEG-Frame-Kopfs
FRAME_NUMBER_BYTES = 4  # Länge der Frame-Nummer direkt hinter dem Kopf jedes Musik-Frames
ID3V2_HEADER_BYTES = 10  # Länge des ID3v2-Kopfs
BITRATE_INDEXES = {128: 9, 192: 11, 256: 13, 320: 14}  # Bitraten-Index je kbit/s, MPEG-1 Layer III
SAMPLE_RATE_INDEXES = {44100: 0, 48000: 1, 32000: 2}  # Abtastraten-Index je Hz, MPEG-1
XING_TAGS = (b"Xing", b"Info")  # Kennungen eines Xing- bzw. Info-Kopfs
XING_FIELDS = bytes([0, 0, 0, 0x0F])  # Xing-Flags für Frames, Bytes, TOC und Qualität
XING_FIELD_BYTES = 4 + 4 + 100 + 4  # Länge der Xing-Felder hinter den Flags bei Flags 0x0F
LAME_FIELDS_BEFORE_DELAY_BYTES = 9 + 12  # Encoder-Kennung und Felder bis zum Delay im LAME-Tag


def main() -> None:
    settings = json.loads(Path(sys.argv[1]).read_text())
    arguments = sys.argv[2:]
    time.sleep(settings.get("sleep_seconds", 0))
    if "-c:a" in arguments:
        encode(settings, arguments)
    else:
        decode(settings, arguments)


def decode(settings: dict, arguments: list[str]) -> None:
    if settings.get("decode_exit_code"):
        sys.exit(settings["decode_exit_code"])
    input_path = Path(read_argument(arguments, "-i"))
    mp3_bytes = input_path.read_bytes()
    raw_bytes = Path(f"{input_path}.raw").read_bytes()
    first_frame = skip_id3v2_tag(mp3_bytes)
    is_mono = mp3_bytes[first_frame + 3] >> 6 == 0b11
    sample_bytes = BYTES_PER_SAMPLE * (1 if is_mono else 2)
    frame_raw_bytes = SAMPLES_PER_FRAME * sample_bytes
    decoded_bytes = b"".join(raw_bytes[number * frame_raw_bytes : (number + 1) * frame_raw_bytes] for number in read_frame_numbers(mp3_bytes, first_frame))
    if "+skip_manual" not in arguments:
        leading_samples, trailing_samples = read_gapless_trim(mp3_bytes, first_frame)
        decoded_bytes = decoded_bytes[leading_samples * sample_bytes : len(decoded_bytes) - trailing_samples * sample_bytes]
    sys.stdout.buffer.write(decoded_bytes)


def skip_id3v2_tag(mp3_bytes: bytes) -> int:
    if not mp3_bytes.startswith(b"ID3"):
        return 0
    size_bytes = mp3_bytes[6:ID3V2_HEADER_BYTES]
    return ID3V2_HEADER_BYTES + (size_bytes[0] << 21 | size_bytes[1] << 14 | size_bytes[2] << 7 | size_bytes[3])


def read_frame_numbers(mp3_bytes: bytes, first_frame: int) -> list[int]:
    kilobits_by_index = {index: kilobits for kilobits, index in BITRATE_INDEXES.items()}
    sample_rates_by_index = {index: sample_rate for sample_rate, index in SAMPLE_RATE_INDEXES.items()}
    frame_numbers = []
    position = first_frame
    while position + FRAME_HEADER_BYTES + FRAME_NUMBER_BYTES <= len(mp3_bytes):
        third_byte = mp3_bytes[position + 2]
        frame_bytes = SAMPLES_PER_FRAME // 8 * kilobits_by_index[third_byte >> 4] * 1000 // sample_rates_by_index[(third_byte >> 2) & 0b11]
        if position != first_frame or read_xing_position(mp3_bytes, position) is None:
            frame_numbers.append(int.from_bytes(mp3_bytes[position + FRAME_HEADER_BYTES : position + FRAME_HEADER_BYTES + FRAME_NUMBER_BYTES], "big"))
        position += frame_bytes
    return frame_numbers


def read_xing_position(mp3_bytes: bytes, position: int) -> int | None:
    is_mono = mp3_bytes[position + 3] >> 6 == 0b11
    xing_position = position + FRAME_HEADER_BYTES + (17 if is_mono else 32)
    return xing_position if mp3_bytes[xing_position : xing_position + 4] in XING_TAGS else None


def read_gapless_trim(mp3_bytes: bytes, first_frame: int) -> tuple[int, int]:
    xing_position = read_xing_position(mp3_bytes, first_frame)
    if xing_position is None:
        return 0, 0
    delay_position = xing_position + 8 + XING_FIELD_BYTES + LAME_FIELDS_BEFORE_DELAY_BYTES
    delay_and_padding = int.from_bytes(mp3_bytes[delay_position : delay_position + 3], "big")
    delay, padding = delay_and_padding >> 12, delay_and_padding & 0xFFF
    if not delay:
        return 0, 0
    return delay + DECODER_DELAY, max(padding - DECODER_DELAY, 0)


def encode(settings: dict, arguments: list[str]) -> None:
    input_bytes = sys.stdin.buffer.read()
    if settings.get("encode_exit_code"):
        sys.exit(settings["encode_exit_code"])
    sample_rate = int(read_argument(arguments, "-ar"))
    channel_count = int(read_argument(arguments, "-ac"))
    output_path = Path(arguments[-1])
    sample_bytes = BYTES_PER_SAMPLE * channel_count
    sample_count = len(input_bytes) // sample_bytes
    leading_samples = RAW_TIMELINE_OFFSET + settings.get("shift_samples", 0)
    frame_count = math.ceil((leading_samples + sample_count) / SAMPLES_PER_FRAME) + settings.get("flush_frame_count", 1)
    raw_bytes = bytes(leading_samples * sample_bytes) + input_bytes
    raw_bytes = raw_bytes[: frame_count * SAMPLES_PER_FRAME * sample_bytes]
    raw_bytes += bytes(frame_count * SAMPLES_PER_FRAME * sample_bytes - len(raw_bytes))
    kilobits_per_second = settings.get("kilobits_per_second", 320)
    mode_bits = 0b11 << 6 if channel_count == 1 else 0
    header = bytes([0xFF, 0xFB, BITRATE_INDEXES[kilobits_per_second] << 4 | SAMPLE_RATE_INDEXES[sample_rate] << 2, mode_bits])
    frame_bytes = SAMPLES_PER_FRAME // 8 * kilobits_per_second * 1000 // sample_rate
    frames = b"".join(header + number.to_bytes(FRAME_NUMBER_BYTES, "big").ljust(frame_bytes - len(header), b"\x00") for number in range(frame_count))
    if read_argument(arguments, "-write_xing") == "1":
        identifier = "Lavc61.19"
        if "-metadata:s:a:0" in arguments and not settings.get("should_ignore_encoder_metadata"):
            identifier = read_argument(arguments, "-metadata:s:a:0").removeprefix("encoder=")
        padding = frame_count * SAMPLES_PER_FRAME - LAME_DELAY - sample_count + settings.get("padding_error", 0)
        side_information = bytes(17 if channel_count == 1 else 32)
        xing = b"Info" + XING_FIELDS + frame_count.to_bytes(4, "big") + len(frames).to_bytes(4, "big") + bytes(XING_FIELD_BYTES - 8)
        lame = identifier.encode().ljust(9, b"\x00")[:9] + bytes(LAME_FIELDS_BEFORE_DELAY_BYTES - 9) + (LAME_DELAY << 12 | padding).to_bytes(3, "big")
        frames = header + (side_information + xing + lame).ljust(frame_bytes - len(header), b"\x00") + frames
    output_path.write_bytes(frames)
    Path(f"{output_path}.raw").write_bytes(raw_bytes)


def read_argument(arguments: list[str], name: str) -> str:
    """Gibt den Wert hinter der Option [name] zurück"""
    return arguments[arguments.index(name) + 1]


if __name__ == "__main__":
    main()
