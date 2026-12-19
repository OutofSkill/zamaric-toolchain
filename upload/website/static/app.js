// Pakete
import { sha256 } from "./vendor/sha256.min.js";

// Eigene Dateien
import {
  checkSong,
  formatNameWithTransposition,
  formatPosition,
  groupableWarnings,
  hasInvisibleCharacter,
  isIgnoredName,
  warningOrder,
} from "./check.js";
import { demoExistingSongs, demoReference } from "./demo.js";
import {
  berlinTimeZone,
  createBerlinDate,
  describeEarliestRelease,
  describePendingSong,
  describeReleaseContents,
  describeUploadOutcome,
  findEarliestReleaseDay,
  formatDay,
  formatReleaseDay,
  formatReleaseMoment,
  isNewSongPending,
  releaseHour,
  splitBerlinDate,
} from "./releases.js";

// Seite
const isDemo = new URLSearchParams(location.search).has("demo"); // Merker für den Testmodus (?demo)
const root = document.getElementById("app"); // Wurzelelement der Seite
const sessionCheckIntervalMilliseconds = 60 * 1000; // Abstand der Session-Prüfungen

const steps = [ // Schritte des Assistenten in ihrer Reihenfolge
  { id: "folder", title: "Ordner" },
  { id: "category", title: "Kategorie" },
  { id: "sheetMusic", title: "Noten" },
  { id: "playbacks", title: "Playbacks" },
  { id: "overview", title: "Überblick" },
];

// Zustand
const state = { // Zustand des Assistenten
  step: 0, // Index des aktuellen Schritts
  reference: null, // Nachschlagedaten vom Server
  isReferenceStale: false, // Merker, ob das letzte Laden der Nachschlagedaten fehlschlug
  categoryId: null, // Gewählte Kategorie
  songName: null, // Name des gewählten Song-Ordners
  files: [], // Eingelesene Dateien mit Pfad, Größe und File
  folders: null, // Unterordner beim Hineinziehen, beim Auswählen null
  renames: {}, // Übernommene Umbenennungen, alter Pfad auf neuen
  checkResult: null, // Ergebnis von checkSong
  confirmedWarnings: new Set(), // Schlüssel der bestätigten Warnungen
  cardIndexByArea: new Map(), // Sichtbare Karte des Kartenstapels je Bereich
  cardMotion: null, // Richtung der nächsten Kartenanimation
  release: { mode: "earliest", date: "", month: "" }, // Gewählte Freigabe und angezeigter Kalendermonat
  publisher: { name: "", url: "" }, // Eingaben zu den Verlagsnoten
  update: null, // Gewählte Aktualisierung eines bestehenden Songs
  isUpdateLoading: false, // Merker für laufendes Laden des bestehenden Songs
  updateError: null, // Fehlertext beim Laden des bestehenden Songs
  sha256ByPath: new Map(), // Prüfsummen der Dateien beim Aktualisieren
  shouldPlayUnderCountIn: false, // Merker für mitlaufendes Playback unter dem Einzähler
  excludedPaths: new Set(), // Ausgelassene Dateien und Ordner
  openPickerPaths: new Set(), // Playbacks mit aufgeklappter Instrumentauswahl
  listFilterByStep: new Map(), // Gewählter Dateifilter je Schritt
  visibilityByPath: new Map(), // Sichtbarkeit je Playback
  isChecking: false, // Merker für laufende Prüfung
  folderError: null, // Fehlertext beim Einlesen des Ordners
  checkError: null, // Fehlertext der Prüfung
  upload: null, // Stand des Uploads
  shouldShowAllSongs: false, // Merker für aufgeklappte Liste aller Songs
  songSearch: "", // Suchtext in der Liste aller Songs
  songCategoryFilter: null, // Kategoriefilter in der Liste aller Songs
};
const inspectionCache = new Map(); // Ergebnisse der Dateiprüfungen je Art und Datei
let sharedAudioContext = null; // Gemeinsamer AudioContext, erst bei Bedarf angelegt
let isSignedIn = false; // Merker für gültige Anmeldung
let loginDialog = null; // Offener Anmeldedialog
let isReferenceRefreshRunning = false; // Merker für laufendes Neuladen der Nachschlagedaten
let isStaleReferenceShown = false; // Merker, ob die gezeichnete Warteliste „Stand nicht aktualisiert“ meldet

// Fehlertexte
const uploadErrors = { // Fehlertexte zu den Fehlercodes des Uploads
  unauthorized: "Anmeldung abgelaufen. Bitte neu anmelden.",
  forbidden: "Dieser Account darf nicht hochladen.",
  song_exists: "Song gibt es in dieser Kategorie schon.",
  too_large: "Dateien zusammen zu groß.",
  invalid_manifest: "Upload fehlerhaft. Ordner neu einlesen und erneut versuchen.",
  missing_file: "Datei fehlte. Ordner neu einlesen und erneut versuchen.",
  unexpected_file: "Datei zu viel. Ordner neu einlesen und erneut versuchen.",
  invalid_file_content: "Eine Datei ist beschädigt.",
  storage_failed: "Speichern fehlgeschlagen. Später erneut versuchen.",
  storage_rejected: "Nicht hochgeladen. Der Speicher hat eine Datei abgelehnt.",
  database_failed: "Eintragen fehlgeschlagen. Später erneut versuchen.",
  database_unclear: "Ergebnis unklar. Bitte erst nachsehen, ob der Song oder die Änderung schon da ist.",
};

const conversionReasons = { // Lesbare Gründe, warum sich eine VBR-MP3 nicht in CBR umwandeln ließ
  invalid_mp3: "MP3 nicht lesbar",
  sample_rate_unsupported: "Abtastrate unter 32 kHz",
  gapless_unsupported: "Gapless-Angaben nicht übertragbar",
  too_short: "zu kurz zum Vergleichen",
  leading_audio_cut: "Anfang würde abgeschnitten",
  frame_count_mismatch: "zu wenige Frames",
  output_mismatch: "Ergebnis nicht wie erwartet",
  offset_mismatch: "Zeitachse verschoben",
  length_mismatch: "Länge weicht ab",
  rehearsal_mark_beyond_end: "Buchstabe hinter dem Ende",
  converted_too_large: "nach der Umwandlung größer als 30 MB",
};

const conversionHints = { // Hinweise je Grund, bei denen ein Export mit konstanter Bitrate nicht hilft
  invalid_mp3: "Bitte neu exportieren.",
  converted_too_large: "Bitte kürzer exportieren.",
};

const loginErrors = { // Fehlertexte zu den Fehlercodes der Anmeldung
  invalid_credentials: "Passwort falsch.",
  forbidden: "Dieser Account darf nicht hochladen.",
  too_many_attempts: "Zu viele Versuche. In ein paar Minuten erneut versuchen.",
};

// Meldungen
const minimumGroupSize = 4; // Mindestzahl gleicher Meldungen für eine Gruppe

const groupTitles = { // Überschriften der Meldungsgruppen je Code
  unexpected_entry: "Datei oder Ordner an falscher Stelle",
  unexpected_folder: "Unerlaubter Unterordner",
  wrong_file_type: "Falscher Dateityp",
  invalid_file_content: "Datei lässt sich nicht lesen",
  file_too_large: "Datei zu groß (MP3 über 30 MB, PDF über 50 MB)",
  whitespace_issue: "Überflüssige Leerzeichen",
  invisible_character: "Unsichtbares Zeichen im Namen",
  invisible_character_text: "Unsichtbares Zeichen in der TXT",
  invalid_name_pattern: "Dateiname unvollständig oder doppelt",
  prefix_mismatch: "Dateiname beginnt nicht mit dem Songnamen",
  missing_separator: "„ - “ nach dem Songnamen fehlt",
  unknown_level: "Level unbekannt",
  missing_default_level: "Level „Normal“ fehlt in der Datenbank",
  unknown_part: "Stimme unbekannt",
  part_without_viewers: "Noten sieht in der App niemand",
  ambiguous_part: "Stimmung fehlt im Dateinamen",
  duplicate_sheet_music: "Noten doppelt",
  orphan_timestamps: "TXT ohne MP3",
  invalid_encoding: "TXT nicht als UTF-8 gespeichert",
  empty_timestamps: "TXT ist leer",
  invalid_timestamp_line: "Zeile in der TXT fehlerhaft",
  invalid_frames: "Zeit in der TXT fehlerhaft",
  invalid_letter: "Ungültiger Buchstabe",
  duplicate_letter: "Buchstabe doppelt",
  duplicate_position: "Zwei Buchstaben an derselben Stelle",
  letters_not_ascending: "Buchstaben nicht in zeitlicher Reihenfolge",
  letter_after_end: "Buchstabe nach MP3-Ende",
  unknown_count_in: "Einzähler fehlt",
  unused_count_in: "Einzähler wird nicht benutzt",
  unknown_type_instrument: "Tippfehler im Zusatz",
  ambiguous_type_instrument: "Instrument im Zusatz ungenau",
  letter_time_differs_between_variants: "Buchstabe zeitlich verschoben",
  letters_differ_between_variants: "Buchstaben anders als im Vergleichs-Playback",
  count_in_tempo_mismatch: "Einzähler passt nicht zum Tempo",
  first_letter_not_at_start: "Erster Buchstabe nicht bei 0:00",
};

const timestampFileCodes = new Set([ // Codes, deren Meldung eine Timestamp-Datei betrifft
  "orphan_timestamps",
  "empty_timestamps",
  "invalid_encoding",
  "invalid_timestamp_line",
  "invisible_character_text",
  "invalid_frames",
  "invalid_letter",
  "duplicate_letter",
  "duplicate_position",
  "letters_not_ascending",
  "letter_after_end",
  "unknown_count_in",
]);

const fileCodes = new Set(["wrong_file_type", "invalid_file_content", "file_too_large", "invalid_name_pattern"]); // Codes, deren Meldung eine ganze Datei betrifft
const replaceableCodes = new Set([...timestampFileCodes, "invalid_file_content", "file_too_large"]); // Codes, bei denen sich die Datei ersetzen lässt

// Aktualisieren
const updateModes = [ // Arten der Aktualisierung mit Titel und Beschreibung
  ["all", "Song aktualisieren", "Noten und Playbacks"],
  ["sheetMusic", "Nur Noten aktualisieren", "Ordner „Playbacks“ wird ignoriert"],
  ["playbacks", "Nur Playbacks aktualisieren", "Ordner „Noten“ wird ignoriert"],
];

const updateModeSummaries = { all: "Noten und Playbacks", sheetMusic: "Nur Noten", playbacks: "Nur Playbacks" }; // Kurztexte der Aktualisierungsarten für den Überblick
const updateModeFolders = { sheetMusic: "Noten", playbacks: "Playbacks" }; // Einziger berücksichtigter Ordner je Aktualisierungsart
const hiddenStepsByUpdateMode = { sheetMusic: [3], playbacks: [2] }; // Ausgeblendete Schritte je Aktualisierungsart
const changeLabels = { new: "neu", changed: "geändert", unchanged: "unverändert" }; // Beschriftungen der Änderungsstände

// Dateien auslesen
const sha256ChunkBytes = 8 * 1024 * 1024; // Größe der Stücke beim Berechnen der Prüfsumme

const inspector = { // Funktionen, mit denen checkSong die Dateien ausliest
  isValidPdf: (entry) =>
    cacheInspection(entry, "pdf", async () => {
      const decoder = new TextDecoder("windows-1252");
      const headBytes = new Uint8Array(await entry.file.slice(0, 4).arrayBuffer());
      const tailBytes = new Uint8Array(await entry.file.slice(-1024).arrayBuffer());
      return decoder.decode(headBytes) === "%PDF" && decoder.decode(tailBytes).includes("%%EOF");
    }),
  measureAudioDuration: (entry) =>
    cacheInspection(entry, "audio", async () => {
      const fileBuffer = await entry.file.arrayBuffer();
      const headBytes = new Uint8Array(fileBuffer.slice(0, 3));
      const hasId3Tag = headBytes[0] === 0x49 && headBytes[1] === 0x44 && headBytes[2] === 0x33;
      const hasFrameSync = headBytes[0] === 0xff && (headBytes[1] & 0xe0) === 0xe0;
      if (!hasId3Tag && !hasFrameSync) return null;
      try {
        const audioData = await getAudioContext().decodeAudioData(fileBuffer);
        return Math.round(audioData.duration * 1000);
      } catch {
        return null;
      }
    }),
  readText: (entry) =>
    cacheInspection(entry, "text", async () => {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(await entry.file.arrayBuffer());
      } catch {
        return null;
      }
    }),
};

// Entwurf
const draftKey = "zamaric-upload-draft"; // localStorage-Schlüssel des Entwurfs
const draftMaximumAgeMilliseconds = 7 * 24 * 60 * 60 * 1000; // Höchstalter eines Entwurfs

// Freigabe
const weekdayNames = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]; // Wochentage im Kalenderkopf
const releaseDateFormat = new Intl.DateTimeFormat("de-DE", { timeZone: berlinTimeZone, day: "2-digit", month: "2-digit", year: "numeric" }); // Format des Freigabetags

// Verlag
const maximumPublisherNameLength = 100; // Höchstlänge des Verlagsnamens
const maximumPublisherUrlLength = 2000; // Höchstlänge des Links zu den Noten
const publisherUrlPattern = /^https:\/\/([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]*[A-Za-z0-9]([/?#][!-~]*)?$/; // Muster eines erlaubten Links mit Domain
const urlSchemePattern = /^[a-z][a-z0-9+.-]*:/i; // Muster eines Schemas wie „https:“ am Anfang

// Listen
const viewerPreviewCount = 3; // Zahl der Instrumente vor dem Aufklappen
const blockerPreviewCount = 5; // Zahl der offenen Punkte vor dem Aufklappen
const recentUploadCount = 5; // Zahl der zuletzt hochgeladenen Songs in der Tabelle
const uploadDateFormat = new Intl.DateTimeFormat("de-DE", { // Format des Upload-Zeitpunkts
  timeZone: berlinTimeZone,
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

// Player
const maximumDecodedPlaybacks = 3; // Höchstzahl dekodierter Playbacks im Speicher
const startDelaySeconds = 0.05; // Vorlauf vor dem Start der Wiedergabe
const underCountInVolume = 0.3; // Lautstärke des Playbacks unter dem Einzähler
const volumeRampSeconds = 0.02; // Dauer des Übergangs auf volle Lautstärke

const player = { // Zustand der Wiedergabe
  path: null, // Pfad des gewählten Playbacks
  position: 0, // Startposition in Millisekunden
  countIn: null, // Einzähler vor dem Start mit Name, Pfad, Buchstabenposition und Versatz
  isPlaying: false, // Merker für laufende Wiedergabe
  isLoading: false, // Merker für laufendes Dekodieren der Audiodaten
  startedAt: 0, // AudioContext-Zeit, ab der das Playback läuft
  countInStartedAt: 0, // AudioContext-Zeit, ab der der Einzähler läuft
  countInEndsAt: 0, // AudioContext-Zeit, zu der der Einzähler endet
  sources: [], // Laufende Audio-Knoten
  generation: 0, // Zähler, an dem veraltete Startversuche erkannt werden
  animationFrame: null, // ID des angeforderten Animation-Frames
};

const decodedAudio = new Map(); // Dekodierte Audiodaten je Pfad, zuletzt benutzte am Ende
const id3TextEncodings = ["latin1", "utf-16", "utf-16be", "utf-8"]; // Textkodierungen der ID3-Frames nach Kennbyte
const mpegSampleRates = { 0: [11025, 12000, 8000], 2: [22050, 24000, 16000], 3: [44100, 48000, 32000] }; // Abtastraten je MPEG-Version und Index
const jumpMarks = new Set(["D.S.", "D.C."]); // Sprungmarken, ab denen die Zeitleiste markiert wird

const rehearsalMarkSymbols = { // CSS-Symbol je Buchstabe mit eigenem Zeichen
  Coda: "coda",
  "D.S.": "segno",
  "D.C.": "da-capo",
};

// Fehler
class SessionExpired extends Error {}

// Hilfsfunktionen
function createElement(tagName, properties = {}, ...children) {
  const element = document.createElement(tagName);
  for (const [propertyName, propertyValue] of Object.entries(properties)) {
    if (propertyValue == null || propertyValue === false) continue;
    if (propertyName === "class") element.className = propertyValue;
    else if (propertyName === "style") element.style.cssText = propertyValue;
    else if (propertyName.startsWith("on")) element.addEventListener(propertyName.slice(2), propertyValue);
    else if (typeof propertyValue !== "string" && propertyName in element) element[propertyName] = propertyValue;
    else element.setAttribute(propertyName, propertyValue === true ? "" : propertyValue);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

/** Gibt den eigenen Wert von [key] zurück, nie einen aus der Prototypkette */
function getOwnValue(object, key) {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/** Gibt den Dateinamen ohne Ordner zurück */
function getBaseName(path) {
  return path.split("/").pop();
}

/** Formatiert Millisekunden als Minuten und Sekunden wie „3:07“ */
function formatDuration(milliseconds) {
  const totalSeconds = Math.round(milliseconds / 1000);
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

function formatBytes(bytes) {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Gibt die Anzahl mit Einzahl oder Mehrzahl zurück, z. B. „2 Playbacks“ */
function formatCount(count, singular, pluralForm) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Wandelt einen Zeitstempel vom Server in ein Date um, gekürzt auf Millisekunden */
function parseServerTime(text) {
  return new Date(text.replace(/(\.\d{3})\d+/, "$1"));
}

/** Prüft, ob zwei Namen ohne Rücksicht auf Groß- und Kleinschreibung gleich sind */
function isSameName(left, right) {
  return (left ?? "").toLowerCase() === (right ?? "").toLowerCase();
}

/** Baut den Schlüssel, unter dem eine bestätigte Warnung gespeichert wird */
function buildWarningKey(message) {
  return `${message.code}|${message.path}|${message.text}`;
}

/** Sortiert die Zeilen nach Dateinamen ohne Endung, in der Liste selbst */
function sortByName(rows) {
  const getStem = (path) => getBaseName(path).replace(/\.[^.]+$/, "");
  return rows.sort((left, right) => getStem(left.path).localeCompare(getStem(right.path), "de"));
}

function getAudioContext() {
  if (!sharedAudioContext) {
    const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
    sharedAudioContext = new AudioContextClass();
  }
  return sharedAudioContext;
}

function cacheInspection(entry, kind, compute) {
  const key = `${kind}:${entry.original}:${entry.size}:${entry.file.lastModified}`;
  if (!inspectionCache.has(key)) inspectionCache.set(key, compute());
  return inspectionCache.get(key);
}

// Server
/** Fragt die Session ab; ist sie abgelaufen, zeigt request() die Anmeldung */
async function checkSession() {
  if (isDemo || !isSignedIn) return;
  await request("/api/session").catch(() => null);
}

async function request(path, options = {}) {
  const response = await fetch(path, { credentials: "same-origin", ...options });
  if (response.status === 401 && path !== "/api/login") {
    renderLogin("Anmeldung abgelaufen. Bitte neu anmelden.");
    throw new SessionExpired();
  }
  return response;
}

async function refreshReference() {
  if (!canRefreshReference() || isReferenceRefreshRunning) return;
  isReferenceRefreshRunning = true;
  const reference = await loadReference().catch(() => null);
  isReferenceRefreshRunning = false;
  if (!canRefreshReference()) return;
  if (!reference || JSON.stringify(reference) === JSON.stringify(state.reference)) {
    if (state.isReferenceStale !== isStaleReferenceShown && steps[state.step].id === "folder") render();
    return;
  }
  state.reference = reference;
  if (state.checkResult) {
    await runCheck();
  } else {
    render();
  }
}

/** Prüft, ob die Nachschlagedaten jetzt neu geladen werden dürfen, also nicht während Prüfung oder Upload */
function canRefreshReference() {
  const status = state.upload?.status;
  return !isDemo && isSignedIn && !state.isChecking && status !== "running" && status !== "done";
}

async function loadReference() {
  if (isDemo) return structuredClone(demoReference);
  try {
    const response = await request("/api/reference");
    if (!response.ok) throw new Error("reference");
    const reference = await response.json();
    state.isReferenceStale = false;
    return reference;
  } catch (error) {
    if (!(error instanceof SessionExpired)) state.isReferenceStale = true;
    throw error;
  }
}

async function loadExistingSong(songId) {
  if (isDemo) return structuredClone(demoExistingSongs.find((existingSong) => existingSong.song_id === songId));
  const response = await request(`/api/songs/${encodeURIComponent(songId)}`);
  if (!response.ok) throw new Error("song");
  return response.json();
}

function renderLogin(errorText = null) {
  isSignedIn = false;
  if (loginDialog?.open) {
    loginDialog.querySelector(".form-error").textContent = errorText ?? "";
    return;
  }
  if (!state.reference) render();
  const passwordInput = createElement("input", {
    id: "password",
    type: "password",
    autocomplete: "current-password",
    autofocus: true,
    required: true,
  });
  const errorBox = createElement("p", { class: "form-error", role: "alert" }, errorText ?? "");
  const submitButton = createElement("button", { class: "button primary", type: "submit" }, "Anmelden");
  const form = createElement(
    "form",
    {
      class: "card login",
      onsubmit: async (event) => {
        event.preventDefault();
        submitButton.disabled = true;
        errorBox.textContent = "";
        try {
          const response = await request("/api/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: passwordInput.value }),
          });
          if (response.ok) {
            dialog.close();
            dialog.remove();
            loginDialog = null;
            await start();
            return;
          }
          const errorCode = await readError(response);
          errorBox.textContent = getOwnValue(loginErrors, errorCode) ?? "Anmeldung fehlgeschlagen.";
        } catch {
          errorBox.textContent = "Keine Verbindung zum Server.";
        }
        submitButton.disabled = false;
        passwordInput.select();
      },
    },
    createElement("p", { class: "brand-name muted" }, "Zamaric Upload"),
    createElement("h1", { id: "login-title" }, "Anmelden"),
    createElement("label", { for: "password" }, "Passwort"),
    passwordInput,
    errorBox,
    submitButton,
  );
  const dialog = createElement(
    "dialog",
    { class: "login-dialog", "aria-labelledby": "login-title", oncancel: (event) => event.preventDefault() },
    form,
  );
  loginDialog = dialog;
  document.body.append(dialog);
  dialog.showModal();
  passwordInput.focus();
}

async function readError(response) {
  try {
    const body = await response.json();
    return typeof body.error === "string" ? body.error : null;
  } catch {
    return null;
  }
}

// Darstellung
async function start() {
  try {
    state.reference = await loadReference();
    isSignedIn = true;
    if (state.checkResult && state.upload == null) {
      await runCheck();
    } else {
      render();
    }
  } catch (error) {
    if (error instanceof SessionExpired) return;
    root.replaceChildren(
      buildHeader(),
      createElement(
        "main",
        { class: "shell narrow" },
        createElement(
          "section",
          { class: "card" },
          createElement("h1", {}, "Server nicht erreichbar"),
          createElement("p", { class: "muted" }, "Kategorien und Instrumente nicht geladen."),
          createElement("button", { class: "button primary", type: "button", onclick: start }, "Erneut versuchen"),
        ),
      ),
    );
  }
}

function render() {
  const stepRenderers = [renderFolderStep, renderCategoryStep, renderSheetMusicStep, renderPlaybacksStep, renderOverviewStep];
  if (!isStepAvailable(state.step)) state.step = isStepAvailable(1) ? 1 : 0;
  while (isStepHidden(state.step)) state.step++;
  const isBusy = state.isChecking && state.step >= 2;
  const content = isBusy
    ? [createElement("section", { class: "card busy" }, createElement("span", { class: "spinner", "aria-hidden": "true" }), createElement("p", { class: "hint", role: "status" }, "Prüfe Dateien …"))]
    : stepRenderers[state.step]();
  root.replaceChildren(buildHeader(true), createElement("main", { class: "shell" }, content));
  layOutTimelines();
  updatePlayer();
  saveDraft();
}

function saveDraft() {
  if (!state.songName || !state.checkResult || state.upload?.status === "done") return;
  const draft = {
    songName: state.songName,
    categoryId: state.categoryId,
    step: state.step,
    renames: state.renames,
    excluded: [...state.excludedPaths],
    confirmed: [...state.confirmedWarnings],
    settings: [...state.visibilityByPath].map(([path, visibility]) => [path, { mode: visibility.mode, ids: [...visibility.ids], source: visibility.source }]),
    release: state.release,
    publisher: state.publisher,
    update: state.update ? { mode: state.update.mode, songId: state.update.songId } : null,
    savedAt: Date.now(),
  };
  try {
    localStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {}
}

function buildHeader(shouldShowSteps = false) {
  const category = state.reference?.categories.find((entry) => entry.id === state.categoryId);
  return createElement(
    "header",
    { class: "topbar" },
    createElement(
      "div",
      { class: "topbar-inner" },
      createElement(
        "div",
        { class: "brand" },
        createElement("span", { class: "brand-name" }, "Zamaric Upload", isDemo ? createElement("span", { class: "tag" }, "Testmodus") : null),
        shouldShowSteps && state.songName && state.step > 0
          ? createElement("span", { class: "brand-context" }, state.songName, category && state.step > 1 ? ` · ${category.name}` : "")
          : null,
      ),
      shouldShowSteps ? buildStepper() : null,
      createElement("div", { class: "topbar-end" }, isDemo ? null : createElement("button", { class: "link", type: "button", onclick: logOut }, "Abmelden")),
    ),
  );
}

async function logOut() {
  try {
    await fetch("/api/logout", { method: "POST", credentials: "same-origin" });
  } finally {
    renderLogin();
  }
}

function buildStepper() {
  return createElement(
    "nav",
    { class: "stepper", "aria-label": "Schritte" },
    createElement(
      "ol",
      {},
      steps.map((step, index) => {
        if (isStepHidden(index)) return null;
        const stepNumber = steps.slice(0, index + 1).filter((_, earlierIndex) => !isStepHidden(earlierIndex)).length;
        let stepNote = null;
        if (state.checkResult && (step.id === "sheetMusic" || step.id === "playbacks" || step.id === "overview")) {
          const counts = countAreaMessages(step.id);
          const errorCount = counts.errorCount + (step.id === "sheetMusic" ? listPublisherErrors().length : 0);
          if (errorCount > 0) stepNote = createElement("span", { class: "step-note error" }, formatCount(errorCount, "Fehler", "Fehler"));
          else if (counts.openWarningCount > 0) stepNote = createElement("span", { class: "step-note warning" }, formatCount(counts.openWarningCount, "Warnung", "Warnungen"));
        }
        const stepState = index < state.step ? "done" : index === state.step ? "current" : "upcoming";
        return createElement(
          "li",
          { class: stepState },
          createElement(
            "button",
            {
              type: "button",
              class: "step",
              disabled: !isStepAvailable(index) || state.isChecking,
              "aria-current": index === state.step ? "step" : null,
              onclick: () => goToStep(index),
            },
            createElement("span", { class: "step-dot", "aria-hidden": "true" }, stepState === "done" ? "✓" : String(stepNumber)),
            createElement("span", { class: "step-title" }, step.title),
            stepNote,
          ),
        );
      }),
    ),
  );
}

function buildPageTitle(title, subtitle, shouldShowReload = true) {
  return createElement(
    "div",
    { class: "page-title" },
    createElement("div", {}, createElement("h1", {}, title), subtitle ? createElement("p", { class: "muted" }, subtitle) : null),
    shouldShowReload && state.checkResult ? buildReloadFolderButton() : null,
  );
}

/** Baut den Knopf, der den Song-Ordner neu einliest */
function buildReloadFolderButton() {
  return createElement("button", { class: "button small", type: "button", onclick: reloadFolder }, "Ordner neu einlesen");
}

function reloadFolder() {
  pickFiles({ shouldPickFolder: true }, (fileList) => {
    const selection = readFileInput(fileList);
    if (!selection) return;
    if (selection.error) {
      window.alert(selection.error);
      return;
    }
    if (
      selection.songName !== state.songName &&
      !window.confirm(`Ordner heißt „${selection.songName}“ statt „${state.songName}“. Trotzdem übernehmen?`)
    ) {
      return;
    }
    stopPlayer();
    state.files = selection.files;
    state.folders = selection.folders;
    runCheck();
  });
}

function buildPageNavigation({ canGoBack = true, nextButton = null }) {
  return createElement(
    "div",
    { class: "page-nav" },
    canGoBack && state.step > 0
      ? createElement("button", { class: "button", type: "button", onclick: () => goToStep(state.step - 1) }, "Zurück")
      : createElement("span"),
    buildStepNote() ?? createElement("span"),
    nextButton ?? createElement("span"),
  );
}

function buildStepNote() {
  if (state.step === 0) return state.songName ? null : createElement("p", { class: "page-nav-note" }, "Ordner wählen");
  if (state.step === 1) {
    if (state.categoryId == null) return createElement("p", { class: "page-nav-note" }, "Kategorie wählen");
    return findExistingSongInCategory() && !state.update ? createElement("p", { class: "page-nav-note" }, "Wählen, was aktualisiert wird") : null;
  }
  if (!state.checkResult) return null;
  if (state.step === 2) return buildStatusNote(["sheetMusic"], [describePublisherErrors()]);
  if (state.step === 3) return buildStatusNote(["playbacks"], [describeInvalidPlaybacks()]);
  return buildStatusNote(
    ["overview", "sheetMusic", "playbacks"],
    [describePublisherErrors(), describeInvalidPlaybacks(), isReleaseDateValid() ? null : "Freigabe-Tag wählen"],
    "Bereit zum Hochladen",
  );
}

function buildStatusNote(areas, extraNotes = [], readyText = "Alles erledigt") {
  let errorCount = 0;
  let warningCount = 0;
  for (const area of areas) {
    const counts = countAreaMessages(area);
    errorCount += counts.errorCount;
    warningCount += counts.openWarningCount;
  }
  const noteParts = [
    errorCount > 0 ? formatCount(errorCount, "Fehler", "Fehler") : null,
    warningCount > 0 ? `${formatCount(warningCount, "Warnung", "Warnungen")} offen` : null,
    ...extraNotes,
  ].filter(Boolean);
  if (noteParts.length === 0) return createElement("p", { class: "page-nav-note ok" }, readyText);
  return createElement("p", { class: `page-nav-note ${errorCount > 0 ? "error" : "warning"}` }, noteParts.join(" · "));
}

/** Gibt den Hinweis auf Playbacks ohne gültige Sichtbarkeit zurück oder null */
function describeInvalidPlaybacks() {
  const invalidCount = state.checkResult?.playbacks.filter((playback) => !hasValidVisibility(playback)).length ?? 0;
  return invalidCount > 0 ? `Instrument wählen bei ${formatCount(invalidCount, "Playback", "Playbacks")}` : null;
}

/** Gibt den Hinweis auf fehlerhafte Verlagsnoten zurück oder null */
function describePublisherErrors() {
  return listPublisherErrors().length > 0 ? "Verlagsnoten fehlerhaft" : null;
}

function buildNextButton(label = "Weiter") {
  return createElement(
    "button",
    {
      class: "button primary",
      type: "button",
      disabled: !isStepAvailable(state.step + 1) || state.isChecking,
      onclick: () => goToStep(state.step + 1),
    },
    label,
  );
}

// Schritte
function isStepAvailable(index) {
  if (index <= 0) return true;
  if (index === 1) return state.songName != null;
  return state.checkResult != null;
}

function goToStep(step) {
  const direction = step < state.step ? -1 : 1;
  while (isStepHidden(step)) step += direction;
  if (step !== 3 && player.path) stopPlayer();
  state.step = step;
  render();
  window.scrollTo({ top: 0 });
  refreshReference();
}

/** Prüft, ob der Schritt [index] bei der gewählten Aktualisierungsart ausgeblendet ist */
function isStepHidden(index) {
  return (getOwnValue(hiddenStepsByUpdateMode, state.update?.mode) ?? []).includes(index);
}

// Ordner
function selectFolder(selection, shouldAdvance = true) {
  if (!selection) return;
  if (selection.error) {
    state.folderError = selection.error;
    render();
    return;
  }
  state.folderError = null;
  state.songName = selection.songName;
  state.files = selection.files;
  state.folders = selection.folders;
  resetCheckState();
  inspectionCache.clear();
  stopPlayer();
  decodedAudio.clear();
  if (shouldAdvance) goToStep(1);
}

function resetCheckState() {
  state.renames = {};
  state.checkResult = null;
  state.confirmedWarnings = new Set();
  state.cardIndexByArea = new Map();
  state.release = { mode: "earliest", date: "", month: "" };
  state.publisher = { name: "", url: "" };
  state.update = null;
  state.updateError = null;
  state.sha256ByPath = new Map();
  state.excludedPaths = new Set();
  state.openPickerPaths = new Set();
  state.listFilterByStep = new Map();
  state.visibilityByPath = new Map();
  state.upload = null;
}

function pickFiles({ shouldPickFolder, accept }, onPicked) {
  const input = createElement("input", {
    type: "file",
    class: "visually-hidden",
    webkitdirectory: shouldPickFolder,
    multiple: shouldPickFolder,
    accept,
    onchange: (event) => {
      onPicked(event.target.files);
      input.remove();
    },
  });
  document.body.append(input);
  input.click();
}

function readFileInput(fileList) {
  const files = [...fileList];
  if (files.length === 0) return null;
  const rootFolders = new Set(files.map((file) => file.webkitRelativePath.split("/")[0]));
  if (rootFolders.size !== 1) return { error: "Genau einen Song-Ordner wählen." };
  return {
    songName: [...rootFolders][0].normalize("NFC"),
    folders: null,
    files: files.map((file) => ({
      path: file.webkitRelativePath.split("/").slice(1).join("/").normalize("NFC"),
      size: file.size,
      file,
    })),
  };
}

/** Gibt die Dateien zurück, die nicht ausgelassen sind und zur gewählten Aktualisierungsart gehören */
function listActiveFiles() {
  return state.files.filter((entry) => !isExcluded(entry.path) && isInUpdateMode(entry.path));
}

function isExcluded(path) {
  for (const excludedPath of state.excludedPaths) {
    if (path === excludedPath || path.startsWith(`${excludedPath}/`)) return true;
  }
  return false;
}

/** Prüft, ob [path] im Ordner der gewählten Aktualisierungsart liegt; ohne Aktualisierung immer wahr */
function isInUpdateMode(path) {
  const folder = getOwnValue(updateModeFolders, state.update?.mode);
  return !folder || path === folder || path.startsWith(`${folder}/`);
}

// Prüfung
async function runCheck() {
  if (!state.songName || state.categoryId == null) return;
  state.isChecking = true;
  state.checkError = null;
  state.upload = null;
  render();
  let isReferenceLoaded = false;
  try {
    state.reference = await loadReference();
    isReferenceLoaded = true;
    state.checkResult = await checkSong({
      songName: state.songName,
      categoryId: state.categoryId,
      files: listActiveFiles(),
      folders: findEmptyFolders(),
      renames: state.renames,
      reference: state.reference,
      inspector,
      isUpdating: state.update != null,
    });
    state.sha256ByPath = state.update ? await computeSha256ByPath(state.checkResult) : new Map();
    for (const playback of state.checkResult.playbacks) {
      if (state.visibilityByPath.get(playback.path)?.source === "user") continue;
      const existingPlayback = findExistingPlayback(playback.type);
      const suggestedIds = playback.suggested_instrument_ids ?? [];
      state.visibilityByPath.set(
        playback.path,
        existingPlayback
          ? { mode: existingPlayback.instrument_mode, ids: new Set(existingPlayback.instrument_ids), source: "existing" }
          : suggestedIds.length > 0
            ? { mode: "only", ids: new Set(suggestedIds), source: "type" }
            : { mode: "all", ids: new Set(), source: "default" },
      );
    }
  } catch (error) {
    if (error instanceof SessionExpired) return;
    state.checkResult = null;
    state.checkError = isReferenceLoaded ? "Prüfung unerwartet abgebrochen." : "Kategorien und Instrumente nicht geladen.";
  } finally {
    state.isChecking = false;
  }
  render();
}

function findEmptyFolders() {
  if (!state.folders) return state.folders;
  return new Set(
    [...state.folders].filter(
      (folder) =>
        isInUpdateMode(folder) &&
        !state.files.some((entry) => entry.path.startsWith(`${folder}/`) && !isIgnoredName(getBaseName(entry.path))),
    ),
  );
}

async function computeSha256ByPath(checkResult) {
  const paths = [
    ...checkResult.sheet_music.map((entry) => entry.path),
    ...checkResult.playbacks.map((entry) => entry.path),
    ...checkResult.count_ins.map((entry) => entry.path),
  ];
  const entries = paths.map((path) => state.files.find((candidate) => candidate.path === path)).filter(Boolean);
  const sha256Values = await Promise.all(entries.map(computeSha256));
  return new Map(entries.map((entry, index) => [entry.path, sha256Values[index]]));
}

function computeSha256(entry) {
  return cacheInspection({ ...entry, original: entry.path }, "sha256", async () => {
    const hasher = sha256.create();
    for (let offset = 0; offset < entry.file.size; offset += sha256ChunkBytes) {
      hasher.update(await entry.file.slice(offset, offset + sha256ChunkBytes).arrayBuffer());
    }
    return hasher.hex();
  });
}

/** Prüft, ob für [playback] eine gültige Sichtbarkeit gewählt ist */
function hasValidVisibility(playback) {
  const visibility = state.visibilityByPath.get(playback.path);
  return visibility && (visibility.mode === "all" || visibility.ids.size > 0);
}

function acceptSuggestions(messages) {
  for (const message of messages) {
    if (message.suggestion) state.renames[message.path] = message.suggestion;
  }
  runCheck();
}

/** Gibt den Pfad nach einer übernommenen Umbenennung zurück, sonst [originalPath] */
function resolveRenamedPath(originalPath) {
  return Object.hasOwn(state.renames, originalPath) ? state.renames[originalPath] : originalPath;
}

/** Lässt [paths] beim Hochladen aus und prüft neu */
function excludePaths(paths) {
  for (const path of paths) state.excludedPaths.add(path);
  runCheck();
}

// Meldungen
function countAreaMessages(area) {
  const messages = listAreaMessages(area);
  return {
    errorCount: messages.filter((message) => message.severity === "error").length,
    openWarningCount: messages.filter(
      (message) => message.severity === "warning" && !state.confirmedWarnings.has(buildWarningKey(message)),
    ).length,
  };
}

/** Gibt die Meldungen zurück, deren Pfad in den Bereich [area] fällt (Noten, Playbacks, sonst Überblick) */
function listAreaMessages(area) {
  return (state.checkResult?.messages ?? []).filter((message) => findMessageArea(message) === area);
}

function findMessageArea(message) {
  if (!message.path) return "overview";
  if (message.path === "Noten" || message.path.startsWith("Noten/")) return "sheetMusic";
  if (message.path === "Playbacks" || message.path.startsWith("Playbacks/")) return "playbacks";
  return "overview";
}

function orderMessages(messages) {
  const errors = messages.filter((message) => message.severity === "error");
  const warnings = messages
    .filter((message) => message.severity === "warning")
    .map((message, index) => ({ message, index }))
    .sort((left, right) => getWarningRank(left.message) - getWarningRank(right.message) || left.index - right.index)
    .map((entry) => entry.message);
  return [...errors, ...warnings];
}

/** Gibt den Rang einer Warnung in warningOrder zurück, unbekannte Codes zuletzt */
function getWarningRank(message) {
  const index = warningOrder.indexOf(message.code);
  return index < 0 ? warningOrder.length : index;
}

function listExclusions(message) {
  if (!message.path || message.severity !== "error") return [];
  if (message.related) {
    return [
      { label: "Diese behalten", paths: [message.related] },
      { label: "Andere behalten", paths: [message.path] },
    ];
  }
  if (
    message.code === "unexpected_entry" ||
    message.code === "unexpected_folder" ||
    fileCodes.has(message.code) ||
    timestampFileCodes.has(message.code) ||
    message.code === "unused_count_in"
  ) {
    return [{ label: "Auslassen", paths: [message.path] }];
  }
  return [];
}

// Kartenstapel
/** Baut die Karte „Allgemein“ mit dem Kartenstapel der Meldungen, ohne Meldungen null */
function buildMessagesBlock(area, messages) {
  if (messages.length === 0) return null;
  return createElement("section", { class: "card" }, createElement("h2", {}, "Allgemein"), buildCardStack(area, buildCards(messages)));
}

function buildCards(messages) {
  const orderedMessages = orderMessages(messages);
  const countByGroupKey = countGroupKeys(orderedMessages);
  const cards = [];
  const groups = new Map();
  for (const message of orderedMessages) {
    const key = buildGroupKey(message);
    const isGroupable = message.severity === "error" || groupableWarnings.has(message.code);
    if (isGroupable && countByGroupKey.get(key) >= minimumGroupSize) {
      if (!groups.has(key)) {
        const group = { severity: message.severity, code: message.code, messages: [] };
        groups.set(key, group);
        cards.push(group);
      }
      groups.get(key).messages.push(message);
    } else {
      cards.push({ severity: message.severity, code: message.code, messages: [message] });
    }
  }
  return cards;
}

function countGroupKeys(orderedMessages) {
  const countByGroupKey = new Map();
  for (const message of orderedMessages) {
    const key = buildGroupKey(message);
    countByGroupKey.set(key, (countByGroupKey.get(key) ?? 0) + 1);
  }
  return countByGroupKey;
}

/** Baut den Schlüssel aus Schwere und Code, nach dem gleiche Meldungen gruppiert werden */
function buildGroupKey(message) {
  return `${message.severity}|${message.code}`;
}

function buildCardStack(area, cards) {
  const index = Math.min(state.cardIndexByArea.get(area) ?? 0, cards.length - 1);
  state.cardIndexByArea.set(area, index);
  const motion = state.cardMotion;
  state.cardMotion = null;
  const openCount = cards.filter((card) => !isCardDone(card)).length;
  if (openCount === 0) {
    return createElement(
      "div",
      { class: "stack-done" },
      createElement("p", { class: "all-good" }, "Alles erledigt"),
      createElement("button", { class: "link", type: "button", onclick: () => moveCard(area, cards, 0, "back") }, "Bestätigte ansehen"),
    );
  }
  const behindCount = Math.min(2, cards.length - index - 1);
  return createElement(
    "div",
    {
      class: "stack",
      onkeydown: (event) => {
        if (event.target.closest("input, details")) return;
        if (event.key === "ArrowRight" && index < cards.length - 1) moveCard(area, cards, index + 1, "forward");
        if (event.key === "ArrowLeft" && index > 0) moveCard(area, cards, index - 1, "back");
      },
    },
    createElement("div", { class: `stack-pile behind-${behindCount}` }, buildStackCard(area, cards, index, motion, openCount)),
  );
}

function moveCard(area, cards, targetIndex, motion) {
  state.cardIndexByArea.set(area, Math.max(0, Math.min(cards.length - 1, targetIndex)));
  state.cardMotion = motion;
  render();
  root.querySelector(".stack-card [data-primary]")?.focus();
}

/** Prüft, ob [card] eine Warnung ist, deren Meldungen alle bestätigt sind */
function isCardDone(card) {
  return card.severity === "warning" && card.messages.every((message) => state.confirmedWarnings.has(buildWarningKey(message)));
}

function buildStackCard(area, cards, index, motion, openCount) {
  const card = cards[index];
  const isDone = isCardDone(card);
  const isGroup = card.messages.length > 1;
  const firstMessage = card.messages[0];
  const messagesWithSuggestion = card.messages.filter((message) => message.suggestion);
  const severityLabel = card.severity === "error" ? "Fehler" : "Warnung";

  let primaryButton = null;
  if (messagesWithSuggestion.length > 0) {
    primaryButton = createElement(
      "button",
      {
        class: "button primary",
        type: "button",
        "data-primary": true,
        title: isGroup ? null : getBaseName(firstMessage.suggestion),
        onclick: () => acceptSuggestions(messagesWithSuggestion),
      },
      isGroup ? `Alle ${messagesWithSuggestion.length} übernehmen` : firstMessage.suggestion_label ? `→ ${firstMessage.suggestion_label}` : "Übernehmen",
    );
  }
  let exclusionButtons = null;
  if (isGroup) {
    const exclusions = card.messages.map(listExclusions);
    if (exclusions.every((exclusionOptions) => exclusionOptions.length === 1)) {
      const paths = [...new Set(exclusions.flatMap((exclusionOptions) => exclusionOptions[0].paths))];
      exclusionButtons = createElement("button", { class: "button", type: "button", onclick: () => excludePaths(paths) }, `Alle ${paths.length} auslassen`);
    }
  } else {
    exclusionButtons = [buildExclusionButtons(firstMessage, false), buildReplaceButton(firstMessage, false)];
  }
  let confirmButton = null;
  if (card.severity === "warning") {
    confirmButton = isDone
      ? createElement("button", { class: "button", type: "button", onclick: () => unconfirmCard(card) }, "Rückgängig")
      : createElement(
          "button",
          { class: primaryButton ? "button" : "button primary", type: "button", "data-primary": primaryButton ? null : true, onclick: () => confirmCard(area, cards, index) },
          isGroup ? `Alle ${card.messages.length} so lassen` : "So lassen",
        );
  }

  return createElement(
    "article",
    { class: `stack-card ${card.severity}${isDone ? " done" : ""}${motion ? ` enter-${motion}` : ""}`, tabindex: "-1" },
    createElement(
      "header",
      { class: "stack-card-head" },
      createElement("span", { class: `stack-severity ${card.severity}` }, isDone ? `${severityLabel} · bestätigt` : severityLabel),
      createElement("span", { class: "muted" }, `${index + 1}/${cards.length} · ${openCount} offen`),
    ),
    isGroup
      ? [
          createElement("h3", { class: "stack-title" }, getOwnValue(groupTitles, card.code) ?? firstMessage.text, createElement("span", { class: "count" }, String(card.messages.length))),
          createElement(
            "details",
            { class: "stack-group" },
            createElement("summary", {}, "Dateien anzeigen"),
            createElement("ul", { class: "messages" }, card.messages.map((message) => buildMessageRow(message, { shouldShowPath: true }))),
          ),
        ]
      : [
          createElement("h3", { class: "stack-title" }, firstMessage.text),
          firstMessage.path
            ? createElement("p", { class: "path muted" }, getBaseName(firstMessage.path), firstMessage.line ? ` · Z. ${firstMessage.line}` : "")
            : null,
        ],
    createElement(
      "footer",
      { class: "stack-card-actions" },
      createElement(
        "button",
        { class: "arrow-button", type: "button", "aria-label": "Vorherige", disabled: index === 0, onclick: () => moveCard(area, cards, index - 1, "back") },
        "‹",
      ),
      createElement("span", { class: "stack-card-main" }, primaryButton, confirmButton, exclusionButtons),
      createElement(
        "button",
        {
          class: "arrow-button",
          type: "button",
          "aria-label": "Nächste",
          disabled: index === cards.length - 1,
          "data-primary": !primaryButton && !confirmButton ? true : null,
          onclick: () => moveCard(area, cards, index + 1, "forward"),
        },
        "›",
      ),
    ),
  );
}

/** Bestätigt alle Warnungen der Karte [index] und springt zur nächsten offenen */
function confirmCard(area, cards, index) {
  for (const message of cards[index].messages) state.confirmedWarnings.add(buildWarningKey(message));
  moveCard(area, cards, findNextOpenIndex(cards, index), "forward");
}

function findNextOpenIndex(cards, startIndex) {
  for (let offset = 1; offset <= cards.length; offset++) {
    const index = (startIndex + offset) % cards.length;
    if (!isCardDone(cards[index])) return index;
  }
  return startIndex;
}

/** Nimmt die Bestätigung aller Warnungen von [card] zurück */
function unconfirmCard(card) {
  for (const message of card.messages) state.confirmedWarnings.delete(buildWarningKey(message));
  render();
}

// Meldungszeilen
function buildMessageRow(message, { rowPath = null, shouldShowPath = false } = {}) {
  const isConfirmed = message.severity === "warning" && state.confirmedWarnings.has(buildWarningKey(message));
  const isFromTimestampFile = rowPath && message.path !== rowPath;
  const locationText = [isFromTimestampFile ? "TXT" : null, message.line ? `Z. ${message.line}` : null].filter(Boolean).join(" · ");
  return createElement(
    "li",
    { class: `message ${message.severity}${isConfirmed ? " done" : ""}` },
    createElement("span", { class: "message-icon", "aria-hidden": "true" }, isConfirmed ? "✓" : message.severity === "warning" ? "!" : "×"),
    createElement(
      "div",
      { class: "message-body" },
      createElement("p", { class: "message-text" }, locationText ? createElement("span", { class: "message-where" }, locationText) : null, message.text),
      shouldShowPath && message.path ? createElement("p", { class: "path muted" }, getBaseName(message.path)) : null,
    ),
    createElement(
      "div",
      { class: "message-actions" },
      buildSuggestionButton(message),
      buildExclusionButtons(message, true),
      buildReplaceButton(message, true),
      buildConfirmButton(message),
    ),
  );
}

function buildSuggestionButton(message) {
  if (!message.suggestion) return null;
  return createElement(
    "button",
    { class: "button small suggestion", type: "button", title: getBaseName(message.suggestion), onclick: () => acceptSuggestions([message]) },
    message.suggestion_label ? `→ ${message.suggestion_label}` : "Übernehmen",
  );
}

function buildConfirmButton(message) {
  if (message.severity !== "warning") return null;
  const key = buildWarningKey(message);
  const isConfirmed = state.confirmedWarnings.has(key);
  return createElement(
    "button",
    {
      class: isConfirmed ? "button small quiet" : "button small",
      type: "button",
      onclick: () => {
        if (isConfirmed) state.confirmedWarnings.delete(key);
        else state.confirmedWarnings.add(key);
        render();
      },
    },
    isConfirmed ? "Rückgängig" : "So lassen",
  );
}

/** Baut je Möglichkeit, Pfade aus [message] auszulassen, einen Knopf; klein bei [isSmall] */
function buildExclusionButtons(message, isSmall) {
  return listExclusions(message).map((exclusion) =>
    createElement("button", { class: `button${isSmall ? " small" : ""}`, type: "button", onclick: () => excludePaths(exclusion.paths) }, exclusion.label),
  );
}

/** Baut den Knopf zum Ersetzen einer fehlerhaften Datei, sonst null; klein bei [isSmall] */
function buildReplaceButton(message, isSmall) {
  if (message.severity !== "error" || !message.path || !replaceableCodes.has(message.code)) return null;
  return createElement("button", { class: `button${isSmall ? " small" : ""}`, type: "button", onclick: () => replaceFile(message.path) }, "Datei ersetzen");
}

function replaceFile(path) {
  const extension = path.slice(path.lastIndexOf("."));
  pickFiles({ shouldPickFolder: false, accept: extension }, (fileList) => {
    const file = fileList[0];
    if (!file) return;
    stopPlayer();
    state.files = state.files.map((entry) => (entry.path === path ? { path, size: file.size, file } : entry));
    runCheck();
  });
}

// Dateilisten
function buildFilterBar(rows) {
  const counts = {
    all: rows.length,
    error: rows.filter((row) => row.status === "error").length,
    warning: rows.filter((row) => row.status === "warning").length,
  };
  const currentFilter = state.listFilterByStep.get(state.step) ?? "all";
  if (counts.error === 0 && counts.warning === 0 && currentFilter === "all") return null;
  return createElement(
    "div",
    { class: "filter", role: "group", "aria-label": "Dateien filtern" },
    [
      ["all", "Alle"],
      ["error", "Fehler"],
      ["warning", "Warnungen"],
    ].map(([filterValue, label]) =>
      createElement(
        "button",
        {
          type: "button",
          class: `filter-option ${filterValue}`,
          "aria-pressed": String(currentFilter === filterValue),
          disabled: counts[filterValue] === 0 && currentFilter !== filterValue,
          onclick: () => {
            state.listFilterByStep.set(state.step, filterValue);
            render();
          },
        },
        label,
        createElement("span", { class: "filter-count" }, String(counts[filterValue])),
      ),
    ),
  );
}

/** Gibt die Zeilen zurück, die zum gewählten Filter des Schritts passen */
function filterRows(rows) {
  const currentFilter = state.listFilterByStep.get(state.step) ?? "all";
  return currentFilter === "all" ? rows : rows.filter((row) => row.status === currentFilter);
}

function buildFilterEmptyNote(rows) {
  if (rows.length > 0 || (state.listFilterByStep.get(state.step) ?? "all") === "all") return null;
  return createElement(
    "p",
    { class: "filter-empty muted" },
    "Keine Dateien in diesem Filter. ",
    createElement(
      "button",
      {
        class: "link",
        type: "button",
        onclick: () => {
          state.listFilterByStep.set(state.step, "all");
          render();
        },
      },
      "Alle zeigen",
    ),
  );
}

function buildBulkBar(rowPaths) {
  const messages = rowPaths.flatMap(listRowMessages);
  const messagesWithSuggestion = messages.filter((message) => message.suggestion);
  const minorWarnings = messages.filter(
    (message) => message.severity === "warning" && groupableWarnings.has(message.code) && !state.confirmedWarnings.has(buildWarningKey(message)),
  );
  if (messagesWithSuggestion.length < 2 && minorWarnings.length < 2) return null;
  return createElement(
    "div",
    { class: "actions" },
    messagesWithSuggestion.length > 1
      ? createElement("button", { class: "button small", type: "button", onclick: () => acceptSuggestions(messagesWithSuggestion) }, `Alle ${messagesWithSuggestion.length} Vorschläge übernehmen`)
      : null,
    minorWarnings.length > 1
      ? createElement(
          "button",
          {
            class: "button small",
            type: "button",
            onclick: () => {
              for (const message of minorWarnings) state.confirmedWarnings.add(buildWarningKey(message));
              render();
            },
          },
          `Alle ${minorWarnings.length} kleinen Warnungen so lassen`,
        )
      : null,
  );
}

function buildRowGroup(rowPath, status, cells, columnCount) {
  const messageList = buildInlineMessages(rowPath);
  return createElement(
    "tbody",
    { class: `row-group ${status}` },
    cells,
    messageList ? createElement("tr", { class: "row-messages" }, createElement("td", { colspan: String(columnCount) }, messageList)) : null,
  );
}

function buildInlineMessages(rowPath) {
  const messages = orderMessages(listRowMessages(rowPath));
  if (messages.length === 0) return null;
  return createElement("ul", { class: "messages inline-messages" }, messages.map((message) => buildMessageRow(message, { rowPath })));
}

/** Gibt die Meldungen zur Datei [rowPath] und zu ihrer Timestamp-Datei zurück */
function listRowMessages(rowPath) {
  const timestampPath = findPairedTimestampPath(rowPath);
  return (state.checkResult?.messages ?? []).filter((message) => message.path === rowPath || (timestampPath && message.path === timestampPath));
}

/** Gibt den Pfad der Timestamp-Datei zur MP3 [audioPath] zurück oder null */
function findPairedTimestampPath(audioPath) {
  return state.checkResult?.timestamp_pairs.find((pair) => pair.audio_path === audioPath)?.timestamps_path ?? null;
}

/** Gibt die Meldungen von [area] zurück, die nicht schon unter einer Dateizeile stehen */
function listStackMessages(area) {
  return listAreaMessages(area).filter((message) => !findInlineRowPath(message));
}

function findInlineRowPath(message) {
  if (!message.path) return null;
  const timestampPair = state.checkResult?.timestamp_pairs.find((candidate) => candidate.timestamps_path === message.path);
  if (timestampPair) return timestampPair.audio_path;
  return listRowPaths().includes(message.path) ? message.path : null;
}

function listRowPaths() {
  const visibleFiles = listActiveFiles().filter((entry) => !isIgnoredName(getBaseName(entry.path)));
  return visibleFiles
    .filter((entry) => {
      const segments = entry.path.split("/");
      return segments[0] === "Noten" || (segments[0] === "Playbacks" && segments.length === 2) || (segments[1] === "Einzaehler" && segments.length === 3);
    })
    .map((entry) => entry.path);
}

function getFileStatus(path) {
  const messages = [
    ...listRowMessages(path),
    ...(state.checkResult?.messages ?? []).filter((message) => message.path && path.startsWith(`${message.path}/`)),
  ];
  if (messages.some((message) => message.severity === "error")) return "error";
  if (messages.some((message) => message.severity === "warning" && !state.confirmedWarnings.has(buildWarningKey(message)))) return "warning";
  return "ok";
}

function buildStatusIcon(status) {
  const labels = { error: "Fehler", warning: "Warnung", ok: "In Ordnung" };
  const symbols = { error: "×", warning: "!", ok: "✓" };
  return createElement("span", { class: `status-icon ${status}`, title: labels[status], "aria-label": labels[status] }, symbols[status]);
}

function buildFileName(originalPath) {
  const correctedPath = resolveRenamedPath(originalPath);
  if (correctedPath === originalPath) return createElement("span", { class: "path" }, buildNameLabel(getBaseName(originalPath)));
  return createElement(
    "span",
    { class: "file-name" },
    createElement("span", { class: "path" }, buildNameLabel(getBaseName(correctedPath))),
    createElement(
      "span",
      { class: "renamed" },
      "statt ",
      getBaseName(originalPath),
      " · ",
      createElement("button", { class: "link", type: "button", onclick: () => undoRename(originalPath) }, "rückgängig"),
    ),
  );
}

function buildNameLabel(name) {
  const prefix = `${state.songName} - `;
  if (!state.songName || !name.startsWith(prefix) || name.length === prefix.length) return name;
  return [createElement("span", { class: "name-prefix" }, prefix), name.slice(prefix.length)];
}

/** Nimmt die Umbenennung von [originalPath] zurück und prüft neu */
function undoRename(originalPath) {
  delete state.renames[originalPath];
  runCheck();
}

// Änderungen
function buildChangeTag(change) {
  if (!state.update || !change) return null;
  return createElement(
    "span",
    { class: `tag change ${change.status}`, title: change.reasons.length > 0 ? `Geändert: ${change.reasons.join(", ")}` : null },
    changeLabels[change.status],
    change.status === "changed" && change.reasons.length > 0 ? `: ${change.reasons.join(", ")}` : "",
  );
}

function summarizeChanges(uploadEntries, describeChange, fileCount) {
  const totals = countChanges(uploadEntries, describeChange);
  const summaryParts = [
    totals.new > 0 ? `${totals.new} neu` : null,
    totals.changed > 0 ? `${totals.changed} geändert` : null,
    totals.unchanged > 0 ? `${totals.unchanged} unverändert` : null,
  ].filter(Boolean);
  const skippedCount = fileCount - uploadEntries.length;
  if (skippedCount > 0) summaryParts.push(`${skippedCount} fehlerhaft`);
  return summaryParts.length > 0 ? summaryParts.join(" · ") : "Keine Dateien";
}

function countChanges(uploadEntries, describeChange) {
  const totals = { new: 0, changed: 0, unchanged: 0 };
  for (const uploadEntry of uploadEntries) totals[describeChange(uploadEntry).status]++;
  return totals;
}

function hasUpdateChanges() {
  const checkResult = state.checkResult;
  const hasChanged = (uploadEntries, describeChange) => uploadEntries.some((uploadEntry) => describeChange(uploadEntry).status !== "unchanged");
  return (
    hasPublisherChanged() ||
    hasChanged(checkResult.sheet_music, describeSheetMusicChange) ||
    hasChanged(checkResult.playbacks, describePlaybackChange) ||
    hasChanged(checkResult.count_ins, describeCountInChange)
  );
}

function hasPublisherChanged() {
  const existingSong = state.update?.existingSong;
  if (!existingSong) return false;
  return (checkPublisherName().name ?? null) !== (existingSong.publisher_name ?? null) || (checkPublisherUrl().url ?? null) !== (existingSong.publisher_url ?? null);
}

function describePlaybackChange(playback) {
  const existingPlayback = findExistingPlayback(playback.type);
  if (!existingPlayback) return { status: "new", reasons: [], hasFileChanged: true };
  const reasons = [];
  const hasFileChanged = state.sha256ByPath.get(playback.path) !== existingPlayback.sha256;
  if (hasFileChanged) reasons.push("MP3");
  if (!hasSameRehearsalMarks(playback.letters, existingPlayback.letters)) reasons.push("Buchstaben");
  const visibility = state.visibilityByPath.get(playback.path);
  if (visibility && !hasSameVisibility(visibility, existingPlayback)) reasons.push("Sichtbar für");
  if (playback.type !== existingPlayback.type) reasons.push("Schreibweise");
  return { status: reasons.length > 0 ? "changed" : "unchanged", reasons, hasFileChanged };
}

/** Gibt das bestehende Playback mit der Variante [variant] zurück oder null */
function findExistingPlayback(variant) {
  return state.update?.existingSong.playbacks.find((playback) => isSameName(playback.type, variant)) ?? null;
}

function hasSameRehearsalMarks(left, right) {
  return (
    left.length === right.length &&
    left.every(
      (rehearsalMark, index) =>
        rehearsalMark.name === right[index].name &&
        rehearsalMark.position_ms === right[index].position_ms &&
        isSameName(rehearsalMark.count_in, right[index].count_in),
    )
  );
}

function hasSameVisibility(visibility, existingPlayback) {
  if (visibility.mode !== existingPlayback.instrument_mode) return false;
  const selectedIds = [...visibility.ids].sort((left, right) => left - right);
  const existingIds = [...existingPlayback.instrument_ids].sort((left, right) => left - right);
  return selectedIds.length === existingIds.length && selectedIds.every((id, index) => id === existingIds[index]);
}

function describeSheetMusicChange(sheetMusic) {
  const existingSheetMusic = findExistingSheetMusic(sheetMusic);
  if (!existingSheetMusic) return { status: "new", reasons: [] };
  return state.sha256ByPath.get(sheetMusic.path) !== existingSheetMusic.sha256 ? { status: "changed", reasons: ["PDF"] } : { status: "unchanged", reasons: [] };
}

/** Gibt die bestehenden Noten mit gleicher Stimme und gleichem Level zurück oder null */
function findExistingSheetMusic(sheetMusic) {
  return state.update?.existingSong.sheet_music.find((existingSheetMusic) => existingSheetMusic.part_id === sheetMusic.part_id && existingSheetMusic.level_id === sheetMusic.level_id) ?? null;
}

function describeCountInChange(countIn) {
  const existingCountIn = findExistingCountIn(countIn.name);
  if (!existingCountIn) return { status: "new", reasons: [] };
  const reasons = [];
  if (state.sha256ByPath.get(countIn.path) !== existingCountIn.sha256) reasons.push("MP3");
  if (countIn.name !== existingCountIn.name) reasons.push("Schreibweise");
  return { status: reasons.length > 0 ? "changed" : "unchanged", reasons };
}

/** Gibt den bestehenden Einzähler mit dem Namen [name] zurück oder null */
function findExistingCountIn(name) {
  return state.update?.existingSong.count_ins.find((countIn) => isSameName(countIn.name, name)) ?? null;
}

function listKeptExisting(kind) {
  const existingSong = state.update?.existingSong;
  const checkResult = state.checkResult;
  if (!existingSong || !checkResult) return [];
  if (kind === "sheetMusic") {
    if (state.update.mode === "playbacks") return [];
    return existingSong.sheet_music.filter((existingSheetMusic) => !checkResult.sheet_music.some((checkedSheetMusic) => checkedSheetMusic.part_id === existingSheetMusic.part_id && checkedSheetMusic.level_id === existingSheetMusic.level_id));
  }
  if (state.update.mode === "sheetMusic") return [];
  if (kind === "playbacks") return existingSong.playbacks.filter((existingPlayback) => !checkResult.playbacks.some((checkedPlayback) => isSameName(checkedPlayback.type, existingPlayback.type)));
  return existingSong.count_ins.filter((existingCountIn) => !checkResult.count_ins.some((checkedCountIn) => isSameName(checkedCountIn.name, existingCountIn.name)));
}

function buildKeptCard(title, names) {
  if (names.length === 0) return null;
  return createElement(
    "section",
    { class: "card kept" },
    createElement("h2", {}, title, createElement("span", { class: "count" }, String(names.length))),
    createElement("p", { class: "muted small" }, names.join(", ")),
  );
}

// Freigabe
/** Prüft, ob die gewählte Freigabe frühestmöglich ist oder nicht vor dem frühesten Tag liegt */
function isReleaseDateValid() {
  return state.release.mode === "earliest" || (state.release.date !== "" && state.release.date >= findEarliestReleaseDay(isReleaseDelayActive()));
}

/** Gibt zurück, ob neue Songs und Änderungen gerade mindestens 24 Stunden warten, laut Server */
function isReleaseDelayActive() {
  return state.reference.is_release_delay_active;
}

/** Prüft, ob der bestehende Song beim Aktualisieren laut Warteliste noch auf seine Freigabe wartet */
function isSongPendingRelease() {
  return state.update != null && isNewSongPending(state.reference.pending_releases, state.update.songId);
}

// Verlag
/** Gibt die Fehlertexte zu Verlagsname und Link zurück */
function listPublisherErrors() {
  return [checkPublisherName().error, checkPublisherUrl().error].filter(Boolean);
}

function checkPublisherName() {
  const text = state.publisher.name.normalize("NFC").replace(/\s+/g, " ").trim();
  if (text === "") return { name: null };
  if (hasInvisibleCharacter(text)) return { error: "Unsichtbares Zeichen im Verlagsnamen" };
  if (text.length > maximumPublisherNameLength) return { error: `Verlagsname länger als ${maximumPublisherNameLength} Zeichen` };
  return { name: text };
}

function checkPublisherUrl() {
  const text = state.publisher.url.trim();
  if (text === "") return { url: null };
  let url;
  try {
    url = new URL(urlSchemePattern.test(text) ? text : `https://${text}`);
  } catch {
    return { error: "Kein gültiger Link" };
  }
  if (url.protocol !== "https:") return { error: "Nur Links mit https:// erlaubt" };
  if (url.username || url.password) return { error: "Link mit „…@“ vor der Domain nicht erlaubt" };
  if (url.port) return { error: "Link mit Port nicht erlaubt" };
  if (url.href.length > maximumPublisherUrlLength) return { error: `Link länger als ${maximumPublisherUrlLength} Zeichen` };
  if (!publisherUrlPattern.test(url.href)) return { error: "Link braucht eine Domain wie verlag.de" };
  return { url: url.href, host: url.hostname };
}

/** Baut einen Knopf, der [url] in einem neuen Tab öffnet */
function buildPublisherLink(url, label) {
  return createElement("a", { class: "button small", href: url, target: "_blank", rel: "noopener noreferrer" }, label);
}

// Schritt Ordner
function renderFolderStep() {
  const input = createElement("input", {
    type: "file",
    class: "visually-hidden",
    id: "folder",
    webkitdirectory: true,
    multiple: true,
    onchange: (event) => selectFolder(readFileInput(event.target.files)),
  });
  const dropZone = createElement(
    "label",
    {
      class: "dropzone",
      for: "folder",
      ondragover: (event) => {
        event.preventDefault();
        dropZone.classList.add("active");
      },
      ondragleave: () => dropZone.classList.remove("active"),
      ondrop: (event) => {
        event.preventDefault();
        dropZone.classList.remove("active");
        const entries = [...event.dataTransfer.items]
          .map((transferItem) => transferItem.webkitGetAsEntry?.())
          .filter(Boolean);
        if (entries.length !== 1 || !entries[0].isDirectory) {
          selectFolder({ error: "Genau einen Song-Ordner hierher ziehen." });
          return;
        }
        readFolderEntry(entries[0]).then(selectFolder, () =>
          selectFolder({ error: "Ordner nicht lesbar." }),
        );
      },
    },
    state.songName
      ? [
          createElement("span", { class: "dropzone-title" }, state.songName),
          createElement("span", { class: "folder-summary" }, summarizeFolder()),
          createElement("span", { class: "muted" }, "Anderen Ordner hierher ziehen oder klicken"),
        ]
      : [createElement("span", { class: "dropzone-title" }, "Song-Ordner hierher ziehen"), createElement("span", { class: "muted" }, "oder klicken")],
  );
  if (state.songName) dropZone.classList.add("chosen");
  return [
    buildDraftCard(),
    buildPageTitle("Song-Ordner wählen", "Ein Ordner pro Song, darin „Noten“ und „Playbacks“.", false),
    dropZone,
    input,
    state.folderError ? createElement("p", { class: "form-error", role: "alert" }, state.folderError) : null,
    buildPageNavigation({ nextButton: buildNextButton() }),
    buildPendingReleasesCard(),
    buildRecentUploadsCard(),
  ];
}

function buildDraftCard() {
  const draft = readDraft();
  if (!draft || state.songName) return null;
  const category = state.reference?.categories.find((entry) => entry.id === draft.categoryId);
  const savedAtText = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(draft.savedAt));
  return createElement(
    "section",
    { class: "card draft" },
    createElement("h2", {}, "Angefangener Upload"),
    createElement("p", {}, createElement("strong", {}, draft.songName), category ? ` · ${category.name}` : "", createElement("span", { class: "muted" }, ` · ${savedAtText} Uhr`)),
    createElement("p", { class: "muted small" }, "Zum Fortsetzen den Ordner erneut wählen."),
    createElement(
      "div",
      { class: "actions" },
      createElement("button", { class: "button primary", type: "button", onclick: () => resumeDraft(draft) }, "Fortsetzen"),
      createElement(
        "button",
        {
          class: "button",
          type: "button",
          onclick: () => {
            clearDraft();
            render();
          },
        },
        "Verwerfen",
      ),
    ),
  );
}

function readDraft() {
  try {
    const draft = JSON.parse(localStorage.getItem(draftKey));
    if (!draft || Date.now() - draft.savedAt > draftMaximumAgeMilliseconds) return null;
    return draft;
  } catch {
    return null;
  }
}

function resumeDraft(draft) {
  pickFiles({ shouldPickFolder: true }, (fileList) => {
    const selection = readFileInput(fileList);
    if (!selection) return;
    if (selection.error || selection.songName !== draft.songName) {
      state.folderError = selection.error ?? `Falscher Ordner: „${draft.songName}“ erwartet, „${selection.songName}“ gewählt.`;
      render();
      return;
    }
    selectFolder(selection, false);
    state.categoryId = draft.categoryId;
    state.renames = draft.renames ?? {};
    state.excludedPaths = new Set(draft.excluded ?? []);
    state.confirmedWarnings = new Set(draft.confirmed ?? []);
    state.visibilityByPath = new Map(
      (draft.settings ?? []).map(([path, visibility]) => [path, { mode: visibility.mode, ids: new Set(visibility.ids), source: visibility.source }]),
    );
    state.release = draft.release ?? state.release;
    state.publisher = { name: draft.publisher?.name ?? "", url: draft.publisher?.url ?? "" };
    const existingSongPromise = draft.update ? loadExistingSong(draft.update.songId) : Promise.resolve(null);
    existingSongPromise
      .then((existingSong) => {
        if (existingSong) state.update = { mode: draft.update.mode, songId: draft.update.songId, existingSong };
        return runCheck();
      })
      .then(
        () => {
          if (state.checkResult) goToStep(isStepAvailable(draft.step) ? draft.step : 2);
        },
        (error) => {
          if (error instanceof SessionExpired) return;
          state.updateError = "Song nicht geladen. Auf der Seite Kategorie erneut wählen.";
          goToStep(1);
        },
      );
  });
}

function clearDraft() {
  try {
    localStorage.removeItem(draftKey);
  } catch {}
}

async function readFolderEntry(rootFolderEntry) {
  const files = [];
  const folders = new Set();
  const walkFolder = async (currentFolderEntry, prefix) => {
    const reader = currentFolderEntry.createReader();
    let batch;
    do {
      batch = await readFolderEntries(reader);
      for (const child of batch) {
        const path = prefix ? `${prefix}/${child.name}` : child.name;
        if (child.isDirectory) {
          folders.add(path.normalize("NFC"));
          await walkFolder(child, path);
        } else {
          const file = await readEntryFile(child);
          files.push({ path: path.normalize("NFC"), size: file.size, file });
        }
      }
    } while (batch.length > 0);
  };
  await walkFolder(rootFolderEntry, "");
  return { songName: rootFolderEntry.name.normalize("NFC"), folders, files };
}

/** Liest den nächsten Stapel Einträge aus [reader]; ein leerer Stapel heißt fertig */
function readFolderEntries(reader) {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

/** Liest das File zu einem Dateieintrag aus dem Drag-and-drop */
function readEntryFile(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

function summarizeFolder() {
  const visibleFiles = listActiveFiles().filter((entry) => !isIgnoredName(getBaseName(entry.path)));
  const countMatching = (matchesSegments) => visibleFiles.filter((entry) => matchesSegments(entry.path.split("/"))).length;
  return [
    formatCount(countMatching((segments) => segments[0] === "Noten" && segments.length === 2), "Noten", "Noten"),
    formatCount(countMatching((segments) => segments[0] === "Playbacks" && segments.length === 2), "Playback", "Playbacks"),
    formatCount(countMatching((segments) => segments[0] === "Playbacks" && segments[1] === "Einzaehler" && segments.length === 3), "Einzähler", "Einzähler"),
    formatBytes(visibleFiles.reduce((sum, entry) => sum + entry.size, 0)),
  ].join(" · ");
}

function buildPendingReleasesCard() {
  if (!state.reference) return null;
  const pendingReleases = state.reference.pending_releases;
  isStaleReferenceShown = state.isReferenceStale;
  return createElement(
    "section",
    { class: "card" },
    createElement(
      "div",
      { class: "section-head" },
      createElement("h2", {}, "Warteliste", pendingReleases.length > 0 ? createElement("span", { class: "count" }, String(pendingReleases.length)) : null),
    ),
    state.isReferenceStale ? buildStaleReferenceNote() : null,
    isReleaseDelayActive() ? null : createElement("p", { class: "muted" }, "Neue Uploads werden gerade sofort freigegeben. Hier steht nur, was einen späteren Termin hat."),
    pendingReleases.length > 0
      ? buildPendingReleasesTable(pendingReleases)
      : state.isReferenceStale
        ? null
        : createElement("p", { class: "muted" }, "Gerade wartet kein Song und keine Änderung."),
  );
}

function buildStaleReferenceNote() {
  return createElement(
    "p",
    { class: "form-error", role: "alert" },
    "Stand nicht aktualisiert. ",
    createElement("button", { class: "link", type: "button", onclick: refreshReference }, "Erneut laden"),
  );
}

function buildPendingReleasesTable(pendingReleases) {
  return createElement(
    "div",
    { class: "table-wrap pending-releases", tabindex: "0", role: "region", "aria-label": "Warteliste" },
    createElement(
      "table",
      {},
      createElement("thead", {}, createElement("tr", {}, ["Song", "Kategorie", "Art", "Inhalt", "Freigabe"].map((title) => createElement("th", {}, title)))),
      createElement(
        "tbody",
        {},
        pendingReleases.map((pendingRelease) =>
          createElement(
            "tr",
            {},
            createElement("td", {}, pendingRelease.song_name),
            createElement("td", {}, pendingRelease.category_name),
            createElement("td", {}, pendingRelease.is_new_song ? "Neuer Song" : "Änderung"),
            createElement("td", {}, describeReleaseContents(pendingRelease)),
            createElement("td", {}, formatReleaseMoment(parseServerTime(pendingRelease.release_at))),
          ),
        ),
      ),
    ),
  );
}

function buildRecentUploadsCard() {
  const songs = listUploadedSongs();
  if (songs.length === 0) return null;
  const categories = state.reference.categories ?? [];
  const categoryNamesById = new Map(categories.map((category) => [category.id, category.name]));
  const recentSongs = [...songs].sort((left, right) => right.created_at - left.created_at).slice(0, recentUploadCount);
  const toggleAllSongs = () => {
    state.shouldShowAllSongs = !state.shouldShowAllSongs;
    render();
  };
  return createElement(
    "section",
    { class: "card" },
    createElement("div", { class: "section-head" }, createElement("h2", {}, "Zuletzt hochgeladen")),
    buildSongTable(recentSongs, categoryNamesById),
    songs.length > recentUploadCount || state.shouldShowAllSongs
      ? createElement(
          "button",
          { class: "button small song-toggle", type: "button", "aria-expanded": String(state.shouldShowAllSongs), onclick: toggleAllSongs },
          state.shouldShowAllSongs ? "Alle Songs ausblenden" : `Alle Songs anzeigen (${songs.length})`,
        )
      : null,
    state.shouldShowAllSongs ? buildAllSongsSection(songs, categories) : null,
  );
}

function listUploadedSongs() {
  return (state.reference?.songs ?? [])
    .filter((song) => song.created_at && song.release_at)
    .map((song) => ({
      ...song,
      created_at: parseServerTime(song.created_at),
      release_at: parseServerTime(song.release_at),
      isPending: isNewSongPending(state.reference.pending_releases, song.id),
    }));
}

function buildSongTable(songs, categoryNamesById) {
  return createElement(
    "div",
    { class: "table-wrap" },
    createElement(
      "table",
      {},
      createElement(
        "thead",
        {},
        createElement("tr", {}, createElement("th", {}, "Song"), categoryNamesById ? createElement("th", {}, "Kategorie") : null, createElement("th", {}, "Hochgeladen"), createElement("th", {}, "Freigabe")),
      ),
      createElement(
        "tbody",
        {},
        songs.map((song) =>
          createElement(
            "tr",
            {},
            createElement("td", {}, song.name),
            categoryNamesById ? createElement("td", {}, categoryNamesById.get(song.category_id) ?? "–") : null,
            createElement("td", {}, `${uploadDateFormat.format(song.created_at)} Uhr`),
            createElement(
              "td",
              { class: song.isPending ? "muted" : "" },
              song.isPending
                ? `wartet bis ${formatReleaseMoment(song.release_at)}`
                : `freigegeben am ${releaseDateFormat.format(song.release_at)}`,
            ),
          ),
        ),
      ),
    ),
  );
}

function buildAllSongsSection(songs, categories) {
  const songList = createElement("div", { class: "song-groups" });
  const fillSongList = () => songList.replaceChildren(...buildSongGroups(songs, categories));
  const searchInput = createElement("input", {
    type: "search",
    placeholder: "Song suchen",
    "aria-label": "Song suchen",
    value: state.songSearch,
    oninput: (event) => {
      state.songSearch = event.target.value;
      fillSongList();
    },
  });
  const categorySelect = createElement(
    "select",
    {
      "aria-label": "Kategorie",
      onchange: (event) => {
        state.songCategoryFilter = event.target.value === "" ? null : Number(event.target.value);
        fillSongList();
      },
    },
    createElement("option", { value: "" }, "Alle Kategorien"),
    categories.map((category) =>
      createElement("option", { value: String(category.id), selected: category.id === state.songCategoryFilter }, category.name),
    ),
  );
  fillSongList();
  return [createElement("div", { class: "song-filters" }, searchInput, categorySelect), songList];
}

function buildSongGroups(songs, categories) {
  const query = normalizeSearchText(state.songSearch.trim());
  const songGroups = categories
    .filter((category) => state.songCategoryFilter == null || category.id === state.songCategoryFilter)
    .map((category) => {
      const matchingSongs = songs
        .filter((song) => song.category_id === category.id && normalizeSearchText(song.name).includes(query))
        .sort((left, right) => left.name.localeCompare(right.name, "de"));
      if (matchingSongs.length === 0) return null;
      return createElement(
        "div",
        { class: "song-group" },
        createElement("h3", {}, category.name, createElement("span", { class: "count" }, String(matchingSongs.length))),
        buildSongTable(matchingSongs, null),
      );
    })
    .filter(Boolean);
  return songGroups.length > 0 ? songGroups : [createElement("p", { class: "muted" }, "Keine Songs gefunden")];
}

/** Vereinfacht [text] für die Suche: ohne Akzente und kleingeschrieben */
function normalizeSearchText(text) {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

// Schritt Kategorie
function renderCategoryStep() {
  const categories = state.reference?.categories ?? [];
  const chooseCategory = (id) => {
    if (state.categoryId !== id) {
      state.categoryId = id;
      state.checkResult = null;
      state.checkError = null;
      state.update = null;
      state.updateError = null;
    }
    render();
  };
  const existingSong = state.categoryId == null ? null : findExistingSongInCategory();
  const proceed = () => {
    if (state.checkResult) {
      goToStep(2);
      return;
    }
    runCheck().then(() => {
      if (state.checkResult) goToStep(2);
    });
  };
  const songs = state.reference?.songs ?? [];
  return [
    buildPageTitle("Kategorie wählen", `In welche Kategorie gehört „${state.songName}“?`, false),
    createElement(
      "div",
      { class: "category-grid", role: "radiogroup", "aria-label": "Kategorie" },
      categories.map((category) => {
        const isSelected = category.id === state.categoryId;
        const songsInCategory = songs.filter((song) => song.category_id === category.id);
        const hasSameSong = songsInCategory.some((song) => song.name.normalize("NFC").toLowerCase() === state.songName.toLowerCase());
        return createElement(
          "button",
          {
            type: "button",
            role: "radio",
            "aria-checked": isSelected ? "true" : "false",
            class: `category-tile${isSelected ? " selected" : ""}`,
            disabled: state.isChecking,
            onclick: () => chooseCategory(category.id),
          },
          createElement("span", { class: "category-name" }, category.name),
          createElement("span", { class: "muted" }, formatCount(songsInCategory.length, "Song", "Songs")),
          hasSameSong ? createElement("span", { class: "category-exists" }, `„${state.songName}“ gibt es hier schon`) : null,
          isSelected ? createElement("span", { class: "category-check", "aria-hidden": "true" }, "✓") : null,
        );
      }),
    ),
    existingSong ? buildUpdateCard(existingSong) : null,
    state.checkError
      ? createElement("p", { class: "form-error", role: "alert" }, state.checkError, " ", createElement("button", { class: "link", type: "button", onclick: runCheck }, "Erneut versuchen"))
      : null,
    buildPageNavigation({
      nextButton: createElement(
        "button",
        {
          class: "button primary",
          type: "button",
          disabled: state.categoryId == null || state.isChecking || (existingSong != null && state.update == null),
          onclick: proceed,
        },
        state.isChecking ? "Prüfe …" : "Weiter",
      ),
    }),
  ];
}

/** Gibt den Song gleichen Namens in der gewählten Kategorie zurück, falls es ihn schon gibt */
function findExistingSongInCategory() {
  return (state.reference?.songs ?? []).find(
    (song) => song.category_id === state.categoryId && song.name.normalize("NFC").toLowerCase() === state.songName.toLowerCase(),
  );
}

function buildUpdateCard(song) {
  const pendingReleaseAt = state.update?.existingSong.pending_release_at ?? null;
  return createElement(
    "section",
    { class: "card update-choice" },
    createElement("h2", {}, `„${song.name}“ gibt es hier schon`),
    createElement(
      "div",
      { class: "option-list update-options", role: "group", "aria-label": "Song aktualisieren" },
      updateModes.map(([mode, label, detail]) =>
        createElement(
          "button",
          {
            type: "button",
            class: "option",
            disabled: state.isUpdateLoading || state.isChecking,
            "aria-pressed": String(state.update?.mode === mode),
            onclick: () => chooseUpdate(song, mode),
          },
          createElement("span", { class: "option-dot", "aria-hidden": "true" }),
          createElement("span", { class: "option-text" }, createElement("span", { class: "option-label" }, label), createElement("span", { class: "option-detail" }, detail)),
        ),
      ),
    ),
    pendingReleaseAt ? createElement("p", { class: "warning-note" }, `Es wartet schon eine Änderung (Freigabe ${formatReleaseMoment(parseServerTime(pendingReleaseAt))}). Sie wird durch diese ersetzt.`) : null,
    state.isUpdateLoading ? createElement("p", { class: "muted", role: "status" }, "Lade Song …") : null,
    state.updateError ? createElement("p", { class: "form-error", role: "alert" }, state.updateError) : null,
  );
}

async function chooseUpdate(song, mode) {
  state.isUpdateLoading = true;
  state.updateError = null;
  render();
  try {
    const existingSong = state.update?.songId === song.id ? state.update.existingSong : await loadExistingSong(song.id);
    const isFirstChoice = state.update == null;
    state.update = { mode, songId: song.id, existingSong };
    if (isFirstChoice) state.publisher = { name: existingSong.publisher_name ?? "", url: existingSong.publisher_url ?? "" };
  } catch (error) {
    state.isUpdateLoading = false;
    if (error instanceof SessionExpired) return;
    state.updateError = "Song nicht geladen. Erneut versuchen.";
    render();
    return;
  }
  state.isUpdateLoading = false;
  state.checkResult = null;
  render();
}

// Schritt Noten
function renderSheetMusicStep() {
  const checkResult = state.checkResult;
  const partsById = new Map(state.reference.parts.map((part) => [part.id, part]));
  const instrumentsById = new Map(state.reference.instruments.map((instrument) => [instrument.id, instrument]));
  const viewersByPartId = new Map();
  for (const { part_id: partId, instrument_id: instrumentId } of state.reference.instrument_parts) {
    if (!viewersByPartId.has(partId)) viewersByPartId.set(partId, []);
    const instrument = instrumentsById.get(instrumentId);
    if (instrument) viewersByPartId.get(partId).push(formatNameWithTransposition(instrument));
  }
  const sheetMusicByPath = new Map(checkResult.sheet_music.map((entry) => [entry.path, entry]));
  const sheetMusicFiles = listActiveFiles().filter(
    (entry) => entry.path.startsWith("Noten/") && !isIgnoredName(getBaseName(entry.path)),
  );
  const allRows = sortByName(sheetMusicFiles.map((entry) => ({ path: entry.path, status: getFileStatus(entry.path) })));
  const filteredRows = filterRows(allRows);
  const isUpdating = state.update != null;
  const levelsById = new Map(state.reference.levels.map((level) => [level.id, level]));
  const keptNames = listKeptExisting("sheetMusic").map((entry) => {
    const part = partsById.get(entry.part_id);
    const level = levelsById.get(entry.level_id);
    const label = part ? formatNameWithTransposition(part) : `Stimme ${entry.part_id}`;
    return level && level.name.toLowerCase() !== "normal" ? `${label} ${level.name}` : label;
  });
  return [
    buildPageTitle("Noten", isUpdating ? summarizeChanges(checkResult.sheet_music, describeSheetMusicChange, sheetMusicFiles.length) : `${checkResult.sheet_music.length} von ${sheetMusicFiles.length} werden hochgeladen`),
    buildMessagesBlock("sheetMusic", listStackMessages("sheetMusic")),
    sheetMusicFiles.length === 0
      ? createElement("section", { class: "card" }, createElement("p", { class: "muted" }, "Keine Noten"))
      : createElement(
          "section",
          { class: "card" },
          createElement(
            "div",
            { class: "section-head" },
            createElement("h2", {}, "Dateien", createElement("span", { class: "count" }, String(sheetMusicFiles.length))),
            buildFilterBar(allRows),
          ),
          buildBulkBar(sheetMusicFiles.map((entry) => entry.path)),
          buildFilterEmptyNote(filteredRows),
          createElement(
            "div",
            { class: "table-wrap" },
            createElement(
              "table",
              { class: "file-table" },
              createElement(
                "thead",
                {},
                createElement(
                  "tr",
                  {},
                  createElement("th", {}, ""),
                  createElement("th", {}, "Datei"),
                  isUpdating ? createElement("th", {}, "Änderung") : null,
                  createElement("th", {}, "Stimme"),
                  createElement("th", {}, "Stimmung"),
                  createElement("th", {}, "Level"),
                  createElement("th", {}, "Sichtbar für"),
                ),
              ),
              filteredRows.map((row) => {
                const sheetMusic = sheetMusicByPath.get(row.path);
                const part = sheetMusic ? partsById.get(sheetMusic.part_id) : null;
                const viewers = sheetMusic ? (viewersByPartId.get(sheetMusic.part_id) ?? []).sort((left, right) => left.localeCompare(right, "de")) : [];
                return buildRowGroup(
                  row.path,
                  row.status,
                  createElement(
                    "tr",
                    { class: sheetMusic ? "" : "unmatched" },
                    createElement("td", {}, buildStatusIcon(row.status)),
                    createElement("td", {}, buildFileName(row.path)),
                    isUpdating ? createElement("td", {}, sheetMusic ? buildChangeTag(describeSheetMusicChange(sheetMusic)) : "–") : null,
                    createElement("td", {}, part?.name ?? "–"),
                    createElement("td", {}, part ? part.transposition || "–" : "–"),
                    createElement("td", {}, sheetMusic?.level_name ?? "–"),
                    createElement(
                      "td",
                      { class: viewers.length === 0 && sheetMusic ? "form-error" : "viewers-cell" },
                      sheetMusic ? (viewers.length > 0 ? buildViewerList(viewers) : "niemand") : "–",
                    ),
                  ),
                  isUpdating ? 7 : 6,
                );
              }),
            ),
          ),
        ),
    buildKeptCard("Noten nicht im Ordner, bleiben unverändert", keptNames),
    buildPublisherCard(),
    buildPageNavigation({ nextButton: buildNextButton() }),
  ];
}

function buildViewerList(viewers) {
  if (viewers.length <= viewerPreviewCount + 1) return viewers.join(", ");
  return createElement(
    "details",
    { class: "viewers" },
    createElement("summary", {}, viewers.slice(0, viewerPreviewCount).join(", "), createElement("span", { class: "tag" }, `+${viewers.length - viewerPreviewCount}`)),
    createElement("p", {}, viewers.slice(viewerPreviewCount).join(", ")),
  );
}

function buildPublisherCard() {
  const nameError = createElement("p", { class: "form-error", role: "alert" });
  const urlStatus = createElement("div", { class: "publisher-status" });
  const showNameError = () => {
    nameError.textContent = checkPublisherName().error ?? "";
  };
  const showUrlStatus = () => {
    const urlResult = checkPublisherUrl();
    if (urlResult.error) {
      urlStatus.replaceChildren(createElement("p", { class: "form-error", role: "alert" }, urlResult.error));
    } else if (urlResult.url) {
      urlStatus.replaceChildren(createElement("span", { class: "muted" }, "Führt zu: ", createElement("strong", {}, urlResult.host)), buildPublisherLink(urlResult.url, "Link öffnen"));
    } else {
      urlStatus.replaceChildren();
    }
  };
  const buildField = (id, label, input, statusElement) => createElement("div", { class: "publisher-field" }, createElement("label", { for: id }, label), input, statusElement);
  const nameInput = createElement("input", {
    id: "publisher-name",
    type: "text",
    maxlength: String(maximumPublisherNameLength),
    autocomplete: "off",
    value: state.publisher.name,
    oninput: (event) => {
      state.publisher.name = event.target.value;
      showNameError();
      refreshStatus();
    },
  });
  const urlInput = createElement("input", {
    id: "publisher-url",
    type: "url",
    placeholder: "https://…",
    maxlength: String(maximumPublisherUrlLength),
    autocomplete: "off",
    spellcheck: "false",
    value: state.publisher.url,
    oninput: (event) => {
      state.publisher.url = event.target.value;
      showUrlStatus();
      refreshStatus();
    },
  });
  showNameError();
  showUrlStatus();
  return createElement(
    "section",
    { class: "card" },
    createElement("h2", {}, "Verlagsnoten", createElement("span", { class: "count" }, "Optional")),
    createElement(
      "div",
      { class: "publisher-fields" },
      buildField("publisher-name", "Verlag", nameInput, nameError),
      buildField("publisher-url", "Link zu den Noten", urlInput, urlStatus),
    ),
  );
}

function refreshStatus() {
  root.querySelector(".topbar")?.replaceWith(buildHeader(true));
  root.querySelector(".page-nav")?.children[1]?.replaceWith(buildStepNote() ?? createElement("span"));
  saveDraft();
}

// Schritt Playbacks
function renderPlaybacksStep() {
  const checkResult = state.checkResult;
  const playbackByPath = new Map(checkResult.playbacks.map((entry) => [entry.path, entry]));
  const playbackFiles = listActiveFiles().filter(
    (entry) =>
      entry.path.startsWith("Playbacks/") &&
      entry.path.split("/").length === 2 &&
      !isIgnoredName(getBaseName(entry.path)),
  );
  const allPlaybackRows = sortByName(playbackFiles.map((entry) => ({ path: entry.path, status: getFileStatus(entry.path) })));
  const filteredPlaybackRows = filterRows(allPlaybackRows);
  const countInFiles = listActiveFiles().filter((entry) => {
    const segments = entry.path.split("/");
    return segments[0] === "Playbacks" && segments[1] === "Einzaehler" && segments.length === 3 && !isIgnoredName(segments[2]);
  });
  const allCountInRows = sortByName(countInFiles.map((entry) => ({ path: entry.path, status: getFileStatus(entry.path) })));
  const filteredCountInRows = filterRows(allCountInRows);
  const filterBar = buildFilterBar([...allPlaybackRows, ...allCountInRows]);
  const isFiltering = (state.listFilterByStep.get(state.step) ?? "all") !== "all";
  const countInByPath = new Map(checkResult.count_ins.map((countIn) => [countIn.path, countIn]));
  const playbackPathsByCountIn = new Map();
  for (const playback of checkResult.playbacks) {
    for (const rehearsalMark of playback.letters) {
      if (!playbackPathsByCountIn.has(rehearsalMark.count_in)) playbackPathsByCountIn.set(rehearsalMark.count_in, new Set());
      playbackPathsByCountIn.get(rehearsalMark.count_in).add(playback.path);
    }
  }
  const isUpdating = state.update != null;
  const keptVariants = listKeptExisting("playbacks").map((entry) => entry.type);
  const keptCountIns = listKeptExisting("countIns").map((entry) => entry.name);
  return [
    buildPageTitle(
      "Playbacks",
      isUpdating ? summarizeChanges(checkResult.playbacks, describePlaybackChange, playbackFiles.length) : `${checkResult.playbacks.length} von ${playbackFiles.length} werden hochgeladen`,
    ),
    buildMessagesBlock("playbacks", listStackMessages("playbacks")),
    filterBar ? createElement("div", { class: "toolbar" }, filterBar) : null,
    buildFilterEmptyNote([...filteredPlaybackRows, ...filteredCountInRows]),
    playbackFiles.length === 0
      ? createElement("section", { class: "card" }, createElement("p", { class: "muted" }, "Keine Playbacks"))
      : isFiltering && filteredPlaybackRows.length === 0
        ? null
        : createElement(
          "section",
          { class: "card" },
          createElement(
            "div",
            { class: "section-head" },
            createElement("h2", {}, "Playbacks", createElement("span", { class: "count" }, String(playbackFiles.length))),
            createElement(
              "label",
              { class: "check small" },
              createElement("input", {
                type: "checkbox",
                class: "switch",
                role: "switch",
                checked: state.shouldPlayUnderCountIn,
                onchange: (event) => {
                  state.shouldPlayUnderCountIn = event.target.checked;
                },
              }),
              "Playback unter dem Einzähler mitspielen",
            ),
          ),
          buildBulkBar(playbackFiles.map((entry) => entry.path)),
          createElement(
            "div",
            { class: "playback-list" },
            filteredPlaybackRows.map((row, index) => {
              const playback = playbackByPath.get(row.path);
              return createElement(
                "article",
                { class: `playback ${row.status}` },
                createElement(
                  "div",
                  { class: "playback-head" },
                  createElement(
                    "div",
                    { class: "playback-title" },
                    buildStatusIcon(row.status),
                    createElement("div", {}, createElement("h3", {}, playback ? playback.type : getBaseName(resolveRenamedPath(row.path))), createElement("div", { class: "playback-file" }, buildFileName(row.path))),
                  ),
                  playback
                    ? createElement(
                        "span",
                        { class: "playback-meta" },
                        buildChangeTag(isUpdating ? describePlaybackChange(playback) : null),
                        `${formatDuration(playback.duration_ms)} · ${formatCount(playback.letters.length, "Buchstabe", "Buchstaben")}`,
                      )
                    : createElement("span", { class: "tag" }, "Wird nicht hochgeladen"),
                ),
                buildInlineMessages(row.path),
                playback
                  ? [
                      createElement("div", { class: "player" }, buildPlayerControls(playback.path, playback.duration_ms), buildTimeline(playback)),
                      playback.letters.length > 0
                        ? createElement(
                            "details",
                            { class: "letters" },
                            createElement("summary", {}, "Buchstaben anzeigen"),
                            createElement(
                              "table",
                              {},
                              createElement("thead", {}, createElement("tr", {}, createElement("th", {}, "Buchstabe"), createElement("th", {}, "Zeit"), createElement("th", {}, "Einzähler"))),
                              createElement(
                                "tbody",
                                {},
                                playback.letters.map((rehearsalMark) =>
                                  createElement("tr", {}, createElement("td", {}, buildRehearsalMarkLabel(rehearsalMark.name)), createElement("td", { class: "path" }, formatPosition(rehearsalMark.position_ms)), createElement("td", {}, rehearsalMark.count_in)),
                                ),
                              ),
                            ),
                          )
                        : null,
                      createElement("div", { class: "playback-footer" }, buildInstrumentPicker(playback, index)),
                    ]
                  : null,
              );
            }),
          ),
        ),
    countInFiles.length > 0 && !(isFiltering && filteredCountInRows.length === 0)
      ? createElement(
          "section",
          { class: "card" },
          createElement("div", { class: "section-head" }, createElement("h2", {}, "Einzähler", createElement("span", { class: "count" }, String(countInFiles.length)))),
          buildBulkBar(countInFiles.map((entry) => entry.path)),
          createElement(
            "div",
            { class: "table-wrap" },
            createElement(
              "table",
              { class: "file-table" },
              createElement(
                "thead",
                {},
                createElement(
                  "tr",
                  {},
                  createElement("th", {}, ""),
                  createElement("th", {}, ""),
                  createElement("th", {}, "Name"),
                  isUpdating ? createElement("th", {}, "Änderung") : null,
                  createElement("th", {}, "Länge"),
                  createElement("th", {}, "Genutzt von"),
                  createElement("th", {}, "Datei"),
                ),
              ),
              filteredCountInRows.map((row) => {
                const countIn = countInByPath.get(row.path);
                return buildRowGroup(
                  row.path,
                  row.status,
                  createElement(
                    "tr",
                    { class: countIn ? "" : "unmatched" },
                    createElement("td", {}, buildStatusIcon(row.status)),
                    createElement(
                      "td",
                      {},
                      countIn
                        ? createElement("button", { class: "play-button small", type: "button", "data-player": countIn.path, "aria-label": "Abspielen", onclick: () => togglePlayer(countIn.path) }, "▶")
                        : null,
                    ),
                    createElement("td", {}, countIn ? createElement("strong", {}, countIn.name) : "–"),
                    isUpdating ? createElement("td", {}, countIn ? buildChangeTag(describeCountInChange(countIn)) : "–") : null,
                    createElement("td", {}, countIn ? `${(countIn.duration_ms / 1000).toFixed(1).replace(".", ",")} s` : "–"),
                    createElement("td", {}, countIn ? formatCount(playbackPathsByCountIn.get(countIn.name)?.size ?? 0, "Playback", "Playbacks") : "–"),
                    createElement("td", {}, buildFileName(row.path)),
                  ),
                  isUpdating ? 7 : 6,
                );
              }),
            ),
          ),
        )
      : null,
    buildKeptCard("Playbacks nicht im Ordner, bleiben unverändert", keptVariants),
    buildKeptCard("Einzähler nicht im Ordner, bleiben unverändert", keptCountIns),
    buildPageNavigation({ nextButton: buildNextButton() }),
  ];
}

function buildPlayerControls(path, duration) {
  return createElement(
    "div",
    { class: "player-controls" },
    createElement("button", { class: "play-button", type: "button", "data-player": path, "aria-label": "Abspielen", onclick: () => togglePlayer(path) }, "▶"),
    createElement("span", { class: "player-time", "data-player": path, "data-duration": String(duration) }, `0:00 / ${formatDuration(duration)}`),
  );
}

function buildTimeline(playback) {
  const duration = Math.max(playback.duration_ms, 1);
  const formatPercent = (milliseconds) => `${((Math.min(milliseconds, duration) / duration) * 100).toFixed(3)}%`;
  const rehearsalMarks = playback.letters;
  let isAfterJumpMark = false;
  const segments = rehearsalMarks.map((rehearsalMark, index) => {
    if (jumpMarks.has(rehearsalMark.name)) isAfterJumpMark = true;
    const endPosition = rehearsalMarks[index + 1]?.position_ms ?? duration;
    return createElement("div", {
      class: `timeline-segment${index % 2 === 1 ? " alternate" : ""}${isAfterJumpMark ? " jump" : ""}`,
      style: `left: ${formatPercent(rehearsalMark.position_ms)}; width: calc(${formatPercent(endPosition)} - ${formatPercent(rehearsalMark.position_ms)})`,
      title: `${rehearsalMark.name} · ${formatPosition(rehearsalMark.position_ms)} bis ${formatPosition(endPosition)} · Einzähler ${rehearsalMark.count_in}`,
    });
  });
  const ticks = computeTimelineTicks(duration);
  return createElement(
    "div",
    {
      class: "timeline",
      style: `--lanes: ${rehearsalMarks.length > 0 ? 1 : 0}`,
      "data-player": playback.path,
      "data-duration": String(duration),
      "aria-label": rehearsalMarks.length > 0 ? `Buchstaben: ${rehearsalMarks.map((rehearsalMark) => rehearsalMark.name).join(", ")}` : "Keine Buchstaben",
    },
    createElement(
      "div",
      { class: "timeline-marks" },
      rehearsalMarks.map((rehearsalMark) =>
        createElement(
          "button",
          {
            type: "button",
            class: `timeline-mark${getOwnValue(rehearsalMarkSymbols, rehearsalMark.name) ? " jump" : ""}`,
            style: `left: ${formatPercent(rehearsalMark.position_ms)}`,
            "data-fraction": String(Math.min(rehearsalMark.position_ms / duration, 1)),
            "data-position": String(rehearsalMark.position_ms),
            title: `${rehearsalMark.name} · ${formatPosition(rehearsalMark.position_ms)} · Einzähler ${rehearsalMark.count_in}`,
            "aria-label": `Ab ${rehearsalMark.name} abspielen (${formatPosition(rehearsalMark.position_ms)})`,
            onclick: () => playFromRehearsalMark(playback.path, rehearsalMark),
          },
          buildRehearsalMarkLabel(rehearsalMark.name),
        ),
      ),
    ),
    createElement(
      "div",
      {
        class: "timeline-track",
        onclick: (event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          seekPlayer(playback.path, Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * duration);
        },
      },
      segments,
      createElement("div", { class: "timeline-progress", hidden: true }),
      createElement("div", { class: "timeline-playhead", hidden: true }),
    ),
    createElement(
      "div",
      { class: "timeline-axis", "aria-hidden": "true" },
      ticks.map((time, index) =>
        createElement(
          "span",
          {
            class: `timeline-tick${index === 0 ? " start" : index === ticks.length - 1 ? " end" : ""}`,
            style: `left: ${formatPercent(time)}`,
          },
          formatDuration(time),
        ),
      ),
    ),
  );
}

function computeTimelineTicks(durationMilliseconds) {
  const durationSeconds = durationMilliseconds / 1000;
  const tickIntervalSeconds = [10, 15, 30, 60, 120, 300].find((candidate) => durationSeconds / candidate <= 8) ?? 600;
  const ticks = [];
  for (let tickSeconds = 0; tickSeconds * 1000 < durationMilliseconds * 0.93; tickSeconds += tickIntervalSeconds) ticks.push(tickSeconds * 1000);
  ticks.push(durationMilliseconds);
  return ticks;
}

function playFromRehearsalMark(path, rehearsalMark) {
  const countIn = state.checkResult?.count_ins.find((candidate) => candidate.name === rehearsalMark.count_in);
  if (!countIn) {
    selectPlayback(path, rehearsalMark.position_ms);
  } else if (rehearsalMark.position_ms <= countIn.duration_ms) {
    selectPlayback(path, 0);
  } else {
    selectPlayback(path, rehearsalMark.position_ms, { name: countIn.name, path: countIn.path, rehearsalMarkPosition: rehearsalMark.position_ms, offsetSeconds: 0 });
  }
  startPlayback();
}

function seekPlayer(path, position) {
  const shouldContinuePlaying = player.isPlaying || player.isLoading;
  selectPlayback(path, position);
  if (shouldContinuePlaying) startPlayback();
  else updatePlayer();
}

function buildRehearsalMarkLabel(name) {
  const symbol = getOwnValue(rehearsalMarkSymbols, name);
  return createElement(
    "span",
    { class: `mark${symbol ? " jump" : ""}`, title: symbol ? name : null },
    symbol ? [createElement("span", { class: `mark-symbol ${symbol}`, "aria-hidden": "true" }), createElement("span", { class: "visually-hidden" }, name)] : name,
  );
}

function buildInstrumentPicker(playback, index) {
  const visibility = state.visibilityByPath.get(playback.path);
  const instruments = [...state.reference.instruments].sort((left, right) =>
    formatNameWithTransposition(left).localeCompare(formatNameWithTransposition(right), "de"),
  );
  const selectedNames = instruments.filter((instrument) => visibility.ids.has(instrument.id)).map(formatNameWithTransposition);
  const isInvalid = visibility.mode !== "all" && visibility.ids.size === 0;
  const isOpen = isInvalid || state.openPickerPaths.has(playback.path);
  const summary =
    visibility.mode === "all"
      ? "alle"
      : visibility.mode === "only"
        ? selectedNames.join(", ") || "–"
        : `alle außer ${selectedNames.join(", ") || "–"}`;
  const toggleOpen = () => {
    if (state.openPickerPaths.has(playback.path)) state.openPickerPaths.delete(playback.path);
    else state.openPickerPaths.add(playback.path);
    render();
  };
  const modes = [
    ["all", "Alle"],
    ["only", "Nur für …"],
    ["except", "Alle außer …"],
  ];
  return createElement(
    "div",
    { class: `picker${isOpen ? " open" : ""}` },
    createElement(
      "div",
      { class: "picker-summary" },
      createElement("span", { class: "muted" }, "Sichtbar für: "),
      createElement("strong", {}, summary),
      visibility.source === "type" ? createElement("span", { class: "tag" }, "automatisch") : null,
      isInvalid ? null : createElement("button", { class: "link", type: "button", onclick: toggleOpen }, isOpen ? "Fertig" : "Ändern"),
    ),
    isOpen
      ? [
          createElement(
            "div",
            { class: "segmented", role: "radiogroup", "aria-label": "Sichtbar für" },
            modes.map(([mode, label]) =>
              createElement(
                "label",
                { class: visibility.mode === mode ? "selected" : "" },
                createElement("input", {
                  type: "radio",
                  name: `mode-${index}`,
                  value: mode,
                  checked: visibility.mode === mode,
                  onchange: () => {
                    visibility.mode = mode;
                    visibility.source = "user";
                    render();
                  },
                }),
                label,
              ),
            ),
          ),
          visibility.mode === "all"
            ? null
            : [
                isInvalid ? createElement("p", { class: "form-error" }, "Instrument wählen") : null,
                createElement("input", {
                  type: "search",
                  class: "instrument-search",
                  placeholder: "Suchen …",
                  "aria-label": "Instrument suchen",
                  oninput: (event) => {
                    const query = event.target.value.trim().toLowerCase();
                    for (const chip of event.target.parentElement.querySelectorAll(".instrument-chips .chip")) {
                      chip.hidden = query !== "" && !chip.textContent.toLowerCase().includes(query);
                    }
                  },
                }),
                createElement(
                  "div",
                  { class: "chips instrument-chips" },
                  instruments.map((instrument) =>
                    createElement(
                      "button",
                      {
                        class: "chip",
                        type: "button",
                        "aria-pressed": String(visibility.ids.has(instrument.id)),
                        onclick: () => {
                          if (visibility.ids.has(instrument.id)) visibility.ids.delete(instrument.id);
                          else visibility.ids.add(instrument.id);
                          visibility.source = "user";
                          render();
                        },
                      },
                      formatNameWithTransposition(instrument),
                    ),
                  ),
                ),
              ],
        ]
      : null,
  );
}

// Player
function togglePlayer(path) {
  if (player.path === path && (player.isPlaying || player.isLoading)) {
    pausePlayback();
    return;
  }
  if (player.path !== path) selectPlayback(path, 0);
  startPlayback();
}

function pausePlayback() {
  if (player.isPlaying && isCountInRunning()) {
    player.position = Math.min(getCurrentPosition(), player.countIn.rehearsalMarkPosition);
    player.countIn.offsetSeconds += Math.max(0, getAudioContext().currentTime - player.countInStartedAt);
  } else if (player.isPlaying) {
    player.position = getCurrentPosition();
    player.countIn = null;
  }
  player.generation++;
  stopSources();
  player.isPlaying = false;
  player.isLoading = false;
  updatePlayer();
}

/** Gibt die aktuelle Wiedergabeposition in Millisekunden zurück */
function getCurrentPosition() {
  if (!player.isPlaying) return player.position;
  return player.position + Math.max(0, getAudioContext().currentTime - player.startedAt) * 1000;
}

/** Prüft, ob der Einzähler gerade läuft oder beim nächsten Start noch kommt */
function isCountInRunning() {
  return player.countIn != null && (!player.isPlaying || getAudioContext().currentTime < player.countInEndsAt);
}

async function startPlayback() {
  const generation = ++player.generation;
  const audioContext = getAudioContext();
  stopSources();
  player.isPlaying = false;
  player.isLoading = true;
  updatePlayer();
  let decodedRanges;
  try {
    decodedRanges = await Promise.all([
      decodeAudio(player.path),
      player.countIn ? decodeAudio(player.countIn.path) : null,
      audioContext.resume(),
    ]);
  } catch {
    if (generation === player.generation) {
      player.isLoading = false;
      updatePlayer();
    }
    return;
  }
  if (generation !== player.generation) return;
  const [playbackRange, countInRange] = decodedRanges;
  const startTime = audioContext.currentTime + startDelaySeconds;
  let playbackStartTime = startTime;
  let playbackOutput = audioContext.destination;
  if (countInRange) {
    const remainingSeconds = Math.max(0, countInRange.end - countInRange.start - player.countIn.offsetSeconds);
    const leadSeconds = state.shouldPlayUnderCountIn ? Math.min(remainingSeconds, player.countIn.rehearsalMarkPosition / 1000) : 0;
    startSource(countInRange, startTime, player.countIn.offsetSeconds, null);
    playbackStartTime = startTime + remainingSeconds - leadSeconds;
    player.position = player.countIn.rehearsalMarkPosition - leadSeconds * 1000;
    player.countInEndsAt = startTime + remainingSeconds;
    if (leadSeconds > 0) {
      const gainNode = audioContext.createGain();
      gainNode.gain.setValueAtTime(underCountInVolume, playbackStartTime);
      gainNode.gain.setValueAtTime(underCountInVolume, player.countInEndsAt);
      gainNode.gain.linearRampToValueAtTime(1, player.countInEndsAt + volumeRampSeconds);
      gainNode.connect(audioContext.destination);
      player.sources.push(gainNode);
      playbackOutput = gainNode;
    }
  }
  startSource(playbackRange, playbackStartTime, player.position / 1000, onPlaybackEnded, playbackOutput);
  player.countInStartedAt = startTime;
  player.startedAt = playbackStartTime;
  player.isLoading = false;
  player.isPlaying = true;
  animatePlayer();
}

function decodeAudio(path) {
  const entry = state.files.find((candidate) => candidate.path === path);
  if (!entry) return Promise.reject(new Error("missing file"));
  const cachedDecoding = decodedAudio.get(path);
  if (cachedDecoding && cachedDecoding.file === entry.file) {
    decodedAudio.delete(path);
    decodedAudio.set(path, cachedDecoding);
    return cachedDecoding.promise;
  }
  const promise = decodeTrimmedAudio(entry.file);
  const decoding = { file: entry.file, promise };
  decodedAudio.set(path, decoding);
  promise.catch(() => {
    if (decodedAudio.get(path) === decoding) decodedAudio.delete(path);
  });
  const playbackPaths = [...decodedAudio.keys()].filter((candidate) => !isCountInPath(candidate));
  for (const oldPath of playbackPaths.slice(0, Math.max(0, playbackPaths.length - maximumDecodedPlaybacks))) {
    decodedAudio.delete(oldPath);
  }
  return promise;
}

/** Prüft, ob [path] im Ordner der Einzähler liegt */
function isCountInPath(path) {
  return path.split("/")[1] === "Einzaehler";
}

async function decodeTrimmedAudio(file) {
  const bytes = await file.arrayBuffer();
  const gaplessLengths = readGaplessLengths(new Uint8Array(bytes));
  return computePlayableRange(await getAudioContext().decodeAudioData(bytes), gaplessLengths);
}

function readGaplessLengths(bytes) {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null;
  const version = bytes[3];
  if (version < 2 || version > 4) return null;
  const tagEnd = Math.min(bytes.length, 10 + readSynchsafe(bytes, 6));
  let frameOffset = 10;
  if (version > 2 && bytes[5] & 0x40) frameOffset += version === 4 ? readSynchsafe(bytes, 10) : 4 + readBigEndian(bytes, 10, 4);
  const gaplessText = findItunesGaplessText(bytes, version, tagEnd, frameOffset);
  const fields = gaplessText?.trim().split(/\s+/).map((field) => parseInt(field, 16));
  const sampleRate = findMpegSampleRate(bytes, tagEnd);
  if (!fields || fields.length < 4 || fields.slice(1, 4).some(Number.isNaN) || !sampleRate || fields[3] <= 0) return null;
  return { paddingSeconds: fields[2] / sampleRate, validSeconds: fields[3] / sampleRate };
}

/** Liest die Synchsafe-Zahl der ID3-Tags (7 Bit je Byte) ab [offset] */
function readSynchsafe(bytes, offset) {
  return (bytes[offset] << 21) | (bytes[offset + 1] << 14) | (bytes[offset + 2] << 7) | bytes[offset + 3];
}

function readBigEndian(bytes, offset, length) {
  let value = 0;
  for (let index = 0; index < length; index++) value = value * 256 + bytes[offset + index];
  return value;
}

function findItunesGaplessText(bytes, version, tagEnd, frameOffset) {
  const headerLength = version === 2 ? 6 : 10;
  const idLength = version === 2 ? 3 : 4;
  const commentId = version === 2 ? "COM" : "COMM";
  while (frameOffset + headerLength <= tagEnd) {
    const frameId = String.fromCharCode(...bytes.subarray(frameOffset, frameOffset + idLength));
    if (!/^[A-Z0-9]+$/.test(frameId)) return null;
    const frameSize =
      version === 2 ? readBigEndian(bytes, frameOffset + 3, 3) : version === 4 ? readSynchsafe(bytes, frameOffset + 4) : readBigEndian(bytes, frameOffset + 4, 4);
    const frameBody = bytes.subarray(frameOffset + headerLength, Math.min(frameOffset + headerLength + frameSize, tagEnd));
    frameOffset += headerLength + frameSize;
    if (frameId !== commentId || frameBody.length < 5) continue;
    const encoding = id3TextEncodings[frameBody[0]];
    if (!encoding) continue;
    const [description, ...rest] = new TextDecoder(encoding).decode(frameBody.subarray(4)).split("\0");
    if (description.replace(/^﻿/, "") === "iTunSMPB") return rest.join(" ").replace(/﻿/g, "");
  }
  return null;
}

function findMpegSampleRate(bytes, startOffset) {
  for (let offset = startOffset; offset + 3 < bytes.length; offset++) {
    if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) continue;
    const sampleRates = mpegSampleRates[(bytes[offset + 1] >> 3) & 3];
    const sampleRate = sampleRates?.[(bytes[offset + 2] >> 2) & 3];
    if (sampleRate) return sampleRate;
  }
  return null;
}

function computePlayableRange(buffer, gaplessLengths) {
  if (!gaplessLengths || Math.abs(buffer.duration - gaplessLengths.validSeconds) < 0.01) return { buffer, start: 0, end: buffer.duration };
  const end = Math.max(0, buffer.duration - gaplessLengths.paddingSeconds);
  return { buffer, start: Math.max(0, end - gaplessLengths.validSeconds), end };
}

function startSource(playableRange, startTime, rangeOffsetSeconds, onEnded, output = getAudioContext().destination) {
  const audioContext = getAudioContext();
  const source = audioContext.createBufferSource();
  source.buffer = playableRange.buffer;
  source.connect(output);
  source.onended = onEnded;
  const bufferOffsetSeconds = Math.min(playableRange.start + rangeOffsetSeconds, playableRange.end);
  source.start(startTime, bufferOffsetSeconds, Math.max(0, playableRange.end - bufferOffsetSeconds));
  player.sources.push(source);
}

/** Setzt das Playback nach seinem Ende auf den Anfang zurück */
function onPlaybackEnded() {
  selectPlayback(player.path, 0);
  updatePlayer();
}

function animatePlayer() {
  if (player.animationFrame != null) return;
  const drawFrame = () => {
    player.animationFrame = null;
    if (!player.isPlaying) return;
    updatePlayer();
    player.animationFrame = requestAnimationFrame(drawFrame);
  };
  drawFrame();
}

/** Hält die Wiedergabe an und hebt die Auswahl des Playbacks auf */
function stopPlayer() {
  selectPlayback(null, 0);
  updatePlayer();
}

function selectPlayback(path, position, countIn = null) {
  player.generation++;
  stopSources();
  player.path = path;
  player.position = position;
  player.countIn = countIn;
  player.isPlaying = false;
  player.isLoading = false;
}

function stopSources() {
  for (const source of player.sources) {
    source.onended = null;
    try {
      source.stop?.();
    } catch {}
    source.disconnect();
  }
  player.sources = [];
}

function updatePlayer() {
  const position = getCurrentPosition();
  for (const element of root.querySelectorAll("[data-player]")) {
    const isActive = element.dataset.player === player.path;
    const isElementPlaying = isActive && (player.isPlaying || player.isLoading);
    if (element.classList.contains("play-button")) {
      element.textContent = isElementPlaying ? "❚❚" : "▶";
      element.setAttribute("aria-label", isElementPlaying ? "Pause" : "Abspielen");
    } else if (element.classList.contains("player-time")) {
      element.textContent = `${formatDuration(isActive ? position : 0)} / ${formatDuration(Number(element.dataset.duration))}`;
    } else if (element.classList.contains("timeline")) {
      const duration = Number(element.dataset.duration);
      const playheadElement = element.querySelector(".timeline-playhead");
      const progressElement = element.querySelector(".timeline-progress");
      const progressPercent = `${Math.min(position / duration, 1) * 100}%`;
      playheadElement.hidden = !isActive;
      progressElement.hidden = !isActive;
      if (isActive) {
        playheadElement.style.left = progressPercent;
        progressElement.style.width = progressPercent;
      }
      const rehearsalMarkButtons = [...element.querySelectorAll(".timeline-mark")];
      let currentIndex = -1;
      rehearsalMarkButtons.forEach((rehearsalMarkButton, index) => {
        if (isActive && Number(rehearsalMarkButton.dataset.position) <= position) currentIndex = index;
      });
      rehearsalMarkButtons.forEach((rehearsalMarkButton, index) => rehearsalMarkButton.classList.toggle("playing", index === currentIndex));
    }
  }
}

function layOutTimelines() {
  for (const timelineElement of root.querySelectorAll(".timeline")) {
    const timelineWidth = timelineElement.clientWidth;
    const laneEnds = [];
    for (const rehearsalMarkButton of timelineElement.querySelectorAll(".timeline-mark")) {
      const buttonWidth = rehearsalMarkButton.offsetWidth;
      const center = Number(rehearsalMarkButton.dataset.fraction) * timelineWidth;
      const left = Math.min(Math.max(center - buttonWidth / 2, 0), Math.max(timelineWidth - buttonWidth, 0));
      let laneIndex = laneEnds.findIndex((laneEnd) => laneEnd + 4 <= left);
      if (laneIndex < 0) {
        laneIndex = laneEnds.length;
        laneEnds.push(0);
      }
      laneEnds[laneIndex] = left + buttonWidth;
      rehearsalMarkButton.style.left = `${left}px`;
      rehearsalMarkButton.style.setProperty("--shift", "0px");
      rehearsalMarkButton.style.setProperty("--stem", `${center - left}px`);
      rehearsalMarkButton.style.setProperty("--lane", String(laneIndex));
    }
    if (laneEnds.length > 0) timelineElement.style.setProperty("--lanes", String(laneEnds.length));
  }
}

// Schritt Überblick
function renderOverviewStep() {
  const checkResult = state.checkResult;
  const category = state.reference.categories.find((entry) => entry.id === state.categoryId);
  const upload = state.upload;
  const isRunning = upload?.status === "running";
  const sizeByPath = new Map(state.files.map((entry) => [entry.path, entry.size]));
  const totalBytes = listManifestPaths(state.update ? buildManifest() : checkResult).reduce((sum, path) => sum + (sizeByPath.get(path) ?? 0), 0);
  const renamedCount = Object.keys(state.renames).length;
  const publisherUrlResult = checkPublisherUrl();
  const publisherFacts = { name: checkPublisherName().name, url: publisherUrlResult.url, host: publisherUrlResult.host };

  if (upload?.status === "done") {
    return [
      createElement(
        "section",
        { class: "card outcome success" },
        createElement("span", { class: "outcome-icon", "aria-hidden": "true" }, "✓"),
        createElement("h1", {}, upload.isUpdate ? "Gespeichert" : "Hochgeladen"),
        createElement("p", {}, describeUploadOutcome(upload, checkResult.song_name, isSongPendingRelease())),
        createElement("button", { class: "button primary", type: "button", onclick: resetSong }, "Nächsten Song wählen"),
      ),
    ];
  }

  const buildTile = (value, label) => createElement("div", { class: "stat" }, createElement("span", { class: "stat-value" }, value), createElement("span", { class: "stat-label" }, label));
  const totals = state.update
    ? [countChanges(checkResult.sheet_music, describeSheetMusicChange), countChanges(checkResult.playbacks, describePlaybackChange), countChanges(checkResult.count_ins, describeCountInChange)].reduce(
        (sum, changeCounts) => ({ new: sum.new + changeCounts.new, changed: sum.changed + changeCounts.changed, unchanged: sum.unchanged + changeCounts.unchanged }),
        { new: 0, changed: 0, unchanged: 0 },
      )
    : null;
  return [
    buildPageTitle(state.update ? "Überblick der Änderungen" : "Überblick", null),
    totals
      ? createElement(
          "div",
          { class: "stats" },
          buildTile(String(totals.new), "Neu"),
          buildTile(String(totals.changed), "Geändert"),
          buildTile(String(totals.unchanged), "Unverändert"),
          buildTile(formatBytes(totalBytes), "Größe"),
        )
      : createElement(
          "div",
          { class: "stats" },
          buildTile(String(checkResult.sheet_music.length), "Noten"),
          buildTile(String(checkResult.playbacks.length), checkResult.playbacks.length === 1 ? "Playback" : "Playbacks"),
          buildTile(String(checkResult.count_ins.length), "Einzähler"),
          buildTile(formatBytes(totalBytes), "Größe"),
        ),
    createElement(
      "section",
      { class: "card" },
      createElement(
        "dl",
        { class: "facts" },
        createElement("dt", {}, "Song"),
        createElement("dd", {}, checkResult.song_name),
        createElement("dt", {}, "Kategorie"),
        createElement("dd", {}, category?.name ?? "–"),
        state.update ? [createElement("dt", {}, "Aktualisiert"), createElement("dd", {}, getOwnValue(updateModeSummaries, state.update.mode) ?? "–")] : null,
        createElement("dt", {}, "Playbacks"),
        createElement(
          "dd",
          {},
          checkResult.playbacks.length === 0 ? "–" : null,
          checkResult.playbacks.length > 0
            ? createElement(
                "ul",
                { class: "plain" },
                checkResult.playbacks.map((playback) => {
                  const visibility = state.visibilityByPath.get(playback.path);
                  const instrumentNames = [...visibility.ids]
                    .map((id) => state.reference.instruments.find((instrument) => instrument.id === id))
                    .filter(Boolean)
                    .map(formatNameWithTransposition)
                    .join(", ");
                  const audience =
                    visibility.mode === "all" ? "für alle" : visibility.mode === "only" ? `nur für ${instrumentNames || "…"}` : `für alle außer ${instrumentNames || "…"}`;
                  return createElement("li", {}, createElement("strong", {}, playback.type), createElement("span", { class: "muted" }, ` · ${audience}`));
                }),
              )
            : null,
        ),
        publisherFacts.name || publisherFacts.url
          ? [
              createElement("dt", {}, "Verlagsnoten"),
              createElement(
                "dd",
                { class: "publisher-facts" },
                publisherFacts.name ? createElement("span", {}, publisherFacts.name) : null,
                publisherFacts.url ? buildPublisherLink(publisherFacts.url, publisherFacts.host) : null,
              ),
            ]
          : null,
        renamedCount > 0 ? [createElement("dt", {}, "Korrekturen"), createElement("dd", {}, formatCount(renamedCount, "Dateiname", "Dateinamen"))] : null,
        state.excludedPaths.size > 0
          ? [
              createElement("dt", {}, "Ausgelassen"),
              createElement(
                "dd",
                {},
                createElement(
                  "details",
                  {},
                  createElement("summary", {}, formatCount(state.excludedPaths.size, "Datei oder Ordner", "Dateien oder Ordner")),
                  createElement(
                    "ul",
                    { class: "plain small" },
                    [...state.excludedPaths].sort().map((path) =>
                      createElement(
                        "li",
                        {},
                        createElement("span", { class: "path" }, path),
                        " ",
                        createElement("button", { class: "link", type: "button", onclick: () => includePath(path) }, "wieder aufnehmen"),
                      ),
                    ),
                  ),
                ),
              ),
            ]
          : null,
      ),
    ),
    upload?.status === "demo" ? null : isSongPendingRelease() ? buildPendingReleaseCard() : buildReleaseSection(isRunning),
    upload?.status === "demo"
      ? createElement(
          "section",
          { class: "card outcome" },
          createElement("h2", {}, "Testmodus"),
          createElement("p", { class: "muted" }, `${upload.paths.length} Dateien würden hochgeladen:`),
          createElement("pre", { class: "manifest" }, JSON.stringify(upload.manifest, null, 2)),
          createElement(
            "button",
            {
              class: "button",
              type: "button",
              onclick: () => {
                state.upload = null;
                render();
              },
            },
            "Schließen",
          ),
        )
      : buildUploadCard(),
    buildPageNavigation({ canGoBack: !isRunning }),
  ];
}

function buildPendingReleaseCard() {
  return createElement(
    "section",
    { class: "card" },
    createElement("h2", {}, "Freigabe"),
    createElement("p", { class: "muted" }, describePendingSong(state.songName, parseServerTime(state.update.existingSong.release_at), isReleaseDelayActive())),
  );
}

function resetSong() {
  state.songName = null;
  state.files = [];
  state.folders = null;
  resetCheckState();
  state.folderError = null;
  state.checkError = null;
  inspectionCache.clear();
  stopPlayer();
  decodedAudio.clear();
  goToStep(0);
}

/** Nimmt den ausgelassenen [path] wieder auf und prüft neu */
function includePath(path) {
  state.excludedPaths.delete(path);
  runCheck();
}

function buildManifest() {
  if (state.update) return buildUpdateManifest();
  const checkResult = state.checkResult;
  return {
    category_id: state.categoryId,
    song_name: checkResult.song_name,
    release_at: state.release.mode === "date" ? createBerlinDate(state.release.date, releaseHour).toISOString() : null,
    publisher_name: checkPublisherName().name ?? null,
    publisher_url: checkPublisherUrl().url ?? null,
    count_ins: checkResult.count_ins.map(buildCountInManifestEntry),
    playbacks: checkResult.playbacks.map((playback) => buildPlaybackManifestEntry(playback, playback.path)),
    sheet_music: checkResult.sheet_music.map(buildSheetMusicManifestEntry),
  };
}

function buildUpdateManifest() {
  const checkResult = state.checkResult;
  const createChangedFilter = (describeChange) => (item) => describeChange(item).status !== "unchanged";
  return {
    song_id: state.update.songId,
    release_at: state.release.mode === "date" && !isSongPendingRelease() ? createBerlinDate(state.release.date, releaseHour).toISOString() : null,
    publisher_name: checkPublisherName().name ?? null,
    publisher_url: checkPublisherUrl().url ?? null,
    count_ins: checkResult.count_ins.filter(createChangedFilter(describeCountInChange)).map(buildCountInManifestEntry),
    playbacks: checkResult.playbacks
      .filter(createChangedFilter(describePlaybackChange))
      .map((playback) => buildPlaybackManifestEntry(playback, describePlaybackChange(playback).hasFileChanged ? playback.path : null)),
    sheet_music: checkResult.sheet_music.filter(createChangedFilter(describeSheetMusicChange)).map(buildSheetMusicManifestEntry),
  };
}

function buildPlaybackManifestEntry(playback, manifestPath) {
  const visibility = state.visibilityByPath.get(playback.path);
  return {
    path: manifestPath,
    type: playback.type,
    duration_ms: playback.duration_ms,
    instrument_mode: visibility.mode,
    instrument_ids: visibility.mode === "all" ? [] : [...visibility.ids].sort((left, right) => left - right),
    letters: playback.letters,
  };
}

/** Baut den Manifest-Eintrag eines Einzählers aus Pfad, Name und Länge */
function buildCountInManifestEntry(countIn) {
  return { path: countIn.path, name: countIn.name, duration_ms: countIn.duration_ms };
}

/** Baut den Manifest-Eintrag einer Notendatei aus Pfad, Stimme und Level */
function buildSheetMusicManifestEntry(sheetMusic) {
  return { path: sheetMusic.path, part_id: sheetMusic.part_id, level_id: sheetMusic.level_id };
}

function listManifestPaths(manifest) {
  return [
    ...manifest.count_ins.map((entry) => entry.path),
    ...manifest.playbacks.map((entry) => entry.path),
    ...manifest.sheet_music.map((entry) => entry.path),
  ].filter(Boolean);
}

function buildReleaseSection(isDisabled) {
  const earliestDay = findEarliestReleaseDay(isReleaseDelayActive());
  const release = state.release;
  const chooseMode = (mode) => {
    release.mode = mode;
    if (mode === "date" && release.date === "") release.date = earliestDay;
    if (mode === "date") release.month = release.date.slice(0, 7);
    render();
  };
  return createElement(
    "section",
    { class: `card release${release.mode === "date" ? " with-calendar" : ""}` },
    createElement(
      "div",
      { class: "release-options" },
      createElement("h2", {}, state.update ? "Freigabe der Änderungen" : "Freigabe"),
      createElement(
        "div",
        { class: "option-list", role: "group", "aria-label": "Freigabe" },
        [
          ["earliest", "Frühestmöglich", describeEarliestRelease(isReleaseDelayActive())],
          ["date", "An einem bestimmten Tag", release.mode === "date" && isReleaseDateValid() ? formatReleaseDay(release.date) : "im Kalender wählen"],
        ].map(([mode, label, detail]) =>
          createElement(
            "button",
            { type: "button", class: "option", disabled: isDisabled, "aria-pressed": String(release.mode === mode), onclick: () => chooseMode(mode) },
            createElement("span", { class: "option-dot", "aria-hidden": "true" }),
            createElement("span", { class: "option-text" }, createElement("span", { class: "option-label" }, label), createElement("span", { class: "option-detail" }, detail)),
          ),
        ),
      ),
      release.mode === "date" && !isReleaseDateValid() ? createElement("p", { class: "form-error" }, `Frühestens ${formatReleaseDay(earliestDay)}`) : null,
    ),
    release.mode === "date" ? buildReleaseCalendar(earliestDay, isDisabled) : null,
  );
}

function buildReleaseCalendar(earliestDay, isDisabled) {
  const release = state.release;
  const [year, month] = release.month.split("-").map(Number);
  const firstWeekday = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const berlinNow = splitBerlinDate(new Date());
  const today = formatDay(berlinNow.year, berlinNow.month, berlinNow.day);
  const monthTitle = new Intl.DateTimeFormat("de-DE", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1)));
  const showMonth = (day) => {
    release.month = day.slice(0, 7);
    render();
  };
  const selectDay = (day) => {
    release.date = day;
    release.month = day.slice(0, 7);
    render();
    root.querySelector(`.calendar-day[data-day="${day}"]`)?.focus();
  };
  const onKeyDown = (event) => {
    const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    const offset = offsets[event.key];
    const currentDay = event.target.dataset?.day;
    if (!offset || !currentDay) return;
    event.preventDefault();
    const targetDay = shiftDay(currentDay, offset);
    if (targetDay < earliestDay) return;
    if (targetDay.slice(0, 7) !== release.month) {
      release.month = targetDay.slice(0, 7);
      render();
    }
    root.querySelector(`.calendar-day[data-day="${targetDay}"]`)?.focus();
  };
  const firstOpenDay = earliestDay.startsWith(release.month) ? earliestDay : formatDay(year, month, 1);
  const focusDay = release.date.startsWith(release.month) ? release.date : firstOpenDay;
  const cells = [];
  for (let index = 0; index < firstWeekday; index++) cells.push(createElement("span", { class: "calendar-blank" }));
  for (let dayOfMonth = 1; dayOfMonth <= daysInMonth; dayOfMonth++) {
    const day = formatDay(year, month, dayOfMonth);
    const isSelected = day === release.date;
    cells.push(
      createElement(
        "button",
        {
          type: "button",
          class: `calendar-day${isSelected ? " selected" : ""}${day === today ? " today" : ""}`,
          "data-day": day,
          "aria-pressed": String(isSelected),
          "aria-label": formatReleaseDay(day),
          tabindex: day === focusDay ? "0" : "-1",
          disabled: isDisabled || day < earliestDay,
          onclick: () => selectDay(day),
        },
        String(dayOfMonth),
      ),
    );
  }
  const previousMonthStart = formatDay(year, month - 1, 1);
  const nextMonthStart = formatDay(year, month + 1, 1);
  return createElement(
    "div",
    { class: "calendar" },
    createElement(
      "div",
      { class: "calendar-head" },
      createElement("span", { class: "calendar-title" }, monthTitle),
      createElement(
        "span",
        { class: "calendar-nav" },
        createElement("button", { type: "button", class: "calendar-arrow", "aria-label": "Vorheriger Monat", disabled: isDisabled || previousMonthStart.slice(0, 7) < earliestDay.slice(0, 7), onclick: () => showMonth(previousMonthStart) }, "‹"),
        createElement("button", { type: "button", class: "calendar-arrow", "aria-label": "Nächster Monat", disabled: isDisabled, onclick: () => showMonth(nextMonthStart) }, "›"),
      ),
    ),
    createElement(
      "div",
      { class: "calendar-grid", role: "group", "aria-label": monthTitle, onkeydown: onKeyDown },
      weekdayNames.map((name) => createElement("span", { class: "calendar-weekday", "aria-hidden": "true" }, name)),
      cells,
    ),
  );
}

/** Verschiebt den Tag [day] im Format „JJJJ-MM-TT“ um [offset] Tage */
function shiftDay(day, offset) {
  const [year, month, dayOfMonth] = day.split("-").map(Number);
  return formatDay(year, month, dayOfMonth + offset);
}

function buildUploadCard() {
  const checkResult = state.checkResult;
  const upload = state.upload;
  const isRunning = upload?.status === "running";
  const blockingReasons = listBlockingReasons();
  const isOpen = (message) => message.severity === "error" || !state.confirmedWarnings.has(buildWarningKey(message));
  const invalidPlaybackCount = checkResult.playbacks.filter((playback) => !hasValidVisibility(playback)).length;
  const sections = [
    {
      title: "Allgemein",
      messages: listAreaMessages("overview").filter(isOpen),
      notes: state.update
        ? hasUpdateChanges()
          ? []
          : ["Keine Änderungen gegenüber dem Stand in der App"]
        : checkResult.playbacks.length === 0 && checkResult.sheet_music.length === 0
          ? ["Nichts zum Hochladen"]
          : [],
      renderRow: (message) => buildMessageRow(message, { shouldShowPath: true }),
    },
    {
      title: "Noten",
      step: 2,
      messages: listAreaMessages("sheetMusic").filter(isOpen),
      notes: listPublisherErrors().map((publisherError) => `Verlagsnoten: ${publisherError}`),
      renderRow: buildBlockerRow,
    },
    {
      title: "Playbacks",
      step: 3,
      messages: listAreaMessages("playbacks").filter(isOpen),
      notes: invalidPlaybackCount > 0 ? [`Instrument wählen bei ${formatCount(invalidPlaybackCount, "Playback", "Playbacks")}`] : [],
      renderRow: buildBlockerRow,
    },
    { title: "Freigabe", messages: [], notes: isReleaseDateValid() ? [] : ["Tag wählen (oben)"], renderRow: buildBlockerRow },
  ].filter((section) => section.messages.length > 0 || section.notes.length > 0);

  const openMessages = sections.flatMap((section) => section.messages);
  const errorCount = openMessages.filter((message) => message.severity === "error").length;
  const warningCount = openMessages.length - errorCount;
  const summary = [errorCount > 0 ? formatCount(errorCount, "Fehler", "Fehler") : null, warningCount > 0 ? `${formatCount(warningCount, "Warnung", "Warnungen")} offen` : null]
    .filter(Boolean)
    .join(" · ");
  const isReady = sections.length === 0;
  return createElement(
    "section",
    { class: "card upload" },
    createElement(
      "div",
      { class: "section-head" },
      createElement("h2", {}, "Hochladen"),
      isReady
        ? createElement("span", { class: "blockers-summary ready" }, "Bereit zum Hochladen")
        : summary
          ? createElement("span", { class: `blockers-summary${errorCount > 0 ? " error" : ""}` }, summary)
          : null,
    ),
    sections.map((section) =>
      createElement(
        "div",
        { class: "blocker-section" },
        createElement(
          "div",
          { class: "blocker-head" },
          createElement("h3", {}, section.title),
          section.step ? createElement("button", { class: "link", type: "button", onclick: () => goToStep(section.step) }, "→ zur Seite") : null,
        ),
        createElement(
          "ul",
          { class: "messages blocker-list" },
          section.step ? capBlockerItems(buildBlockerList(section.messages, section.renderRow)) : buildBlockerList(section.messages, section.renderRow),
          section.notes.map(buildBlockerNote),
        ),
      ),
    ),
    createElement(
      "div",
      { class: "upload-footer" },
      upload?.status === "failed"
        ? createElement(
            "div",
            { class: "form-error", role: "alert" },
            createElement("p", {}, upload.text),
            upload.fileMessages?.length ? createElement("ul", {}, upload.fileMessages.map((fileMessage) => createElement("li", {}, fileMessage))) : null,
          )
        : null,
      isRunning
        ? createElement(
            "div",
            { class: "progress", role: "progressbar", "aria-label": "Upload", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(upload.progress * 100)) },
            createElement("div", { class: "progress-bar", style: `width: ${Math.round(upload.progress * 100)}%` }),
            createElement("span", { class: "progress-label" }, `${Math.round(upload.progress * 100)} %`),
          )
        : null,
      createElement(
        "div",
        { class: "upload-action" },
        createElement(
          "button",
          { class: "button primary large", type: "button", disabled: blockingReasons.length > 0 || isRunning, onclick: startUpload },
          isRunning ? "Lädt hoch …" : isDemo ? "Manifest anzeigen" : state.update ? "Änderungen hochladen" : "Hochladen",
        ),
        blockingReasons.length > 0 ? createElement("span", { class: "muted small" }, "Erst die Punkte oben erledigen") : null,
      ),
    ),
  );
}

function listBlockingReasons() {
  const checkResult = state.checkResult;
  if (!checkResult) return [{ text: "Noch nicht geprüft", step: 1 }];
  const reasons = [];
  for (const [area, step, title] of [
    ["sheetMusic", 2, "Noten"],
    ["playbacks", 3, "Playbacks"],
    ["overview", 4, "Allgemein"],
  ]) {
    const counts = countAreaMessages(area);
    if (counts.errorCount > 0) reasons.push({ text: `${title}: ${formatCount(counts.errorCount, "Fehler", "Fehler")}`, step });
    if (counts.openWarningCount > 0) reasons.push({ text: `${title}: ${formatCount(counts.openWarningCount, "Warnung", "Warnungen")} offen`, step });
  }
  const invalidPlaybackCount = checkResult.playbacks.filter((playback) => !hasValidVisibility(playback)).length;
  if (invalidPlaybackCount > 0) {
    reasons.push({ text: `Instrument wählen bei ${formatCount(invalidPlaybackCount, "Playback", "Playbacks")}`, step: 3 });
  }
  for (const publisherError of listPublisherErrors()) {
    reasons.push({ text: `Verlagsnoten: ${publisherError}`, step: 2 });
  }
  if (!isReleaseDateValid()) {
    reasons.push({ text: "Freigabe: Tag wählen", step: 4 });
  }
  if (state.update) {
    if (!hasUpdateChanges()) reasons.push({ text: "Keine Änderungen", step: 0 });
  } else if (checkResult.playbacks.length === 0 && checkResult.sheet_music.length === 0) {
    reasons.push({ text: "Nichts zum Hochladen", step: 0 });
  }
  return reasons;
}

function buildBlockerRow(message) {
  return createElement(
    "li",
    { class: `message ${message.severity}` },
    createElement("span", { class: "message-icon", "aria-hidden": "true" }, message.severity === "warning" ? "!" : "×"),
    createElement(
      "div",
      { class: "message-body" },
      createElement(
        "p",
        { class: "message-text" },
        message.path ? createElement("span", { class: "blocker-file" }, getBaseName(message.path), message.line ? ` · Z. ${message.line}` : "") : null,
        message.text,
      ),
    ),
  );
}

function buildBlockerNote(text) {
  return createElement(
    "li",
    { class: "message note" },
    createElement("span", { class: "message-icon", "aria-hidden": "true" }, "·"),
    createElement("div", { class: "message-body" }, createElement("p", { class: "message-text" }, text)),
  );
}

function buildBlockerList(messages, renderRow) {
  const orderedMessages = orderMessages(messages);
  const countByGroupKey = countGroupKeys(orderedMessages);
  const shownKeys = new Set();
  const listItems = [];
  for (const message of orderedMessages) {
    const key = buildGroupKey(message);
    if (countByGroupKey.get(key) < minimumGroupSize) {
      listItems.push(renderRow(message));
      continue;
    }
    if (shownKeys.has(key)) continue;
    shownKeys.add(key);
    const groupMessages = orderedMessages.filter((candidate) => buildGroupKey(candidate) === key);
    listItems.push(
      createElement(
        "li",
        { class: `message ${message.severity} blocker-group` },
        createElement("span", { class: "message-icon", "aria-hidden": "true" }, message.severity === "warning" ? "!" : "×"),
        createElement(
          "details",
          { class: "message-body" },
          createElement("summary", {}, getOwnValue(groupTitles, message.code) ?? message.text, createElement("span", { class: "count" }, String(groupMessages.length))),
          createElement("ul", { class: "messages inline-messages" }, groupMessages.map(renderRow)),
        ),
      ),
    );
  }
  return listItems;
}

function capBlockerItems(listItems) {
  if (listItems.length <= blockerPreviewCount + 1) return listItems;
  return [
    ...listItems.slice(0, blockerPreviewCount),
    createElement(
      "li",
      { class: "blocker-more" },
      createElement("details", {}, createElement("summary", {}, `${listItems.length - blockerPreviewCount} weitere anzeigen`), createElement("ul", { class: "messages inline-messages" }, listItems.slice(blockerPreviewCount))),
    ),
  ];
}

function startUpload() {
  const manifest = buildManifest();
  const paths = listManifestPaths(manifest);
  if (isDemo) {
    state.upload = { status: "demo", manifest, paths };
    render();
    return;
  }
  const filesByPath = new Map(state.files.map((entry) => [entry.path, entry.file]));
  const formData = new FormData();
  formData.append("manifest", JSON.stringify(manifest));
  formData.append("paths", JSON.stringify(paths));
  for (const path of paths) formData.append("files", filesByPath.get(path), getBaseName(path));

  state.upload = { status: "running", progress: 0 };
  render();

  const isUpdate = state.update != null;
  const uploadRequest = new XMLHttpRequest();
  uploadRequest.open("POST", isUpdate ? "/api/update" : "/api/upload");
  uploadRequest.upload.addEventListener("progress", (event) => {
    if (!event.lengthComputable) return;
    state.upload.progress = event.loaded / event.total;
    updateProgress();
  });
  uploadRequest.addEventListener("load", () => {
    if (uploadRequest.status === 201) {
      let releaseAt = null;
      try {
        releaseAt = parseServerTime(JSON.parse(uploadRequest.responseText).release_at);
      } catch {
        releaseAt = null;
      }
      state.upload = { status: "done", releaseDay: getReleaseDay(), releaseAt, isUpdate, hasRowChanges: hasManifestRowChanges(manifest) };
      clearDraft();
    } else if (uploadRequest.status === 401) {
      state.upload = { status: "failed", text: "Nicht hochgeladen, weil die Anmeldung abgelaufen war. Bitte erneut hochladen." };
      render();
      renderLogin("Anmeldung abgelaufen. Bitte neu anmelden.");
      return;
    } else {
      let errorBody = null;
      try {
        errorBody = JSON.parse(uploadRequest.responseText);
      } catch {
        errorBody = null;
      }
      state.upload = { status: "failed", ...describeUploadError(errorBody, uploadRequest.status) };
    }
    render();
  });
  uploadRequest.addEventListener("error", () => {
    const wasFullySent = state.upload?.progress === 1;
    state.upload = { status: "failed", text: wasFullySent ? uploadErrors.database_unclear : "Keine Verbindung zum Server." };
    render();
  });
  uploadRequest.send(formData);
}

function describeUploadError(errorBody, status) {
  const errorCode = typeof errorBody?.error === "string" ? errorBody.error : null;
  if (errorCode === "unconvertible_mp3" || errorCode === "conversion_failed") {
    const failedFiles = Array.isArray(errorBody.files) ? errorBody.files : [];
    return { text: describeConversionHeading(failedFiles), fileMessages: failedFiles.map(describeConversionFailure) };
  }
  if (errorCode === "storage_rejected" && typeof errorBody.message === "string") {
    return { text: `Nicht hochgeladen. Der Speicher hat eine Datei abgelehnt: ${errorBody.message}.`, fileMessages: [] };
  }
  return { text: getOwnValue(uploadErrors, errorCode) ?? `Upload fehlgeschlagen (${status}).`, fileMessages: [] };
}

function describeConversionHeading(failedFiles) {
  const isSingleFile = failedFiles.length === 1;
  if (failedFiles.length > 0 && failedFiles.every((failedFile) => failedFile?.reason === "invalid_mp3")) {
    return isSingleFile ? "Nicht hochgeladen. Diese Datei ist keine gültige MP3-Datei:" : "Nicht hochgeladen. Diese Dateien sind keine gültigen MP3-Dateien:";
  }
  return isSingleFile
    ? "Nicht hochgeladen. Diese MP3 ließ sich nicht in konstante Bitrate umwandeln:"
    : "Nicht hochgeladen. Diese MP3s ließen sich nicht in konstante Bitrate umwandeln:";
}

function describeConversionFailure(failedFile) {
  const fileLabel = typeof failedFile?.path === "string" ? `„${getBaseName(failedFile.path)}“` : "Eine MP3";
  if (failedFile?.is_technical === true) return `${fileLabel}: gerade nicht umwandelbar. Später erneut versuchen.`;
  const reason = getOwnValue(conversionReasons, failedFile?.reason) ?? "Umwandlung gescheitert";
  const hint = getOwnValue(conversionHints, failedFile?.reason) ?? "Bitte als MP3 mit konstanter Bitrate (CBR) exportieren.";
  return `${fileLabel}: ${reason}. ${hint}`;
}

/** Gibt den gewählten Freigabetag zurück, bei „Frühestmöglich“ den frühesten oder null für sofort */
function getReleaseDay() {
  if (state.release.mode === "date") return state.release.date;
  return isReleaseDelayActive() ? findEarliestReleaseDay(true) : null;
}

/** Prüft, ob das Manifest Einzähler, Playbacks oder Noten ändert, nicht nur den Verlag */
function hasManifestRowChanges(manifest) {
  return manifest.count_ins.length + manifest.playbacks.length + manifest.sheet_music.length > 0;
}

function updateProgress() {
  const progressBar = document.querySelector(".progress-bar");
  const progressLabel = document.querySelector(".progress-label");
  if (!progressBar || !progressLabel) return;
  const percent = Math.round(state.upload.progress * 100);
  progressBar.style.width = `${percent}%`;
  progressBar.parentElement.setAttribute("aria-valuenow", String(percent));
  progressLabel.textContent = `${percent} %`;
}

// Start
window.addEventListener("resize", layOutTimelines);
document.fonts?.ready.then(layOutTimelines);
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible") return;
  await checkSession();
  refreshReference();
});
setInterval(() => {
  if (document.visibilityState === "visible") checkSession();
}, sessionCheckIntervalMilliseconds);

start();
