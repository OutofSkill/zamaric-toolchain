# Standardbibliothek
import io
import unittest

# Eigene Dateien
from mp3_bitrate_scan import InvalidMp3Frames, LameTag, Mp3BitrateScan, scan_mp3_bitrates

MPEG1_BITRATE_INDEXES = {32: 1, 64: 5, 128: 9, 192: 11, 256: 13, 320: 14}  # Bitraten-Index je kbit/s, MPEG-1 Layer III
MPEG2_BITRATE_INDEXES = {8: 1, 64: 8, 160: 14}  # Bitraten-Index je kbit/s, MPEG-2 Layer III
MPEG1_SAMPLE_RATES = (44100, 48000, 32000)  # Abtastraten in Hz je Index, MPEG-1
MPEG2_SAMPLE_RATES = (22050, 24000, 16000)  # Abtastraten in Hz je Index, MPEG-2
SIDE_INFORMATION_BYTES = {(True, False): 32, (True, True): 17, (False, False): 17, (False, True): 9}  # Side-Info-Länge je (MPEG-1, Mono)
APPLE_ID3_TAG_BYTES = 4096  # Länge des ID3v2-Tags samt Kopf in Apple-Exporten
XING_FLAGS = b"\x00\x00\x00\x0f"  # Xing-Flags für Frames, Bytes, TOC und Qualität
XING_FIELD_BYTES = ((0x01, 4), (0x02, 4), (0x04, 100), (0x08, 4))  # Flag und Länge der optionalen Xing-Felder
LAME_FIELDS_BEFORE_DELAY_BYTES = 12  # Revision bis ABR-Bitrate zwischen Encoder-Kennung und Delay


class Mp3BitrateScanTest(unittest.TestCase):
    def test_constant_bitrate_after_apple_style_id3_tag(self):
        bitrate_scan = scan(build_id3v2_tag(APPLE_ID3_TAG_BYTES - 10) + build_frame(320) * 20)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 20)
        self.assertEqual(bitrate_scan.average_kilobits_per_second, 320)
        self.assertFalse(bitrate_scan.has_bitrate_header)

    def test_variable_bitrate_with_xing_header_skips_header_frame(self):
        music_frames = build_frame(320) * 3 + build_frame(256) * 2 + build_frame(192, has_padding=True)
        bitrate_scan = scan(build_id3v2_tag(100) + build_header_frame(b"Xing", 64) + music_frames)
        self.assertTrue(bitrate_scan.is_variable_bitrate)
        self.assertTrue(bitrate_scan.has_bitrate_header)
        self.assertEqual(bitrate_scan.frame_count, 6)
        self.assertEqual(bitrate_scan.bitrates, frozenset({192, 256, 320}))
        self.assertEqual(bitrate_scan.average_kilobits_per_second, 277)

    def test_variable_bitrate_without_header(self):
        bitrate_scan = scan(build_frame(128) + build_frame(320) + build_frame(128))
        self.assertTrue(bitrate_scan.is_variable_bitrate)
        self.assertFalse(bitrate_scan.has_bitrate_header)
        self.assertEqual(bitrate_scan.frame_count, 3)

    def test_info_header_with_other_bitrate_stays_constant_for_every_side_information_length(self):
        for is_mpeg1 in (True, False):
            for is_mono in (False, True):
                with self.subTest(is_mpeg1=is_mpeg1, is_mono=is_mono):
                    music_bitrate = 128 if is_mpeg1 else 160
                    header_frame = build_header_frame(b"Info", 64, is_mpeg1=is_mpeg1, is_mono=is_mono)
                    music_frames = build_frame(music_bitrate, is_mpeg1=is_mpeg1, is_mono=is_mono) * 3
                    bitrate_scan = scan(header_frame + music_frames)
                    self.assertFalse(bitrate_scan.is_variable_bitrate)
                    self.assertTrue(bitrate_scan.has_bitrate_header)
                    self.assertEqual(bitrate_scan.frame_count, 3)

    def test_vbri_header_is_skipped(self):
        vbri_frame = build_frame(128, payload=bytes(32) + b"VBRI")
        bitrate_scan = scan(vbri_frame + build_frame(320) * 4)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertTrue(bitrate_scan.has_bitrate_header)
        self.assertEqual(bitrate_scan.frame_count, 4)

    def test_mpeg2_mono_finds_xing_after_short_side_information(self):
        header_frame = build_header_frame(b"Xing", 8, is_mpeg1=False, is_mono=True)
        music_frames = build_frame(64, is_mpeg1=False, is_mono=True) * 2 + build_frame(160, is_mpeg1=False, is_mono=True)
        bitrate_scan = scan(header_frame + music_frames)
        self.assertTrue(bitrate_scan.is_variable_bitrate)
        self.assertTrue(bitrate_scan.has_bitrate_header)
        self.assertEqual(bitrate_scan.frame_count, 3)

    def test_id3v2_footer_and_trailing_tags_are_not_frames(self):
        trailing_tags = b"APETAGEX" + bytes(24) + b"TAG" + bytes(125)
        bitrate_scan = scan(build_id3v2_tag(50, has_footer=True) + build_frame(320) * 4 + trailing_tags)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 4)

    def test_false_sync_before_first_frame_and_truncated_last_frame_are_skipped(self):
        false_sync = bytes([0xFF, 0xFB, 0x90, 0x00]) + bytes(20)
        bitrate_scan = scan(bytes(10) + b"\xff\x00" + false_sync + build_frame(256) * 3 + build_frame(256)[:100])
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 3)

    def test_frames_of_other_mpeg_version_are_not_counted(self):
        bitrate_scan = scan(build_frame(320) * 3 + build_frame(64, is_mpeg1=False) * 2)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 3)

    def test_scan_continues_after_frames_of_other_mpeg_version_in_the_middle(self):
        bitrate_scan = scan(build_frame(320) * 3 + build_frame(64, is_mpeg1=False) * 2 + build_frame(320) * 2)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 5)

    def test_scan_continues_after_frames_of_other_sample_rate_in_the_middle(self):
        bitrate_scan = scan(build_frame(320) * 3 + build_frame(320, sample_rate_index=1) * 2 + build_frame(320) * 2)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 5)

    def test_scan_continues_after_broken_bytes_in_the_middle(self):
        broken_bytes = bytes([0xAB]) * 10 + bytes([0xFF, 0xFB, 0x90, 0x00]) + bytes([0xAB]) * 36
        quiet_start = build_header_frame(b"Xing", 64) + build_frame(32) * 4
        bitrate_scan = scan(quiet_start + broken_bytes + build_frame(320) * 5 + build_frame(256) * 2)
        self.assertTrue(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 11)
        self.assertEqual(bitrate_scan.bitrates, frozenset({32, 256, 320}))

    def test_single_frame_file(self):
        bitrate_scan = scan(build_frame(320))
        self.assertEqual(bitrate_scan.frame_count, 1)
        self.assertFalse(bitrate_scan.is_variable_bitrate)

    def test_empty_file_is_invalid(self):
        """Prüft, dass eine leere Datei als unlesbar gilt"""
        with self.assertRaises(InvalidMp3Frames):
            scan(b"")

    def test_file_without_frames_is_invalid(self):
        """Prüft, dass eine Datei ohne Frame-Kopf hinter den Tags als unlesbar gilt"""
        with self.assertRaises(InvalidMp3Frames):
            scan(build_id3v2_tag(20) + bytes(500))

    def test_free_format_is_invalid(self):
        """Prüft, dass freies Format (Bitraten-Index 0) nicht als lesbarer Frame gilt"""
        with self.assertRaises(InvalidMp3Frames):
            scan(bytes([0xFF, 0xFB, 0x00, 0x00]) + bytes(400))

    def test_sample_rate_and_channels_come_from_first_frame(self):
        bitrate_scan = scan(build_frame(128, is_mono=True, sample_rate_index=1) * 2 + build_frame(320, is_mono=True, sample_rate_index=1))
        self.assertEqual(bitrate_scan.sample_rate, 48000)
        self.assertTrue(bitrate_scan.is_mono)
        stereo_scan = scan(build_frame(320) * 2)
        self.assertEqual(stereo_scan.sample_rate, 44100)
        self.assertFalse(stereo_scan.is_mono)

    def test_lame_tag_after_all_xing_fields(self):
        bitrate_scan = scan(build_lame_header_frame(b"LAME3.100", 576, 1234) + build_frame(320) * 2 + build_frame(256))
        self.assertEqual(bitrate_scan.lame_tag, LameTag(identifier="LAME3.100", delay=576, padding=1234))
        self.assertEqual(bitrate_scan.frame_count, 3)

    def test_lame_tag_offset_follows_xing_flags(self):
        for flags in (0x00, 0x01, 0x03, 0x07, 0x0F):
            with self.subTest(flags=flags):
                bitrate_scan = scan(build_lame_header_frame(b"Lavc61.19", 576, 4095, flags=flags) + build_frame(320) * 2)
                self.assertEqual(bitrate_scan.lame_tag, LameTag(identifier="Lavc61.19", delay=576, padding=4095))

    def test_xing_header_without_lame_tag_has_none(self):
        """Prüft, dass ein Xing-Kopf ohne Encoder-Kennung und eine Datei ohne Kopf kein LAME-Tag haben"""
        self.assertIsNone(scan(build_header_frame(b"Xing", 64) + build_frame(320) * 2).lame_tag)
        self.assertIsNone(scan(build_frame(320) * 2).lame_tag)

    def test_lame_tag_with_unprintable_identifier_is_ignored(self):
        """Prüft, dass Steuerzeichen in der Encoder-Kennung kein LAME-Tag ergeben"""
        bitrate_scan = scan(build_lame_header_frame(b"\x01\x02garbage", 576, 0) + build_frame(320) * 2)
        self.assertIsNone(bitrate_scan.lame_tag)

    def test_lame_tag_cut_off_by_short_header_frame_is_ignored(self):
        header_frame = build_lame_header_frame(b"LAME3.100", 576, 100, kilobits_per_second=32)[: len(build_frame(32))]
        bitrate_scan = scan(header_frame + build_frame(320) * 2)
        self.assertTrue(bitrate_scan.has_bitrate_header)
        self.assertIsNone(bitrate_scan.lame_tag)


def scan(mp3_bytes: bytes) -> Mp3BitrateScan:
    """Scannt [mp3_bytes] wie eine Datei"""
    return scan_mp3_bitrates(io.BytesIO(mp3_bytes))


def build_frame(
    kilobits_per_second: int,
    *,
    is_mpeg1: bool = True,
    is_mono: bool = False,
    payload: bytes = b"",
    has_padding: bool = False,
    sample_rate_index: int = 0,
) -> bytes:
    bitrate_index = (MPEG1_BITRATE_INDEXES if is_mpeg1 else MPEG2_BITRATE_INDEXES)[kilobits_per_second]
    version_bits = 0b11 if is_mpeg1 else 0b10
    sample_rate = (MPEG1_SAMPLE_RATES if is_mpeg1 else MPEG2_SAMPLE_RATES)[sample_rate_index]
    samples_per_frame = 1152 if is_mpeg1 else 576
    padding_bytes = 1 if has_padding else 0
    header = bytes(
        [
            0xFF,
            0xE0 | version_bits << 3 | 0b01 << 1 | 1,
            bitrate_index << 4 | sample_rate_index << 2 | padding_bytes << 1,
            0b11 << 6 if is_mono else 0,
        ]
    )
    frame_bytes = samples_per_frame // 8 * kilobits_per_second * 1000 // sample_rate + padding_bytes
    return header + payload.ljust(frame_bytes - len(header), b"\x00")


def build_header_frame(tag: bytes, kilobits_per_second: int, *, is_mpeg1: bool = True, is_mono: bool = False) -> bytes:
    """Baut einen Xing- oder Info-Kopf-Frame mit [tag] hinter der Side-Info"""
    payload = bytes(SIDE_INFORMATION_BYTES[(is_mpeg1, is_mono)]) + tag + XING_FLAGS
    return build_frame(kilobits_per_second, is_mpeg1=is_mpeg1, is_mono=is_mono, payload=payload)


def build_lame_header_frame(identifier: bytes, delay: int, padding: int, *, flags: int = 0x0F, kilobits_per_second: int = 128) -> bytes:
    xing_fields = b"".join(bytes(field_bytes) for flag, field_bytes in XING_FIELD_BYTES if flags & flag)
    lame_section = identifier.ljust(9, b"\x00") + bytes(LAME_FIELDS_BEFORE_DELAY_BYTES) + ((delay << 12) | padding).to_bytes(3, "big")
    payload = bytes(SIDE_INFORMATION_BYTES[(True, False)]) + b"Info" + flags.to_bytes(4, "big") + xing_fields + lame_section
    return build_frame(kilobits_per_second, payload=payload)


def build_id3v2_tag(body_bytes: int, *, has_footer: bool = False) -> bytes:
    flags = 0x10 if has_footer else 0
    size = encode_synchsafe(body_bytes)
    footer = b"3DI\x04\x00" + bytes([flags]) + size if has_footer else b""
    return b"ID3\x04\x00" + bytes([flags]) + size + bytes(body_bytes) + footer


def encode_synchsafe(value: int) -> bytes:
    """Kodiert [value] als 4 Bytes mit je 7 Bit wie im ID3v2-Kopf"""
    return bytes([(value >> 21) & 0x7F, (value >> 14) & 0x7F, (value >> 7) & 0x7F, value & 0x7F])
