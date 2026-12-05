// Pakete
import assert from "node:assert/strict";
import { describe, test } from "node:test";

// Eigene Dateien
import {
  formatNameWithTransposition,
  formatPosition,
  groupableWarnings,
  hasInvisibleCharacter,
  isIgnoredName,
  warningOrder,
} from "../static/check.js";
import {
  buildCountInPath,
  buildPlaybackPath,
  buildTimestampPath,
  createCountInEntry,
  createMessage,
  createMp3Entry,
  createOtherFileEntry,
  createPdfEntry,
  createPlaybackWithTimestamps,
  createTextFileEntry,
  filterMessagesByCode,
  formatTimestampLine,
  formatTimestampLines,
  runCheck,
} from "./fixtures.js";

describe("Exportierte Hilfsfunktionen", () => {
  test("hasInvisibleCharacter erkennt Format- und Steuerzeichen, auch bei wiederholtem Aufruf", () => {
    assert.equal(hasInvisibleCharacter("Alba"), false);
    assert.equal(hasInvisibleCharacter("A\tB"), false);
    assert.equal(hasInvisibleCharacter("Al​ba"), true);
    assert.equal(hasInvisibleCharacter("Al​ba"), true);
    assert.equal(hasInvisibleCharacter("Alba\u0007"), true);
    assert.equal(hasInvisibleCharacter("‮Alba"), true);
  });

  test("isIgnoredName ignoriert .DS_Store und ._-Dateien", () => {
    assert.equal(isIgnoredName(".DS_Store"), true);
    assert.equal(isIgnoredName("._Alba.mp3"), true);
    assert.equal(isIgnoredName("Alba.mp3"), false);
    assert.equal(isIgnoredName("_Alba.mp3"), false);
  });

  test("formatNameWithTransposition hängt die Stimmung an, falls vorhanden", () => {
    assert.equal(formatNameWithTransposition({ name: "Trompete", transposition: "B" }), "Trompete in B");
    assert.equal(formatNameWithTransposition({ name: "DrumSet", transposition: "" }), "DrumSet");
    assert.equal(formatNameWithTransposition({ name: "DrumSet", transposition: null }), "DrumSet");
  });

  test("formatPosition formatiert als MM:SS.mmm", () => {
    assert.equal(formatPosition(0), "00:00.000");
    assert.equal(formatPosition(61234), "01:01.234");
    assert.equal(formatPosition(65967), "01:05.967");
  });

  test("warningOrder und groupableWarnings sind festgelegt", () => {
    assert.deepEqual(warningOrder, [
      "letters_differ_between_variants",
      "letter_time_differs_between_variants",
      "count_in_tempo_mismatch",
      "missing_timestamps",
      "part_without_viewers",
      "missing_separator",
      "unknown_type_instrument",
      "first_letter_not_at_start",
    ]);
    assert.deepEqual([...groupableWarnings], ["missing_separator", "unknown_type_instrument", "first_letter_not_at_start"]);
  });
});

describe("Sauberer Song-Ordner", () => {
  test("liefert Noten, Playbacks, Einzähler und Paare ohne Meldungen", async () => {
    const checkResult = await runCheck(
      [
        createPdfEntry("Noten/Alba - Trompete in B.pdf"),
        createPdfEntry("Noten/Alba - Tuba Leicht.pdf"),
        createOtherFileEntry("Noten/.DS_Store"),
        createMp3Entry("Playbacks/Alba.mp3"),
        createMp3Entry("Playbacks/Alba - ohne Drums.mp3"),
        createOtherFileEntry("Playbacks/._Alba.mp3"),
        createTextFileEntry("Playbacks/Timestamps/Alba.txt", ["A 00:00:00 4-4", "B 00:10:15 auftakt", "", "C 01:05:29 4-4"]),
        createTextFileEntry("Playbacks/Timestamps/Alba - ohne Drums.txt", ["A 00:00:00 4-4", "B 00:10:15 Auftakt", "C 01:05:29 4-4"]),
        createCountInEntry("4-4", 1500),
        createCountInEntry("Auftakt", 900),
      ],
      { folders: new Set(["Noten", "Playbacks", "Playbacks/Timestamps", "Playbacks/Einzaehler"]) },
    );
    const rehearsalMarks = [
      { name: "A", position_ms: 0, count_in: "4-4" },
      { name: "B", position_ms: 10500, count_in: "Auftakt" },
      { name: "C", position_ms: 65967, count_in: "4-4" },
    ];
    assert.deepEqual(checkResult, {
      song_name: "Alba",
      can_upload: true,
      messages: [],
      sheet_music: [
        { path: "Noten/Alba - Trompete in B.pdf", part_id: 106, part_label: "Trompete in B", level_id: 1, level_name: "Normal" },
        { path: "Noten/Alba - Tuba Leicht.pdf", part_id: 108, part_label: "Tuba in C", level_id: 3, level_name: "Leicht" },
      ],
      playbacks: [
        { path: "Playbacks/Alba.mp3", type: "Normal", duration_ms: 120000, suggested_instrument_ids: [], letters: rehearsalMarks },
        { path: "Playbacks/Alba - ohne Drums.mp3", type: "ohne Drums", duration_ms: 120000, suggested_instrument_ids: [9], letters: rehearsalMarks },
      ],
      count_ins: [
        { path: "Playbacks/Einzaehler/Alba 4-4.mp3", name: "4-4", duration_ms: 1500 },
        { path: "Playbacks/Einzaehler/Alba Auftakt.mp3", name: "Auftakt", duration_ms: 900 },
      ],
      timestamp_pairs: [
        { audio_path: "Playbacks/Alba.mp3", timestamps_path: "Playbacks/Timestamps/Alba.txt" },
        { audio_path: "Playbacks/Alba - ohne Drums.mp3", timestamps_path: "Playbacks/Timestamps/Alba - ohne Drums.txt" },
      ],
    });
  });
});

describe("Struktur und Song", () => {
  test("meldet falsche Einträge, Ordner, Dateitypen, Größe und Präfix in Dateireihenfolge", async () => {
    const checkResult = await runCheck([
      createOtherFileEntry("Liesmich.txt"),
      createOtherFileEntry("Extras/a.pdf"),
      createOtherFileEntry("Extras/b.pdf"),
      createPdfEntry("Noten/Alt/Alba - Tuba.pdf"),
      createOtherFileEntry("Noten/Alba - Tuba.docx"),
      createOtherFileEntry("Playbacks/Alba.wav"),
      createOtherFileEntry("Playbacks/Timestamps/Alba.rtf"),
      createOtherFileEntry("Playbacks/Einzaehler/Alba 4-4.wav"),
      createMp3Entry("Playbacks/Sonstiges/x.mp3"),
      createPdfEntry("Noten/Alba - Trompete in C.pdf", { size: 50 * 1024 * 1024 }),
      createPdfEntry("Noten/Alab - Tuba.pdf", { size: 50 * 1024 * 1024 + 1 }),
    ]);
    assert.equal(checkResult.can_upload, false);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unexpected_entry", "Liesmich.txt", "Gehört in „Noten“ oder „Playbacks“"),
      createMessage("error", "unexpected_entry", "Extras", "Nur „Noten“ und „Playbacks“ erlaubt"),
      createMessage("error", "unexpected_folder", "Noten/Alt", "Unterordner nicht erlaubt"),
      createMessage("error", "wrong_file_type", "Noten/Alba - Tuba.docx", "Nur PDF erlaubt"),
      createMessage("error", "wrong_file_type", "Playbacks/Alba.wav", "Nur MP3 erlaubt"),
      createMessage("error", "wrong_file_type", "Playbacks/Timestamps/Alba.rtf", "Nur TXT erlaubt"),
      createMessage("error", "wrong_file_type", "Playbacks/Einzaehler/Alba 4-4.wav", "Nur MP3 erlaubt"),
      createMessage("error", "unexpected_folder", "Playbacks/Sonstiges", "Nur „Timestamps“ und „Einzaehler“ erlaubt"),
      createMessage("error", "file_too_large", "Noten/Alab - Tuba.pdf", "Größer als 50 MB"),
      createMessage("error", "prefix_mismatch", "Noten/Alab - Tuba.pdf", "„Alab“ statt „Alba“", {
        suggestion: "Noten/Alba - Tuba.pdf",
        suggestionLabel: "Alba",
      }),
    ]);
    assert.deepEqual(checkResult.sheet_music, [
      { path: "Noten/Alba - Trompete in C.pdf", part_id: 107, part_label: "Trompete in C", level_id: 1, level_name: "Normal" },
      { path: "Noten/Alab - Tuba.pdf", part_id: 108, part_label: "Tuba in C", level_id: 1, level_name: "Normal" },
    ]);
  });

  test("übernommene Umbenennung prüft mit neuem Namen, behält aber den Originalpfad", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alab - Tuba.pdf")], {
      renames: { "Noten/Alab - Tuba.pdf": "Noten/Alba - Tuba.pdf" },
    });
    assert.deepEqual(checkResult.messages, []);
    assert.equal(checkResult.can_upload, true);
    assert.deepEqual(checkResult.sheet_music, [
      { path: "Noten/Alab - Tuba.pdf", part_id: 108, part_label: "Tuba in C", level_id: 1, level_name: "Normal" },
    ]);
  });

  test("Playback ohne Songnamen am Anfang bekommt Vorschlag ohne Zusatz", async () => {
    const checkResult = await runCheck([createMp3Entry("Playbacks/Albatross.mp3")]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "prefix_mismatch", "Playbacks/Albatross.mp3", "Beginnt nicht mit „Alba“", {
        suggestion: "Playbacks/Alba.mp3",
        suggestionLabel: "Alba",
      }),
      createMessage("warning", "missing_timestamps", "Playbacks/Albatross.mp3", "Keine TXT, also ohne Buchstaben"),
    ]);
    assert.equal(checkResult.playbacks[0].type, "Normal");
  });

  test("leerer Ordner und kein Inhalt", async () => {
    const checkResult = await runCheck([createOtherFileEntry("Liesmich.txt")], { folders: new Set(["Noten"]) });
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unexpected_entry", "Liesmich.txt", "Gehört in „Noten“ oder „Playbacks“"),
      createMessage("error", "no_content", null, "Keine Noten und keine Playbacks"),
      createMessage("error", "empty_folder", "Noten", "Ordner ist leer"),
    ]);
  });

  test("Kategorie, vorhandener Song und unsichtbares Zeichen im Songnamen", async () => {
    const tequilaFiles = [createPdfEntry("Noten/Tequila - Tuba.pdf")];
    const existingSongCheckResult = await runCheck(tequilaFiles, { songName: "Tequila" });
    assert.deepEqual(existingSongCheckResult.messages, [createMessage("error", "song_exists", null, "Song gibt es in dieser Kategorie schon")]);
    const updateCheckResult = await runCheck(tequilaFiles, { songName: "Tequila", isUpdating: true });
    assert.deepEqual(updateCheckResult.messages, []);
    const otherCategoryCheckResult = await runCheck(tequilaFiles, { songName: "Tequila", categoryId: 2 });
    assert.deepEqual(otherCategoryCheckResult.messages, []);
    const unknownCategoryCheckResult = await runCheck([createPdfEntry("Noten/Alba - Tuba.pdf")], { categoryId: 99 });
    assert.deepEqual(unknownCategoryCheckResult.messages, [createMessage("error", "unknown_category", null, "Kategorie gibt es nicht")]);
    const invisibleCharacterCheckResult = await runCheck([createPdfEntry("Noten/Al​ba - Tuba.pdf")], { songName: "Al​ba" });
    assert.deepEqual(filterMessagesByCode(invisibleCharacterCheckResult, "invisible_character")[0], createMessage("error", "invisible_character", null, "Unsichtbares Zeichen im Namen des Song-Ordners"));
  });
});

describe("Noten", () => {
  test("part_without_viewers warnt, die Noten bleiben im Ergebnis", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alba - Akkordblatt.pdf")]);
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "part_without_viewers", "Noten/Alba - Akkordblatt.pdf", "Sieht in der App niemand"),
    ]);
    assert.equal(checkResult.can_upload, true);
    assert.deepEqual(checkResult.sheet_music, [
      { path: "Noten/Alba - Akkordblatt.pdf", part_id: 120, part_label: "Akkordblatt in C", level_id: 1, level_name: "Normal" },
    ]);
  });

  test("Stimmen-, Level- und Doppelt-Fehler mit Vorschlägen", async () => {
    const checkResult = await runCheck([
      createPdfEntry("Noten/Alba - Trompete.pdf"),
      createPdfEntry("Noten/Alba - Trompete in D.pdf"),
      createPdfEntry("Noten/Alba - Tuba Anfänqer.pdf"),
      createPdfEntry("Noten/Alba - Tubba Leicht.pdf"),
      createPdfEntry("Noten/Alba - Tuba.pdf"),
      createPdfEntry("Noten/Alba - tuba normal.pdf"),
      createPdfEntry("Noten/Alba - Kaputt.pdf", { isValid: false }),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "ambiguous_part", "Noten/Alba - Trompete.pdf", "Stimmung fehlt: B oder C"),
      createMessage("error", "unknown_part", "Noten/Alba - Trompete in D.pdf", "Stimme „Trompete in D“ unbekannt"),
      createMessage("error", "unknown_level", "Noten/Alba - Tuba Anfänqer.pdf", "„Anfänqer“ ist kein Level", {
        suggestion: "Noten/Alba - Tuba Anfänger.pdf",
        suggestionLabel: "Anfänger",
      }),
      createMessage("error", "unknown_part", "Noten/Alba - Tubba Leicht.pdf", "Stimme „Tubba“ unbekannt", {
        suggestion: "Noten/Alba - Tuba Leicht.pdf",
        suggestionLabel: "Tuba",
      }),
      createMessage("error", "duplicate_sheet_music", "Noten/Alba - tuba normal.pdf", "Doppelt mit „Alba - Tuba.pdf“", {
        related: "Noten/Alba - Tuba.pdf",
      }),
      createMessage("error", "invalid_file_content", "Noten/Alba - Kaputt.pdf", "Kein gültiges PDF"),
    ]);
  });
});

describe("Timestamps", () => {
  test("missing_timestamps warnt, Playback kommt ohne Buchstaben mit", async () => {
    const checkResult = await runCheck([createMp3Entry("Playbacks/Alba.mp3", 90000)]);
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "missing_timestamps", "Playbacks/Alba.mp3", "Keine TXT, also ohne Buchstaben"),
    ]);
    assert.equal(checkResult.can_upload, true);
    assert.deepEqual(checkResult.playbacks, [
      { path: "Playbacks/Alba.mp3", type: "Normal", duration_ms: 90000, suggested_instrument_ids: [], letters: [] },
    ]);
    assert.deepEqual(checkResult.timestamp_pairs, []);
  });

  test("duplicate_letter, aber nicht nach D.S. oder D.C.", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps(
        "Normal",
        formatTimestampLines([["A", 0], ["B", 10], ["D.S.", 20], ["B", 30], ["C", 40], ["D.C.", 50], ["A", 60], ["A", 70]]),
      ),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "duplicate_letter", "Playbacks/Timestamps/Alba.txt", "„A“ doppelt", { line: 8 }),
    ]);
    assert.deepEqual(checkResult.playbacks, []);
    assert.deepEqual(checkResult.timestamp_pairs, [
      { audio_path: "Playbacks/Alba.mp3", timestamps_path: "Playbacks/Timestamps/Alba.txt" },
    ]);
  });

  test("first_letter_not_at_start nennt die Zeile des ersten Buchstabens", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Normal", ["", formatTimestampLine("A", 2, "4-4"), formatTimestampLine("B", 10, "4-4")]),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "first_letter_not_at_start", "Playbacks/Timestamps/Alba.txt", "„A“ beginnt nicht bei 0:00", { line: 2 }),
    ]);
    assert.equal(checkResult.can_upload, true);
    assert.deepEqual(checkResult.playbacks[0].letters, [
      { name: "A", position_ms: 2000, count_in: "4-4" },
      { name: "B", position_ms: 10000, count_in: "4-4" },
    ]);
  });

  test("unknown_count_in mit Hinweis auf zu kurzen Songnamen und unused_count_in", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Normal", [formatTimestampLine("A", 0, "4-4"), formatTimestampLine("B", 10, "5-4")]),
      createCountInEntry("Prelude 4-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unknown_count_in", "Playbacks/Timestamps/Alba.txt", "Einzähler „4-4“ fehlt – Songname zu kurz? Es gibt „Prelude 4-4“", { line: 1 }),
      createMessage("error", "unknown_count_in", "Playbacks/Timestamps/Alba.txt", "Einzähler „5-4“ fehlt", { line: 2 }),
      createMessage("error", "unused_count_in", buildCountInPath("Prelude 4-4"), "Von keiner TXT benutzt"),
    ]);
    assert.deepEqual(checkResult.playbacks, []);
    assert.deepEqual(checkResult.count_ins, [{ path: buildCountInPath("Prelude 4-4"), name: "Prelude 4-4", duration_ms: 1500 }]);
  });

  test("Zeilenfehler in der TXT", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps(
        "Normal",
        ["A 00:00:00 4-4", "B 00:10", "C 0:20:00 4-4", "D 00:60:00 4-4", "E 00:30:30 4-4", "F​ 00:40:00 4-4", "Ä 00:50:00 4-4", "G 00:50:00 4-4", "H 00:45:00 4-4", "I 03:00:00 4-4"],
        150000,
      ),
      createCountInEntry("4-4"),
    ]);
    const timestampPath = "Playbacks/Timestamps/Alba.txt";
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_timestamp_line", timestampPath, "Zeile unvollständig (Buchstabe, Zeit, Einzähler)", { line: 2 }),
      createMessage("error", "invalid_timestamp_line", timestampPath, "„0:20:00“ ist keine Zeit (MM:SS:FF)", { line: 3 }),
      createMessage("error", "invalid_frames", timestampPath, "„00:60:00“ ungültig (max. 59 s, 29 Frames)", { line: 4 }),
      createMessage("error", "invalid_frames", timestampPath, "„00:30:30“ ungültig (max. 59 s, 29 Frames)", { line: 5 }),
      createMessage("error", "invisible_character_text", timestampPath, "Unsichtbares Zeichen in der Zeile", { line: 6 }),
      createMessage("error", "invalid_letter", timestampPath, "„Ä“ ist kein gültiger Buchstabe", { line: 7 }),
      createMessage("error", "duplicate_position", timestampPath, "„G“ an gleicher Stelle wie „Ä“", { line: 8 }),
      createMessage("error", "letters_not_ascending", timestampPath, "„H“ liegt zeitlich vor „G“", { line: 9 }),
      createMessage("error", "letter_after_end", timestampPath, "„I“ nach MP3-Ende (2:30)", { line: 10 }),
    ]);
  });

  test("ungültige Kodierung, leere TXT und TXT ohne MP3", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Normal", null),
      ...createPlaybackWithTimestamps("langsamer", [""]),
      createMp3Entry(buildPlaybackPath("ohne Drums")),
      createTextFileEntry(buildTimestampPath("ohne Dums"), formatTimestampLines([["A", 0]])),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "orphan_timestamps", buildTimestampPath("ohne Dums"), "TXT ohne passende MP3", {
        suggestion: buildTimestampPath("ohne Drums"),
        suggestionLabel: "ohne Drums",
      }),
      createMessage("error", "invalid_encoding", buildTimestampPath("Normal"), "TXT nicht als UTF-8 gespeichert"),
      createMessage("error", "empty_timestamps", buildTimestampPath("langsamer"), "TXT ist leer"),
      createMessage("warning", "missing_timestamps", buildPlaybackPath("ohne Drums"), "Keine TXT, also ohne Buchstaben"),
      createMessage("error", "unused_count_in", buildCountInPath("4-4"), "Von keiner TXT benutzt"),
    ]);
  });
});

describe("Varianten", () => {
  test("Gruppierung und letters_differ_between_variants", async () => {
    const normalRehearsalMarks = [["A", 0], ["B", 10], ["C", 20], ["D", 30]];
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Normal", formatTimestampLines(normalRehearsalMarks)),
      ...createPlaybackWithTimestamps("langsamer", formatTimestampLines([...normalRehearsalMarks, ["E", 40]])),
      ...createPlaybackWithTimestamps("ohne Drums", formatTimestampLines([["A", 0], ["B", 10], ["D", 30], ["E", 40]])),
      ...createPlaybackWithTimestamps("Altsaxophon - lauter", formatTimestampLines([["A", 0], ["B", 10]])),
      ...createPlaybackWithTimestamps("Trompete - lauter_langsamer", formatTimestampLines([["A", 0], ["X", 10], ["Y", 20], ["Z", 30]])),
      ...createPlaybackWithTimestamps("lauter", formatTimestampLines([["A", 0]])),
      ...createPlaybackWithTimestamps("SoloPart", formatTimestampLines([["A", 0], ["Q", 10]])),
      ...createPlaybackWithTimestamps("Part A - ohne Drums", formatTimestampLines([["A", 0]])),
      ...createPlaybackWithTimestamps("Part A", formatTimestampLines([["A", 0], ["B", 10]])),
      ...createPlaybackWithTimestamps("Part B - ohne Drums", formatTimestampLines([["A", 0], ["B", 10]])),
      ...createPlaybackWithTimestamps("Part B - langsamer", formatTimestampLines([["A", 0]])),
      createCountInEntry("4-4"),
    ]);
    /** Erstellt die Warnung „letters_differ_between_variants“ für die TXT der Variante [variant] */
    const createDifferenceMessage = (variant, text) => createMessage("warning", "letters_differ_between_variants", buildTimestampPath(variant), text);
    assert.deepEqual(checkResult.messages, [
      createDifferenceMessage("langsamer", "Zusätzlich „E“ (vgl. „Normal“)"),
      createDifferenceMessage("ohne Drums", "Fehlt „C“, zusätzlich „E“ (vgl. „Normal“)"),
      createDifferenceMessage("Altsaxophon - lauter", "Fehlt „C“, „D“ (vgl. „Normal“)"),
      createDifferenceMessage("Trompete - lauter_langsamer", "Andere Buchstaben als Normal:\nHier: A X Y Z\nNormal: A B C D"),
      createDifferenceMessage("lauter", "Andere Buchstaben als Normal:\nHier: A\nNormal: A B C D"),
      createDifferenceMessage("Part A - ohne Drums", "Fehlt „B“ (vgl. „Part A“)"),
      createDifferenceMessage("Part B - langsamer", "Fehlt „B“ (vgl. „Part B - ohne Drums“)"),
    ]);
    assert.equal(checkResult.can_upload, true);
    assert.equal(checkResult.playbacks.length, 11);
  });

  test("letter_time_differs_between_variants nur bei Ausreißern in der Mitte", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Normal", formatTimestampLines([["A", 0], ["B", 10], ["C", 20], ["D", 30], ["E", 40]])),
      ...createPlaybackWithTimestamps("langsamer", formatTimestampLines([["A", 0], ["B", 12], ["C", 30], ["D", 36], ["E", 48]])),
      ...createPlaybackWithTimestamps("ohne Drums", formatTimestampLines([["A", 0], ["B", 15], ["C", 30], ["D", 45], ["E", 60]])),
      ...createPlaybackWithTimestamps("lauter", formatTimestampLines([["A", 0], ["B", 10], ["C", 20], ["D", 30], ["E", 50]])),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "letter_time_differs_between_variants", buildTimestampPath("langsamer"), "„C“ bei 0:30, erwartet ~0:24", { line: 3 }),
    ]);
  });

  test("count_in_tempo_mismatch: eine Meldung je TXT und Einzähler", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Normal", [
        formatTimestampLine("A", 0, "4-4"),
        formatTimestampLine("B", 10, "4-4langsamer"),
        formatTimestampLine("C", 20, "3-4langsamer"),
        formatTimestampLine("D", 30, "4-4LANGSAMER"),
      ]),
      ...createPlaybackWithTimestamps("langsamer", [
        formatTimestampLine("A", 0, "4-4langsamer"),
        formatTimestampLine("B", 10, "4-4"),
        formatTimestampLine("C", 20, "2-4"),
        formatTimestampLine("D", 30, "4-4"),
      ]),
      createCountInEntry("4-4"),
      createCountInEntry("4-4langsamer"),
      createCountInEntry("3-4langsamer"),
      createCountInEntry("2-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "count_in_tempo_mismatch", buildTimestampPath("Normal"), "Normales Playback mit Einzähler „4-4langsamer“ bei „B“, „D“, gemeint „4-4“?", { line: 2 }),
      createMessage("warning", "count_in_tempo_mismatch", buildTimestampPath("Normal"), "Normales Playback mit langsamem Einzähler „3-4langsamer“ bei „C“", { line: 3 }),
      createMessage("warning", "count_in_tempo_mismatch", buildTimestampPath("langsamer"), "Langsames Playback mit Einzähler „4-4“ bei „B“, „D“, gemeint „4-4langsamer“?", { line: 2 }),
    ]);
    assert.deepEqual(
      checkResult.playbacks[0].letters.map((rehearsalMark) => rehearsalMark.count_in),
      ["4-4", "4-4langsamer", "3-4langsamer", "4-4langsamer"],
    );
  });
});

describe("Instrumente im Zusatz", () => {
  test("unknown_type_instrument und ambiguous_type_instrument bei MP3 und TXT", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Tenorsaxophone - lauter", formatTimestampLines([["A", 0]])),
      ...createPlaybackWithTimestamps("Part B - Saxaphon", formatTimestampLines([["A", 0]])),
      createMp3Entry(buildPlaybackPath("Klarinette")),
      createMp3Entry(buildPlaybackPath("Saxophon")),
      createMp3Entry(buildPlaybackPath("Pauke")),
      createCountInEntry("4-4"),
    ]);
    const saxophoneFamily = "Altsaxophon, Baritonsaxophon, Tenorsaxophon";
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "unknown_type_instrument", buildPlaybackPath("Tenorsaxophone - lauter"), "Tippfehler im Zusatz: „Tenorsaxophone“", {
        suggestion: buildPlaybackPath("Tenorsaxophon - lauter"),
        suggestionLabel: "Tenorsaxophon",
      }),
      createMessage("error", "ambiguous_type_instrument", buildPlaybackPath("Part B - Saxaphon"), `„Saxaphon“ ist kein genaues Instrument, gemeint ist eines von: ${saxophoneFamily}`, {
        suggestion: buildPlaybackPath("Part B - Altsaxophon"),
        suggestionLabel: "Altsaxophon",
      }),
      createMessage("error", "ambiguous_type_instrument", buildPlaybackPath("Klarinette"), "„Klarinette“ ist kein genaues Instrument, gemeint ist eines von: Bassklarinette, Kontraklarinette"),
      createMessage("error", "ambiguous_type_instrument", buildPlaybackPath("Saxophon"), `„Saxophon“ ist kein genaues Instrument, gemeint ist eines von: ${saxophoneFamily}`, {
        suggestion: buildPlaybackPath("Altsaxophon"),
        suggestionLabel: "Altsaxophon",
      }),
      createMessage("error", "ambiguous_type_instrument", buildPlaybackPath("Pauke"), "„Pauke“ ist kein genaues Instrument, gemeint ist eines von: Handpauke, Kesselpauke"),
      createMessage("warning", "unknown_type_instrument", buildTimestampPath("Tenorsaxophone - lauter"), "Tippfehler im Zusatz: „Tenorsaxophone“", {
        suggestion: buildTimestampPath("Tenorsaxophon - lauter"),
        suggestionLabel: "Tenorsaxophon",
      }),
      createMessage("error", "ambiguous_type_instrument", buildTimestampPath("Part B - Saxaphon"), `„Saxaphon“ ist kein genaues Instrument, gemeint ist eines von: ${saxophoneFamily}`, {
        suggestion: buildTimestampPath("Part B - Altsaxophon"),
        suggestionLabel: "Altsaxophon",
      }),
      createMessage("warning", "missing_timestamps", buildPlaybackPath("Klarinette"), "Keine TXT, also ohne Buchstaben"),
      createMessage("warning", "missing_timestamps", buildPlaybackPath("Saxophon"), "Keine TXT, also ohne Buchstaben"),
      createMessage("warning", "missing_timestamps", buildPlaybackPath("Pauke"), "Keine TXT, also ohne Buchstaben"),
    ]);
    assert.deepEqual(
      checkResult.playbacks.map((playback) => playback.suggested_instrument_ids),
      [[], [], [], [], []],
    );
  });

  test("übernommener Vorschlag beseitigt die Warnung und liefert die Instrument-ID", async () => {
    const checkResult = await runCheck(
      [...createPlaybackWithTimestamps("Tenorsaxophone - lauter", formatTimestampLines([["A", 0]])), createCountInEntry("4-4")],
      {
        renames: {
          [buildPlaybackPath("Tenorsaxophone - lauter")]: buildPlaybackPath("Tenorsaxophon - lauter"),
          [buildTimestampPath("Tenorsaxophone - lauter")]: buildTimestampPath("Tenorsaxophon - lauter"),
        },
      },
    );
    assert.deepEqual(checkResult.messages, []);
    assert.deepEqual(checkResult.playbacks, [
      {
        path: buildPlaybackPath("Tenorsaxophone - lauter"),
        type: "Tenorsaxophon - lauter",
        duration_ms: 120000,
        suggested_instrument_ids: [2],
        letters: [{ name: "A", position_ms: 0, count_in: "4-4" }],
      },
    ]);
  });

  test("suggested_instrument_ids aus den Teilen des Zusatzes und ohne Drums", async () => {
    const variants = ["Normal", "Altsaxophon - lauter", "Trompete - lauter", "ohne Drums", "Tuba - ohne Drums_langsamer", "SoloPart"];
    const checkResult = await runCheck(variants.map((variant) => createMp3Entry(buildPlaybackPath(variant))));
    assert.deepEqual(
      checkResult.playbacks.map((playback) => [playback.type, playback.suggested_instrument_ids]),
      [
        ["Normal", []],
        ["Altsaxophon - lauter", [1]],
        ["Trompete - lauter", [6, 7]],
        ["ohne Drums", [9]],
        ["Tuba - ohne Drums_langsamer", [8, 9]],
        ["SoloPart", []],
      ],
    );
    assert.deepEqual(new Set(checkResult.messages.map((message) => message.code)), new Set(["missing_timestamps"]));
  });
});
