// Eigene Dateien
import { checkSong } from "../static/check.js";

// Testdaten
export const songName = "Alba"; // Songname der Testeinträge
export const defaultDurationMilliseconds = 120000; // Standardlänge eines Test-Playbacks

const instrumentRows = [ // Instrumente als Name und Stimmung
  ["Altsaxophon", "Es"],
  ["Tenorsaxophon", "B"],
  ["Baritonsaxophon", "Es"],
  ["Bassklarinette", "B"],
  ["Kontraklarinette", "Es"],
  ["Trompete", "B"],
  ["Trompete", "C"],
  ["Tuba", "C"],
  ["DrumSet", ""],
  ["Handpauke", "C"],
  ["Kesselpauke", "C"],
];

const instruments = instrumentRows.map(([name, transposition], index) => ({ id: index + 1, name, transposition })); // Instrumente mit fortlaufender ID ab 1

export const reference = { // Nachschlagedaten wie von der API
  categories: [ // Kategorien
    { id: 1, name: "Grande Fanfare" },
    { id: 2, name: "Posaunenchor" },
  ],
  levels: [ // Level
    { id: 1, name: "Normal" },
    { id: 2, name: "Anfänger" },
    { id: 3, name: "Leicht" },
  ],
  instruments, // Instrumente
  parts: [ // Stimmen: je Instrument eine mit ID + 100, dazu das Akkordblatt
    ...instruments.map(({ id, name, transposition }) => ({ id: id + 100, name, transposition })),
    { id: 120, name: "Akkordblatt", transposition: "C" },
  ],
  instrument_parts: instruments.map(({ id }) => ({ part_id: id + 100, instrument_id: id })), // Zuordnung jedes Instruments zu seiner Stimme
  songs: [{ id: 1, category_id: 1, name: "Tequila" }], // Vorhandene Songs
};

export const inspector = { // Funktionen, mit denen checkSong die Testeinträge ausliest
  /** Gibt zurück, ob der Eintrag als gültige PDF hinterlegt ist */
  isValidPdf: async (entry) => entry.file.pdf,
  /** Gibt die hinterlegte Länge des Eintrags in Millisekunden zurück */
  measureAudioDuration: async (entry) => entry.file.duration,
  /** Gibt den hinterlegten Text des Eintrags zurück */
  readText: async (entry) => entry.file.text,
};

// Dateieinträge
/** Erzeugt einen PDF-Eintrag unter [path], standardmäßig gültig */
export const createPdfEntry = (path, { isValid = true, size = 2048 } = {}) => ({ path, size, file: { pdf: isValid } });
/** Erzeugt einen MP3-Eintrag unter [path] mit der Länge [durationMilliseconds] */
export const createMp3Entry = (path, durationMilliseconds = defaultDurationMilliseconds, size = 4096) => ({ path, size, file: { duration: durationMilliseconds } });
/** Erzeugt einen Texteintrag aus [lines], bei `null` als unlesbare Datei */
export const createTextFileEntry = (path, lines) => ({ path, size: 256, file: { text: lines === null ? null : lines.join("\n") } });
/** Erzeugt einen Eintrag ohne auslesbaren Inhalt, etwa für falsche Dateitypen */
export const createOtherFileEntry = (path, size = 128) => ({ path, size, file: {} });

// Timestamps
/** Baut eine Timestamp-Zeile im Format „A MM:SS:00 4-4“ aus [totalSeconds] */
export const formatTimestampLine = (rehearsalMark, totalSeconds, countInName) =>
  `${rehearsalMark} ${padToTwoDigits(Math.floor(totalSeconds / 60))}:${padToTwoDigits(totalSeconds % 60)}:00 ${countInName}`;
/** Füllt [number] vorn mit Nullen auf zwei Stellen auf */
const padToTwoDigits = (number) => String(number).padStart(2, "0");
/** Baut Timestamp-Zeilen aus Paaren von Buchstabe und Sekunden, alle mit demselben Einzähler */
export const formatTimestampLines = (rehearsalMarks, countInName = "4-4") =>
  rehearsalMarks.map(([rehearsalMark, totalSeconds]) => formatTimestampLine(rehearsalMark, totalSeconds, countInName));

// Playbacks
/** Baut den MP3-Pfad des Playbacks zur Variante [variant] */
export const buildPlaybackPath = (variant) => `Playbacks/${buildPlaybackStem(variant)}.mp3`;
/** Baut den Dateinamen ohne Endung, bei der Variante „Normal“ nur aus dem Songnamen */
const buildPlaybackStem = (variant) => (variant === "Normal" ? songName : `${songName} - ${variant}`);
/** Baut den Pfad der Timestamp-Datei zur Variante [variant] */
export const buildTimestampPath = (variant) => `Playbacks/Timestamps/${buildPlaybackStem(variant)}.txt`;

/** Erzeugt den MP3-Eintrag eines Playbacks und seine Timestamp-Datei aus [lines] */
export const createPlaybackWithTimestamps = (variant, lines, durationMilliseconds = defaultDurationMilliseconds) => [
  createMp3Entry(buildPlaybackPath(variant), durationMilliseconds),
  createTextFileEntry(buildTimestampPath(variant), lines),
];

// Einzähler
/** Baut den MP3-Pfad des Einzählers [countInName] */
export const buildCountInPath = (countInName) => `Playbacks/Einzaehler/${songName} ${countInName}.mp3`;
/** Erzeugt den MP3-Eintrag des Einzählers [countInName], standardmäßig 1,5 s lang */
export const createCountInEntry = (countInName, durationMilliseconds = 1500) => createMp3Entry(buildCountInPath(countInName), durationMilliseconds);

// Prüfung
export const runCheck = (files, options = {}) =>
  checkSong({
    songName,
    categoryId: 1,
    files,
    folders: null,
    renames: {},
    reference,
    inspector,
    ...options,
  });

export const createMessage = (severity, code, path, text, { line = null, suggestion = null, suggestionLabel = null, related = null } = {}) => ({
  severity,
  code,
  path,
  line,
  text,
  suggestion,
  suggestion_label: suggestionLabel,
  related,
});

/** Gibt alle Meldungen aus [checkResult] mit dem Code [code] zurück */
export const filterMessagesByCode = (checkResult, code) => checkResult.messages.filter((message) => message.code === code);
