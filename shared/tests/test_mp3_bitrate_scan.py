# Standardbibliothek
import io
import unittest

# Eigene Dateien
from mp3_bitrate_scan import InvalidMp3Frames, LameTag, Mp3BitrateScan, scan_mp3_bitrates

MPEG1_BITRATE_INDEXES = {32: 1, 64: 5, 128: 9, 192: 11, 256: 13, 320: 14}  # Bitraten-Index je kbit/s, MPEG-1 Layer III
MPEG2_BITRATE_INDEXES = {8: 1, 64: 8, 160: 14}  # Bitraten-Index je kbit/s, MPEG-2 Layer III
LAYER1_BITRATE_INDEXES = {0b11: {128: 4}, 0b10: {224: 13}, 0b00: {64: 4}}  # Bitraten-Index je Versionsbits und kbit/s, Layer I
LAYER2_BITRATE_INDEXES = {0b11: {64: 4, 192: 10}, 0b10: {64: 8}}  # Bitraten-Index je Versionsbits und kbit/s, Layer II
MPEG1_SAMPLE_RATES = (44100, 48000, 32000)  # Abtastraten in Hz je Index, MPEG-1
MPEG2_SAMPLE_RATES = (22050, 24000, 16000)  # Abtastraten in Hz je Index, MPEG-2
SAMPLE_RATES_BY_VERSION_BITS = {0b11: MPEG1_SAMPLE_RATES, 0b10: MPEG2_SAMPLE_RATES, 0b00: (11025, 12000, 8000)}  # Abtastraten in Hz je Versionsbits und Index
SIDE_INFORMATION_BYTES = {(True, False): 32, (True, True): 17, (False, False): 17, (False, True): 9}  # Side-Info-Länge je (MPEG-1, Mono)
APPLE_ID3_TAG_BYTES = 4096  # Länge des ID3v2-Tags samt Kopf in Apple-Exporten
XING_FLAGS = b"\x00\x00\x00\x0f"  # Xing-Flags für Frames, Bytes, TOC und Qualität
XING_FIELD_BYTES = ((0x01, 4), (0x02, 4), (0x04, 100), (0x08, 4))  # Flag und Länge der optionalen Xing-Felder
LAME_FIELDS_BEFORE_DELAY_BYTES = 12  # Revision bis ABR-Bitrate zwischen Encoder-Kennung und Delay
JUNK = bytes([0xAB]) * 50  # Datenmüll ohne Sync-Byte zwischen zwei Frames
BINARY_WITH_FRAME_HEADERS = (bytes([0xFF, 0xFB, 0x90, 0x00]) + bytes(range(256))) * 20  # Binärdaten wie ein Cover, mit 20 losen Frame-Köpfen
APE_HAS_HEADER_FLAG = 0x80000000  # Flag-Bit im APE-Tag: das Tag hat einen Kopf
APE_IS_HEADER_FLAG = 0x20000000  # Flag-Bit im APE-Tag: dieser Block ist der Kopf
APE_BINARY_ITEM_FLAGS = 0b10  # Element-Flags im APE-Tag für binären Inhalt
FREE_FORMAT_FRAME = bytes([0xFF, 0xFB, 0x00, 0x00]) + bytes(600)  # Layer-III-Frame im freien Format (Bitraten-Index 0)
JPEG_COVER = bytes([0xFF, 0xD8, 0xFF, 0xE2, 0x00, 0x0B]) + b"ICC_PROFILE\x00" + bytes(100) + bytes([0xFF, 0xFE, 0x00, 0x09]) + b"comment" + bytes([0xFF, 0xD9])  # Cover mit ICC-APP2- und COM-Marker, die wie zwei Frame-Köpfe aussehen
TAG_PADDING_BYTES = 4096  # Nullbytes hinter einem Tag, die noch zum Tag zählen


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

    def test_three_frames_of_other_mpeg_version_in_the_middle_are_invalid(self):
        mp3_bytes = build_frame(320) * 3 + build_frame(64, is_mpeg1=False) * 3 + build_frame(320) * 2
        with self.assertRaises(InvalidMp3Frames):
            scan(mp3_bytes)

    def test_three_frames_of_other_sample_rate_at_the_end_are_invalid(self):
        mp3_bytes = build_frame(320) * 3 + build_frame(320, sample_rate_index=1) * 3
        with self.assertRaises(InvalidMp3Frames):
            scan(mp3_bytes)

    def test_variable_bitrate_behind_few_frames_of_other_sample_rate_is_invalid(self):
        mp3_bytes = build_frame(256, sample_rate_index=1) * 3 + (build_frame(320) + build_frame(192)) * 100
        with self.assertRaises(InvalidMp3Frames):
            scan(mp3_bytes)

    def test_junk_byte_before_variable_bitrate_of_other_sample_rate_is_invalid(self):
        mp3_bytes = build_frame(256, sample_rate_index=1) * 3 + b"\x00" + (build_frame(320) + build_frame(192)) * 100
        with self.assertRaises(InvalidMp3Frames):
            scan(mp3_bytes)

    def test_junk_after_every_frame_is_invalid(self):
        junk_separated_frames = (build_frame(320) + b"\x00" + build_frame(192) + b"\x00") * 10
        with self.assertRaises(InvalidMp3Frames):
            scan(build_frame(320) * 3 + junk_separated_frames + build_frame(320))
        with self.assertRaises(InvalidMp3Frames):
            scan(build_frame(320) * 3 + junk_separated_frames)

    def test_frames_of_other_mpeg_version_count_over_the_whole_file(self):
        other_version_frames = build_frame(64, is_mpeg1=False) * 2
        mp3_bytes = build_frame(320) * 3 + other_version_frames + build_frame(320) * 3 + other_version_frames + build_frame(320) * 3
        with self.assertRaises(InvalidMp3Frames):
            scan(mp3_bytes)

    def test_frame_of_other_mpeg_version_and_junk_behind_it_count_together(self):
        mp3_bytes = build_frame(320) * 3 + build_frame(64, is_mpeg1=False) + JUNK + build_frame(320) * 3
        self.assertEqual(scan(mp3_bytes).frame_count, 6)
        with self.assertRaises(InvalidMp3Frames):
            scan(mp3_bytes + build_frame(64, is_mpeg1=False))

    def test_two_junk_gaps_are_valid_and_three_are_invalid(self):
        mp3_bytes = build_frame(320) * 2 + JUNK + build_frame(320) * 2 + JUNK + build_frame(320) * 2
        self.assertEqual(scan(mp3_bytes).frame_count, 6)
        with self.assertRaises(InvalidMp3Frames):
            scan(mp3_bytes + JUNK + build_frame(320) * 2)

    def test_junk_before_frames_of_other_mpeg_version_at_the_end_is_invalid(self):
        mp3_bytes = build_frame(320) * 3 + JUNK + build_frame(64, is_mpeg1=False) * 2
        with self.assertRaises(InvalidMp3Frames):
            scan(mp3_bytes)

    def test_lone_header_of_other_mpeg_version_does_not_hide_the_next_frame(self):
        lone_header = build_frame(64, is_mpeg1=False)[:4]
        bitrate_scan = scan(build_frame(320) * 3 + lone_header + build_frame(192) + build_frame(320) * 3)
        self.assertEqual(bitrate_scan.bitrates, frozenset({192, 320}))
        self.assertEqual(bitrate_scan.frame_count, 7)

    def test_joined_files_with_tags_between_stay_valid(self):
        tags_between = b"TAG" + bytes(125) + build_id3v2_tag(200)
        bitrate_scan = scan(build_frame(320) * 3 + tags_between + build_frame(320) * 3)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 6)

    def test_binary_id3v2_tag_between_two_segments_stays_valid(self):
        bitrate_scan = scan(build_frame(320) * 3 + build_binary_id3v2_tag(BINARY_WITH_FRAME_HEADERS) + build_frame(320) * 3)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 6)

    def test_id3v1_and_binary_id3v2_tag_between_two_segments_count_twice(self):
        segment = build_frame(320) * 3
        mp3_bytes = segment + b"TAG" + bytes(125) + build_binary_id3v2_tag(BINARY_WITH_FRAME_HEADERS) + segment
        self.assertEqual(scan(mp3_bytes).frame_count, 6)
        with self.assertRaises(InvalidMp3Frames):
            scan(mp3_bytes + JUNK + segment)

    def test_tag_chains_in_the_middle_stay_valid(self):
        segment = build_frame(320) * 3
        id3v2_tag = build_binary_id3v2_tag(BINARY_WITH_FRAME_HEADERS)
        ape_tag = build_ape_tag(build_ape_cover_item(BINARY_WITH_FRAME_HEADERS), has_header=True)
        for second_tag in (id3v2_tag, ape_tag):
            with self.subTest(second_tag=second_tag[:3]):
                self.assertEqual(scan(segment + id3v2_tag + second_tag + segment).frame_count, 6)

    def test_binary_id3v2_tag_before_ape_tag_at_the_end_stays_constant(self):
        ape_tag = build_ape_tag(build_ape_cover_item(BINARY_WITH_FRAME_HEADERS), has_header=True)
        bitrate_scan = scan(build_frame(320) * 3 + build_binary_id3v2_tag(BINARY_WITH_FRAME_HEADERS) + ape_tag)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 3)

    def test_id3v2_tag_with_footer_in_the_middle_stays_constant(self):
        id3v2_tag = build_binary_id3v2_tag(BINARY_WITH_FRAME_HEADERS, has_footer=True)
        bitrate_scan = scan(build_frame(320) * 3 + id3v2_tag + build_frame(320) * 3)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 6)

    def test_ape_footer_pointing_before_the_current_position_is_junk(self):
        backward_footer = build_ape_block(32 + 2 * len(build_frame(320)), 0)
        bitrate_scan = scan(build_frame(320) * 5 + backward_footer + build_frame(320) * 5)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 10)

    def test_ape_footer_with_header_flag_but_without_header_is_junk(self):
        items = build_ape_cover_item(BINARY_WITH_FRAME_HEADERS)
        footer = build_ape_block(len(items) + 32, APE_HAS_HEADER_FLAG)
        with self.assertRaises(InvalidMp3Frames):
            scan(build_frame(320) * 3 + bytes(32) + items + footer + build_frame(320) * 3)

    def test_three_id3v2_tags_in_a_row_in_the_middle_are_invalid(self):
        """Prüft, dass drei ID3v2-Tags hintereinander mitten im Strom zu viele Abweichungen sind"""
        with self.assertRaises(InvalidMp3Frames):
            scan(build_frame(320) * 3 + build_id3v2_tag(100) * 3 + build_frame(320) * 3)

    def test_binary_ape_tag_at_the_end_stays_valid(self):
        for has_header in (True, False):
            with self.subTest(has_header=has_header):
                ape_tag = build_ape_tag(build_ape_cover_item(BINARY_WITH_FRAME_HEADERS), has_header=has_header)
                self.assertEqual(scan(build_frame(320) * 3 + ape_tag).frame_count, 3)
                self.assertEqual(scan(build_frame(320) * 3 + ape_tag + b"TAG" + bytes(125)).frame_count, 3)

    def test_id3v2_tag_with_size_ending_mid_stream_does_not_hide_frames(self):
        fake_tag_header = b"ID3\x04\x00\x00" + encode_synchsafe(len(build_frame(192)) + 500)
        non_silent_frames = build_frame(320, payload=JUNK * 20) * 3
        bitrate_scan = scan(build_frame(320) * 3 + fake_tag_header + build_frame(192) + non_silent_frames)
        self.assertEqual(bitrate_scan.bitrates, frozenset({192, 320}))

    def test_joined_segments_with_two_tags_are_valid_and_three_are_invalid(self):
        segment = build_frame(320) * 3
        tag = build_binary_id3v2_tag(BINARY_WITH_FRAME_HEADERS)
        self.assertEqual(scan(segment + tag + segment + tag + segment).frame_count, 9)
        with self.assertRaises(InvalidMp3Frames):
            scan(segment + tag + segment + tag + segment + tag + segment)

    def test_id3v1_tag_at_the_end_counts_nothing(self):
        """Prüft, dass ein ID3v1-Tag am Dateiende nicht als Abweichung zählt"""
        mp3_bytes = build_frame(320) * 2 + JUNK + build_frame(320) * 2 + JUNK + build_frame(320) * 2 + b"TAG" + bytes(125)
        self.assertEqual(scan(mp3_bytes).frame_count, 6)

    def test_frames_of_other_layers_and_free_format_count_like_frame_headers(self):
        segment = build_frame(320) * 3
        for foreign_frame in (build_layer1_frame(128), build_layer2_frame(192), FREE_FORMAT_FRAME):
            with self.subTest(foreign_frame=foreign_frame[:4].hex()):
                self.assertEqual(scan(segment + foreign_frame + segment).frame_count, 6)
                with self.assertRaises(InvalidMp3Frames):
                    scan(segment + foreign_frame + build_layer2_frame(64) + segment)
                with self.assertRaises(InvalidMp3Frames):
                    scan(segment + foreign_frame * 3)

    def test_loose_headers_of_other_layers_count_nothing(self):
        """Prüft, dass Layer-I- und Layer-II-Köpfe ohne Frame-Kopf hinter ihrer Länge nicht als Abweichung zählen"""
        loose_headers = (build_layer1_frame(128)[:4] + JUNK + build_layer2_frame(192)[:4] + JUNK) * 3
        self.assertEqual(scan(build_frame(320) * 3 + loose_headers + build_frame(320) * 3).frame_count, 6)

    def test_truncated_last_frame_counts_nothing(self):
        """Prüft, dass ein abgeschnittener letzter Frame ohne Frames dahinter nicht als Abweichung zählt"""
        mp3_bytes = build_frame(320) * 2 + JUNK + build_frame(320) * 2 + JUNK + build_frame(320) * 2 + build_frame(320)[:100]
        self.assertEqual(scan(mp3_bytes).frame_count, 6)

    def test_truncated_frame_does_not_hide_frames_behind_it(self):
        """Prüft, dass ein Frame-Kopf mit Länge über das Dateiende die verketteten Frames dahinter nicht verdeckt"""
        bitrate_scan = scan(build_frame(128) * 50 + build_frame(320)[:4] + build_frame(32) * 9)
        self.assertEqual(bitrate_scan.bitrates, frozenset({32, 128}))

    def test_truncated_frame_with_frames_behind_it_counts_its_header_and_the_gap(self):
        segment = build_frame(320) * 3
        truncated_then_frames = segment + build_frame(320)[:4] + build_frame(32) * 9
        self.assertEqual(scan(truncated_then_frames).frame_count, 12)
        with self.assertRaises(InvalidMp3Frames):
            scan(segment + JUNK + truncated_then_frames)

    def test_loose_frame_headers_behind_a_truncated_last_frame_count(self):
        truncated_end = build_frame(320) * 20 + build_frame(320)[:4]
        loose_frame = build_frame(32) + b"\x00"
        self.assertEqual(scan(truncated_end + loose_frame * 2 + bytes(10)).frame_count, 20)
        with self.assertRaises(InvalidMp3Frames):
            scan(truncated_end + loose_frame * 9 + bytes(10))

    def test_padded_frames_of_other_layers_count_with_their_padding(self):
        segment = build_frame(320) * 3
        padded_frames = (
            build_layer2_frame(192, has_padding=True),
            build_layer2_frame(64, version_bits=0b10, sample_rate_index=1, has_padding=True),
            build_layer1_frame(128, has_padding=True),
            build_layer1_frame(224, version_bits=0b10, has_padding=True),
            build_layer1_frame(64, version_bits=0b00, has_padding=True),
        )
        for padded_frame in padded_frames:
            with self.subTest(header=padded_frame[:4].hex()):
                self.assertEqual(scan(segment + padded_frame + segment).frame_count, 6)
                with self.assertRaises(InvalidMp3Frames):
                    scan(segment + padded_frame * 2 + segment)

    def test_header_with_reserved_version_in_a_gap_counts_nothing(self):
        """Prüft, dass ein Layer-II-Kopf mit reservierter MPEG-Version in einer Lücke nicht zählt"""
        segment = build_frame(320) * 3
        self.assertEqual(scan(segment + bytes([0xFF, 0xED, 0x90, 0x00]) + JUNK + segment + JUNK + segment).frame_count, 9)

    def test_frames_with_alternating_padding_stay_constant(self):
        alternating_frames = (build_frame(320) + build_frame(320, has_padding=True)) * 5
        bitrate_scan = scan(build_frame(320) * 3 + alternating_frames + build_frame(320) * 3)
        self.assertFalse(bitrate_scan.is_variable_bitrate)
        self.assertEqual(bitrate_scan.frame_count, 16)

    def test_zero_bytes_behind_a_tag_belong_to_the_tag(self):
        segment = build_frame(320) * 3
        id3v2_tag = build_binary_id3v2_tag(build_apic_frame(JPEG_COVER), version=3)
        ape_tag = build_ape_tag(build_ape_cover_item(JPEG_COVER), has_header=True)
        for padding_bytes in (1, TAG_PADDING_BYTES):
            for tag in (id3v2_tag, ape_tag):
                with self.subTest(padding_bytes=padding_bytes, tag=tag[:3]):
                    padded_tag = tag + bytes(padding_bytes)
                    self.assertEqual(scan(segment + padded_tag + segment + JUNK + segment).frame_count, 9)
                    with self.assertRaises(InvalidMp3Frames):
                        scan(segment + padded_tag + segment + JUNK + segment + JUNK + segment)

    def test_tag_with_too_many_zero_bytes_or_junk_behind_them_is_junk(self):
        segment = build_frame(320) * 3
        tag = build_binary_id3v2_tag(build_apic_frame(JPEG_COVER), version=3)
        for trailing_bytes in (bytes(TAG_PADDING_BYTES + 1), bytes(1) + JUNK):
            with self.subTest(trailing_bytes=len(trailing_bytes)):
                with self.assertRaises(InvalidMp3Frames):
                    scan(segment + tag + trailing_bytes + segment)

    def test_zero_bytes_behind_a_tag_may_lead_to_the_end_or_another_tag(self):
        segment = build_frame(320) * 3
        id3v1_tag = b"TAG" + bytes(125)
        cover_id3v2_tag = build_binary_id3v2_tag(build_apic_frame(JPEG_COVER), version=3)
        cover_ape_tag = build_ape_tag(build_ape_cover_item(JPEG_COVER), has_header=True)
        binary_id3v2_tag = build_binary_id3v2_tag(BINARY_WITH_FRAME_HEADERS)
        cases = (
            (segment + JUNK + segment + cover_id3v2_tag + bytes(1), 6),
            (segment + JUNK + segment + cover_id3v2_tag + bytes(1) + id3v1_tag, 6),
            (segment + cover_id3v2_tag + bytes(1) + cover_ape_tag + segment, 6),
            (segment + binary_id3v2_tag + bytes(100), 3),
            (segment + binary_id3v2_tag + bytes(200) + id3v1_tag, 3),
            (segment + cover_id3v2_tag + bytes(200) + cover_ape_tag + segment, 6),
            (segment + cover_ape_tag + bytes(200) + cover_id3v2_tag + segment, 6),
        )
        for index, (mp3_bytes, frame_count) in enumerate(cases):
            with self.subTest(case=index):
                self.assertEqual(scan(mp3_bytes).frame_count, frame_count)

    def test_truncated_last_frame_before_tags_at_the_end_counts_only_the_tag(self):
        segment = build_frame(320) * 3
        ape_tag = build_ape_tag(build_ape_cover_item(JPEG_COVER), has_header=True)
        self.assertEqual(scan(segment + JUNK + segment + build_frame(320)[:300] + ape_tag + b"TAG" + bytes(125)).frame_count, 6)
        self.assertEqual(scan(segment + JUNK + segment + build_frame(320)[:4] + JUNK + ape_tag).frame_count, 6)

    def test_file_with_only_id3v2_tag_is_invalid(self):
        """Prüft, dass ein ID3v2-Tag ohne Frames dahinter als unlesbar gilt"""
        with self.assertRaises(InvalidMp3Frames):
            scan(build_id3v2_tag(300))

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


def build_layer1_frame(kilobits_per_second: int, *, version_bits: int = 0b11, sample_rate_index: int = 0, has_padding: bool = False) -> bytes:
    bitrate_index = LAYER1_BITRATE_INDEXES[version_bits][kilobits_per_second]
    header = build_other_layer_header(0b11, bitrate_index, version_bits, sample_rate_index, has_padding)
    slots = 12 * kilobits_per_second * 1000 // SAMPLE_RATES_BY_VERSION_BITS[version_bits][sample_rate_index] + (1 if has_padding else 0)
    return header.ljust(slots * 4, b"\x00")


def build_other_layer_header(layer_bits: int, bitrate_index: int, version_bits: int, sample_rate_index: int, has_padding: bool) -> bytes:
    """Baut den Kopf eines Layer-I- oder Layer-II-Frames ohne CRC"""
    return bytes([0xFF, 0xE0 | version_bits << 3 | layer_bits << 1 | 1, bitrate_index << 4 | sample_rate_index << 2 | (1 if has_padding else 0) << 1, 0x00])


def build_layer2_frame(kilobits_per_second: int, *, version_bits: int = 0b11, sample_rate_index: int = 0, has_padding: bool = False) -> bytes:
    bitrate_index = LAYER2_BITRATE_INDEXES[version_bits][kilobits_per_second]
    header = build_other_layer_header(0b10, bitrate_index, version_bits, sample_rate_index, has_padding)
    frame_bytes = 144 * kilobits_per_second * 1000 // SAMPLE_RATES_BY_VERSION_BITS[version_bits][sample_rate_index] + (1 if has_padding else 0)
    return header.ljust(frame_bytes, b"\x00")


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


def build_binary_id3v2_tag(body: bytes, *, has_footer: bool = False, version: int = 4) -> bytes:
    flags = 0x10 if has_footer else 0
    footer = b"3DI" + bytes([version, 0, flags]) + encode_synchsafe(len(body)) if has_footer else b""
    return b"ID3" + bytes([version, 0, flags]) + encode_synchsafe(len(body)) + body + footer


def build_apic_frame(picture: bytes) -> bytes:
    """Baut einen ID3v2.3-APIC-Frame mit dem JPEG-Bild [picture] als Titelbild"""
    apic_body = b"\x00image/jpeg\x00\x03\x00" + picture
    return b"APIC" + len(apic_body).to_bytes(4, "big") + bytes(2) + apic_body


def build_ape_tag(items: bytes, *, has_header: bool) -> bytes:
    tag_bytes = len(items) + 32
    flags = APE_HAS_HEADER_FLAG if has_header else 0
    header = build_ape_block(tag_bytes, flags | APE_IS_HEADER_FLAG) if has_header else b""
    return header + items + build_ape_block(tag_bytes, flags)


def build_ape_cover_item(value: bytes) -> bytes:
    """Baut ein binäres APE-Element „Cover Art (Front)“ mit [value]"""
    return len(value).to_bytes(4, "little") + APE_BINARY_ITEM_FLAGS.to_bytes(4, "little") + b"Cover Art (Front)\x00" + value


def build_ape_block(tag_bytes: int, flags: int) -> bytes:
    """Baut den Kopf oder Footer eines APEv2-Tags mit [tag_bytes] und [flags]"""
    return b"APETAGEX" + (2000).to_bytes(4, "little") + tag_bytes.to_bytes(4, "little") + (1).to_bytes(4, "little") + flags.to_bytes(4, "little") + bytes(8)


def encode_synchsafe(value: int) -> bytes:
    """Kodiert [value] als 4 Bytes mit je 7 Bit wie im ID3v2-Kopf"""
    return bytes([(value >> 21) & 0x7F, (value >> 14) & 0x7F, (value >> 7) & 0x7F, value & 0x7F])
