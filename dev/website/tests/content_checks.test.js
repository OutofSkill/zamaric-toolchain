// Pakete
import assert from "node:assert/strict";
import { describe, test } from "node:test";

// Eigene Dateien
import { computeFindingKey, contentCheckNames, evaluateContent } from "../static/content_checks.js";

const evaluationTime = new Date("2026-11-24T12:00:00Z"); // Fester Prüfzeitpunkt aller Tests
const pendingChangeReleaseAt = "2026-11-26T03:00:00+00:00"; // Freigabe der wartenden Änderungen
const pendingSongReleaseAt = "2026-12-01T03:00:00+00:00"; // Freigabe des wartenden Songs

const instruments = [ // Instrumente im Snapshot
  { id: 1, name: "Trompete", transposition: "B" },
  { id: 2, name: "Posaune", transposition: "C" },
  { id: 3, name: "Altsaxophon", transposition: "Es" },
  { id: 4, name: "Tenorsaxophon", transposition: "B" },
  { id: 5, name: "DrumSet", transposition: "" },
];

let nextId = 1000; // Nächste freie ID für Songs, Playbacks und Noten

describe("Inhaltsprüfung der Entwicklerseite", () => {
  test("kennt jede Prüfung genau einmal", () => {
    assert.equal(new Set(contentCheckNames).size, contentCheckNames.length);
    assert.equal(contentCheckNames.length, 10);
  });

  test("meldet einen Tippfehler im Zusatz mit Vorschlag", () => {
    const playbackWithTypo = createPlayback("Trompte", createDefaultRehearsalMarks());
    const [finding] = filterFindingsByCheck(evaluate([createSong("Alba", { playbacks: [playbackWithTypo] })]), "unknown_type_instrument");
    assert.equal(finding.severity, "warning");
    assert.equal(finding.row_id, playbackWithTypo.id);
    assert.equal(finding.subject, `playback:${playbackWithTypo.id}`);
    assert.equal(finding.target, "Playback „Trompte“");
    assert.equal(finding.detail, "Tippfehler im Zusatz: „Trompte“ → „Trompete“");
    assert.equal(finding.state, null);
  });

  test("meldet ein mehrdeutiges Instrument im Zusatz als Fehler", () => {
    const findings = evaluate([createSong("Alba", { playbacks: [createPlayback("Saxophon", createDefaultRehearsalMarks())] })]);
    const [finding] = filterFindingsByCheck(findings, "ambiguous_type_instrument");
    assert.equal(finding.severity, "error");
    assert.match(finding.detail, /^„Saxophon“ ist kein genaues Instrument, gemeint ist eines von: Altsaxophon, Tenorsaxophon → „Altsaxophon“$/);
  });

  test("warnt nur, wenn ein Instrument aus dem Zusatz das Playback nicht sieht", () => {
    const findings = evaluate([
      createSong("Für alle", { playbacks: [createPlayback("Trompete", createDefaultRehearsalMarks())] }),
      createSong("Nur Posaune", { playbacks: [createPlayback("Trompete", createDefaultRehearsalMarks(), { instrument_mode: "only", instrument_ids: [2] })] }),
      createSong("Mit Posaune", { playbacks: [createPlayback("Trompete", createDefaultRehearsalMarks(), { instrument_mode: "only", instrument_ids: [1, 2] })] }),
      createSong("Außer Trompete", { playbacks: [createPlayback("Trompete", createDefaultRehearsalMarks(), { instrument_mode: "except", instrument_ids: [1] })] }),
      createSong("Drums sehen", { playbacks: [createPlayback("ohne Drums", createDefaultRehearsalMarks())] }),
      createSong("Drums sehen nicht", { playbacks: [createPlayback("ohne Drums", createDefaultRehearsalMarks(), { instrument_mode: "except", instrument_ids: [5] })] }),
    ]);
    const visibilityFindings = filterFindingsByCheck(findings, "visibility_differs_from_type");
    assert.deepEqual(
      visibilityFindings.map((finding) => [finding.song_name, finding.detail]),
      [
        ["Außer Trompete", "Im Zusatz genannt, sieht es nicht: Trompete in B (für alle außer Trompete in B)"],
        ["Drums sehen nicht", "Im Zusatz genannt, sieht es nicht: DrumSet (für alle außer DrumSet)"],
        ["Nur Posaune", "Im Zusatz genannt, sieht es nicht: Trompete in B (nur für Posaune in C)"],
      ],
    );
    assert.ok(visibilityFindings.every((finding) => finding.severity === "warning"));
  });

  test("meldet ein Playback ohne Buchstaben und prüft dann keine Buchstaben", () => {
    const findings = evaluate([createSong("Alba", { playbacks: [createPlayback("Normal", [])] })]);
    assert.deepEqual(
      findings.map((finding) => [finding.check, finding.detail]),
      [["playback_without_letters", "Keine Buchstaben"]],
    );
  });

  test("meldet doppelte Buchstaben, außer nach D.S. oder D.C.", () => {
    const findings = evaluate([
      createSong("Doppelt", { playbacks: [createPlayback("Normal", [createRehearsalMark("A", 0), createRehearsalMark("B", 10), createRehearsalMark("A", 20)])] }),
      createSong("Sprung", { playbacks: [createPlayback("Normal", [createRehearsalMark("A", 0), createRehearsalMark("B", 10), createRehearsalMark("D.S.", 20), createRehearsalMark("A", 30)])] }),
    ]);
    const duplicateFindings = filterFindingsByCheck(findings, "duplicate_letter");
    assert.deepEqual(
      duplicateFindings.map((finding) => [finding.song_name, finding.severity, finding.detail]),
      [["Doppelt", "error", "„A“ doppelt bei 0:20"]],
    );
  });

  test("meldet einen ersten Buchstaben, der nicht bei 0:00 beginnt", () => {
    const findings = evaluate([createSong("Alba", { playbacks: [createPlayback("Normal", [createRehearsalMark("A", 5), createRehearsalMark("B", 10)])] })]);
    assert.deepEqual(
      filterFindingsByCheck(findings, "first_letter_not_at_start").map((finding) => finding.detail),
      ["„A“ beginnt nicht bei 0:00"],
    );
  });

  test("meldet einen Einzähler im falschen Tempo", () => {
    const findings = evaluate([
      createSong("Alba", {
        countIns: [createCountIn(10, "4-4"), createCountIn(11, "4-4 langsamer")],
        playbacks: [createPlayback("langsamer", [createRehearsalMark("A", 0, 10), createRehearsalMark("B", 10, 11)])],
      }),
    ]);
    assert.deepEqual(
      filterFindingsByCheck(findings, "count_in_tempo_mismatch").map((finding) => finding.detail),
      ["Langsames Playback mit Einzähler „4-4“ bei „A“, gemeint „4-4 langsamer“?"],
    );
  });

  test("vergleicht die Buchstaben der Varianten einer Gruppe", () => {
    const withoutDrumsPlayback = createPlayback("ohne Drums", [createRehearsalMark("A", 0), createRehearsalMark("C", 20)]);
    const findings = evaluate([
      createSong("Alba", { playbacks: [createPlayback("Normal", [createRehearsalMark("A", 0), createRehearsalMark("B", 10), createRehearsalMark("C", 20)]), withoutDrumsPlayback] }),
    ]);
    const [finding] = filterFindingsByCheck(findings, "letters_differ_between_variants");
    assert.equal(finding.row_id, withoutDrumsPlayback.id);
    assert.equal(finding.target, "Playback „ohne Drums“");
    assert.equal(finding.detail, "Fehlt „B“ (vgl. „Normal“)");
  });

  test("meldet zeitlich verschobene Buchstaben einer Variante", () => {
    const rehearsalMarkSeconds = [0, 60, 120, 180, 240];
    const rehearsalMarkNames = ["A", "B", "C", "D", "E"];
    const findings = evaluate([
      createSong("Alba", {
        playbacks: [
          createPlayback("Normal", rehearsalMarkNames.map((name, index) => createRehearsalMark(name, rehearsalMarkSeconds[index]))),
          createPlayback("lauter", rehearsalMarkNames.map((name, index) => createRehearsalMark(name, name === "C" ? 130 : rehearsalMarkSeconds[index]))),
        ],
      }),
    ]);
    assert.deepEqual(
      filterFindingsByCheck(findings, "letter_time_differs_between_variants").map((finding) => finding.detail),
      ["„C“ bei 2:10, erwartet ~2:00"],
    );
  });

  test("meldet eine Stimme ohne Instrument einmal für alle Songs", () => {
    const parts = [
      { id: 20, name: "Akkordblatt", transposition: "C" },
      { id: 21, name: "Trompete", transposition: "B" },
      { id: 22, name: "Harfe", transposition: "" },
    ];
    const findings = evaluate(
      [
        createSong("Alba", {
          playbacks: [createPlayback("Normal", createDefaultRehearsalMarks())],
          sheetMusicEntries: [createSheetMusic(20, 1), createSheetMusic(20, 2), createSheetMusic(21, 1)],
        }),
        createSong("Tequila", { playbacks: [createPlayback("Normal", createDefaultRehearsalMarks())], sheetMusicEntries: [createSheetMusic(20, 1)] }),
      ],
      { parts, instrumentParts: [{ part_id: 21, instrument_id: 1 }] },
    );
    const partFindings = filterFindingsByCheck(findings, "part_without_viewers");
    assert.equal(partFindings.length, 1);
    assert.deepEqual(
      {
        song_id: partFindings[0].song_id,
        row_id: partFindings[0].row_id,
        subject: partFindings[0].subject,
        detail: partFindings[0].detail,
        usage: partFindings[0].usage,
        state: partFindings[0].state,
      },
      { song_id: null, row_id: 20, subject: "part:20", detail: "„Akkordblatt in C“", usage: "3 Notenblätter in 2 Songs", state: null },
    );
  });

  test("Schlüssel einer Stimme ohne Instrument ändert sich nicht mit der Zahl der Noten", () => {
    const parts = [{ id: 20, name: "Akkordblatt", transposition: "C" }];
    const findingsForOneSong = filterFindingsByCheck(
      evaluate([createSong("Alba", { sheetMusicEntries: [createSheetMusic(20, 1)] })], { parts }),
      "part_without_viewers",
    );
    const findingsForTwoSongs = filterFindingsByCheck(
      evaluate(
        [createSong("Alba", { sheetMusicEntries: [createSheetMusic(20, 1)] }), createSong("Tequila", { sheetMusicEntries: [createSheetMusic(20, 1)] })],
        { parts },
      ),
      "part_without_viewers",
    );
    assert.equal(findingsForOneSong[0].usage, "1 Notenblatt in 1 Song");
    assert.equal(findingsForTwoSongs[0].usage, "2 Notenblätter in 2 Songs");
    assert.equal(findingsForOneSong[0].key, findingsForTwoSongs[0].key);
  });

  test("vergleicht Namen in Unicode-Form NFC", () => {
    const decomposeText = (text) => text.normalize("NFD");
    const flugelhorn = { id: 7, name: "Flügelhorn", transposition: "B" };
    const findings = evaluateContent(
      {
        ...createSnapshot([
          createSong(decomposeText("Grüße"), {
            countIns: [createCountIn(10, decomposeText("Zähler")), createCountIn(11, "Zähler langsamer")],
            playbacks: [
              createPlayback(decomposeText("Flügelhorn"), createDefaultRehearsalMarks(), { instrument_mode: "only", instrument_ids: [1] }),
              createPlayback("langsamer", [createRehearsalMark("A", 0, 10)]),
            ],
          }),
        ]),
        instruments: [...instruments, flugelhorn],
      },
      evaluationTime,
    );
    assert.deepEqual(filterFindingsByCheck(findings, "unknown_type_instrument"), []);
    assert.deepEqual(
      filterFindingsByCheck(findings, "visibility_differs_from_type").map((finding) => [finding.song_name, finding.target, finding.detail]),
      [["Grüße", "Playback „Flügelhorn“", "Im Zusatz genannt, sieht es nicht: Flügelhorn in B (nur für Trompete in B)"]],
    );
    assert.deepEqual(
      filterFindingsByCheck(findings, "count_in_tempo_mismatch").map((finding) => finding.detail),
      ["Langsames Playback mit Einzähler „Zähler“ bei „A“, gemeint „Zähler langsamer“?"],
    );
  });

  test("prüft Songs mit wartender Änderung sichtbar und nach der Freigabe", () => {
    const normalPlayback = createPlayback("Normal", [createRehearsalMark("A", 0), createRehearsalMark("B", 10), createRehearsalMark("A", 20)]);
    const pendingNormalPlayback = createPlayback("Normal", [createRehearsalMark("A", 3), createRehearsalMark("B", 10), createRehearsalMark("C", 20)], {
      release_at: pendingChangeReleaseAt,
      replaces_id: normalPlayback.id,
    });
    const playbackWithTypo = createPlayback("Trompte", createDefaultRehearsalMarks());
    const addedPlayback = createPlayback("Posaune", [], { release_at: pendingChangeReleaseAt });
    const findings = evaluate([createSong("Alba", { playbacks: [normalPlayback, pendingNormalPlayback, playbackWithTypo, addedPlayback] })]);
    const findingSummaries = findings.map((finding) => [finding.check, finding.row_id, finding.state.kind, finding.state.release_at]);
    assert.deepEqual(findingSummaries, [
      ["duplicate_letter", normalPlayback.id, "fixed", pendingChangeReleaseAt],
      ["unknown_type_instrument", playbackWithTypo.id, "visible", null],
      ["playback_without_letters", addedPlayback.id, "coming", pendingChangeReleaseAt],
      ["first_letter_not_at_start", normalPlayback.id, "coming", pendingChangeReleaseAt],
    ]);
  });

  test("liest Einzähler einer wartenden Änderung über ihre ersetzte Zeile", () => {
    const pendingCountIn = createCountIn(12, "4-4", { release_at: pendingChangeReleaseAt, replaces_id: 10 });
    const slowPlayback = createPlayback("langsamer", [createRehearsalMark("A", 0, 11)]);
    const findings = evaluate([
      createSong("Alba", {
        countIns: [createCountIn(10, "4-4"), createCountIn(11, "4-4 langsamer"), pendingCountIn],
        playbacks: [
          slowPlayback,
          createPlayback("langsamer", [createRehearsalMark("A", 0, 12)], { release_at: pendingChangeReleaseAt, replaces_id: slowPlayback.id }),
        ],
      }),
    ]);
    assert.deepEqual(
      filterFindingsByCheck(findings, "count_in_tempo_mismatch").map((finding) => [finding.row_id, finding.state.kind, finding.detail]),
      [[slowPlayback.id, "coming", "Langsames Playback mit Einzähler „4-4“ bei „A“, gemeint „4-4 langsamer“?"]],
    );
  });

  test("prüft wartende Songs einmal und nennt den Freigabetag", () => {
    const findings = evaluate([
      createSong("Neu", { releaseAt: pendingSongReleaseAt, playbacks: [createPlayback("Normal", [])] }),
      createSong("Freigegeben", { releaseAt: "2026-11-01T03:00:00+00:00", playbacks: [createPlayback("Normal", [])] }),
    ]);
    assert.deepEqual(
      findings.map((finding) => [finding.song_name, finding.state]),
      [
        ["Freigegeben", null],
        ["Neu", { kind: "waiting", release_at: pendingSongReleaseAt }],
      ],
    );
  });

  test("Schlüssel hängt nur an Art, Prüfung, Betroffenem und Detail", () => {
    const [finding] = evaluate([createSong("Alba", { playbacks: [createPlayback("Normal", [])] })]);
    assert.match(finding.key, /^[0-9a-f]{64}$/);
    assert.equal(computeFindingKey(finding), finding.key);
    assert.equal(
      computeFindingKey({ ...finding, state: { kind: "coming", release_at: pendingChangeReleaseAt }, target: "anders", song_name: "anders" }),
      finding.key,
    );
    assert.notEqual(computeFindingKey({ ...finding, detail: "Anderes Detail" }), finding.key);
    assert.notEqual(computeFindingKey({ ...finding, subject: "playback:1" }), finding.key);
    assert.notEqual(computeFindingKey({ ...finding, check: "duplicate_letter" }), finding.key);
  });

  test("Schlüssel bleibt nach der Freigabe gleich", () => {
    const normalPlayback = createPlayback("Normal", createDefaultRehearsalMarks());
    const pendingPlayback = createPlayback("Normal", [createRehearsalMark("A", 3), createRehearsalMark("B", 10)], {
      release_at: pendingChangeReleaseAt,
      replaces_id: normalPlayback.id,
    });
    const findingsBeforeRelease = filterFindingsByCheck(evaluate([createSong("Alba", { playbacks: [normalPlayback, pendingPlayback] })]), "first_letter_not_at_start");
    const releasedPlayback = { ...normalPlayback, letters: pendingPlayback.letters };
    const findingsAfterRelease = filterFindingsByCheck(evaluate([createSong("Alba", { playbacks: [releasedPlayback] })]), "first_letter_not_at_start");
    assert.equal(findingsBeforeRelease[0].state.kind, "coming");
    assert.equal(findingsAfterRelease[0].state, null);
    assert.equal(findingsAfterRelease[0].key, findingsBeforeRelease[0].key);
  });
});

/** Wertet einen Snapshot aus [songs] zum festen Prüfzeitpunkt aus; [options] gehen an den Snapshot */
const evaluate = (songs, options) => evaluateContent(createSnapshot(songs, options), evaluationTime);

const createSnapshot = (songs, { parts = [], instrumentParts = [] } = {}) => ({
  generated_at: evaluationTime.toISOString(),
  categories: [{ id: 1, name: "Konzert", position: 0 }],
  levels: [{ id: 1, name: "Normal" }, { id: 2, name: "Leicht" }],
  instruments,
  parts,
  instrument_parts: instrumentParts,
  songs,
});

/** Gibt nur die Funde der Prüfung [checkName] zurück */
const filterFindingsByCheck = (findings, checkName) => findings.filter((finding) => finding.check === checkName);

const createSong = (name, { playbacks = [], countIns = [createCountIn(10, "4-4")], sheetMusicEntries = [], releaseAt = null } = {}) => ({
  id: nextId++,
  name,
  category_id: 1,
  release_at: releaseAt,
  count_ins: countIns,
  playbacks,
  sheet_music: sheetMusicEntries,
});

/** Erstellt einen sichtbaren Einzähler mit 2 s Länge; [overrides] ersetzt einzelne Felder */
const createCountIn = (id, name, overrides = {}) => ({ id, name, duration_ms: 2000, release_at: null, replaces_id: null, ...overrides });

const createPlayback = (variant, rehearsalMarks, overrides = {}) => ({
  id: nextId++,
  type: variant,
  duration_ms: 300000,
  instrument_mode: "all",
  instrument_ids: [],
  release_at: null,
  replaces_id: null,
  letters: rehearsalMarks,
  ...overrides,
});

/** Erstellt die gültigen Buchstaben A bei 0:00 und B bei 0:10 */
const createDefaultRehearsalMarks = () => [createRehearsalMark("A", 0), createRehearsalMark("B", 10)];

/** Erstellt einen Buchstaben bei [seconds] Sekunden mit dem Einzähler [countInId] */
const createRehearsalMark = (name, seconds, countInId = 10) => ({ name, position_ms: seconds * 1000, count_in_id: countInId });

/** Erstellt sichtbare Noten für Stimme [partId] und Level [levelId] */
const createSheetMusic = (partId, levelId, overrides = {}) => ({ id: nextId++, part_id: partId, level_id: levelId, release_at: null, replaces_id: null, ...overrides });
