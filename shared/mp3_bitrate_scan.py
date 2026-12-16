# Standardbibliothek
from dataclasses import dataclass
from typing import BinaryIO

ID3V2_HEADER_BYTES = 10  # Länge des ID3v2-Kopfs und seines Footers
ID3V2_FOOTER_FLAG = 0x10  # Flag-Bit für einen Footer hinter dem ID3v2-Tag
FRAME_HEADER_BYTES = 4  # Länge eines MPEG-Frame-Kopfs
MPEG1_VERSION = 0b11  # Versionsbits von MPEG-1
RESERVED_VERSION = 0b01  # Reservierte Versionsbits
LAYER_1 = 0b11  # Layer-Bits von Layer I
LAYER_3 = 0b01  # Layer-Bits von Layer III
RESERVED_LAYER = 0b00  # Reservierte Layer-Bits
MONO_CHANNEL_MODE = 0b11  # Kanalmodus-Bits von Mono
FREE_BITRATE_INDEX = 0  # Bitraten-Index des freien Formats, nicht unterstützt
BAD_BITRATE_INDEX = 15  # Ungültiger Bitraten-Index
RESERVED_SAMPLE_RATE_INDEX = 3  # Reservierter Abtastraten-Index
MPEG1_SAMPLES_PER_FRAME = 1152  # Samples je Layer-III-Frame bei MPEG-1
MPEG2_SAMPLES_PER_FRAME = 576  # Samples je Layer-III-Frame bei MPEG-2 und 2.5
MPEG1_BITRATES = (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)  # kbit/s je Index, MPEG-1
MPEG2_BITRATES = (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)  # kbit/s je Index, MPEG-2 und 2.5
BITRATES_BY_VERSION = {MPEG1_VERSION: MPEG1_BITRATES, 0b10: MPEG2_BITRATES, 0b00: MPEG2_BITRATES}  # kbit/s-Tabelle je Versionsbits, Layer III
MPEG1_LAYER1_BITRATES = (0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448)  # kbit/s je Index, MPEG-1 Layer I
MPEG2_LAYER1_BITRATES = (0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256)  # kbit/s je Index, MPEG-2 und 2.5 Layer I
MPEG1_LAYER2_BITRATES = (0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384)  # kbit/s je Index, MPEG-1 Layer II
LAYER1_BITRATES_BY_VERSION = {MPEG1_VERSION: MPEG1_LAYER1_BITRATES, 0b10: MPEG2_LAYER1_BITRATES, 0b00: MPEG2_LAYER1_BITRATES}  # kbit/s-Tabelle je Versionsbits, Layer I
LAYER2_BITRATES_BY_VERSION = {MPEG1_VERSION: MPEG1_LAYER2_BITRATES, 0b10: MPEG2_BITRATES, 0b00: MPEG2_BITRATES}  # kbit/s-Tabelle je Versionsbits, Layer II
LAYER1_SAMPLES_PER_FRAME = 384  # Samples je Layer-I-Frame
LAYER1_SLOT_BYTES = 4  # Länge eines Slots bei Layer I, Frame-Länge und Padding zählen in Slots
LAYER2_SAMPLES_PER_FRAME = 1152  # Samples je Layer-II-Frame in allen Versionen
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
MAXIMUM_IRREGULARITIES = 2  # Abweichungen hinter dem ersten Frame (fremde Frames, Lücken, Tags, übersprungene Frame-Köpfe), die noch durchgehen
ID3V2_TAG = b"ID3"  # Kennung am Anfang eines ID3v2-Tags
ID3V1_TAG = b"TAG"  # Kennung eines ID3v1-Tags
ID3V1_TAG_BYTES = 128  # Länge eines ID3v1-Tags
APE_TAG = b"APETAGEX"  # Kennung in Kopf und Footer eines APE-Tags
APE_HEADER_BYTES = 32  # Länge von Kopf und Footer eines APE-Tags
APE_VERSIONS = (1000, 2000)  # Versionen von APEv1 und APEv2
APE_HAS_HEADER_FLAG = 0x80000000  # Flag-Bit: das Tag hat einen Kopf
APE_IS_HEADER_FLAG = 0x20000000  # Flag-Bit: dieser Block ist der Kopf, nicht der Footer
MAXIMUM_TAG_PADDING_BYTES = 4096  # Nullbytes hinter der angegebenen Tag-Größe, die noch zum Tag zählen (Padding, das der Tagger nicht mitgezählt hat)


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


@dataclass(frozen=True)
class KnownTag:
    start: int  # Position des ersten Tag-Bytes
    end: int  # Position direkt hinter dem Tag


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
    irregularity_count = 0
    while position < len(mp3_bytes) and irregularity_count <= MAXIMUM_IRREGULARITIES:
        header = read_frame_header(mp3_bytes, position)
        is_stream_header = header is not None and belongs_to_stream(header, first_header)
        if is_stream_header and position + header.frame_bytes <= len(mp3_bytes):
            bitrate = header.kilobits_per_second
            frame_counts_by_bitrate[bitrate] = frame_counts_by_bitrate.get(bitrate, 0) + 1
            position += header.frame_bytes
        elif header is not None and is_followed_by_frame(mp3_bytes, position, header):
            irregularity_count += 1
            position += header.frame_bytes
        else:
            next_position = find_chained_frame(mp3_bytes, position + 1, len(mp3_bytes), None)
            is_truncated_last_frame = is_stream_header and next_position == -1
            gap_end = len(mp3_bytes) if next_position == -1 else next_position
            known_tag = find_known_tag(mp3_bytes, position, gap_end)
            if known_tag is not None and known_tag.start == position:
                irregularity_count += 1
                position = known_tag.end
                continue
            if known_tag is not None:
                gap_end = known_tag.start
            irregularity_count += count_frame_headers(mp3_bytes, position + 1 if is_truncated_last_frame else position, gap_end)
            if gap_end == len(mp3_bytes):
                break
            if not is_truncated_last_frame:
                irregularity_count += 1
            position = gap_end
    if irregularity_count > MAXIMUM_IRREGULARITIES:
        raise InvalidMp3Frames(f"mit mehr als {MAXIMUM_IRREGULARITIES} Abweichungen im Frame-Strom")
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
    tag_end = read_id3v2_tag_end(mp3_bytes, position)
    while tag_end != -1:
        position = tag_end
        tag_end = read_id3v2_tag_end(mp3_bytes, position)
    return position


def read_id3v2_tag_end(mp3_bytes: bytes, position: int) -> int:
    if not mp3_bytes.startswith(ID3V2_TAG, position) or position + ID3V2_HEADER_BYTES > len(mp3_bytes):
        return -1
    size_bytes = mp3_bytes[position + 6 : position + ID3V2_HEADER_BYTES]
    if any(size_byte & 0x80 for size_byte in size_bytes):
        return -1
    tag_bytes = (size_bytes[0] << 21) | (size_bytes[1] << 14) | (size_bytes[2] << 7) | size_bytes[3]
    has_footer = mp3_bytes[position + 5] & ID3V2_FOOTER_FLAG != 0
    return position + ID3V2_HEADER_BYTES + tag_bytes + (ID3V2_HEADER_BYTES if has_footer else 0)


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


def is_followed_by_frame(mp3_bytes: bytes, position: int, header: Mp3FrameHeader) -> bool:
    """Prüft, ob hinter dem Frame an [position] ein gültiger Frame-Kopf oder das Dateiende steht"""
    next_position = position + header.frame_bytes
    return next_position == len(mp3_bytes) or read_frame_header(mp3_bytes, next_position) is not None


def find_known_tag(mp3_bytes: bytes, start: int, end: int) -> KnownTag | None:
    """Gibt das vertrauenswürdige ID3v2- oder APE-Tag zurück, das als erstes zwischen [start] und [end] beginnt"""
    known_tags = [tag for tag in (find_id3v2_tag(mp3_bytes, start, end), find_ape_tag(mp3_bytes, start, end)) if tag is not None]
    return min(known_tags, key=lambda tag: tag.start, default=None)


def find_id3v2_tag(mp3_bytes: bytes, start: int, end: int) -> KnownTag | None:
    position = mp3_bytes.find(ID3V2_TAG, start, end)
    while position != -1:
        tag_end = find_trusted_tag_end(mp3_bytes, read_id3v2_tag_end(mp3_bytes, position))
        if tag_end != -1:
            return KnownTag(start=position, end=tag_end)
        position = mp3_bytes.find(ID3V2_TAG, position + 1, end)
    return None


def find_trusted_tag_end(mp3_bytes: bytes, tag_end: int) -> int:
    if not 0 <= tag_end <= len(mp3_bytes):
        return -1
    bytes_behind_tag = mp3_bytes[tag_end : tag_end + MAXIMUM_TAG_PADDING_BYTES]
    landing_position = tag_end + len(bytes_behind_tag) - len(bytes_behind_tag.lstrip(b"\x00"))
    is_trusted = (
        landing_position == len(mp3_bytes)
        or read_frame_header(mp3_bytes, landing_position) is not None
        or read_id3v2_tag_end(mp3_bytes, landing_position) != -1
        or mp3_bytes.startswith(APE_TAG, landing_position)
        or (landing_position + ID3V1_TAG_BYTES == len(mp3_bytes) and mp3_bytes.startswith(ID3V1_TAG, landing_position))
    )
    return landing_position if is_trusted else -1


def find_ape_tag(mp3_bytes: bytes, start: int, end: int) -> KnownTag | None:
    position = mp3_bytes.find(APE_TAG, start, end)
    while position != -1:
        ape_tag = read_ape_tag(mp3_bytes, position)
        if ape_tag is not None and start <= ape_tag.start < end:
            tag_end = find_trusted_tag_end(mp3_bytes, ape_tag.end)
            if tag_end != -1:
                return KnownTag(start=ape_tag.start, end=tag_end)
        position = mp3_bytes.find(APE_TAG, position + 1, end)
    return None


def read_ape_tag(mp3_bytes: bytes, position: int) -> KnownTag | None:
    if position + APE_HEADER_BYTES > len(mp3_bytes) or not mp3_bytes.startswith(APE_TAG, position):
        return None
    version = int.from_bytes(mp3_bytes[position + 8 : position + 12], "little")
    tag_bytes = int.from_bytes(mp3_bytes[position + 12 : position + 16], "little")
    flags = int.from_bytes(mp3_bytes[position + 20 : position + 24], "little")
    if version not in APE_VERSIONS or tag_bytes < APE_HEADER_BYTES:
        return None
    if flags & APE_IS_HEADER_FLAG:
        return KnownTag(start=position, end=position + APE_HEADER_BYTES + tag_bytes)
    has_header = flags & APE_HAS_HEADER_FLAG != 0
    tag_end = position + APE_HEADER_BYTES
    tag_start = tag_end - tag_bytes - (APE_HEADER_BYTES if has_header else 0)
    if tag_start < 0 or (has_header and not mp3_bytes.startswith(APE_TAG, tag_start)):
        return None
    return KnownTag(start=tag_start, end=tag_end)


def count_frame_headers(mp3_bytes: bytes, start: int, end: int) -> int:
    count = 0
    position = mp3_bytes.find(b"\xff", start, end)
    while position != -1:
        if is_countable_frame_header(mp3_bytes, position):
            count += 1
        position = mp3_bytes.find(b"\xff", position + 1, end)
    return count


def is_countable_frame_header(mp3_bytes: bytes, position: int) -> bool:
    if not is_mpeg_audio_header(mp3_bytes, position):
        return False
    if (mp3_bytes[position + 1] >> 1) & 0b11 == LAYER_3 or mp3_bytes[position + 2] >> 4 == FREE_BITRATE_INDEX:
        return True
    next_position = position + compute_other_layer_frame_bytes(mp3_bytes, position)
    return next_position == len(mp3_bytes) or is_mpeg_audio_header(mp3_bytes, next_position)


def is_mpeg_audio_header(mp3_bytes: bytes, position: int) -> bool:
    if position + FRAME_HEADER_BYTES > len(mp3_bytes) or mp3_bytes[position] != 0xFF:
        return False
    second_byte, third_byte = mp3_bytes[position + 1], mp3_bytes[position + 2]
    version = (second_byte >> 3) & 0b11
    layer = (second_byte >> 1) & 0b11
    if second_byte & 0xE0 != 0xE0 or version == RESERVED_VERSION or layer == RESERVED_LAYER:
        return False
    return third_byte >> 4 != BAD_BITRATE_INDEX and (third_byte >> 2) & 0b11 != RESERVED_SAMPLE_RATE_INDEX


def compute_other_layer_frame_bytes(mp3_bytes: bytes, position: int) -> int:
    second_byte, third_byte = mp3_bytes[position + 1], mp3_bytes[position + 2]
    version = (second_byte >> 3) & 0b11
    bitrate_index = third_byte >> 4
    sample_rate = SAMPLE_RATES_BY_VERSION[version][(third_byte >> 2) & 0b11]
    padding_slots = (third_byte >> 1) & 1
    is_layer1 = (second_byte >> 1) & 0b11 == LAYER_1
    kilobits_per_second = (LAYER1_BITRATES_BY_VERSION if is_layer1 else LAYER2_BITRATES_BY_VERSION)[version][bitrate_index]
    if is_layer1:
        slots = LAYER1_SAMPLES_PER_FRAME // 8 * kilobits_per_second * 1000 // sample_rate // LAYER1_SLOT_BYTES
        return (slots + padding_slots) * LAYER1_SLOT_BYTES
    return LAYER2_SAMPLES_PER_FRAME // 8 * kilobits_per_second * 1000 // sample_rate + padding_slots
