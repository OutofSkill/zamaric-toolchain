# Standardbibliothek
from array import array
from dataclasses import replace
import hashlib
import json
import math
from pathlib import Path
import random
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

# Pakete
from mutagen.id3 import ID3, TIT2

# Eigene Dateien
from file_content import read_mp3_duration_milliseconds
from mp3_bitrate_scan import LameTag, Mp3BitrateScan, scan_mp3_bitrates
import mp3_conversion
from mp3_conversion import (
    ItunesGapless,
    LoudestWindows,
    Mp3ConversionFailed,
    adjust_itunes_gapless,
    build_decode_arguments,
    build_ffmpeg_arguments,
    check_offset,
    convert_to_constant_bitrate,
    measure_signal_to_distortion,
    plan_conversion,
    read_itunes_gapless,
    write_itunes_gapless,
)

SAMPLE_RATE = 48000  # Abtastrate der Testdateien, bei 48 kHz sind alle Frames ohne Padding-Byte gleich lang
SAMPLE_RATE_INDEX = 1  # Abtastraten-Index von 48 kHz bei MPEG-1
SAMPLES_PER_FRAME = 1152  # Samples je MPEG-1-Layer-III-Frame
BITRATE_INDEXES = {128: 9, 192: 11, 256: 13, 320: 14}  # Bitraten-Index je kbit/s, MPEG-1 Layer III
RAW_TIMELINE_OFFSET = 1105  # Roh-Samples vor dem ersten Musik-Sample einer LAME-Datei
LAME_DELAY = 576  # Encoder-Delay von LAME
ITUNES_PRIMING = 2112  # Priming über dem LAME-Delay, die Zeitachse bleibt unverschoben
SHORT_ITUNES_PRIMING = 528  # Priming wie in Apple-MP3, 48 Samples unter dem LAME-Delay
MUSIC_SAMPLE_COUNT = 20_000  # Hörbare Samples der Testdateien
SOURCE_FRAME_COUNT = 20  # Musik-Frames der Testdateien
LONG_SOURCE_FRAME_COUNT = 40  # Musik-Frames der Testdatei mit fünf Vergleichsfenstern
LONG_MUSIC_SAMPLE_COUNT = 44_000  # Hörbare Samples der Testdatei mit fünf Vergleichsfenstern
XING_ALL_FLAGS = b"\x00\x00\x00\x0f"  # Xing-Flags für Frames, Bytes, TOC und Qualität
FRAME_NUMBER_BYTES = 4  # Länge der Frame-Nummer, über die der ffmpeg-Ersatz die Roh-Samples eines Frames findet
COMPARISON_LENGTH = 2000  # Fensterlänge für die direkten Tests der Abweichungsmessung
SINE_FREQUENCY = 200  # Frequenz des glatten Testsignals in Hz, bei dem ein Versatz von 1 Sample kaum auffällt
QUIET_SAMPLE = 0.0011  # Pegel knapp über −60 dBFS
FAKE_FFMPEG_PATH = Path(__file__).with_name("fake_ffmpeg.py")  # Ersatz für ffmpeg, läuft mit demselben Python wie die Tests


class PlanConversionTest(unittest.TestCase):
    def test_lame_tag_with_576_delay_keeps_its_sample_count(self):
        plan = plan_conversion(build_scan(lame_tag=LameTag("LAME3.99r", 576, 1000)), None)
        self.assertEqual(plan.gapless_case, "lame")
        self.assertTrue(plan.should_write_xing)
        self.assertEqual(plan.first_audible_sample, RAW_TIMELINE_OFFSET)
        self.assertEqual(plan.end_sample, RAW_TIMELINE_OFFSET + SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME - 576 - 1000)
        self.assertEqual(plan.channel_count, 2)

    def test_ffmpeg_lame_tag_counts_like_lame(self):
        """Prüft, dass eine von ffmpeg geschriebene Kennung (Lavf, Lavc) wie LAME zählt"""
        for identifier in ("Lavf61.7.", "Lavc61.19"):
            self.assertEqual(plan_conversion(build_scan(lame_tag=LameTag(identifier, 576, 1000)), None).gapless_case, "lame")

    def test_matching_itunes_gapless_next_to_lame_tag_is_kept(self):
        sample_count = SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME - 576 - 1000
        itunes_gapless = ItunesGapless(576, 1000, sample_count)
        plan = plan_conversion(build_scan(lame_tag=LameTag("LAME3.100", 576, 1000)), itunes_gapless)
        self.assertEqual(plan.gapless_case, "lame")
        self.assertEqual(plan.itunes_gapless, itunes_gapless)

    def test_contradicting_itunes_gapless_next_to_lame_tag_is_unsupported(self):
        with self.assertRaises(Mp3ConversionFailed) as context:
            plan_conversion(build_scan(lame_tag=LameTag("LAME3.100", 576, 1000)), ItunesGapless(576, 1000, 123))
        self.assertEqual(context.exception.reason, "gapless_unsupported")

    def test_lame_delay_other_than_576_is_unsupported(self):
        with self.assertRaises(Mp3ConversionFailed) as context:
            plan_conversion(build_scan(lame_tag=LameTag("LAME3.100", 1105, 1000)), None)
        self.assertEqual(context.exception.reason, "gapless_unsupported")

    def test_unknown_encoder_with_delay_is_unsupported(self):
        with self.assertRaises(Mp3ConversionFailed) as context:
            plan_conversion(build_scan(lame_tag=LameTag("GOGO", 576, 1000)), None)
        self.assertEqual(context.exception.reason, "gapless_unsupported")

    def test_itunes_gapless_alone_ends_after_priming_decoder_delay_and_samples(self):
        itunes_gapless = ItunesGapless(ITUNES_PRIMING, 1500, 20_000)
        plan = plan_conversion(build_scan(lame_tag=LameTag("GOGO", 0, 0)), itunes_gapless)
        self.assertEqual(plan.gapless_case, "itunes")
        self.assertFalse(plan.should_write_xing)
        self.assertEqual(plan.first_audible_sample, ITUNES_PRIMING + 529)
        self.assertEqual(plan.end_sample, ITUNES_PRIMING + 529 + 20_000)
        self.assertEqual(plan.timeline_shift_samples, 0)
        self.assertEqual(plan.encoder_start_sample, RAW_TIMELINE_OFFSET)
        self.assertEqual(plan.itunes_gapless, itunes_gapless)

    def test_short_itunes_priming_shifts_the_timeline_to_the_lame_delay(self):
        plan = plan_conversion(build_scan(lame_tag=LameTag("Apple v12", 0, 0)), ItunesGapless(SHORT_ITUNES_PRIMING, 2512, 20_000))
        self.assertEqual(plan.gapless_case, "itunes")
        self.assertEqual(plan.timeline_shift_samples, 48)
        self.assertEqual(plan.first_audible_sample, SHORT_ITUNES_PRIMING + 529)
        self.assertEqual(plan.encoder_start_sample, plan.first_audible_sample)
        self.assertEqual(plan.end_sample, SHORT_ITUNES_PRIMING + 529 + 20_000)

    def test_short_itunes_priming_is_written_as_lame_delay_with_padding_from_the_output(self):
        plan = plan_conversion(build_scan(), ItunesGapless(SHORT_ITUNES_PRIMING, 2512, 20_000))
        output_scan = replace(build_scan(), frame_count=SOURCE_FRAME_COUNT + 1)
        expected_padding = (SOURCE_FRAME_COUNT + 1) * SAMPLES_PER_FRAME - LAME_DELAY - 20_000
        self.assertEqual(adjust_itunes_gapless(plan.itunes_gapless, plan, output_scan), ItunesGapless(LAME_DELAY, expected_padding, 20_000))

    def test_itunes_priming_from_576_keeps_the_timeline(self):
        for priming, timeline_shift_samples in ((575, 1), (576, 0), (577, 0)):
            with self.subTest(priming=priming):
                plan = plan_conversion(build_scan(), ItunesGapless(priming, 1000, 20_000))
                self.assertEqual(plan.timeline_shift_samples, timeline_shift_samples)

    def test_itunes_gapless_beyond_the_frames_is_unsupported(self):
        with self.assertRaises(Mp3ConversionFailed) as context:
            plan_conversion(build_scan(), ItunesGapless(ITUNES_PRIMING, 0, SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME))
        self.assertEqual(context.exception.reason, "gapless_unsupported")

    def test_without_gapless_info_everything_is_kept(self):
        plan = plan_conversion(build_scan(is_mono=True), None)
        self.assertEqual(plan.gapless_case, "none")
        self.assertEqual(plan.first_audible_sample, 0)
        self.assertIsNone(plan.end_sample)
        self.assertEqual(plan.channel_count, 1)

    def test_sample_rate_below_32_khz_is_unsupported(self):
        with self.assertRaises(Mp3ConversionFailed) as context:
            plan_conversion(build_scan(sample_rate=24000), None)
        self.assertEqual(context.exception.reason, "sample_rate_unsupported")


class BuildFfmpegArgumentsTest(unittest.TestCase):
    def test_decoding_keeps_delay_and_padding_of_first_audio_stream(self):
        arguments = build_decode_arguments(Path("in.mp3"))
        self.assertEqual(arguments[arguments.index("-flags2") + 1], "+skip_manual")
        self.assertEqual(arguments[arguments.index("-map") + 1], "0:a:0")
        self.assertEqual(arguments[arguments.index("-i") + 1], "in.mp3")
        self.assertEqual(arguments[arguments.index("-f") + 1], "f32le")
        self.assertEqual(arguments[-1], "-")

    def test_lame_case_writes_info_header_with_lame_identifier(self):
        arguments = build_ffmpeg_arguments(plan_conversion(build_scan(lame_tag=LameTag("LAME3.100", 576, 1000)), None), Path("out.mp3"))
        self.assertEqual(arguments[arguments.index("-write_xing") + 1], "1")
        self.assertEqual(arguments[arguments.index("-metadata:s:a:0") + 1], "encoder=LAME3.100")
        self.assertEqual(arguments[arguments.index("-map_metadata") + 1], "-1")
        self.assertEqual(arguments[arguments.index("-b:a") + 1], "320k")
        self.assertEqual(arguments[arguments.index("-threads") + 1], "1")
        self.assertEqual(arguments[arguments.index("-ar") + 1], "48000")
        self.assertEqual(arguments[-1], "out.mp3")

    def test_other_cases_write_no_header_and_no_encoder_metadata(self):
        arguments = build_ffmpeg_arguments(plan_conversion(build_scan(is_mono=True), None), Path("out.mp3"))
        self.assertEqual(arguments[arguments.index("-write_xing") + 1], "0")
        self.assertNotIn("-metadata:s:a:0", arguments)
        self.assertEqual(arguments[arguments.index("-map_metadata") + 1], "-1")
        self.assertEqual(arguments[arguments.index("-ac") + 1], "1")


class SignalToDistortionTest(unittest.TestCase):
    def test_identical_samples_are_infinite_and_shift_is_found(self):
        converted = build_noise(COMPARISON_LENGTH + 2 * mp3_conversion.COMPARISON_MARGIN_SAMPLES)
        for shift in (0, 48, -529):
            with self.subTest(shift=shift):
                start = mp3_conversion.COMPARISON_MARGIN_SAMPLES + shift
                reference = converted[start : start + COMPARISON_LENGTH]
                self.assertEqual(measure_signal_to_distortion([reference], [converted], shift, 1), math.inf)
                self.assertLess(measure_signal_to_distortion([reference], [converted], shift + 1, 1), 3)

    def test_stereo_windows_shift_whole_samples(self):
        converted = build_noise(2 * (COMPARISON_LENGTH + 2 * mp3_conversion.COMPARISON_MARGIN_SAMPLES))
        start = 2 * (mp3_conversion.COMPARISON_MARGIN_SAMPLES + 1)
        reference = converted[start : start + 2 * COMPARISON_LENGTH]
        self.assertEqual(measure_signal_to_distortion([reference], [converted], 1, 2), math.inf)
        self.assertLess(measure_signal_to_distortion([reference], [converted], 0, 2), 3)

    def test_noise_at_minus_20_decibels_measures_20_decibels(self):
        """Prüft, dass Rauschen mit einem Zehntel der Amplitude 20 dB Abstand ergibt"""
        reference, converted = build_noisy_copy(noise_scale=0.1)
        self.assertAlmostEqual(measure_signal_to_distortion([reference], [converted], 0, 1), 20, delta=0.5)

    def test_silence_is_negative_infinite(self):
        """Prüft, dass stille Fenster nie als passend gelten"""
        silence = array("f", bytes(4 * (COMPARISON_LENGTH + 2 * mp3_conversion.COMPARISON_MARGIN_SAMPLES)))
        self.assertEqual(measure_signal_to_distortion([silence[:COMPARISON_LENGTH]], [silence], 0, 1), -math.inf)


class CheckOffsetTest(unittest.TestCase):
    def test_real_offset_of_one_sample_fails(self):
        converted = build_noise(COMPARISON_LENGTH + 2 * mp3_conversion.COMPARISON_MARGIN_SAMPLES)
        for offset in (1, -1):
            with self.subTest(offset=offset):
                start = mp3_conversion.COMPARISON_MARGIN_SAMPLES + offset
                reference = converted[start : start + COMPARISON_LENGTH]
                with self.assertRaises(Mp3ConversionFailed) as context:
                    check_offset([reference.tobytes()], [converted.tobytes()], 1)
                self.assertEqual(context.exception.reason, "offset_mismatch")

    def test_smooth_sine_shifted_by_one_sample_fails(self):
        sample_count = COMPARISON_LENGTH + 2 * mp3_conversion.COMPARISON_MARGIN_SAMPLES
        converted = array("f", (0.5 * math.sin(2 * math.pi * SINE_FREQUENCY * index / SAMPLE_RATE) for index in range(sample_count)))
        for offset in (1, -1):
            with self.subTest(offset=offset):
                start = mp3_conversion.COMPARISON_MARGIN_SAMPLES + offset
                reference = converted[start : start + COMPARISON_LENGTH]
                with self.assertRaises(Mp3ConversionFailed) as context:
                    check_offset([reference.tobytes()], [converted.tobytes()], 1)
                self.assertEqual(context.exception.reason, "offset_mismatch")

    def test_signal_to_distortion_below_10_decibels_fails(self):
        reference, converted = build_noisy_copy(noise_scale=0.5)
        with self.assertRaises(Mp3ConversionFailed) as context:
            check_offset([reference.tobytes()], [converted.tobytes()], 1)
        self.assertEqual(context.exception.reason, "offset_mismatch")

    def test_matching_windows_return_signal_to_distortion(self):
        """Prüft, dass passende Fenster mit Rauschen bei −20 dB ihren Abstand von 20 dB zurückgeben"""
        reference, converted = build_noisy_copy(noise_scale=0.1)
        self.assertAlmostEqual(check_offset([reference.tobytes()], [converted.tobytes()], 1), 20, delta=0.5)


class LoudestWindowsTest(unittest.TestCase):
    def test_keeps_three_loudest_windows_in_time_order_across_chunk_borders(self):
        window_samples = 100
        loudness_by_window = [0.1, 0.5, 0.0, 0.4, 0.2, 0.45]
        stream = array("f", bytes(4 * 30))
        for loudness in loudness_by_window:
            stream += array("f", [loudness] * window_samples)
        stream += array("f", [1.0] * 50)
        stream_bytes = stream.tobytes()
        loudest_windows = LoudestWindows(4 * 30, 4 * window_samples, len(loudness_by_window))
        for chunk_start in range(0, len(stream_bytes), 77):
            loudest_windows.add_chunk(stream_bytes[chunk_start : chunk_start + 77], chunk_start)
        selected_windows = loudest_windows.select_windows()
        self.assertEqual(loudest_windows.completed_count, len(loudness_by_window))
        self.assertEqual([window.index for window in selected_windows], [1, 3, 5])
        self.assertEqual(selected_windows[0].content, array("f", [0.5] * window_samples).tobytes())

    def test_fewer_windows_than_three_are_all_kept(self):
        loudest_windows = LoudestWindows(0, 8, 2)
        loudest_windows.add_chunk(array("f", [0.1, 0.1, 0.2, 0.2]).tobytes(), 0)
        self.assertEqual([window.index for window in loudest_windows.select_windows()], [0, 1])


class ItunesGaplessTest(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))  # Temporärer Arbeitsordner des Tests

    def test_reads_hand_built_itunes_gapless(self):
        path = self.folder / "itunes.mp3"
        path.write_bytes(build_id3_tag(("eng", " 00000000 00000210 0000038C 0000000000004E20 00000000 00000000")) + build_frame(320) * 3)
        self.assertEqual(read_itunes_gapless(path), ItunesGapless(priming=0x210, padding=0x38C, sample_count=20_000))

    def test_file_without_id3_tag_has_none(self):
        """Prüft, dass eine MP3 ohne ID3-Tag keine iTunes-Gapless-Angaben hat"""
        path = self.write_file("plain.mp3", build_frame(320) * 3)
        self.assertIsNone(read_itunes_gapless(path))

    def test_malformed_or_contradicting_itunes_gapless_is_unsupported(self):
        cases = {
            "ohne Leerzeichen vorn": [("eng", "00000000 00000210 0000038C 0000000000004E20")],
            "zu kurz": [("eng", " 00000000 00000210 0000038C")],
            "kein Hex": [("eng", " 00000000 0000021X 0000038C 0000000000004E20")],
            "zwei verschiedene": [("eng", " 00000000 00000210 0000038C 0000000000004E20"), ("deu", " 00000000 00000240 0000038C 0000000000004E20")],
        }
        for case, comments in cases.items():
            with self.subTest(case=case):
                path = self.write_file("broken.mp3", build_id3_tag(*comments) + build_frame(320) * 3)
                with self.assertRaises(Mp3ConversionFailed) as context:
                    read_itunes_gapless(path)
                self.assertEqual(context.exception.reason, "gapless_unsupported")

    def test_write_adds_tag_to_file_without_id3_and_reads_back(self):
        path = self.write_file("plain.mp3", build_frame(320) * 3)
        write_itunes_gapless(path, ItunesGapless(528, 1360, 20_000))
        self.assertEqual(read_itunes_gapless(path), ItunesGapless(528, 1360, 20_000))
        self.assertEqual(scan_path(path).frame_count, 3)

    def test_write_replaces_old_itunes_gapless_and_keeps_other_frames(self):
        path = self.write_file("tagged.mp3", build_id3_tag(("eng", " 00000000 00000001 00000002 0000000000000003")) + build_frame(320) * 3)
        tags = ID3(path)
        tags.add(TIT2(encoding=3, text=["Alba"]))
        tags.save(path, v2_version=3)
        write_itunes_gapless(path, ItunesGapless(576, 900, 44_100))
        self.assertEqual(read_itunes_gapless(path), ItunesGapless(576, 900, 44_100))
        self.assertEqual(str(ID3(path)["TIT2"]), "Alba")
        self.assertEqual(len(ID3(path).getall("COMM")), 1)

    def write_file(self, name: str, content: bytes) -> Path:
        """Schreibt [content] als Datei [name] in den Testordner und gibt ihren Pfad zurück"""
        (self.folder / name).write_bytes(content)
        return self.folder / name


class ConvertToConstantBitrateTest(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))  # Temporärer Arbeitsordner des Tests
        self.settings_path = self.folder / "settings.json"  # Einstellungsdatei des ffmpeg-Ersatzes
        self.ffmpeg_command = (sys.executable, str(FAKE_FFMPEG_PATH), str(self.settings_path))  # Aufruf des ffmpeg-Ersatzes
        self.configure_fake()

    def test_lame_source_keeps_sample_count_and_timeline(self):
        source_path = self.write_lame_source(is_mono=False)
        converted = self.convert(source_path)
        output_scan = scan_path(converted.path)
        self.assertEqual(converted.gapless_case, "lame")
        self.assertEqual(output_scan.bitrates, frozenset({320}))
        self.assertEqual(output_scan.lame_tag.identifier, "LAME3.100")
        self.assertEqual(output_scan.frame_count * SAMPLES_PER_FRAME - output_scan.lame_tag.delay - output_scan.lame_tag.padding, MUSIC_SAMPLE_COUNT)
        self.assertEqual(converted.duration_milliseconds, round(MUSIC_SAMPLE_COUNT / SAMPLE_RATE * 1000))
        self.assertEqual(converted.signal_to_distortion_decibels, math.inf)
        self.assertEqual(converted.sha256, hashlib.sha256(converted.path.read_bytes()).hexdigest())
        self.assertIsNone(read_itunes_gapless(converted.path))

    def test_lame_source_with_matching_itunes_gapless_gets_both(self):
        source_padding = SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME - LAME_DELAY - MUSIC_SAMPLE_COUNT
        itunes_text = f" 00000000 {LAME_DELAY:08X} {source_padding:08X} {MUSIC_SAMPLE_COUNT:016X} 00000000"
        source_path = self.write_lame_source(is_mono=True, id3_tag=build_id3_tag(("eng", itunes_text)))
        converted = self.convert(source_path)
        output_scan = scan_path(converted.path)
        self.assertEqual(converted.gapless_case, "lame")
        self.assertEqual(output_scan.lame_tag.identifier, "LAME3.100")
        self.assertEqual(read_itunes_gapless(converted.path), ItunesGapless(LAME_DELAY, output_scan.lame_tag.padding, MUSIC_SAMPLE_COUNT))

    def test_itunes_source_gets_itunes_gapless_with_same_priming_and_sample_count(self):
        source_path, source_padding = self.write_itunes_source(ITUNES_PRIMING)
        converted = self.convert(source_path)
        output_scan = scan_path(converted.path)
        expected_padding = source_padding + SAMPLES_PER_FRAME * (output_scan.frame_count - SOURCE_FRAME_COUNT)
        self.assertEqual(converted.gapless_case, "itunes")
        self.assertFalse(output_scan.has_bitrate_header)
        self.assertTrue(output_scan.is_mono)
        self.assertEqual(read_itunes_gapless(converted.path), ItunesGapless(ITUNES_PRIMING, expected_padding, MUSIC_SAMPLE_COUNT))

    def test_inconsistent_itunes_padding_is_recomputed_from_the_output(self):
        source_path, source_padding = self.write_itunes_source(ITUNES_PRIMING, padding_error=SAMPLES_PER_FRAME)
        converted = self.convert(source_path)
        output_scan = scan_path(converted.path)
        expected_padding = output_scan.frame_count * SAMPLES_PER_FRAME - ITUNES_PRIMING - MUSIC_SAMPLE_COUNT
        self.assertNotEqual(source_padding + SAMPLES_PER_FRAME * (output_scan.frame_count - SOURCE_FRAME_COUNT), expected_padding)
        self.assertEqual(read_itunes_gapless(converted.path), ItunesGapless(ITUNES_PRIMING, expected_padding, MUSIC_SAMPLE_COUNT))

    def test_itunes_source_with_short_priming_moves_to_the_lame_delay(self):
        source_path, _ = self.write_itunes_source(SHORT_ITUNES_PRIMING)
        converted = self.convert(source_path)
        output_scan = scan_path(converted.path)
        expected_padding = output_scan.frame_count * SAMPLES_PER_FRAME - LAME_DELAY - MUSIC_SAMPLE_COUNT
        self.assertEqual(converted.gapless_case, "itunes")
        self.assertEqual(converted.signal_to_distortion_decibels, math.inf)
        self.assertFalse(output_scan.has_bitrate_header)
        self.assertEqual(read_itunes_gapless(converted.path), ItunesGapless(LAME_DELAY, expected_padding, MUSIC_SAMPLE_COUNT))

    def test_short_itunes_priming_encodes_from_the_first_audible_sample(self):
        source_path, _ = self.write_itunes_source(SHORT_ITUNES_PRIMING, first_music_sample=RAW_TIMELINE_OFFSET)
        self.set_raw_sample(source_path, SHORT_ITUNES_PRIMING + 528, 0.9)
        self.set_raw_sample(source_path, SHORT_ITUNES_PRIMING + 529, QUIET_SAMPLE)
        converted = self.convert(source_path)
        output_raw_samples = array("f", Path(f"{converted.path}.raw").read_bytes())
        self.assertAlmostEqual(output_raw_samples[RAW_TIMELINE_OFFSET], QUIET_SAMPLE)

    def test_quiet_sound_just_before_the_cut_fails_without_gapless_info(self):
        source_path = self.write_none_source(is_mono=True)
        self.set_raw_sample(source_path, RAW_TIMELINE_OFFSET - 1, QUIET_SAMPLE)
        self.assert_fails("leading_audio_cut", source_path)

    def test_source_without_gapless_info_loses_the_flush_frame(self):
        source_path = self.write_none_source(is_mono=False)
        converted = self.convert(source_path)
        output_scan = scan_path(converted.path)
        self.assertEqual(converted.gapless_case, "none")
        self.assertFalse(output_scan.has_bitrate_header)
        self.assertEqual(output_scan.frame_count, SOURCE_FRAME_COUNT)
        self.assertEqual(converted.duration_milliseconds, round(SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME / SAMPLE_RATE * 1000))
        self.assertIsNone(read_itunes_gapless(converted.path))

    def test_source_without_gapless_info_and_music_at_the_start_fails(self):
        source_path = self.write_source(
            build_xing_frame(is_mono=True, lame_tag=None), is_mono=True, first_sample=0, sample_count=SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME
        )
        self.assert_fails("leading_audio_cut", source_path)

    def test_output_with_fewer_frames_than_the_source_fails(self):
        """Prüft, dass eine Ausgabe ohne Gapless-Angaben mit zu wenigen Frames auffällt"""
        self.configure_fake(flush_frame_count=-1)
        self.assert_fails("frame_count_mismatch", self.write_none_source(is_mono=True))

    def test_source_without_bitrate_header_is_measured_by_frames(self):
        source_path = self.write_source(
            b"", is_mono=True, first_sample=RAW_TIMELINE_OFFSET, sample_count=SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME - RAW_TIMELINE_OFFSET
        )
        frame_duration_milliseconds = round(SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME / SAMPLE_RATE * 1000)
        with source_path.open("rb") as source_file:
            self.assertGreater(abs(read_mp3_duration_milliseconds(source_file) - frame_duration_milliseconds), 100)
        converted = self.convert(source_path)
        self.assertEqual(converted.gapless_case, "none")
        self.assertEqual(converted.duration_milliseconds, frame_duration_milliseconds)

    def test_constant_bitrate_source_is_left_alone(self):
        source_path = self.folder / "constant.mp3"
        source_path.write_bytes(build_frame(320) * 10)
        self.assertIsNone(convert_to_constant_bitrate(source_path, self.folder, 240, None, ffmpeg_command=self.ffmpeg_command))
        self.assertFalse((self.folder / mp3_conversion.OUTPUT_FILE_NAME).exists())

    def test_loudest_section_is_compared_when_the_rest_is_silent(self):
        padding = LONG_SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME - LAME_DELAY - LONG_MUSIC_SAMPLE_COUNT
        header_frame = build_xing_frame(is_mono=True, lame_tag=LameTag("LAME3.99r", LAME_DELAY, padding), frame_count=LONG_SOURCE_FRAME_COUNT)
        loud_section_start = 2 * RAW_TIMELINE_OFFSET + 3 * mp3_conversion.COMPARISON_WINDOW_SAMPLES
        source_path = self.write_source(
            header_frame,
            is_mono=True,
            first_sample=loud_section_start,
            sample_count=mp3_conversion.COMPARISON_WINDOW_SAMPLES,
            frame_count=LONG_SOURCE_FRAME_COUNT,
        )
        converted = self.convert(source_path)
        self.assertEqual(converted.signal_to_distortion_decibels, math.inf)

    def test_silent_source_fails_offset_check(self):
        source_path = self.write_source(
            build_xing_frame(is_mono=True, lame_tag=None), is_mono=True, first_sample=RAW_TIMELINE_OFFSET, sample_count=0
        )
        self.assert_fails("offset_mismatch", source_path)

    def test_short_source_with_room_for_one_window_converts(self):
        frame_count = 12
        source_path = self.write_source(
            build_xing_frame(is_mono=True, lame_tag=None, frame_count=frame_count),
            is_mono=True,
            first_sample=RAW_TIMELINE_OFFSET,
            sample_count=frame_count * SAMPLES_PER_FRAME - RAW_TIMELINE_OFFSET,
            frame_count=frame_count,
        )
        self.assertEqual(self.convert(source_path).signal_to_distortion_decibels, math.inf)

    def test_rehearsal_mark_after_new_end_fails(self):
        source_path = self.write_lame_source(is_mono=True)
        latest_rehearsal_mark_milliseconds = round(MUSIC_SAMPLE_COUNT / SAMPLE_RATE * 1000) + 1
        self.assert_fails("rehearsal_mark_beyond_end", source_path, latest_rehearsal_mark_milliseconds=latest_rehearsal_mark_milliseconds)

    def test_length_far_from_database_fails(self):
        """Prüft, dass eine neue Länge mehr als 100 ms neben der DB die Umwandlung verhindert"""
        source_path = self.write_lame_source(is_mono=True)
        self.assert_fails("length_mismatch", source_path, duration_milliseconds=round(MUSIC_SAMPLE_COUNT / SAMPLE_RATE * 1000) + 101)

    def test_shifted_output_fails_offset_check(self):
        """Prüft, dass eine um 48 Samples verschobene Ausgabe auffällt"""
        self.configure_fake(shift_samples=48)
        self.assert_fails("offset_mismatch", self.write_lame_source(is_mono=True))

    def test_decoding_with_gapless_trimming_fails(self):
        arguments = ["-nostdin", "-loglevel", "error", "-i", "{path}", "-map", "0:a:0", "-f", "f32le", "-"]
        with mock.patch.object(mp3_conversion, "build_decode_arguments", lambda path: [argument.format(path=path) for argument in arguments]):
            self.assert_fails("length_mismatch", self.write_lame_source(is_mono=True))

    def test_wrong_output_bitrate_fails(self):
        """Prüft, dass eine Ausgabe mit anderer Bitrate als 320 kbit/s auffällt"""
        self.configure_fake(kilobits_per_second=256)
        self.assert_fails("output_mismatch", self.write_lame_source(is_mono=True))

    def test_missing_encoder_identifier_fails(self):
        """Prüft, dass ein LAME-Tag ohne die Kennung LAME3.100 auffällt"""
        self.configure_fake(should_ignore_encoder_metadata=True)
        self.assert_fails("output_mismatch", self.write_lame_source(is_mono=True))

    def test_wrong_lame_padding_fails(self):
        """Prüft, dass ein LAME-Tag mit anderer Sample-Zahl als das Original auffällt"""
        self.configure_fake(padding_error=1)
        self.assert_fails("output_mismatch", self.write_lame_source(is_mono=True))

    def test_failing_encoder_and_decoder_fail(self):
        for settings in ({"encode_exit_code": 1}, {"decode_exit_code": 1}):
            with self.subTest(settings=settings):
                self.configure_fake(**settings)
                self.assert_fails("ffmpeg_failed", self.write_lame_source(is_mono=True))

    def test_missing_ffmpeg_fails(self):
        source_path = self.write_lame_source(is_mono=True)
        with self.assertRaises(Mp3ConversionFailed) as context:
            convert_to_constant_bitrate(source_path, self.folder, 417, None, ffmpeg_command=(str(self.folder / "missing_ffmpeg"),))
        self.assertEqual(context.exception.reason, "ffmpeg_failed")

    def test_slow_ffmpeg_is_stopped_after_timeout(self):
        self.configure_fake(sleep_seconds=10)
        source_path = self.write_lame_source(is_mono=True)
        started_at = time.monotonic()
        with mock.patch.object(mp3_conversion, "FFMPEG_TIMEOUT_SECONDS", 0.5):
            self.assert_fails("ffmpeg_timeout", source_path)
        self.assertLess(time.monotonic() - started_at, 5)

    def test_cancel_event_stops_ffmpeg(self):
        self.configure_fake(sleep_seconds=10)
        source_path = self.write_lame_source(is_mono=True)
        cancel_event = threading.Event()
        cancel_timer = threading.Timer(0.3, cancel_event.set)
        cancel_timer.start()
        started_at = time.monotonic()
        with self.assertRaises(Mp3ConversionFailed) as context:
            convert_to_constant_bitrate(source_path, self.folder, 417, None, ffmpeg_command=self.ffmpeg_command, cancel_event=cancel_event)
        cancel_timer.join()
        self.assertEqual(context.exception.reason, "cancelled")
        self.assertLess(time.monotonic() - started_at, 5)

    def test_short_source_fails(self):
        source_path = self.write_source(
            build_xing_frame(is_mono=True, lame_tag=None, frame_count=8), is_mono=True, first_sample=0, sample_count=8 * SAMPLES_PER_FRAME, frame_count=8
        )
        self.assert_fails("too_short", source_path)

    def configure_fake(self, **settings) -> None:
        """Schreibt die Einstellungen, die der ffmpeg-Ersatz beim Start liest"""
        self.settings_path.write_text(json.dumps(settings))

    def write_lame_source(self, *, is_mono: bool, id3_tag: bytes = b"") -> Path:
        padding = SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME - LAME_DELAY - MUSIC_SAMPLE_COUNT
        lame_tag = LameTag(identifier="LAME3.99r", delay=LAME_DELAY, padding=padding)
        header_frame = build_xing_frame(is_mono=is_mono, lame_tag=lame_tag)
        return self.write_source(header_frame, is_mono=is_mono, first_sample=RAW_TIMELINE_OFFSET, sample_count=MUSIC_SAMPLE_COUNT, id3_tag=id3_tag)

    def write_itunes_source(self, priming: int, *, first_music_sample: int | None = None, padding_error: int = 0) -> tuple[Path, int]:
        source_padding = SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME - priming - MUSIC_SAMPLE_COUNT + padding_error
        itunes_text = f" 00000000 {priming:08X} {source_padding:08X} {MUSIC_SAMPLE_COUNT:016X} 00000000 00000000"
        music_end = priming + 529 + MUSIC_SAMPLE_COUNT
        first_sample = priming + 529 if first_music_sample is None else first_music_sample
        source_path = self.write_source(
            build_xing_frame(is_mono=True, lame_tag=None),
            is_mono=True,
            first_sample=first_sample,
            sample_count=music_end - first_sample,
            id3_tag=build_id3_tag(("eng", itunes_text)),
        )
        return source_path, source_padding

    def set_raw_sample(self, source_path: Path, index: int, value: float) -> None:
        raw_path = Path(f"{source_path}.raw")
        raw_samples = array("f", raw_path.read_bytes())
        raw_samples[index] = value
        raw_path.write_bytes(raw_samples.tobytes())

    def write_none_source(self, *, is_mono: bool) -> Path:
        sample_count = SOURCE_FRAME_COUNT * SAMPLES_PER_FRAME - RAW_TIMELINE_OFFSET
        header_frame = build_xing_frame(is_mono=is_mono, lame_tag=None)
        return self.write_source(header_frame, is_mono=is_mono, first_sample=RAW_TIMELINE_OFFSET, sample_count=sample_count)

    def write_source(
        self,
        header_frame: bytes,
        *,
        is_mono: bool,
        first_sample: int,
        sample_count: int,
        id3_tag: bytes = b"",
        frame_count: int = SOURCE_FRAME_COUNT,
    ) -> Path:
        channel_count = 1 if is_mono else 2
        source_path = self.folder / "source.mp3"
        music_frames = b"".join(
            build_frame(128 if number % 2 == 0 else 192, is_mono=is_mono, payload=number.to_bytes(FRAME_NUMBER_BYTES, "big")) for number in range(frame_count)
        )
        source_path.write_bytes(id3_tag + header_frame + music_frames)
        raw_samples = array("f", bytes(4 * frame_count * SAMPLES_PER_FRAME * channel_count))
        noise = build_noise(sample_count * channel_count)
        raw_samples[first_sample * channel_count : (first_sample + sample_count) * channel_count] = noise
        Path(f"{source_path}.raw").write_bytes(raw_samples.tobytes())
        return source_path

    def convert(
        self,
        source_path: Path,
        *,
        latest_rehearsal_mark_milliseconds: int | None = None,
        duration_milliseconds: int | None = None,
    ):
        if duration_milliseconds is None:
            with source_path.open("rb") as source_file:
                duration_milliseconds = read_mp3_duration_milliseconds(source_file)
        return convert_to_constant_bitrate(
            source_path, self.folder, duration_milliseconds, latest_rehearsal_mark_milliseconds, ffmpeg_command=self.ffmpeg_command
        )

    def assert_fails(self, reason: str, source_path: Path, **convert_options) -> None:
        with self.assertRaises(Mp3ConversionFailed) as context:
            self.convert(source_path, **convert_options)
        self.assertEqual(context.exception.reason, reason)


def build_scan(*, lame_tag: LameTag | None = None, sample_rate: int = SAMPLE_RATE, is_mono: bool = False) -> Mp3BitrateScan:
    return Mp3BitrateScan(
        frame_count=SOURCE_FRAME_COUNT,
        bitrates=frozenset({128, 192}),
        average_kilobits_per_second=160,
        has_bitrate_header=True,
        sample_rate=sample_rate,
        is_mono=is_mono,
        lame_tag=lame_tag,
    )


def build_noise(sample_count: int, *, seed: int = 7) -> array:
    """Gibt [sample_count] gleichverteilte Zufalls-Samples zwischen -0,5 und 0,5 zurück"""
    generator = random.Random(seed)
    return array("f", (generator.uniform(-0.5, 0.5) for _ in range(sample_count)))


def build_noisy_copy(*, noise_scale: float) -> tuple[array, array]:
    reference = build_noise(COMPARISON_LENGTH, seed=1)
    noise = build_noise(COMPARISON_LENGTH + 2 * mp3_conversion.COMPARISON_MARGIN_SAMPLES, seed=2)
    converted = array("f", noise)
    margin = mp3_conversion.COMPARISON_MARGIN_SAMPLES
    for index, sample in enumerate(reference):
        converted[margin + index] = sample + noise[margin + index] * noise_scale
    return reference, converted


def build_frame(kilobits_per_second: int, *, is_mono: bool = False, payload: bytes = b"") -> bytes:
    header = bytes([0xFF, 0xFB, BITRATE_INDEXES[kilobits_per_second] << 4 | SAMPLE_RATE_INDEX << 2, 0b11 << 6 if is_mono else 0])
    frame_bytes = SAMPLES_PER_FRAME // 8 * kilobits_per_second * 1000 // SAMPLE_RATE
    return header + payload.ljust(frame_bytes - len(header), b"\x00")


def build_xing_frame(*, is_mono: bool, lame_tag: LameTag | None, frame_count: int = SOURCE_FRAME_COUNT) -> bytes:
    side_information = bytes(17 if is_mono else 32)
    xing = b"Xing" + XING_ALL_FLAGS + frame_count.to_bytes(4, "big") + bytes(4) + bytes(100) + bytes(4)
    lame = b""
    if lame_tag is not None:
        delay_and_padding = (lame_tag.delay << 12 | lame_tag.padding).to_bytes(3, "big")
        lame = lame_tag.identifier.encode().ljust(9, b"\x00") + bytes(12) + delay_and_padding
    return build_frame(128, is_mono=is_mono, payload=side_information + xing + lame)


def build_id3_tag(*comments: tuple[str, str]) -> bytes:
    frames = b""
    for language, text in comments:
        body = b"\x00" + language.encode() + b"iTunSMPB\x00" + text.encode("latin-1")
        frames += b"COMM" + len(body).to_bytes(4, "big") + b"\x00\x00" + body
    size = len(frames)
    return b"ID3\x03\x00\x00" + bytes([(size >> 21) & 0x7F, (size >> 14) & 0x7F, (size >> 7) & 0x7F, size & 0x7F]) + frames


def scan_path(path: Path) -> Mp3BitrateScan:
    """Scannt die MP3 unter [path]"""
    with path.open("rb") as file:
        return scan_mp3_bitrates(file)
