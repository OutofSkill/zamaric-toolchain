// Pakete
import assert from "node:assert/strict";
import { describe, test } from "node:test";

// Eigene Dateien
import { formatPosition, hasInvisibleCharacter, isIgnoredName } from "../static/check.js";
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
  formatTimestampLines,
  reference,
  runCheck,
} from "./fixtures.js";

const tab = String.fromCharCode(9); // Tabulator
const lineFeed = String.fromCharCode(10); // Zeilenumbruch LF
const carriageReturn = String.fromCharCode(13); // Wagenrücklauf CR
const byteOrderMark = String.fromCharCode(0xfeff); // Byte Order Mark (U+FEFF)
const zeroWidthSpace = String.fromCharCode(0x200b); // unsichtbares Leerzeichen ohne Breite
const noBreakSpace = String.fromCharCode(0xa0); // geschütztes Leerzeichen

describe("Struktur im Detail", () => {
  test("Punkt im Namen gehört zum Zusatz", async () => {
    const checkResult = await runCheck([createMp3Entry("Playbacks/Alba - Version 2.0.mp3")]);
    assert.deepEqual(checkResult.messages, [createMissingTimestampsMessage("Playbacks/Alba - Version 2.0.mp3")]);
    assert.equal(checkResult.playbacks[0].type, "Version 2.0");
  });

  test("Datei ohne Stamm ist kein PDF", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/.pdf")]);
    assert.deepEqual(checkResult.messages, [createMessage("error", "wrong_file_type", "Noten/.pdf", "Nur PDF erlaubt")]);
  });

  test("Endungen in Großbuchstaben sind erlaubt", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alba - Tuba.PDF"), createMp3Entry("Playbacks/Alba.MP3")]);
    assert.deepEqual(checkResult.messages, [createMissingTimestampsMessage("Playbacks/Alba.MP3")]);
    assert.equal(checkResult.sheet_music[0].part_id, 108);
    assert.equal(checkResult.playbacks[0].type, "Normal");
  });

  test("zu große Datei wird mit dem Originalpfad gemeldet, auch nach Umbenennung", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alab - Tuba.pdf", { size: 50 * 1024 * 1024 + 1 })], {
      renames: { "Noten/Alab - Tuba.pdf": "Noten/Alba - Tuba.pdf" },
    });
    assert.deepEqual(checkResult.messages, [createMessage("error", "file_too_large", "Noten/Alab - Tuba.pdf", "Größer als 50 MB")]);
  });

  test("MP3 dürfen höchstens 30 MB groß sein, Noten weiter 50 MB", async () => {
    const checkResult = await runCheck([
      createPdfEntry("Noten/Alba - Tuba.pdf", { size: 50 * 1024 * 1024 }),
      createMp3Entry("Playbacks/Alba.mp3", undefined, 30 * 1024 * 1024 + 1),
      createMp3Entry("Playbacks/Alba - Langsam.mp3", undefined, 30 * 1024 * 1024),
    ]);
    assert.deepEqual(filterMessagesByCode(checkResult, "file_too_large"), [
      createMessage("error", "file_too_large", "Playbacks/Alba.mp3", "Größer als 30 MB"),
    ]);
  });

  test("Unterordner in Timestamps, Einzaehler und fremden Ordnern unter Playbacks", async () => {
    const checkResult = await runCheck([
      createTextFileEntry("Playbacks/Timestamps/Sub/Alba.txt", ["A 00:00:00 4-4"]),
      createMp3Entry("Playbacks/Einzaehler/Sub/Alba 4-4.mp3"),
      createMp3Entry("Playbacks/Sonstiges/Sub/x.mp3"),
      createMp3Entry("Playbacks/Alba.mp3"),
    ]);
    const messageText = "Nur „Timestamps“ und „Einzaehler“ erlaubt";
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unexpected_folder", "Playbacks/Timestamps/Sub", messageText),
      createMessage("error", "unexpected_folder", "Playbacks/Einzaehler/Sub", messageText),
      createMessage("error", "unexpected_folder", "Playbacks/Sonstiges/Sub", messageText),
      createMissingTimestampsMessage("Playbacks/Alba.mp3"),
    ]);
  });

  test("Datei „Noten.pdf“ füllt den Ordner Noten nicht", async () => {
    const checkResult = await runCheck([createOtherFileEntry("Noten.pdf")], { folders: new Set(["Noten"]) });
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unexpected_entry", "Noten.pdf", "Gehört in „Noten“ oder „Playbacks“"),
      createMessage("error", "no_content", null, "Keine Noten und keine Playbacks"),
      createMessage("error", "empty_folder", "Noten", "Ordner ist leer"),
    ]);
  });

  test("leere Ordner Timestamps und Einzaehler", async () => {
    const checkResult = await runCheck([createMp3Entry("Playbacks/Alba.mp3")], {
      folders: new Set(["Playbacks", "Playbacks/Timestamps", "Playbacks/Einzaehler"]),
    });
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "empty_folder", "Playbacks/Timestamps", "Ordner ist leer"),
      createMessage("error", "empty_folder", "Playbacks/Einzaehler", "Ordner ist leer"),
      createMissingTimestampsMessage("Playbacks/Alba.mp3"),
    ]);
  });

  test("mehrere unsichtbare Zeichen im Dateinamen", async () => {
    const path = `Noten/Alba - Tu${zeroWidthSpace}b${zeroWidthSpace}a.pdf`;
    const checkResult = await runCheck([createPdfEntry(path)]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invisible_character", path, "Unsichtbares Zeichen im Namen", {
        suggestion: "Noten/Alba - Tuba.pdf",
        suggestionLabel: "Zeichen entfernen",
      }),
    ]);
    assert.deepEqual(
      checkResult.sheet_music.map((sheetMusic) => [sheetMusic.path, sheetMusic.part_id]),
      [[path, 108]],
    );
  });

  test("überflüssige Leerzeichen im Dateinamen", async () => {
    const path = "Noten/Alba  -  Tuba .pdf";
    const checkResult = await runCheck([createPdfEntry(path)]);
    assert.equal(checkResult.can_upload, false);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "whitespace_issue", path, "Überflüssige Leerzeichen", {
        suggestion: "Noten/Alba - Tuba.pdf",
        suggestionLabel: "Leerzeichen entfernen",
      }),
    ]);
    assert.deepEqual(
      checkResult.sheet_music.map((sheetMusic) => [sheetMusic.path, sheetMusic.part_id]),
      [[path, 108]],
    );
  });

  test("leerer Ordner Playbacks", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alba - Tuba.pdf")], { folders: new Set(["Noten", "Playbacks"]) });
    assert.deepEqual(checkResult.messages, [createMessage("error", "empty_folder", "Playbacks", "Ordner ist leer")]);
    assert.equal(checkResult.sheet_music[0].part_id, 108);
  });

  test("führendes Leerzeichen im Dateinamen", async () => {
    const path = "Noten/ Alba - Tuba.pdf";
    const checkResult = await runCheck([createPdfEntry(path)]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "whitespace_issue", path, "Überflüssige Leerzeichen", {
        suggestion: "Noten/Alba - Tuba.pdf",
        suggestionLabel: "Leerzeichen entfernen",
      }),
    ]);
    assert.deepEqual(
      checkResult.sheet_music.map((sheetMusic) => [sheetMusic.part_id, sheetMusic.level_id]),
      [[108, 1]],
    );
  });

  test("Tab im Dateinamen ist ein überflüssiges Leerzeichen", async () => {
    const path = `Noten/Alba -${tab}Tuba.pdf`;
    const checkResult = await runCheck([createPdfEntry(path)]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "whitespace_issue", path, "Überflüssige Leerzeichen", {
        suggestion: "Noten/Alba - Tuba.pdf",
        suggestionLabel: "Leerzeichen entfernen",
      }),
    ]);
  });

  test("Ordner mit „._“ am Anfang wird nicht ignoriert", async () => {
    const checkResult = await runCheck([createOtherFileEntry("._Extras/notiz.txt")]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unexpected_entry", "._Extras", "Nur „Noten“ und „Playbacks“ erlaubt"),
      createMessage("error", "no_content", null, "Keine Noten und keine Playbacks"),
    ]);
  });

  test("PDF zwei Ebenen tief unter Noten", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alt/Sub/Alba - Tuba.pdf")]);
    assert.deepEqual(checkResult.messages, [createMessage("error", "unexpected_folder", "Noten/Alt/Sub", "Unterordner nicht erlaubt")]);
    assert.deepEqual(checkResult.sheet_music, []);
  });

  test("Datei, die wie eine Objekt-Eigenschaft heißt", async () => {
    const checkResult = await runCheck([createOtherFileEntry("constructor"), createPdfEntry("Noten/Alba - Tuba.pdf")]);
    assert.deepEqual(checkResult.messages, [createMessage("error", "unexpected_entry", "constructor", "Gehört in „Noten“ oder „Playbacks“")]);
  });

  test("„._“ mitten im Namen wird nicht ignoriert", async () => {
    assert.equal(isIgnoredName("Alba - Teil 1._2.mp3"), false);
    const checkResult = await runCheck([createMp3Entry("Playbacks/Alba - Teil 1._2.mp3")]);
    assert.deepEqual(checkResult.messages, [createMissingTimestampsMessage("Playbacks/Alba - Teil 1._2.mp3")]);
    assert.equal(checkResult.playbacks[0].type, "Teil 1._2");
  });

  test("jedes Playback bekommt seine eigene Dauer", async () => {
    const checkResult = await runCheck([createMp3Entry("Playbacks/Alba.mp3", 90000), createMp3Entry("Playbacks/Alba - lauter.mp3", 60000)]);
    assert.deepEqual(
      checkResult.playbacks.map((playback) => playback.duration_ms),
      [90000, 60000],
    );
  });

  test("Songname aus einem Zeichen", async () => {
    const checkResult = await runCheck([createMp3Entry("Playbacks/X.mp3")], { songName: "X" });
    assert.deepEqual(checkResult.messages, [createMissingTimestampsMessage("Playbacks/X.mp3")]);
    assert.equal(checkResult.playbacks[0].type, "Normal");
  });
});

describe("Song, Präfix und Zusatz im Detail", () => {
  test("song_exists ignoriert Groß-/Kleinschreibung", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/tequila - Tuba.pdf")], { songName: "tequila" });
    assert.deepEqual(checkResult.messages, [createMessage("error", "song_exists", null, "Song gibt es in dieser Kategorie schon")]);
  });

  test("song_exists findet den Song unter mehreren", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Tequila - Tuba.pdf")], {
      songName: "Tequila",
      reference: {
        ...reference,
        songs: [
          { id: 1, category_id: 1, name: "Tequila" },
          { id: 2, category_id: 2, name: "Alba" },
        ],
      },
    });
    assert.deepEqual(checkResult.messages, [createMessage("error", "song_exists", null, "Song gibt es in dieser Kategorie schon")]);
  });

  test("verwaiste TXT werden in Dateireihenfolge gemeldet", async () => {
    const checkResult = await runCheck([
      createTextFileEntry("Playbacks/Timestamps/Alba - Xa.txt", ["A 00:00:00 4-4"]),
      createTextFileEntry("Playbacks/Timestamps/Alba - Yb.txt", ["A 00:00:00 4-4"]),
    ]);
    assert.deepEqual(
      filterMessagesByCode(checkResult, "orphan_timestamps").map(({ path }) => path),
      ["Playbacks/Timestamps/Alba - Xa.txt", "Playbacks/Timestamps/Alba - Yb.txt"],
    );
  });

  test("song_exists normalisiert Unicode", async () => {
    const songName = "Müde";
    const checkResult = await runCheck([createPdfEntry(`Noten/${songName} - Tuba.pdf`)], {
      songName,
      reference: { ...reference, songs: [{ id: 2, category_id: 1, name: songName.normalize("NFD") }] },
    });
    assert.deepEqual(checkResult.messages, [createMessage("error", "song_exists", null, "Song gibt es in dieser Kategorie schon")]);
  });

  test("fehlendes „ - “ ist nur eine Warnung", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alba Tuba.pdf"), createMp3Entry("Playbacks/Alba ohne Drums.mp3")]);
    assert.equal(checkResult.can_upload, true);
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "missing_separator", "Noten/Alba Tuba.pdf", "„ - “ fehlt → Zusatz „Tuba“"),
      createMessage("warning", "missing_separator", "Playbacks/Alba ohne Drums.mp3", "„ - “ fehlt → Zusatz „ohne Drums“"),
      createMissingTimestampsMessage("Playbacks/Alba ohne Drums.mp3"),
    ]);
    assert.equal(checkResult.sheet_music[0].part_id, 108);
    assert.equal(checkResult.playbacks[0].type, "ohne Drums");
    assert.deepEqual(checkResult.playbacks[0].suggested_instrument_ids, [9]);
  });

  test("Bindestrich ohne Leerzeichen", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alba -Tuba.pdf")]);
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "missing_separator", "Noten/Alba -Tuba.pdf", "„ - “ fehlt → Zusatz „-Tuba“"),
      createMessage("error", "unknown_part", "Noten/Alba -Tuba.pdf", "Stimme „-Tuba“ unbekannt", {
        suggestion: "Noten/Alba - Tuba.pdf",
        suggestionLabel: "Tuba",
      }),
    ]);
  });

  test("Präfix aus mehreren Wörtern beim Einzähler", async () => {
    const countInPath = "Playbacks/Einzaehler/Alab Teil 4-4.mp3";
    const checkResult = await runCheck([countInPath].map((filePath) => createMp3Entry(filePath)));
    assert.deepEqual(filterMessagesByCode(checkResult, "prefix_mismatch"), [
      createMessage("error", "prefix_mismatch", countInPath, "„Alab Teil“ statt „Alba“", {
        suggestion: "Playbacks/Einzaehler/Alba 4-4.mp3",
        suggestionLabel: "Alba",
      }),
    ]);
    assert.equal(filterMessagesByCode(checkResult, "unused_count_in").length, 1);
    assert.equal(checkResult.count_ins[0].name, "4-4");
  });

  test("Präfix bei mehreren Segmenten im Zusatz", async () => {
    const path = "Playbacks/Alab - Tuba - lauter.mp3";
    const checkResult = await runCheck([createMp3Entry(path)]);
    assert.deepEqual(filterMessagesByCode(checkResult, "prefix_mismatch"), [
      createMessage("error", "prefix_mismatch", path, "„Alab“ statt „Alba“", {
        suggestion: "Playbacks/Alba - Tuba - lauter.mp3",
        suggestionLabel: "Alba",
      }),
    ]);
    assert.equal(checkResult.playbacks[0].type, "Tuba - lauter");
    assert.deepEqual(checkResult.playbacks[0].suggested_instrument_ids, [8]);
  });

  test("Namen ohne Stimme bzw. ohne Einzähler-Namen", async () => {
    const checkResult = await runCheck([
      createPdfEntry("Noten/Tuba.pdf"),
      createMp3Entry("Playbacks/Einzaehler/4-4.mp3"),
      createMp3Entry("Playbacks/Alba.mp3"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_name_pattern", "Noten/Tuba.pdf", "Stimme fehlt im Namen"),
      createMessage("error", "invalid_name_pattern", "Playbacks/Einzaehler/4-4.mp3", "Einzähler-Name fehlt"),
      createMissingTimestampsMessage("Playbacks/Alba.mp3"),
    ]);
  });

  test("„Normal“ als Zusatz ist derselbe Typ wie ohne Zusatz, die erste Datei bleibt", async () => {
    const checkResult = await runCheck([
      createMp3Entry("Playbacks/Alba.mp3", 1000),
      createMp3Entry("Playbacks/Alba - Normal.mp3", 2000),
      createTextFileEntry("Playbacks/Timestamps/Alba.txt", ["A 00:00:00 4-4"]),
      createTextFileEntry("Playbacks/Timestamps/Alba - normal.txt", ["A 00:00:00 4-4", "B 00:00:01 4-4"]),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_name_pattern", "Playbacks/Alba - Normal.mp3", "Gleicher Zusatz wie „Alba.mp3“", {
        related: "Playbacks/Alba.mp3",
      }),
      createMessage("error", "invalid_name_pattern", "Playbacks/Timestamps/Alba - normal.txt", "Gleicher Zusatz wie „Alba.txt“", {
        related: "Playbacks/Timestamps/Alba.txt",
      }),
    ]);
    assert.deepEqual(checkResult.playbacks, [
      {
        path: "Playbacks/Alba.mp3",
        type: "Normal",
        duration_ms: 1000,
        suggested_instrument_ids: [],
        letters: [{ name: "A", position_ms: 0, count_in: "4-4" }],
      },
    ]);
    assert.deepEqual(checkResult.timestamp_pairs, [
      { audio_path: "Playbacks/Alba.mp3", timestamps_path: "Playbacks/Timestamps/Alba.txt" },
    ]);
  });

  test("doppelte TXT in anderer Großschreibung wird erkannt, die erste bleibt", async () => {
    const checkResult = await runCheck([
      createMp3Entry("Playbacks/Alba - lauter.mp3"),
      createTextFileEntry("Playbacks/Timestamps/Alba - lauter.txt", ["A 00:00:00 4-4"]),
      createTextFileEntry("Playbacks/Timestamps/Alba - Lauter.txt", ["A 00:00:00 4-4", "B 00:10:00 4-4"]),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_name_pattern", "Playbacks/Timestamps/Alba - Lauter.txt", "Gleicher Zusatz wie „Alba - lauter.txt“", {
        related: "Playbacks/Timestamps/Alba - lauter.txt",
      }),
    ]);
    assert.equal(checkResult.timestamp_pairs[0].timestamps_path, "Playbacks/Timestamps/Alba - lauter.txt");
  });

  test("Präfixfehler bei einer TXT", async () => {
    const checkResult = await runCheck([
      createMp3Entry("Playbacks/Alba - lauter.mp3"),
      createTextFileEntry("Playbacks/Timestamps/Alab - lauter.txt", ["A 00:00:00 4-4"]),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "prefix_mismatch", "Playbacks/Timestamps/Alab - lauter.txt", "„Alab“ statt „Alba“", {
        suggestion: "Playbacks/Timestamps/Alba - lauter.txt",
        suggestionLabel: "Alba",
      }),
    ]);
    assert.equal(checkResult.timestamp_pairs.length, 1);
  });

  test("Songname im Dateinamen muss genau so geschrieben sein", async () => {
    const checkResult = await runCheck([createMp3Entry("Playbacks/alba.mp3")]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "prefix_mismatch", "Playbacks/alba.mp3", "Beginnt nicht mit „Alba“", {
        suggestion: "Playbacks/Alba.mp3",
        suggestionLabel: "Alba",
      }),
      createMissingTimestampsMessage("Playbacks/alba.mp3"),
    ]);
  });

  test("Präfix mit Zusatz muss genau so geschrieben sein", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/alba - Tuba.pdf"), createMp3Entry("Playbacks/alba - lauter.mp3")]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "prefix_mismatch", "Noten/alba - Tuba.pdf", "„alba“ statt „Alba“", {
        suggestion: "Noten/Alba - Tuba.pdf",
        suggestionLabel: "Alba",
      }),
      createMessage("error", "prefix_mismatch", "Playbacks/alba - lauter.mp3", "„alba“ statt „Alba“", {
        suggestion: "Playbacks/Alba - lauter.mp3",
        suggestionLabel: "Alba",
      }),
      createMissingTimestampsMessage("Playbacks/alba - lauter.mp3"),
    ]);
  });

  test("verwaiste TXT bekommt keine MP3 vorgeschlagen, die schon eine TXT hat", async () => {
    const lines = ["A 00:00:00 4-4"];
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Normal", lines),
      createTextFileEntry(buildTimestampPath("Normall"), lines),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(filterMessagesByCode(checkResult, "orphan_timestamps"), [
      createMessage("error", "orphan_timestamps", buildTimestampPath("Normall"), "TXT ohne passende MP3"),
    ]);
  });

  test("verwaiste TXT bekommt den Normal-Typ ohne Zusatz vorgeschlagen", async () => {
    const checkResult = await runCheck([
      createMp3Entry(buildPlaybackPath("Normal")),
      createTextFileEntry(buildTimestampPath("Normall"), ["A 00:00:00 4-4"]),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(filterMessagesByCode(checkResult, "orphan_timestamps"), [
      createMessage("error", "orphan_timestamps", buildTimestampPath("Normall"), "TXT ohne passende MP3", {
        suggestion: "Playbacks/Timestamps/Alba.txt",
        suggestionLabel: "Normal",
      }),
    ]);
  });

  test("verwaiste TXT zu kleingeschriebenem Normal-Zusatz bekommt den Namen ohne Zusatz vorgeschlagen", async () => {
    const checkResult = await runCheck([
      createMp3Entry("Playbacks/Alba - normal.mp3"),
      createTextFileEntry("Playbacks/Timestamps/Alba - Normall.txt", ["A 00:00:00 4-4"]),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(filterMessagesByCode(checkResult, "orphan_timestamps"), [
      createMessage("error", "orphan_timestamps", "Playbacks/Timestamps/Alba - Normall.txt", "TXT ohne passende MP3", {
        suggestion: "Playbacks/Timestamps/Alba.txt",
        suggestionLabel: "normal",
      }),
    ]);
  });

  test("verwaiste TXT mit Ähnlichkeit 0,67 bekommt einen Vorschlag", async () => {
    const checkResult = await runCheck([
      createMp3Entry(buildPlaybackPath("lauter")),
      createTextFileEntry(buildTimestampPath("laut"), ["A 00:00:00 4-4"]),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(filterMessagesByCode(checkResult, "orphan_timestamps"), [
      createMessage("error", "orphan_timestamps", buildTimestampPath("laut"), "TXT ohne passende MP3", {
        suggestion: "Playbacks/Timestamps/Alba - lauter.txt",
        suggestionLabel: "lauter",
      }),
    ]);
  });
});

describe("Noten im Detail", () => {
  /** Prüft einen Song, der nur aus der PDF „Alba - [partAndLevel].pdf“ besteht */
  const runCheckWithOnlySheetMusic = async (partAndLevel, options) => runCheck([createPdfEntry(`Noten/Alba - ${partAndLevel}.pdf`)], options);
  /** Baut den Fehler „Stimme unbekannt“ für die PDF mit [partName], optional mit Vorschlag */
  const createUnknownPartMessage = (partName, suggestion = null, suggestionLabel = null) =>
    createMessage("error", "unknown_part", `Noten/Alba - ${partName}.pdf`, `Stimme „${partName}“ unbekannt`, { suggestion, suggestionLabel });
  /** Baut den Fehler „kein Level“ für [levelWord] in der PDF mit [partAndLevel] */
  const createUnknownLevelMessage = (partAndLevel, levelWord, suggestion = null, suggestionLabel = null) =>
    createMessage("error", "unknown_level", `Noten/Alba - ${partAndLevel}.pdf`, `„${levelWord}“ ist kein Level`, { suggestion, suggestionLabel });

  for (const [partName, suggestion, suggestionLabel] of [
    ["Tubxy", "Noten/Alba - Tuba.pdf", "Tuba"],
    ["Tubxyz", null, null],
    ["XXXXTuba", null, null],
    ["Tub", "Noten/Alba - Tuba.pdf", "Tuba"],
    ["Tubaaa", "Noten/Alba - Tuba.pdf", "Tuba"],
    ["DrumSett", "Noten/Alba - DrumSet.pdf", "DrumSet"],
    ["Trompete in Bb", "Noten/Alba - Trompete in B.pdf", "Trompete in B"],
    ["Trompete in Cc", "Noten/Alba - Trompete in C.pdf", "Trompete in C"],
    ["Trompette", null, null],
  ]) {
    test(`Stimmen-Vorschlag für „${partName}“`, async () => {
      const checkResult = await runCheckWithOnlySheetMusic(partName);
      assert.deepEqual(checkResult.messages, [createUnknownPartMessage(partName, suggestion, suggestionLabel)]);
    });
  }

  test("mehrteilige Stimme mit Level-Wort am Ende", async () => {
    const checkResult = await runCheckWithOnlySheetMusic("Trompete in B Leicht");
    assert.deepEqual(checkResult.messages, []);
    assert.deepEqual(
      checkResult.sheet_music.map((sheetMusic) => [sheetMusic.part_id, sheetMusic.part_label, sheetMusic.level_id]),
      [[106, "Trompete in B", 3]],
    );
  });

  test("fehlendes Level „Normal“ auch bei nur einer PDF", async () => {
    const checkResult = await runCheckWithOnlySheetMusic("Tuba Leicht", { reference: { ...reference, levels: [{ id: 3, name: "Leicht" }] } });
    assert.deepEqual(checkResult.messages, [createMessage("error", "missing_default_level", null, "Level „Normal“ fehlt in der Datenbank")]);
    assert.deepEqual(
      checkResult.sheet_music.map((sheetMusic) => sheetMusic.level_id),
      [3],
    );
  });

  test("doppelte PDF landet nicht im Ergebnis", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alba - Tuba.pdf"), createPdfEntry("Noten/Alba - tuba normal.pdf")]);
    assert.deepEqual(
      checkResult.messages.map(({ code }) => code),
      ["duplicate_sheet_music"],
    );
    assert.deepEqual(
      checkResult.sheet_music.map(({ path }) => path),
      ["Noten/Alba - Tuba.pdf"],
    );
  });

  test("doppelte Noten nennen den Originalpfad der umbenannten Datei", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alab - Tuba.pdf"), createPdfEntry("Noten/Alba - tuba normal.pdf")], {
      renames: { "Noten/Alab - Tuba.pdf": "Noten/Alba - Tuba.pdf" },
    });
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "duplicate_sheet_music", "Noten/Alba - tuba normal.pdf", "Doppelt mit „Alab - Tuba.pdf“", {
        related: "Noten/Alab - Tuba.pdf",
      }),
    ]);
  });

  test("mehrdeutige Stimme in Kleinschreibung nennt die Stimmungen", async () => {
    const checkResult = await runCheckWithOnlySheetMusic("trompete");
    assert.deepEqual(checkResult.messages, [createMessage("error", "ambiguous_part", "Noten/Alba - trompete.pdf", "Stimmung fehlt: B oder C")]);
  });

  test("ein Level-Wort allein ist keine Stimme", async () => {
    const checkResult = await runCheckWithOnlySheetMusic("Leicht");
    assert.deepEqual(filterMessagesByCode(checkResult, "unknown_part").map(({ text }) => text), ["Stimme „Leicht“ unbekannt"]);
  });

  for (const [partAndLevel, levelWord] of [
    ["Tuba Leixxx", "Leixxx"],
    ["Tuba Normall", "Normall"],
  ]) {
    test(`kein Level-Vorschlag für „${levelWord}“`, async () => {
      const checkResult = await runCheckWithOnlySheetMusic(partAndLevel);
      assert.deepEqual(checkResult.messages, [createUnknownLevelMessage(partAndLevel, levelWord)]);
    });
  }

  for (const partAndLevel of ["Trompete in B xyz", "Trompete xyz"]) {
    test(`unbekanntes Level hinter „${partAndLevel.replace(" xyz", "")}“`, async () => {
      const checkResult = await runCheckWithOnlySheetMusic(partAndLevel);
      assert.deepEqual(
        checkResult.messages.map(({ code, text }) => [code, text]),
        [["unknown_level", "„xyz“ ist kein Level"]],
      );
    });
  }

  for (const partName of ["Trompete in b", "trompete in B"]) {
    test(`Stimme „${partName}“ ohne Rücksicht auf Groß-/Kleinschreibung`, async () => {
      const checkResult = await runCheckWithOnlySheetMusic(partName);
      assert.deepEqual(checkResult.messages, []);
      assert.equal(checkResult.sheet_music[0].part_id, 106);
      assert.equal(checkResult.sheet_music[0].part_label, "Trompete in B");
    });
  }

  test("gleiche Stimme in zwei Leveln ist erlaubt", async () => {
    const checkResult = await runCheck([createPdfEntry("Noten/Alba - Tuba.pdf"), createPdfEntry("Noten/Alba - Tuba Leicht.pdf")]);
    assert.deepEqual(checkResult.messages, []);
    assert.deepEqual(
      checkResult.sheet_music.map((sheetMusic) => sheetMusic.level_id),
      [1, 3],
    );
  });

  test("Referenzdaten in NFD werden normalisiert", async () => {
    const levelName = "Anfänger";
    const partName = "Flügelhorn";
    const decomposedReference = {
      ...reference,
      levels: [
        { id: 1, name: "Normal" },
        { id: 2, name: levelName.normalize("NFD") },
      ],
      parts: [...reference.parts, { id: 130, name: partName.normalize("NFD"), transposition: "B" }],
      instrument_parts: [...reference.instrument_parts, { part_id: 130, instrument_id: 6 }],
    };
    const checkResult = await runCheck(
      [createPdfEntry(`Noten/Alba - ${partName} ${levelName}.pdf`), createPdfEntry(`Noten/Alba - ${partName} Anfänqer.pdf`)],
      { reference: decomposedReference },
    );
    assert.deepEqual(
      checkResult.sheet_music.map((sheetMusic) => [sheetMusic.part_id, sheetMusic.part_label, sheetMusic.level_id]),
      [[130, `${partName} in B`, 2]],
    );
    assert.deepEqual(filterMessagesByCode(checkResult, "unknown_level"), [
      createMessage("error", "unknown_level", `Noten/Alba - ${partName} Anfänqer.pdf`, "„Anfänqer“ ist kein Level", {
        suggestion: `Noten/Alba - ${partName} ${levelName}.pdf`,
        suggestionLabel: levelName,
      }),
    ]);
  });

  test("Stimme mit Transposition null", async () => {
    const checkResult = await runCheckWithOnlySheetMusic("Schlagwerk", {
      reference: {
        ...reference,
        parts: [...reference.parts, { id: 121, name: "Schlagwerk", transposition: null }],
        instrument_parts: [...reference.instrument_parts, { part_id: 121, instrument_id: 9 }],
      },
    });
    assert.deepEqual(checkResult.messages, []);
    assert.equal(checkResult.sheet_music[0].part_label, "Schlagwerk");
  });

  test("Referenz ohne instrument_parts", async () => {
    const { instrument_parts: instrumentParts, ...referenceWithoutInstrumentParts } = reference;
    assert.ok(instrumentParts.length > 0);
    const checkResult = await runCheckWithOnlySheetMusic("Tuba", { reference: referenceWithoutInstrumentParts });
    assert.deepEqual(checkResult.messages, [createMessage("warning", "part_without_viewers", "Noten/Alba - Tuba.pdf", "Sieht in der App niemand")]);
  });

  test("fehlendes Level „Normal“ nur bei Noten", async () => {
    const referenceWithoutNormalLevel = { ...reference, levels: [{ id: 3, name: "Leicht" }] };
    const checkResultWithSheetMusic = await runCheck([createPdfEntry("Noten/Alba - Tuba.pdf"), createPdfEntry("Noten/Alba - Tuba Leicht.pdf")], {
      reference: referenceWithoutNormalLevel,
    });
    assert.deepEqual(checkResultWithSheetMusic.messages, [
      createMessage("error", "missing_default_level", null, "Level „Normal“ fehlt in der Datenbank"),
    ]);
    assert.deepEqual(
      checkResultWithSheetMusic.sheet_music.map((sheetMusic) => sheetMusic.level_name),
      ["Leicht"],
    );
    const checkResultWithoutSheetMusic = await runCheck([createMp3Entry("Playbacks/Alba.mp3")], { reference: referenceWithoutNormalLevel });
    assert.deepEqual(filterMessagesByCode(checkResultWithoutSheetMusic, "missing_default_level"), []);
  });

  test("Stimmung aus mehreren Wörtern wird nicht erkannt", async () => {
    const checkResult = await runCheckWithOnlySheetMusic("Horn in F tief", {
      reference: { ...reference, parts: [...reference.parts, { id: 140, name: "Horn", transposition: "F tief" }] },
    });
    assert.deepEqual(checkResult.messages, [createUnknownPartMessage("Horn in F tief", "Noten/Alba - Horn in F tief.pdf", "Horn in F tief")]);
    assert.deepEqual(checkResult.sheet_music, []);
  });

  test("doppelte Stimmen-Zeile in der Referenz", async () => {
    const checkResult = await runCheckWithOnlySheetMusic("Tuba in C", {
      reference: { ...reference, parts: [...reference.parts, { id: 132, name: "Tuba", transposition: "C" }] },
    });
    assert.deepEqual(
      checkResult.messages.map(({ code }) => code),
      ["unknown_part"],
    );
  });
});

describe("Timestamps im Detail", () => {
  /** Prüft das Normal-Playback mit einer TXT aus [lines] und dem Einzähler „4-4“ */
  const runCheckWithTimestamps = (lines, duration) => runCheck([...createPlaybackWithTimestamps("Normal", lines, duration), createCountInEntry("4-4")]);
  /** Baut einen TXT-Eintrag direkt aus [rawText], ohne Zeilen zusammenzufügen */
  const createRawTextFileEntry = (path, rawText) => ({ path, size: 256, file: { text: rawText } });

  test("gültige und ungültige Buchstaben", async () => {
    const checkResult = await runCheckWithTimestamps([
      "A 00:00:00 4-4",
      "1 00:10:00 4-4",
      "12 00:20:00 4-4",
      "Coda 00:30:00 4-4",
      "AB 00:40:00 4-4",
      "Z 00:50:00 4-4",
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_letter", buildTimestampPath("Normal"), "„AB“ ist kein gültiger Buchstabe", { line: 5 }),
    ]);
    assert.deepEqual(checkResult.playbacks, []);
  });

  for (const [label, rawText] of [
    ["Byte Order Mark", `${byteOrderMark}A 00:00:00 4-4${lineFeed}B 00:10:00 4-4`],
    ["CR-Zeilenenden", `A 00:00:00 4-4${carriageReturn}B 00:10:00 4-4${carriageReturn}`],
  ]) {
    test(`${label} wird gelesen`, async () => {
      const checkResult = await runCheck([
        createMp3Entry(buildPlaybackPath("Normal")),
        createRawTextFileEntry(buildTimestampPath("Normal"), rawText),
        createCountInEntry("4-4"),
      ]);
      assert.deepEqual(checkResult.messages, []);
      assert.deepEqual(
        getRehearsalMarksOfFirstPlayback(checkResult).map((rehearsalMark) => [rehearsalMark.name, rehearsalMark.position_ms]),
        [
          ["A", 0],
          ["B", 10000],
        ],
      );
    });
  }

  test("Byte Order Mark mitten im Text wird gemeldet", async () => {
    const rawText = `A 00:00:00 4-4${lineFeed}${byteOrderMark}B 00:10:00 4-4`;
    const checkResult = await runCheck([
      createMp3Entry(buildPlaybackPath("Normal")),
      createRawTextFileEntry(buildTimestampPath("Normal"), rawText),
      createCountInEntry("4-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invisible_character_text", buildTimestampPath("Normal"), "Unsichtbares Zeichen in der Zeile", { line: 2 }),
    ]);
  });

  test("Zeit mit Punkten statt Doppelpunkten", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:00:00 4-4", "B 00.10.00 4-4"]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_timestamp_line", buildTimestampPath("Normal"), "„00.10.00“ ist keine Zeit (MM:SS:FF)", { line: 2 }),
    ]);
  });

  test("Tabs und Einrückung", async () => {
    const checkResult = await runCheckWithTimestamps([`  A${tab}00:00:00  4-4  `, "B 00:10:00 4-4"]);
    assert.deepEqual(checkResult.messages, []);
    assert.equal(getRehearsalMarksOfFirstPlayback(checkResult)[0].count_in, "4-4");
  });

  test("Zeit mit zu vielen Ziffern", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:00:001 4-4"]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_timestamp_line", buildTimestampPath("Normal"), "„00:00:001“ ist keine Zeit (MM:SS:FF)", { line: 1 }),
      createUnusedCountInMessage("4-4"),
    ]);
  });

  test("59 Sekunden sind gültig", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:00:00 4-4", "B 00:59:29 4-4"]);
    assert.deepEqual(checkResult.messages, []);
    assert.equal(getRehearsalMarksOfFirstPlayback(checkResult)[1].position_ms, 59967);
  });

  test("unlesbare MP3 ohne TXT", async () => {
    const checkResult = await runCheck([createMp3Entry("Playbacks/Alba.mp3", null)]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_file_content", "Playbacks/Alba.mp3", "MP3 nicht lesbar"),
      createMissingTimestampsMessage("Playbacks/Alba.mp3"),
    ]);
    assert.deepEqual(checkResult.playbacks, []);
  });

  test("unlesbare MP3 mit TXT", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:00:00 4-4", "B 00:10:00 4-4"], null);
    assert.deepEqual(checkResult.messages, [createMessage("error", "invalid_file_content", buildPlaybackPath("Normal"), "MP3 nicht lesbar")]);
    assert.deepEqual(checkResult.playbacks, []);
    assert.equal(checkResult.timestamp_pairs.length, 1);
  });

  test("unvollständige Zeile nach gültiger Zeile", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:00:00 4-4", "B 00:10"]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_timestamp_line", buildTimestampPath("Normal"), "Zeile unvollständig (Buchstabe, Zeit, Einzähler)", { line: 2 }),
    ]);
    assert.deepEqual(checkResult.playbacks, []);
  });

  test("nur eine unvollständige Zeile", async () => {
    const checkResult = await runCheckWithTimestamps(["B 00:10"]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_timestamp_line", buildTimestampPath("Normal"), "Zeile unvollständig (Buchstabe, Zeit, Einzähler)", { line: 1 }),
      createUnusedCountInMessage("4-4"),
    ]);
  });

  test("leere TXT liefert kein Playback", async () => {
    const checkResult = await runCheck([...createPlaybackWithTimestamps("Normal", [])]);
    assert.deepEqual(
      checkResult.messages.map(({ code }) => code),
      ["empty_timestamps"],
    );
    assert.deepEqual(checkResult.playbacks, []);
  });

  for (const [label, lines, duration, code, messageText, lineNumber] of [
    ["ungültiger Buchstabe", ["A 00:00:00 4-4", "Ä 00:10:00 4-4"], undefined, "invalid_letter", "„Ä“ ist kein gültiger Buchstabe", 2],
    ["gleiche Position", ["A 00:00:00 4-4", "B 00:00:00 4-4"], undefined, "duplicate_position", "„B“ an gleicher Stelle wie „A“", 2],
    ["nicht aufsteigend", formatTimestampLines([["A", 0], ["B", 20], ["C", 10]]), undefined, "letters_not_ascending", "„C“ liegt zeitlich vor „B“", 3],
    ["nach MP3-Ende", formatTimestampLines([["A", 0], ["B", 10]]), 5000, "letter_after_end", "„B“ nach MP3-Ende (0:05)", 2],
  ]) {
    test(`${label} macht das Playback unbrauchbar`, async () => {
      const checkResult = await runCheckWithTimestamps(lines, duration);
      assert.deepEqual(checkResult.messages, [createMessage("error", code, buildTimestampPath("Normal"), messageText, { line: lineNumber })]);
      assert.deepEqual(checkResult.playbacks, []);
    });
  }

  for (const [duration, rehearsalMarkTime, displayedEnd] of [
    [150400, "02:40:00", "2:30"],
    [120000, "02:10:00", "2:00"],
    [59000, "01:10:00", "0:59"],
  ]) {
    test(`MP3-Ende ${displayedEnd} in der Meldung`, async () => {
      const checkResult = await runCheckWithTimestamps(["A 00:00:00 4-4", `B ${rehearsalMarkTime} 4-4`], duration);
      assert.deepEqual(checkResult.messages, [
        createMessage("error", "letter_after_end", buildTimestampPath("Normal"), `„B“ nach MP3-Ende (${displayedEnd})`, { line: 2 }),
      ]);
    });
  }

  test("zweiter Buchstabe vor dem ersten", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:10:00 4-4", "B 00:05:00 4-4"]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "letters_not_ascending", buildTimestampPath("Normal"), "„B“ liegt zeitlich vor „A“", { line: 2 }),
      createMessage("warning", "first_letter_not_at_start", buildTimestampPath("Normal"), "„A“ beginnt nicht bei 0:00", { line: 1 }),
    ]);
    assert.deepEqual(checkResult.playbacks, []);
  });

  test("Buchstabe eine halbe Sekunde nach dem MP3-Ende", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:00:00 4-4", "B 00:10:15 4-4"], 10000);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "letter_after_end", buildTimestampPath("Normal"), "„B“ nach MP3-Ende (0:10)", { line: 2 }),
    ]);
    assert.deepEqual(checkResult.playbacks, []);
  });

  test("Buchstaben einen Frame auseinander sind erlaubt", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:00:00 4-4", "B 00:00:01 4-4"]);
    assert.deepEqual(checkResult.messages, []);
    assert.deepEqual(
      getRehearsalMarksOfFirstPlayback(checkResult).map((rehearsalMark) => [rehearsalMark.name, rehearsalMark.position_ms]),
      [
        ["A", 0],
        ["B", 33],
      ],
    );
  });

  test("Fehler beim 51. Buchstaben wird noch gefunden", async () => {
    const lines = Array.from({ length: 51 }, (_, index) => {
      const seconds = index * 10;
      const time = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}:00`;
      return `${index + 1} ${time} ${index === 50 ? "5-4" : "4-4"}`;
    });
    const checkResult = await runCheckWithTimestamps(lines, 600000);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unknown_count_in", buildTimestampPath("Normal"), "Einzähler „5-4“ fehlt", { line: 51 }),
    ]);
    assert.deepEqual(checkResult.playbacks, []);
  });

  test("Buchstabe genau am MP3-Ende ist erlaubt", async () => {
    const checkResult = await runCheckWithTimestamps(formatTimestampLines([["A", 0], ["B", 10]]), 10000);
    assert.deepEqual(checkResult.messages, []);
    assert.equal(checkResult.playbacks.length, 1);
  });

  test("Zeilen nur aus Leerzeichen oder Tabs werden übersprungen", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:00:00 4-4", "   ", tab, "B 00:10:00 4-4"]);
    assert.deepEqual(checkResult.messages, []);
    assert.deepEqual(
      getRehearsalMarksOfFirstPlayback(checkResult).map((rehearsalMark) => [rehearsalMark.name, rehearsalMark.position_ms]),
      [
        ["A", 0],
        ["B", 10000],
      ],
    );
  });

  test("Fehler in einer umbenannten TXT tragen den Originalpfad", async () => {
    const checkResult = await runCheck(
      [
        createMp3Entry("Playbacks/Alab - lauter.mp3"),
        createTextFileEntry("Playbacks/Timestamps/Alab - lauter.txt", ["A 00:00:00 4-4", "B 00:10"]),
        createCountInEntry("4-4"),
      ],
      {
        renames: {
          "Playbacks/Alab - lauter.mp3": "Playbacks/Alba - lauter.mp3",
          "Playbacks/Timestamps/Alab - lauter.txt": "Playbacks/Timestamps/Alba - lauter.txt",
        },
      },
    );
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_timestamp_line", "Playbacks/Timestamps/Alab - lauter.txt", "Zeile unvollständig (Buchstabe, Zeit, Einzähler)", {
        line: 2,
      }),
    ]);
  });

  test("dreistellige Minuten sind keine Zeit", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:00:00 4-4", "B 100:00:00 4-4"]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_timestamp_line", buildTimestampPath("Normal"), "„100:00:00“ ist keine Zeit (MM:SS:FF)", { line: 2 }),
    ]);
  });

  test("erster Buchstabe eine halbe Sekunde nach dem Anfang", async () => {
    const checkResult = await runCheckWithTimestamps(["A 00:00:15 4-4"]);
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "first_letter_not_at_start", buildTimestampPath("Normal"), "„A“ beginnt nicht bei 0:00", { line: 1 }),
    ]);
    assert.equal(getRehearsalMarksOfFirstPlayback(checkResult)[0].position_ms, 500);
  });
});

describe("Varianten im Detail", () => {
  /** Baut MP3 und TXT je Eintrag in [variants] sowie den Einzähler „4-4“ */
  const createVariantEntries = (variants) => [
    ...variants.flatMap(([variant, lines]) => createPlaybackWithTimestamps(variant, lines)),
    createCountInEntry("4-4"),
  ];
  /** Baut die Warnung, dass ein Buchstabe der [variant] zeitlich von der Vergleichsvariante abweicht */
  const createRehearsalMarkTimeWarning = (variant, lineNumber, messageText) =>
    createMessage("warning", "letter_time_differs_between_variants", buildTimestampPath(variant), messageText, { line: lineNumber });
  /** Baut die Warnung, dass die Buchstaben der [variant] von der Vergleichsvariante abweichen */
  const createRehearsalMarksDifferWarning = (variant, messageText) =>
    createMessage("warning", "letters_differ_between_variants", buildTimestampPath(variant), messageText);
  /** Formatiert [rehearsalMarks] als TXT-Zeilen im Abstand von je 10 Sekunden */
  const formatSpacedTimestampLines = (rehearsalMarks) => formatTimestampLines(rehearsalMarks.map((rehearsalMark, index) => [rehearsalMark, index * 10]));

  test("Toleranz von genau drei Sekunden und Rundung der Anzeige", async () => {
    const baseLines = ["A 00:00:00 4-4", "B 00:10:00 4-4", "C 00:20:00 4-4", "D 00:30:00 4-4", "E 00:40:00 4-4"];
    /** Gibt die Basiszeilen zurück, in denen „C“ bei [time] liegt */
    const buildLinesWithRehearsalMarkCAt = (time) => baseLines.map((line) => (line.startsWith("C ") ? `C ${time} 4-4` : line));
    const checkResult = await runCheck(
      createVariantEntries([
        ["Normal", baseLines],
        ["langsamer", buildLinesWithRehearsalMarkCAt("00:23:00")],
        ["lauter", buildLinesWithRehearsalMarkCAt("00:23:12")],
        ["ohne Drums", buildLinesWithRehearsalMarkCAt("00:16:15")],
      ]),
    );
    assert.deepEqual(checkResult.messages, [
      createRehearsalMarkTimeWarning("lauter", 3, "„C“ bei 0:23, erwartet ~0:20"),
      createRehearsalMarkTimeWarning("ohne Drums", 3, "„C“ bei 0:17, erwartet ~0:20"),
    ]);
  });

  for (const [label, normalRehearsalMarks, slowRehearsalMarks, expectedWarnings] of [
    ["stark zusammengedrückte Nachbarn", [["A", 0], ["B", 9], ["C", 10]], [["A", 0], ["B", 3], ["C", 8]], []],
    ["mittlerer Buchstabe", [["A", 0], ["B", 10], ["C", 20]], [["A", 0], ["B", 15], ["C", 20]], [[2, "„B“ bei 0:15, erwartet ~0:10"]]],
    ["Median der Abstände", [["A", 0], ["B", 10], ["C", 12], ["D", 18]], [["A", 0], ["B", 10], ["C", 16], ["D", 17]], [[3, "„C“ bei 0:16, erwartet ~0:12"]]],
    ["früher Ausreißer", [["A", 0], ["B", 7], ["C", 13], ["D", 25]], [["A", 0], ["B", 4], ["C", 15], ["D", 28]], [[2, "„B“ bei 0:04, erwartet ~0:08"]]],
    ["innerhalb der Toleranz", [["A", 0], ["B", 1], ["C", 7], ["D", 16]], [["A", 0], ["B", 1], ["C", 4], ["D", 19]], []],
    ["doppelte Referenzzeit", [["A", 0], ["B", 0], ["C", 6], ["D", 17]], [["A", 0], ["B", 1], ["C", 10], ["D", 16]], [[3, "„C“ bei 0:10, erwartet ~0:06"]]],
    ["gleiche Referenzzeiten am Rand", [["A", 0], ["B", 12], ["C", 12], ["D", 23]], [["A", 0], ["B", 17], ["C", 22], ["D", 34]], []],
    ["rückläufige Referenz mit drei Buchstaben", [["A", 0], ["B", 10], ["C", 8]], [["A", 0], ["B", 8], ["C", 9]], []],
    ["rückläufige Referenz am Ende", [["A", 0], ["B", 4], ["C", 7], ["D", 4]], [["A", 0], ["B", 1], ["C", 1], ["D", 2]], []],
    ["rückläufige Referenz in der Mitte", [["A", 0], ["B", 11], ["C", 5], ["D", 11]], [["A", 0], ["B", 17], ["C", 17], ["D", 18]], []],
  ]) {
    test(`Zeitvergleich: ${label}`, async () => {
      const checkResult = await runCheck(
        createVariantEntries([
          ["Normal", formatTimestampLines(normalRehearsalMarks)],
          ["langsamer", formatTimestampLines(slowRehearsalMarks)],
        ]),
      );
      assert.deepEqual(
        filterMessagesByCode(checkResult, "letter_time_differs_between_variants"),
        expectedWarnings.map(([lineNumber, messageText]) => createRehearsalMarkTimeWarning("langsamer", lineNumber, messageText)),
      );
    });
  }

  for (const [normalRehearsalMarks, slowRehearsalMarks, messageText] of [
    ["ACF", "AEF", "Fehlt „C“, zusätzlich „E“ (vgl. „Normal“)"],
    ["DF", "AD", "Fehlt „F“, zusätzlich „A“ (vgl. „Normal“)"],
    ["ACEF", "EF", "Fehlt „A“, „C“ (vgl. „Normal“)"],
    ["BD", "BCDF", "Zusätzlich „C“, „F“ (vgl. „Normal“)"],
    ["EF", "BCEF", "Zusätzlich „B“, „C“ (vgl. „Normal“)"],
  ]) {
    test(`Buchstabenvergleich ${normalRehearsalMarks} gegen ${slowRehearsalMarks}`, async () => {
      const checkResult = await runCheck(
        createVariantEntries([
          ["Normal", formatSpacedTimestampLines([...normalRehearsalMarks])],
          ["langsamer", formatSpacedTimestampLines([...slowRehearsalMarks])],
        ]),
      );
      assert.deepEqual(filterMessagesByCode(checkResult, "letters_differ_between_variants"), [
        createRehearsalMarksDifferWarning("langsamer", messageText),
      ]);
    });
  }

  test("vertauschte Buchstaben", async () => {
    const checkResult = await runCheck(
      createVariantEntries([
        ["Normal", ["B 00:00:00 4-4", "D 00:10:00 4-4"]],
        ["langsamer", ["D 00:00:00 4-4", "B 00:10:00 4-4"]],
      ]),
    );
    assert.deepEqual(checkResult.messages, [createRehearsalMarksDifferWarning("langsamer", "Fehlt „B“, zusätzlich „B“ (vgl. „Normal“)")]);
  });

  test("wiederholte Buchstaben nach D.S.", async () => {
    const checkResult = await runCheck(
      createVariantEntries([
        ["Normal", ["D.S. 00:00:00 4-4", "C 00:10:00 4-4"]],
        ["langsamer", ["C 00:00:00 4-4", "B 00:10:00 4-4", "D.S. 00:20:00 4-4", "C 00:30:00 4-4"]],
      ]),
    );
    assert.deepEqual(checkResult.messages, [createRehearsalMarksDifferWarning("langsamer", "Zusätzlich „C“, „B“ (vgl. „Normal“)")]);
  });

  test("mehrstellige Buchstaben verschmelzen beim Vergleich nicht", async () => {
    const checkResult = await runCheck(
      createVariantEntries([
        ["Normal", ["1 00:00:00 4-4", "12 00:10:00 4-4"]],
        ["langsamer", ["11 00:00:00 4-4", "2 00:10:00 4-4"]],
      ]),
    );
    assert.deepEqual(checkResult.messages, [
      createRehearsalMarksDifferWarning("langsamer", `Andere Buchstaben als Normal:${lineFeed}Hier: 11 2${lineFeed}Normal: 1 12`),
    ]);
  });

  test("Langform ab drei Unterschieden", async () => {
    const checkResult = await runCheck(
      createVariantEntries([
        ["Normal", formatSpacedTimestampLines([..."ABCD"])],
        ["langsamer", formatSpacedTimestampLines([..."ADE"])],
      ]),
    );
    assert.deepEqual(filterMessagesByCode(checkResult, "letters_differ_between_variants"), [
      createRehearsalMarksDifferWarning("langsamer", `Andere Buchstaben als Normal:${lineFeed}Hier: A D E${lineFeed}Normal: A B C D`),
    ]);
  });

  test("Zusatz „Lauter“ gehört zur Gruppe Normal", async () => {
    const checkResult = await runCheck(
      createVariantEntries([
        ["Normal", formatSpacedTimestampLines([..."ABCD"])],
        ["Lauter", formatSpacedTimestampLines(["A"])],
      ]),
    );
    assert.deepEqual(filterMessagesByCode(checkResult, "letters_differ_between_variants"), [
      createRehearsalMarksDifferWarning("Lauter", `Andere Buchstaben als Normal:${lineFeed}Hier: A${lineFeed}Normal: A B C D`),
    ]);
  });

  test("Typ ohne Trenner, der auf einen Zusatz endet, ist eine eigene Gruppe", async () => {
    const checkResult = await runCheck(
      createVariantEntries([
        ["A lauter", formatSpacedTimestampLines([..."AB"])],
        ["A laute", formatSpacedTimestampLines(["A"])],
      ]),
    );
    assert.deepEqual(filterMessagesByCode(checkResult, "letters_differ_between_variants"), []);
  });

  test("Teil mit Instrument als letztem Segment ist eine eigene Gruppe", async () => {
    const checkResult = await runCheck(
      createVariantEntries([
        ["Part A", formatSpacedTimestampLines([..."AB"])],
        ["Part A - Tuba", formatSpacedTimestampLines(["A"])],
      ]),
    );
    assert.deepEqual(filterMessagesByCode(checkResult, "letters_differ_between_variants"), []);
  });

  test("verschachtelte Zusätze gehören zur Gruppe des Teils", async () => {
    const checkResult = await runCheck(
      createVariantEntries([
        ["Part A", formatSpacedTimestampLines([..."AB"])],
        ["Part A - lauter - langsamer", formatSpacedTimestampLines(["A"])],
      ]),
    );
    assert.deepEqual(filterMessagesByCode(checkResult, "letters_differ_between_variants"), [
      createRehearsalMarksDifferWarning("Part A - lauter - langsamer", "Fehlt „B“ (vgl. „Part A“)"),
    ]);
  });
});

describe("Einzähler im Detail", () => {
  test("Einzähler mit Leerzeichen im Namen", async () => {
    const checkResult = await runCheck([...createPlaybackWithTimestamps("Normal", ["A 00:00:00 Prelude 4-4"]), createCountInEntry("Prelude 4-4")]);
    assert.deepEqual(checkResult.messages, []);
    assert.equal(getRehearsalMarksOfFirstPlayback(checkResult)[0].count_in, "Prelude 4-4");
  });

  test("kein Songname-Hinweis ohne Leerzeichen vor dem Einzähler", async () => {
    const checkResult = await runCheck([...createPlaybackWithTimestamps("Normal", ["A 00:00:00 4-4"]), createCountInEntry("Prelude4-4")]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unknown_count_in", buildTimestampPath("Normal"), "Einzähler „4-4“ fehlt", { line: 1 }),
      createUnusedCountInMessage("Prelude4-4"),
    ]);
  });

  test("Songname-Hinweis nennt den ersten passenden Einzähler", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Normal", ["A 00:00:00 4-4"]),
      createCountInEntry("Prelude 4-4"),
      createCountInEntry("Teil 4-4"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unknown_count_in", buildTimestampPath("Normal"), "Einzähler „4-4“ fehlt – Songname zu kurz? Es gibt „Prelude 4-4“", {
        line: 1,
      }),
      createUnusedCountInMessage("Prelude 4-4"),
      createUnusedCountInMessage("Teil 4-4"),
    ]);
  });

  test("Songname-Hinweis auch bei großgeschriebenem Einzähler", async () => {
    const checkResult = await runCheck([...createPlaybackWithTimestamps("Normal", ["A 00:00:00 Auftakt"]), createCountInEntry("Prelude Auftakt")]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unknown_count_in", buildTimestampPath("Normal"), "Einzähler „Auftakt“ fehlt – Songname zu kurz? Es gibt „Prelude Auftakt“", {
        line: 1,
      }),
      createUnusedCountInMessage("Prelude Auftakt"),
    ]);
  });

  test("„langsam“ im Songnamen macht ein Playback nicht langsam", async () => {
    const songName = "Langsamer Walzer";
    const checkResult = await runCheck(
      [
        createMp3Entry(`Playbacks/${songName}.mp3`),
        createTextFileEntry(`Playbacks/Timestamps/${songName}.txt`, ["A 00:00:00 4-4"]),
        createMp3Entry(`Playbacks/Einzaehler/${songName} 4-4.mp3`, 1500),
        createMp3Entry(`Playbacks/Einzaehler/${songName} 4-4 langsamer.mp3`, 1500),
      ],
      { songName },
    );
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "unused_count_in", `Playbacks/Einzaehler/${songName} 4-4 langsamer.mp3`, "Von keiner TXT benutzt"),
    ]);
  });

  test("Tempo-Warnung bei großgeschriebenem Einzähler-Namen", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Normal", ["A 00:00:00 4-4 Langsam"]),
      createCountInEntry("4-4"),
      createCountInEntry("4-4 Langsam"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage(
        "warning",
        "count_in_tempo_mismatch",
        buildTimestampPath("Normal"),
        "Normales Playback mit Einzähler „4-4 Langsam“ bei „A“, gemeint „4-4“?",
        { line: 1 },
      ),
      createUnusedCountInMessage("4-4"),
    ]);
  });

  test("bei mehreren langsamen Gegenstücken wird das erste vorgeschlagen", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("langsamer", ["A 00:00:00 4-4"]),
      createCountInEntry("4-4"),
      createCountInEntry("4-4 langsamer"),
      createCountInEntry("4-4_langsamer"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage(
        "warning",
        "count_in_tempo_mismatch",
        buildTimestampPath("langsamer"),
        "Langsames Playback mit Einzähler „4-4“ bei „A“, gemeint „4-4 langsamer“?",
        { line: 1 },
      ),
      createUnusedCountInMessage("4-4 langsamer"),
      createUnusedCountInMessage("4-4_langsamer"),
    ]);
  });

  test("Einzähler in der TXT in anderer Schreibweise", async () => {
    const checkResult = await runCheck([...createPlaybackWithTimestamps("Normal", ["A 00:00:00 AUFTAKT"]), createCountInEntry("Auftakt")]);
    assert.deepEqual(checkResult.messages, []);
    assert.equal(getRehearsalMarksOfFirstPlayback(checkResult)[0].count_in, "Auftakt");
  });

  test("zwei Einzähler-Dateien mit gleichem Namen", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Normal", ["A 00:00:00 Auftakt"]),
      createCountInEntry("Auftakt"),
      createCountInEntry("AUFTAKT"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_name_pattern", buildCountInPath("AUFTAKT"), "Gleicher Name wie „Alba Auftakt.mp3“", {
        related: buildCountInPath("Auftakt"),
      }),
    ]);
    assert.deepEqual(
      checkResult.count_ins.map(({ name }) => name),
      ["Auftakt"],
    );
  });

  test("unlesbarer Einzähler", async () => {
    const checkResult = await runCheck([...createPlaybackWithTimestamps("Normal", ["A 00:00:00 4-4"]), createCountInEntry("4-4", null)]);
    assert.deepEqual(checkResult.messages, [
      createMessage("error", "invalid_file_content", buildCountInPath("4-4"), "MP3 nicht lesbar"),
      createMessage("error", "unknown_count_in", buildTimestampPath("Normal"), "Einzähler „4-4“ fehlt", { line: 1 }),
    ]);
    assert.deepEqual(checkResult.count_ins, []);
  });

  for (const slowCountInName of ["langsamer 4-4", "4-4_langsamer", "langsam 4-4 langsamer"]) {
    test(`normales Playback mit Einzähler „${slowCountInName}“`, async () => {
      const checkResult = await runCheck([
        ...createPlaybackWithTimestamps("Normal", [`A 00:00:00 ${slowCountInName}`]),
        createCountInEntry("4-4"),
        createCountInEntry(slowCountInName),
      ]);
      assert.deepEqual(checkResult.messages, [
        createMessage(
          "warning",
          "count_in_tempo_mismatch",
          buildTimestampPath("Normal"),
          `Normales Playback mit Einzähler „${slowCountInName}“ bei „A“, gemeint „4-4“?`,
          { line: 1 },
        ),
        createUnusedCountInMessage("4-4"),
      ]);
    });
  }

  test("Zusatz „Langsamer“ in Großschreibung ist langsam", async () => {
    const checkResult = await runCheck([
      ...createPlaybackWithTimestamps("Langsamer", ["A 00:00:00 4-4"]),
      createCountInEntry("4-4"),
      createCountInEntry("4-4 Langsamer"),
    ]);
    assert.deepEqual(checkResult.messages, [
      createMessage(
        "warning",
        "count_in_tempo_mismatch",
        buildTimestampPath("Langsamer"),
        "Langsames Playback mit Einzähler „4-4“ bei „A“, gemeint „4-4 Langsamer“?",
        { line: 1 },
      ),
      createUnusedCountInMessage("4-4 Langsamer"),
    ]);
  });
});

describe("Instrumente im Zusatz im Detail", () => {
  test("„ohne Drums“ schlägt nur Instrumente vor, die mit „drum“ beginnen", async () => {
    const checkResult = await runCheck([createMp3Entry(buildPlaybackPath("ohne Drums"))], {
      reference: {
        ...reference,
        instruments: [
          { id: 1, name: "Drum Set", transposition: "" },
          { id: 2, name: "Kickdrum", transposition: "" },
          { id: 3, name: "Drumcomputer", transposition: "" },
        ],
      },
    });
    assert.deepEqual(checkResult.playbacks[0].suggested_instrument_ids, [1, 3]);
  });

  test("Tippfehler, der auch einer Familie ähnelt, meldet nur den Tippfehler", async () => {
    const checkResult = await runCheck([createMp3Entry(buildPlaybackPath("Ltsaxophon"))]);
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "unknown_type_instrument", buildPlaybackPath("Ltsaxophon"), "Tippfehler im Zusatz: „Ltsaxophon“", {
        suggestion: "Playbacks/Alba - Altsaxophon.mp3",
        suggestionLabel: "Altsaxophon",
      }),
      createMissingTimestampsMessage(buildPlaybackPath("Ltsaxophon")),
    ]);
  });

  test("unterschiedliches letztes Zeichen bildet keine Familie", async () => {
    const checkResult = await runCheck([createMp3Entry(buildPlaybackPath("Horn1"))], {
      reference: {
        ...reference,
        instruments: [
          ...reference.instruments,
          { id: 50, name: "Althorn1", transposition: "Es" },
          { id: 51, name: "Tenorhorn2", transposition: "B" },
        ],
      },
    });
    assert.deepEqual(checkResult.messages, [createMissingTimestampsMessage(buildPlaybackPath("Horn1"))]);
  });

  test("Tippfehler beim ersten Instrument der Referenz", async () => {
    const checkResult = await runCheck([createMp3Entry(buildPlaybackPath("Altsaxofon"))]);
    assert.deepEqual(checkResult.messages, [
      createMessage("warning", "unknown_type_instrument", buildPlaybackPath("Altsaxofon"), "Tippfehler im Zusatz: „Altsaxofon“", {
        suggestion: "Playbacks/Alba - Altsaxophon.mp3",
        suggestionLabel: "Altsaxophon",
      }),
      createMissingTimestampsMessage(buildPlaybackPath("Altsaxofon")),
    ]);
  });

  test("Instrumentnamen aus mehreren großgeschriebenen Wörtern", async () => {
    const checkResult = await runCheck([createMp3Entry("Playbacks/Alba - Tuba.mp3")], {
      reference: {
        ...reference,
        instruments: [
          ...reference.instruments,
          { id: 40, name: "Bass Klarinette", transposition: "B" },
          { id: 41, name: "Kontra Klarinette", transposition: "Es" },
        ],
      },
    });
    assert.deepEqual(checkResult.messages, [createMissingTimestampsMessage("Playbacks/Alba - Tuba.mp3")]);
    assert.equal(checkResult.playbacks[0].type, "Tuba");
  });

  test("Familienmitglieder sind deutsch sortiert", async () => {
    const checkResult = await runCheck([createMp3Entry(buildPlaybackPath("Pauke"))], {
      reference: {
        ...reference,
        instruments: [
          ...reference.instruments,
          { id: 30, name: "Pedalpauke", transposition: "" },
          { id: 31, name: "Ölpauke", transposition: "" },
        ],
      },
    });
    const [ambiguousMessage] = filterMessagesByCode(checkResult, "ambiguous_type_instrument");
    assert.equal(ambiguousMessage.text, "„Pauke“ ist kein genaues Instrument, gemeint ist eines von: Handpauke, Kesselpauke, Ölpauke, Pedalpauke");
  });

  test("Ähnlichkeit 0,75 zu einer Familie ist noch nicht mehrdeutig", async () => {
    const checkResult = await runCheck([createMp3Entry(buildPlaybackPath("Saxofon"))]);
    assert.deepEqual(filterMessagesByCode(checkResult, "ambiguous_type_instrument"), []);
  });

  test("Instrument mit zwei Stimmungen steht in der Familie nur einmal", async () => {
    const checkResult = await runCheck([createMp3Entry(buildPlaybackPath("Saxophon"))], {
      reference: { ...reference, instruments: [...reference.instruments, { id: 20, name: "Tenorsaxophon", transposition: "C" }] },
    });
    const [ambiguousMessage] = filterMessagesByCode(checkResult, "ambiguous_type_instrument");
    assert.equal(ambiguousMessage.text, "„Saxophon“ ist kein genaues Instrument, gemeint ist eines von: Altsaxophon, Baritonsaxophon, Tenorsaxophon");
    assert.equal(ambiguousMessage.suggestion, "Playbacks/Alba - Altsaxophon.mp3");
  });

  test("Familie umfasst nur Instrumente, die auf das Wort enden", async () => {
    const checkResult = await runCheck([createMp3Entry(buildPlaybackPath("Pauke"))], {
      reference: { ...reference, instruments: [...reference.instruments, { id: 21, name: "Paukenset", transposition: "" }] },
    });
    const [ambiguousMessage] = filterMessagesByCode(checkResult, "ambiguous_type_instrument");
    assert.equal(ambiguousMessage.text, "„Pauke“ ist kein genaues Instrument, gemeint ist eines von: Handpauke, Kesselpauke");
  });

  test("gemeinsames Wortende aus vier Buchstaben bildet keine Familie", async () => {
    const checkResult = await runCheck([createMp3Entry(buildPlaybackPath("Horn"))], {
      reference: {
        ...reference,
        instruments: [
          { id: 1, name: "Althorn", transposition: "Es" },
          { id: 2, name: "Tenorhorn", transposition: "B" },
        ],
      },
    });
    assert.deepEqual(checkResult.messages, [createMissingTimestampsMessage(buildPlaybackPath("Horn"))]);
  });
});

describe("Ergebnis bei umbenannten Dateien", () => {
  test("Pfade bleiben in Originalschreibweise", async () => {
    const checkResult = await runCheck(
      [
        createMp3Entry("Playbacks/Alab.mp3"),
        createMp3Entry("Playbacks/Alab - lauter.mp3"),
        createTextFileEntry("Playbacks/Timestamps/Alab - lauter.txt", ["A 00:00:00 4-4"]),
        createMp3Entry("Playbacks/Einzaehler/Alab 4-4.mp3", 1500),
      ],
      {
        renames: {
          "Playbacks/Alab.mp3": "Playbacks/Alba.mp3",
          "Playbacks/Alab - lauter.mp3": "Playbacks/Alba - lauter.mp3",
          "Playbacks/Timestamps/Alab - lauter.txt": "Playbacks/Timestamps/Alba - lauter.txt",
          "Playbacks/Einzaehler/Alab 4-4.mp3": "Playbacks/Einzaehler/Alba 4-4.mp3",
        },
      },
    );
    assert.deepEqual(checkResult.messages, [createMissingTimestampsMessage("Playbacks/Alab.mp3")]);
    assert.deepEqual(
      checkResult.playbacks.map(({ path }) => path),
      ["Playbacks/Alab.mp3", "Playbacks/Alab - lauter.mp3"],
    );
    assert.deepEqual(checkResult.count_ins, [{ path: "Playbacks/Einzaehler/Alab 4-4.mp3", name: "4-4", duration_ms: 1500 }]);
    assert.deepEqual(checkResult.timestamp_pairs, [
      { audio_path: "Playbacks/Alab - lauter.mp3", timestamps_path: "Playbacks/Timestamps/Alab - lauter.txt" },
    ]);
  });

  test("Songname bleibt ungekürzt", async () => {
    const checkResult = await runCheck([createMp3Entry("Playbacks/Alba .mp3")], { songName: "Alba " });
    assert.equal(checkResult.song_name, "Alba ");
  });
});

describe("formatPosition im Detail", () => {
  for (const [milliseconds, expectedText] of [
    [59000, "00:59.000"],
    [120000, "02:00.000"],
    [600000, "10:00.000"],
  ]) {
    test(`${milliseconds} ms`, () => {
      assert.equal(formatPosition(milliseconds), expectedText);
    });
  }
});

describe("hasInvisibleCharacter im Detail", () => {
  for (const characterCode of [0x0000, 0x0008, 0x000b, 0x000c, 0x000e, 0x001b, 0x001f, 0x007f, 0x0085, 0x009f, 0xfeff]) {
    test(`U+${characterCode.toString(16).padStart(4, "0")} ist unsichtbar`, () => {
      assert.equal(hasInvisibleCharacter(`A${String.fromCharCode(characterCode)}B`), true);
    });
  }

  for (const character of [tab, lineFeed, carriageReturn, " ", noBreakSpace]) {
    test(`U+${character.charCodeAt(0).toString(16).padStart(4, "0")} ist sichtbar`, () => {
      assert.equal(hasInvisibleCharacter(`A${character}B`), false);
    });
  }
});

/** Baut die Warnung für eine MP3 unter [path] ohne passende TXT */
function createMissingTimestampsMessage(path) {
  return createMessage("warning", "missing_timestamps", path, "Keine TXT, also ohne Buchstaben");
}

/** Baut den Fehler für den Einzähler [countInName], den keine TXT benutzt */
function createUnusedCountInMessage(countInName) {
  return createMessage("error", "unused_count_in", buildCountInPath(countInName), "Von keiner TXT benutzt");
}

/** Gibt die Buchstaben des ersten Playbacks im [checkResult] zurück */
function getRehearsalMarksOfFirstPlayback(checkResult) {
  return checkResult.playbacks[0].letters;
}
