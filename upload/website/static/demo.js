// Eigene Dateien
import { createBerlinDate, findEarliestReleaseDay, releaseHour } from "./releases.js";

const instrumentRows = [ // Instrumente als Paare aus Name und Stimmung
  ["Akkordeon", "C"],
  ["Akkordinstrument", "C"],
  ["Altflöte", "G"],
  ["Altsaxophon", "Es"],
  ["Baritonsaxophon", "Es"],
  ["Bassklarinette", "B"],
  ["DrumSet", ""],
  ["E-Bass", "C"],
  ["Euphonium", "C"],
  ["Fagott", "C"],
  ["Flöte", "C"],
  ["Gitarre", "C"],
  ["Glockenspiel", "C"],
  ["Horn", "F"],
  ["Klarinette", "B"],
  ["Oboe", "C"],
  ["Posaune", "C"],
  ["Sopransaxophon", "B"],
  ["strategische AltPosaune", "C"],
  ["Tenorhorn", "B"],
  ["Tenorsaxophon", "B"],
  ["Trompete", "B"],
  ["Trompete", "C"],
  ["Tuba", "C"],
];

const extraPartRows = [ // Zusätzliche Stimmen aus Name, Stimmung, Gültigkeit für die ganze Stimmung und Instrumentnamen
  ["Akkordblatt", "C", false, ["Akkordeon", "Akkordinstrument", "Gitarre"]],
  ["DrumSet Große Trommel", "", false, ["DrumSet"]],
  ["DrumSet Hi-Hat", "", false, ["DrumSet"]],
  ["DrumSet Kleine Trommel", "", false, ["DrumSet"]],
  ["in B Stimmung", "B", true, []],
  ["in C Stimmung", "C", true, []],
  ["in Es Stimmung", "Es", true, []],
  ["in F Stimmung", "F", true, []],
];

const instruments = instrumentRows.map(([name, transposition], index) => ({ // Instrumente mit IDs ab 1
  id: index + 1,
  name,
  transposition,
}));

const parts = [ // Stimmen mit IDs ab 101: je Instrument eine, danach die zusätzlichen
  ...instruments.map(({ name, transposition }) => ({ name, transposition, isForWholeTransposition: false, instrumentNames: [] })),
  ...extraPartRows.map(([name, transposition, isForWholeTransposition, instrumentNames]) => ({
    name,
    transposition,
    isForWholeTransposition,
    instrumentNames,
  })),
].map((part, index) => ({ ...part, id: 101 + index }));

const instrumentParts = parts.flatMap((part) => // Zuordnung Stimme zu Instrument wie in der Tabelle instrument_part
  instruments
    .filter((instrument) =>
      part.isForWholeTransposition
        ? part.transposition !== "" && instrument.transposition === part.transposition
        : part.instrumentNames.includes(instrument.name) ||
          (instrument.name === part.name && instrument.transposition === part.transposition),
    )
    .map((instrument) => ({ part_id: part.id, instrument_id: instrument.id })),
);

const pendingReleaseAt = createBerlinDate(findEarliestReleaseDay(true), releaseHour).toISOString(); // Freigabe der wartenden Demo-Songs
const demoSha256 = "0".repeat(64); // Prüfsumme der Demo-Dateien, passt zu keiner echten Datei

export const demoReference = { // Nachschlagedaten des Demo-Modus wie von /api/reference
  categories: [
    { id: 1, name: "Grande Fanfare" },
    { id: 2, name: "Absolute Beginners Brass" },
    { id: 3, name: "Bläserklassen" },
    { id: 4, name: "Posaunenchor" },
  ],
  levels: [
    { id: 1, name: "Normal" },
    { id: 2, name: "Anfänger" },
    { id: 3, name: "Leicht" },
  ],
  instruments,
  parts: parts.map(({ id, name, transposition }) => ({ id, name, transposition })),
  instrument_parts: instrumentParts,
  songs: [
    {
      id: 1,
      category_id: 1,
      name: "Tequila",
      created_at: "2026-10-20T19:12:00.000000+00:00",
      release_at: "2026-10-22T02:00:00.000000+00:00",
    },
    {
      id: 2,
      category_id: 4,
      name: "Abendlied",
      created_at: "2026-12-18T17:40:00.000000+00:00",
      release_at: pendingReleaseAt,
    },
  ],
  pending_releases: [
    { song_id: 1, song_name: "Tequila", category_name: "Grande Fanfare", release_at: pendingReleaseAt, is_new_song: false, count_ins: 0, playbacks: 1, sheet_music: 2 },
    { song_id: 2, song_name: "Abendlied", category_name: "Posaunenchor", release_at: pendingReleaseAt, is_new_song: true, count_ins: 2, playbacks: 3, sheet_music: 14 },
  ],
  is_release_delay_active: false,
};

export const demoExistingSongs = [ // Bestehende Demo-Songs für den Änderungsmodus wie von /api/songs/{song_id}, passend zur Warteliste
  {
    song_id: 1,
    release_at: "2026-10-22T02:00:00.000000+00:00",
    pending_release_at: pendingReleaseAt,
    publisher_name: null,
    publisher_url: null,
    count_ins: [],
    playbacks: [],
    sheet_music: [],
  },
  {
    song_id: 2,
    release_at: pendingReleaseAt,
    pending_release_at: null,
    publisher_name: null,
    publisher_url: null,
    count_ins: ["4-4", "4-4langsamer"].map((name) => ({ name, duration_ms: 4000, sha256: demoSha256 })),
    playbacks: ["Normal", "langsamer", "ohne Drums"].map((type) => ({ type, duration_ms: 120000, sha256: demoSha256, instrument_mode: "all", instrument_ids: [], letters: [] })),
    sheet_music: parts.slice(0, 14).map((part) => ({ part_id: part.id, level_id: 1, sha256: demoSha256 })),
  },
];
