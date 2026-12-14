# Standardbibliothek
from dataclasses import dataclass
from typing import BinaryIO

ID3V2_HEADER_BYTES = 10  # Länge des ID3v2-Kopfs und seines Footers
ID3V2_FOOTER_FLAG = 0x10  # Flag-Bit für einen Footer hinter dem ID3v2-Tag
FRAME_HEADER_BYTES = 4  # Länge eines MPEG-Frame-Kopfs
MPEG1_VERSION = 0b11  # Versionsbits von MPEG-1
LAYER_3 = 0b01  # Layer-Bits von Layer III
MONO_CHANNEL_MODE = 0b11  # Kanalmodus-Bits von Mono
FREE_BITRATE_INDEX = 0  # Bitraten-Index des freien Formats, nicht unterstützt
BAD_BITRATE_INDEX = 15  # Ungültiger Bitraten-Index
RESERVED_SAMPLE_RATE_INDEX = 3  # Reservierter Abtastraten-Index
MPEG1_SAMPLES_PER_FRAME = 1152  # Samples je Layer-III-Frame bei MPEG-1
MPEG2_SAMPLES_PER_FRAME = 576  # Samples je Layer-III-Frame bei MPEG-2 und 2.5
MPEG1_BITRATES = (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)  # kbit/s je Index, MPEG-1
MPEG2_BITRATES = (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)  # kbit/s je Index, MPEG-2 und 2.5
BITRATES_BY_VERSION = {MPEG1_VERSION: MPEG1_BITRATES, 0b10: MPEG2_BITRATES, 0b00: MPEG2_BITRATES}  # kbit/s-Tabelle je Versionsbits, Layer III
SAMPLE_RATES_BY_VERSION = {  # Abtastraten in Hz je Index und Version
    MPEG1_VERSION: (44100, 48000, 32000),
    0b10: (22050, 24000, 16000),
    0b00: (11025, 12000, 8000),
}
SIDE_INFORMATION_BYTES = {  # Länge der Side-Info je (MPEG-1, Mono), danach steht die Xing-Kennung
    (True, False): 32,
    (True, True): 17,
    (False, False): 17,
    (False, True): 9,
}
XING_TAGS = (b"Xing", b"Info")  # Kennungen eines Xing-Kopfs (VBR) bzw. Info-Kopfs (CBR)
XING_FIELD_BYTES = ((0x01, 4), (0x02, 4), (0x04, 100), (0x08, 4))  # Flag und Länge der optionalen Xing-Felder: Frames, Bytes, TOC, Qualität
LAME_IDENTIFIER_BYTES = 9  # Länge der Encoder-Kennung am Anfang des LAME-Tags
LAME_DELAY_OFFSET = 21  # Abstand von Delay und Padding (zusammen 3 Bytes) zum Anfang des LAME-Tags
VBRI_TAG = b"VBRI"  # Kennung eines VBRI-Kopfs (Fraunhofer)
VBRI_OFFSET = 36  # Abstand der VBRI-Kennung vom Frame-Anfang
MAXIMUM_SYNC_SEARCH_BYTES = 64 * 1024  # Suchbereich für den ersten Frame hinter den Tags


@dataclass(frozen=True)
class LameTag:
    identifier: str  # Encoder-Kennung aus bis zu 9 Zeichen, z. B. LAME3.100 oder Lavf61.7
    delay: int  # Encoder-Delay vorn in Samples
    padding: int  # Padding hinten in Samples


@dataclass(frozen=True)
class Mp3BitrateScan:
    frame_count: int  # Musik-Frames ohne Kopf-Frame
    bitrates: frozenset[int]  # Vorkommende Bitraten der Musik-Frames in kbit/s
    average_kilobits_per_second: int  # Mittlere Bitrate über alle Musik-Frames
    has_bitrate_header: bool  # Ob vorn ein Xing-, Info- oder VBRI-Kopf steht
    sample_rate: int  # Abtastrate des Streams in Hz
    is_mono: bool  # Ob der Stream nur einen Kanal hat
    lame_tag: LameTag | None  # LAME-Tag im Xing- oder Info-Kopf, None ohne

    @property
    def is_variable_bitrate(self) -> bool:
        """Ob die Musik-Frames mehr als eine Bitrate haben (VBR oder ABR)"""
        return len(self.bitrates) > 1


@dataclass(frozen=True)
class Mp3FrameHeader:
    version: int  # Versionsbits (0b11 MPEG-1, 0b10 MPEG-2, 0b00 MPEG-2.5)
    kilobits_per_second: int  # Bitrate des Frames
    sample_rate: int  # Abtastrate in Hz
    is_mono: bool  # Ob der Frame nur einen Kanal hat
    frame_bytes: int  # Länge des ganzen Frames samt Kopf


class InvalidMp3Frames(ValueError):
    pass


def scan_mp3_bitrates(file: BinaryIO) -> Mp3BitrateScan:
    mp3_bytes = file.read()
    position = find_first_frame(mp3_bytes, skip_id3v2_tags(mp3_bytes))
    first_header = read_frame_header(mp3_bytes, position)
    has_bitrate_header = is_bitrate_header_frame(mp3_bytes, position, first_header)
    lame_tag = None
    if has_bitrate_header:
        lame_tag = read_lame_tag(mp3_bytes, position, first_header)
        position += first_header.frame_bytes
    frame_counts_by_bitrate: dict[int, int] = {}
    while position < len(mp3_bytes):
        header = read_frame_header(mp3_bytes, position)
        if header is None or not belongs_to_stream(header, first_header):
            position = find_chained_frame(mp3_bytes, position + 1, len(mp3_bytes), first_header)
            if position == -1:
                break
            continue
        if position + header.frame_bytes > len(mp3_bytes):
            break
        bitrate = header.kilobits_per_second
        frame_counts_by_bitrate[bitrate] = frame_counts_by_bitrate.get(bitrate, 0) + 1
        position += header.frame_bytes
    frame_count = sum(frame_counts_by_bitrate.values())
    if frame_count == 0:
        raise InvalidMp3Frames("ohne Musik-Frames")
    total_kilobits = sum(bitrate * count for bitrate, count in frame_counts_by_bitrate.items())
    return Mp3BitrateScan(
        frame_count=frame_count,
        bitrates=frozenset(frame_counts_by_bitrate),
        average_kilobits_per_second=round(total_kilobits / frame_count),
        has_bitrate_header=has_bitrate_header,
        sample_rate=first_header.sample_rate,
        is_mono=first_header.is_mono,
        lame_tag=lame_tag,
    )


def skip_id3v2_tags(mp3_bytes: bytes) -> int:
    position = 0
    while mp3_bytes.startswith(b"ID3", position) and position + ID3V2_HEADER_BYTES <= len(mp3_bytes):
        size_bytes = mp3_bytes[position + 6 : position + ID3V2_HEADER_BYTES]
        if any(size_byte & 0x80 for size_byte in size_bytes):
            break
        tag_bytes = (size_bytes[0] << 21) | (size_bytes[1] << 14) | (size_bytes[2] << 7) | size_bytes[3]
        has_footer = mp3_bytes[position + 5] & ID3V2_FOOTER_FLAG != 0
        position += ID3V2_HEADER_BYTES + tag_bytes + (ID3V2_HEADER_BYTES if has_footer else 0)
    return position


def find_first_frame(mp3_bytes: bytes, start: int) -> int:
    position = find_chained_frame(mp3_bytes, start, min(len(mp3_bytes), start + MAXIMUM_SYNC_SEARCH_BYTES), None)
    if position == -1:
        raise InvalidMp3Frames("ohne MPEG-Layer-III-Frame am Anfang")
    return position


def find_chained_frame(mp3_bytes: bytes, start: int, end: int, stream_header: Mp3FrameHeader | None) -> int:
    position = mp3_bytes.find(b"\xff", start, end)
    while position != -1:
        header = read_frame_header(mp3_bytes, position)
        if header is not None and (stream_header is None or belongs_to_stream(header, stream_header)):
            next_position = position + header.frame_bytes
            next_header = read_frame_header(mp3_bytes, next_position)
            if next_position == len(mp3_bytes) or (next_header is not None and belongs_to_stream(next_header, header)):
                return position
        position = mp3_bytes.find(b"\xff", position + 1, end)
    return -1


def read_frame_header(mp3_bytes: bytes, position: int) -> Mp3FrameHeader | None:
    if position + FRAME_HEADER_BYTES > len(mp3_bytes):
        return None
    first_byte, second_byte, third_byte, fourth_byte = mp3_bytes[position : position + FRAME_HEADER_BYTES]
    version = (second_byte >> 3) & 0b11
    layer = (second_byte >> 1) & 0b11
    bitrate_index = third_byte >> 4
    sample_rate_index = (third_byte >> 2) & 0b11
    if first_byte != 0xFF or second_byte & 0xE0 != 0xE0 or version not in BITRATES_BY_VERSION or layer != LAYER_3:
        return None
    if bitrate_index in (FREE_BITRATE_INDEX, BAD_BITRATE_INDEX) or sample_rate_index == RESERVED_SAMPLE_RATE_INDEX:
        return None
    kilobits_per_second = BITRATES_BY_VERSION[version][bitrate_index]
    sample_rate = SAMPLE_RATES_BY_VERSION[version][sample_rate_index]
    samples_per_frame = MPEG1_SAMPLES_PER_FRAME if version == MPEG1_VERSION else MPEG2_SAMPLES_PER_FRAME
    padding_bytes = (third_byte >> 1) & 1
    return Mp3FrameHeader(
        version=version,
        kilobits_per_second=kilobits_per_second,
        sample_rate=sample_rate,
        is_mono=fourth_byte >> 6 == MONO_CHANNEL_MODE,
        frame_bytes=samples_per_frame // 8 * kilobits_per_second * 1000 // sample_rate + padding_bytes,
    )


def belongs_to_stream(header: Mp3FrameHeader, stream_header: Mp3FrameHeader) -> bool:
    """Prüft, ob [header] dieselbe MPEG-Version und Abtastrate wie [stream_header] hat"""
    return header.version == stream_header.version and header.sample_rate == stream_header.sample_rate


def is_bitrate_header_frame(mp3_bytes: bytes, position: int, header: Mp3FrameHeader) -> bool:
    """Prüft, ob der Frame an [position] ein Xing-, Info- oder VBRI-Kopf ohne Musik ist"""
    xing_position = compute_xing_position(position, header)
    return mp3_bytes[xing_position : xing_position + 4] in XING_TAGS or mp3_bytes[position + VBRI_OFFSET : position + VBRI_OFFSET + 4] == VBRI_TAG


def compute_xing_position(position: int, header: Mp3FrameHeader) -> int:
    """Gibt die Position der Xing-Kennung im Frame an [position] zurück"""
    return position + FRAME_HEADER_BYTES + SIDE_INFORMATION_BYTES[(header.version == MPEG1_VERSION, header.is_mono)]


def read_lame_tag(mp3_bytes: bytes, position: int, header: Mp3FrameHeader) -> LameTag | None:
    xing_position = compute_xing_position(position, header)
    if mp3_bytes[xing_position : xing_position + 4] not in XING_TAGS:
        return None
    flags = int.from_bytes(mp3_bytes[xing_position + 4 : xing_position + 8], "big")
    lame_position = xing_position + 8
    for flag, field_bytes in XING_FIELD_BYTES:
        if flags & flag:
            lame_position += field_bytes
    if lame_position + LAME_DELAY_OFFSET + 3 > min(position + header.frame_bytes, len(mp3_bytes)):
        return None
    identifier_bytes = mp3_bytes[lame_position : lame_position + LAME_IDENTIFIER_BYTES].rstrip(b"\x00")
    if not identifier_bytes or any(byte < 0x20 or byte > 0x7E for byte in identifier_bytes):
        return None
    delay_and_padding = int.from_bytes(mp3_bytes[lame_position + LAME_DELAY_OFFSET : lame_position + LAME_DELAY_OFFSET + 3], "big")
    return LameTag(identifier=identifier_bytes.decode("ascii"), delay=delay_and_padding >> 12, padding=delay_and_padding & 0xFFF)
