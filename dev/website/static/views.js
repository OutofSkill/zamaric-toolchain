// Bereiche Repo, Datenbank, Nachrichten und Server der Entwicklerseite.
// Jede render-Funktion bekommt ({ signal }) von app.js. Bricht das Signal ab
// (Bereichswechsel), stoppen Timer, Beobachter und laufende Anfragen. Zusätzlich
// gibt sie eine Aufräumfunktion zurück, die dasselbe tut.

// Eigene Dateien
import { createElement, describeError, describeTime, formatBytes, formatDate, renderMarkdown, request, showConfirmDialog } from "./app.js";
import { computeFindingKey, contentCheckNames, evaluateContent } from "./content_checks.js";

const svgNamespace = "http://www.w3.org/2000/svg"; // Namespace für SVG-Elemente
const backgroundJobPollMilliseconds = 1500; // Abstand der Abfragen während eines Hintergrund-Durchgangs
const backgroundJobRetryMilliseconds = 5000; // Wartezeit nach einem Netzfehler beim Abfragen
const maximumBackgroundJobFailures = 3; // Netzfehler in Folge, ab denen das Abfragen aufgibt
const fileCheckAbortReasons = { // Abbruchgründe der Dateiprüfungen als deutscher Text
  session_ended: "Session vorbei",
  unauthorized: "Anmeldung abgelaufen",
  forbidden: "kein Admin",
  database_failed: "Supabase nicht erreichbar",
  storage_failed: "Speicher nicht erreichbar",
  cancelled: "Container beendet",
  unexpected: "unerwarteter Fehler, siehe Log",
};
const mp3ConversionAbortReasons = { // Abbruchgründe der MP3-Umwandlung als deutscher Text
  ...fileCheckAbortReasons,
  storage_limit: "R2 wäre über 9,5 GB",
};
const mp3ConversionFailureReasons = { // Gründe, warum eine MP3 VBR bleibt, als deutscher Text
  sha256_missing: "ohne Prüfsumme",
  sha256_mismatch: "Prüfsumme weicht ab",
  file_missing: "fehlt in R2",
  storage_failed: "Speicher nicht erreichbar",
  invalid_mp3: "MP3 nicht lesbar",
  sample_rate_unsupported: "Abtastrate unter 32 kHz",
  gapless_unsupported: "Gapless-Angaben nicht übertragbar",
  too_short: "zu kurz zum Vergleichen",
  leading_audio_cut: "Anfang würde abgeschnitten",
  frame_count_mismatch: "zu wenige Frames",
  ffmpeg_failed: "ffmpeg fehlgeschlagen",
  ffmpeg_timeout: "ffmpeg länger als 5 min",
  output_mismatch: "Ergebnis nicht wie erwartet",
  offset_mismatch: "Zeitachse verschoben",
  length_mismatch: "Länge weicht ab",
  rehearsal_mark_beyond_end: "Buchstabe hinter dem Ende",
  invalid_conversion: "von der DB abgelehnt",
};
const unusedFilesHint = "Nur Upload-Tool-Dateien, älter als 1 Std. Ersetzte Dateien erst 24 Std. nach dem Ersetzen."; // Tooltip zu den unbenutzten Dateien
const latencyRefreshMilliseconds = 60 * 1000; // Abstand zum Neuladen der Antwortzeiten
const ciRefreshMilliseconds = 60 * 1000; // Abstand zum Nachsehen, solange ein CI-Lauf nicht fertig ist
const commitPageSize = 50; // Commits pro nachgeladener Seite
const defaultVisibleCronRunCount = 6; // Sichtbare Cron-Läufe, bevor die Höhe angeglichen ist
const languageColorSlotCount = 7; // Sprachen mit eigener Farbe, der Rest landet in „Andere“

const commitTypes = { // Commit-Arten nach Conventional Commits mit deutschem Namen
  feat: "Feature",
  fix: "Fix",
  docs: "Doku",
  refactor: "Umbau",
  chore: "Pflege",
  test: "Tests",
  style: "Stil",
  perf: "Tempo",
  ci: "CI",
  build: "Build",
  revert: "Zurück",
  other: "Sonstige",
};

const integrityChecks = { // Titel und Erklärung der Integritätsprüfungen aus der DB
  song_without_playback: {
    title: "Song ohne Playback",
    text: "Sichtbar, kein sichtbares Playback.",
  },
  letter_out_of_range: {
    title: "Buchstabe außerhalb des Playbacks",
    text: "Position vor 0:00 oder nach MP3-Ende.",
  },
  letter_count_in_other_song: {
    title: "Einzähler aus anderem Song",
    text: "Buchstabe nutzt Einzähler eines anderen Songs.",
  },
  count_in_unused: {
    title: "Einzähler ohne Buchstaben",
  },
  missing_sha256: {
    title: "Prüfsumme fehlt",
  },
  file_missing: {
    title: "Datei fehlt im Bucket",
  },
  file_unknown: {
    title: "Fremde Datei im Bucket",
    text: "Keine Zeile zeigt darauf, Aufräumen löscht sie nicht.",
  },
  file_empty: {
    title: "Leere Datei im Bucket",
    text: "0 Byte in R2.",
  },
  duplicate_file: {
    title: "Datei doppelt",
    text: "Gleiche Prüfsumme in mehreren Zeilen.",
  },
  release_overdue: {
    title: "Freigabe überfällig",
    text: "Über 2 Std. fällig, nicht übernommen.",
  },
  replaces_other_song: {
    title: "Ersetzt Zeile eines anderen Songs",
    text: "replaces_id zeigt auf anderen Song.",
  },
  invalid_duration: {
    title: "Ungültige Länge",
    text: "Länge ≤ 0.",
  },
  display_without_effect: {
    title: "Sichtbarkeit ohne Wirkung",
    text: "Für alle sichtbar, trotzdem Instrument-Einträge.",
  },
  category_empty: {
    title: "Leere Kategorie",
  },
  song_without_content: {
    title: "Song ohne Inhalt",
    text: "Weder Playbacks noch Noten, auch keine wartenden.",
  },
  duplicate_name_normalized: {
    title: "Name doppelt",
    text: "Gleich nach Unicode-Normalisierung, z. B. „ü“ in zwei Schreibweisen.",
  },
  name_not_normalized: {
    title: "Name nicht normalisiert",
    text: "Nicht in Unicode-Form NFC gespeichert.",
  },
  whitespace_in_name: {
    title: "Auffällige Leerzeichen",
    text: "Doppelte oder besondere Leerzeichen (z. B. geschütztes).",
  },
  default_level_missing: {
    title: "Level „Normal“ fehlt",
    text: "Die App erkennt Noten nur mit genau dieser Schreibweise als Normal.",
  },
};

const contentChecks = { // Titel und Erklärung der Inhaltsprüfungen aus content_checks.js
  ambiguous_type_instrument: {
    title: "Mehrdeutiges Instrument im Zusatz",
    text: "Familie statt genaues Instrument, z. B. „Saxophon“.",
  },
  duplicate_letter: {
    title: "Buchstabe doppelt",
    text: "Ohne D.S. oder D.C. dazwischen.",
  },
  unknown_type_instrument: {
    title: "Tippfehler im Zusatz",
    text: "Ähnlich wie ein Instrument, aber nicht gleich.",
  },
  visibility_differs_from_type: {
    title: "Sichtbarkeit passt nicht zum Zusatz",
    text: "Ein Instrument aus dem Zusatz sieht das Playback nicht.",
  },
  playback_without_letters: {
    title: "Playback ohne Buchstaben",
  },
  first_letter_not_at_start: {
    title: "Erster Buchstabe nicht bei 0:00",
  },
  count_in_tempo_mismatch: {
    title: "Einzähler im falschen Tempo",
    text: "Langsames Playback mit normalem Einzähler oder umgekehrt.",
  },
  letters_differ_between_variants: {
    title: "Varianten mit anderen Buchstaben",
    text: "Verglichen mit der Hauptvariante der Gruppe.",
  },
  letter_time_differs_between_variants: {
    title: "Buchstabe in Variante verschoben",
    text: "Mehr als 3 s neben der erwarteten Stelle.",
  },
  part_without_viewers: {
    title: "Stimme ohne Instrument",
    text: "Noten, die in der App niemand sieht.",
  },
};

const fileChecks = { // Titel und Erklärung der Dateiprüfungen aus /api/file-checks
  sha256_mismatch: {
    title: "Prüfsumme weicht ab",
    text: "Datei in R2 passt nicht zur Prüfsumme der Zeile.",
  },
  mp3_invalid: {
    title: "MP3 nicht lesbar oder andere Länge",
    text: "Mit mutagen gelesen, Länge mehr als 50 ms neben der DB.",
  },
  mp3_variable_bitrate: {
    title: "MP3 mit wechselnder Bitrate",
    text: "Frames mit mehr als einer Bitrate (VBR), Sprünge zu Buchstaben landen ungenau.",
  },
  pdf_invalid: {
    title: "PDF unvollständig",
    text: "Beginnt nicht mit %PDF oder ohne %%EOF am Ende.",
  },
};

const findingStates = { // Chip-Art und Text je Freigabe-Zustand eines Funds
  visible: ["muted", () => "sichtbar"],
  coming: ["warn", (day) => `kommt mit Freigabe ${day}`],
  fixed: ["ok", () => "wird mit Freigabe behoben"],
  waiting: ["muted", (day) => `wartet bis ${day}`],
};

const tableNames = { // Deutsche Namen der DB-Tabellen
  song: "Song",
  playback: "Playback",
  count_in: "Einzähler",
  sheet_music: "Noten",
  letter: "Buchstabe",
  display_playback: "Sichtbarkeit",
  category: "Kategorie",
  level: "Level",
  part: "Stimme",
};

const timeFormat = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit" }); // Uhrzeit wie 14:05
const dayFormat = new Intl.DateTimeFormat("de-DE", { weekday: "short", day: "2-digit", month: "2-digit" }); // Tag mit Wochentag ohne Jahr
const dayYearFormat = new Intl.DateTimeFormat("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" }); // Tag mit Wochentag und Jahr
const shortDayFormat = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit" }); // Tag und Monat ohne Wochentag und Jahr
const shortDateFormat = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" }); // Datum wie 04.12.2026
const monthFormat = new Intl.DateTimeFormat("de-DE", { month: "short" }); // Kurzer Monatsname für Achsen
const numberFormat = new Intl.NumberFormat("de-DE"); // Zahl mit deutschem Tausenderpunkt
const percentFormat = new Intl.NumberFormat("de-DE", { style: "percent", maximumFractionDigits: 1 }); // Prozentwert mit höchstens einer Nachkommastelle

let selectedRepoTab = "history"; // Zuletzt gewählter Reiter im Repo, bleibt über Bereichswechsel

// Laden und Fehler

class ViewError extends Error {
  constructor(code, status = null) {
    super(code);
    this.code = code; // Fehlercode wie in describeError
    this.status = status; // HTTP-Status oder null
  }
}

function createLifecycle(parentSignal = null) {
  const cleanups = [];
  const abortController = new AbortController();
  let isAlive = true;
  const life = {
    /** Ob der Bereich noch offen ist */
    get isAlive() {
      return isAlive;
    },
    /** Signal, das beim Aufräumen abbricht */
    get signal() {
      return abortController.signal;
    },
    /** Merkt [cleanup] für dispose() vor */
    addCleanup(cleanup) {
      cleanups.push(cleanup);
    },
    dispose() {
      if (!isAlive) return;
      isAlive = false;
      abortController.abort();
      for (const cleanup of cleanups.splice(0).reverse()) {
        try {
          cleanup();
        } catch {
          // Aufräumen darf das Verlassen eines Bereichs nie aufhalten
        }
      }
    },
  };
  if (parentSignal) {
    if (parentSignal.aborted) life.dispose();
    else parentSignal.addEventListener("abort", () => life.dispose(), { once: true });
  }
  return life;
}

/** Ersetzt den Inhalt von [element] durch [children], null und false fallen weg */
function fill(element, ...children) {
  element.replaceChildren(...children.flat(Infinity).filter((child) => child != null && child !== false));
}

// Lädt in einen Platzhalter. Beim Neuladen bleibt der alte Inhalt gedimmt stehen.
async function loadInto(slot, life, path, render) {
  const hasPreviousContent = slot.childElementCount > 0 && !slot.querySelector(":scope > .loading, :scope > .error-box");
  if (hasPreviousContent) slot.classList.add("view-refreshing");
  else fill(slot, createLoadingView());
  slot.setAttribute("aria-busy", "true");
  try {
    const data = await load(path, life);
    if (!life.isAlive) return null;
    fill(slot, render(data));
    return data;
  } catch (error) {
    if (!life.isAlive) return null;
    fill(slot, createErrorView(error, () => loadInto(slot, life, path, render)));
    return null;
  } finally {
    slot.classList.remove("view-refreshing");
    slot.removeAttribute("aria-busy");
  }
}

// request() aus app.js liefert die gelesenen Daten. Eine Response wird zur Sicherheit auch verstanden.
async function load(path, life, options = {}) {
  let requestResult;
  try {
    requestResult = await request(path, { ...options, signal: life.signal });
  } catch (error) {
    throw normalizeError(error);
  }
  if (typeof Response !== "undefined" && requestResult instanceof Response) {
    if (requestResult.status === 204) return null;
    let body = null;
    try {
      body = await requestResult.json();
    } catch {
      body = null;
    }
    if (!requestResult.ok) throw new ViewError(body?.error ?? "unknown", requestResult.status);
    return body;
  }
  return requestResult ?? null;
}

function normalizeError(error) {
  if (isSessionExpired(error) || error instanceof ViewError || error?.name === "AbortError") return error;
  if (typeof error?.code === "string") return new ViewError(error.code, error.status ?? null);
  if (error instanceof TypeError) return new ViewError("network");
  return new ViewError("unknown");
}

/** Prüft, ob [error] ein SessionExpired aus app.js ist */
function isSessionExpired(error) {
  return error?.name === "SessionExpired" || error?.constructor?.name === "SessionExpired";
}

/** Erzeugt die Ladeanzeige mit [text] */
function createLoadingView(text = "Lädt …") {
  return createElement("p", { class: "loading", role: "status" }, text);
}

function createErrorView(error, onRetry) {
  return createElement(
    "div",
    { class: "error-box", role: "alert" },
    createElement("p", {}, describeViewError(error)),
    onRetry ? createElement("button", { class: "button small", type: "button", onclick: onRetry }, "Erneut versuchen") : null,
  );
}

/** Gibt den deutschen Fehlertext zu [error] zurück, eine abgelaufene Session zählt als unauthorized */
function describeViewError(error) {
  if (isSessionExpired(error)) return describeError("unauthorized");
  return describeError(error?.code ?? "unknown");
}

/** Erzeugt den Leerzustand mit [title], optionalem [text] und optionaler [action] */
function createEmptyView(title, text, action = null) {
  return createElement("div", { class: "empty" }, createElement("p", { class: "view-empty-title" }, title), text ? createElement("p", { class: "muted" }, text) : null, action);
}

// Bausteine

function createPanel({ title, actions = null, isWide = false, className = "", headingLevel = 2 }, ...children) {
  return createElement(
    "section",
    { class: `panel${isWide ? " view-wide" : ""}${className ? ` ${className}` : ""}` },
    createElement("div", { class: "panel-head" }, createElement(`h${headingLevel}`, {}, title), actions ? createElement("div", { class: "view-panel-actions" }, actions) : null),
    ...children,
  );
}

/**
 * Erzeugt die Seitenüberschrift nur für Screenreader
 * Der Bereich steht schon in der Navigation.
 */
function createPageTitle(title) {
  return createElement("h1", { class: "visually-hidden" }, title);
}

/** Erzeugt einen Status-Chip mit Symbol für [kind] (ok, error, warn, muted) */
function createStatusChip(kind, label) {
  const symbols = { ok: "✓", error: "✕", warn: "!", muted: "•" };
  return createElement("span", { class: `chip ${kind}` }, createElement("span", { class: "view-chip-symbol", "aria-hidden": "true" }, symbols[kind] ?? "•"), label);
}

function createTable(headers, rows, className = "") {
  return createElement(
    "div",
    { class: "view-table-scroll" },
    createElement(
      "table",
      { class: `table${className ? ` ${className}` : ""}` },
      createElement("thead", {}, createElement("tr", {}, headers.map((header) => createElement("th", { scope: "col", class: header.isNumeric ? "view-numeric" : null }, header.label ?? header)))),
      createElement("tbody", {}, rows),
    ),
  );
}

/** Erzeugt eine Tabellenzelle, rechtsbündig mit [isNumeric], in Festbreitenschrift mit [isMonospace] */
function createCell(content, { isNumeric = false, isMonospace = false, className = "" } = {}) {
  const classes = [isNumeric ? "view-numeric" : "", isMonospace ? "mono" : "", className].filter(Boolean).join(" ");
  return createElement("td", { class: classes || null }, content);
}

/** Erzeugt eine Kachel mit [label] als Begriff und [value] als Wert */
function createTile(label, value) {
  return createElement("div", { class: "view-tile" }, createElement("dt", {}, label), createElement("dd", {}, value));
}

/**
 * Erzeugt eine Kachelreihe ohne halb leere letzte Reihe
 * Die Spaltenzahl teilt die Kachelzahl (über Container-Abfragen in views.css).
 */
function createTileRow(tiles) {
  return createElement("div", { class: "view-tiles-host" }, createElement("dl", { class: `view-tiles view-tiles-${tiles.length}` }, tiles));
}

function createTimeElement(iso, { isRelative = true } = {}) {
  const date = parseDate(iso);
  if (!date) return createElement("span", { class: "muted" }, "–");
  return createElement("time", { datetime: date.toISOString(), title: formatDate(iso) }, isRelative ? describeTime(iso) : formatDate(iso));
}

function parseDate(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatDuration(startIso, endIso) {
  const startDate = parseDate(startIso);
  const endDate = parseDate(endIso);
  if (!startDate || !endDate) return "–";
  const seconds = Math.max(0, Math.round((endDate - startDate) / 1000));
  if (seconds < 1) return "< 1 s";
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${String(seconds % 60).padStart(2, "0")} s`;
}

function groupByDay(entries, readDate) {
  const groups = [];
  for (const entry of entries) {
    const date = parseDate(readDate(entry));
    const dayKey = date ? formatDayKey(date) : "unknown";
    let group = groups.at(-1);
    if (!group || group.key !== dayKey) {
      group = { key: dayKey, title: date ? formatDayTitle(date) : "Ohne Datum", entries: [] };
      groups.push(group);
    }
    group.entries.push(entry);
  }
  return groups;
}

function formatDayTitle(date) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (formatDayKey(date) === formatDayKey(today)) return "Heute";
  if (formatDayKey(date) === formatDayKey(yesterday)) return "Gestern";
  return (date.getFullYear() === today.getFullYear() ? dayFormat : dayYearFormat).format(date);
}

/** Gibt den Tag von [date] in Ortszeit als JJJJ-MM-TT zurück */
function formatDayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Gibt [count] mit Einzahl- oder Mehrzahlwort zurück, z. B. „3 Dateien“ */
function formatPlural(count, singular, plural) {
  return `${numberFormat.format(count)} ${count === 1 ? singular : plural}`;
}

// Diagramme

function createSvgElement(tag, attributes = {}, ...children) {
  const element = document.createElementNS(svgNamespace, tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value == null || value === false) continue;
    element.setAttribute(name, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

function computeNiceTicks(maximum, tickCount = 4) {
  if (!(maximum > 0)) return [0, 1];
  const roughStep = maximum / tickCount;
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const step = [1, 2, 2.5, 5, 10].map((factor) => factor * magnitude).find((candidate) => candidate >= roughStep) ?? 10 * magnitude;
  const ticks = [];
  for (let tickValue = 0; tickValue <= maximum + step * 0.001; tickValue += step) ticks.push(Math.round(tickValue * 1000) / 1000);
  if (ticks.at(-1) < maximum) ticks.push(ticks.at(-1) + step);
  return ticks;
}

function createTooltipLayer(frame) {
  const tooltip = createElement("div", { class: "viz-tooltip", role: "status", "aria-live": "polite", hidden: true });
  frame.append(tooltip);
  return {
    show(x, y, tooltipRows) {
      fill(
        tooltip,
        tooltipRows.map((row) =>
          createElement(
            "div",
            { class: "viz-tooltip-row" },
            row.keyClass ? createElement("span", { class: `viz-key ${row.keyClass}`, "aria-hidden": "true" }) : null,
            createElement("strong", {}, row.primaryText),
            row.label ? createElement("span", { class: "viz-tooltip-label" }, row.label) : null,
          ),
        ),
      );
      tooltip.hidden = false;
      const frameWidth = frame.clientWidth;
      const tooltipWidth = tooltip.offsetWidth;
      // Rechts vom Punkt, wenn Platz ist, sonst links davon
      const left = x + 12 + tooltipWidth <= frameWidth - 8 ? x + 12 : x - tooltipWidth - 12;
      tooltip.style.left = `${Math.max(8, left)}px`;
      tooltip.style.top = `${Math.max(4, y - tooltip.offsetHeight - 8)}px`;
    },
    /** Blendet den Tooltip aus */
    hide() {
      tooltip.hidden = true;
    },
  };
}

// Ein Tab-Halt pro Diagramm: Zeiger und Pfeiltasten wählen einen Datenpunkt
function attachIndexedPointer(overlay, count, findIndexAt, onSelect, onLeave) {
  let selectedIndex = null;
  /** Wählt [index], begrenzt auf die vorhandenen Datenpunkte */
  const selectIndex = (index) => {
    selectedIndex = Math.max(0, Math.min(count - 1, index));
    onSelect(selectedIndex);
  };
  overlay.addEventListener("pointermove", (event) => {
    const overlayBox = overlay.getBoundingClientRect();
    selectIndex(findIndexAt(event.clientX - overlayBox.left));
  });
  overlay.addEventListener("pointerleave", () => {
    if (document.activeElement !== overlay) onLeave();
  });
  overlay.addEventListener("focus", () => selectIndex(selectedIndex ?? count - 1));
  overlay.addEventListener("blur", onLeave);
  overlay.addEventListener("keydown", (event) => {
    const steps = { ArrowRight: 1, ArrowLeft: -1, PageUp: -10, PageDown: 10 };
    if (event.key === "Home") selectIndex(0);
    else if (event.key === "End") selectIndex(count - 1);
    else if (event.key in steps) selectIndex((selectedIndex ?? count - 1) + steps[event.key]);
    else if (event.key === "Escape") return onLeave();
    else return;
    event.preventDefault();
  });
}

// Zeichnet neu, wenn sich die Breite ändert
function createResponsiveChart(frame, life, draw) {
  let lastWidth = 0;
  let animationFrameId = 0;
  const redraw = () => {
    const width = Math.round(frame.clientWidth);
    if (!width || width === lastWidth) return;
    lastWidth = width;
    draw(width);
  };
  const resizeObserver = new ResizeObserver(() => {
    cancelAnimationFrame(animationFrameId);
    animationFrameId = requestAnimationFrame(redraw);
  });
  resizeObserver.observe(frame);
  life.addCleanup(() => {
    resizeObserver.disconnect();
    cancelAnimationFrame(animationFrameId);
  });
  requestAnimationFrame(redraw);
  return {
    /** Zeichnet sofort neu, auch bei gleicher Breite */
    forceRedraw() {
      lastWidth = 0;
      redraw();
    },
  };
}

// Repo

export function renderRepo(container, { signal } = {}) {
  const life = createLifecycle(signal);
  let tabLife = null;
  const body = createElement("div", { class: "repo-body", role: "tabpanel" });
  const tabs = [
    ["history", "Verlauf"],
    ["stats", "Statistik"],
    ["readme", "README"],
    ["ci", "GitHub"],
  ];
  const tabSlot = createElement("div", {});

  const showTab = (id) => {
    selectedRepoTab = id;
    tabLife?.dispose();
    tabLife = createLifecycle();
    fill(tabSlot, createSubTabs(tabs, id, showTab, "Repo-Bereiche"));
    body.setAttribute("aria-labelledby", `view-tab-${id}`);
    const tabRenderers = { history: renderHistoryTab, stats: renderStatisticsTab, readme: renderReadmeTab, ci: renderCiTab };
    (tabRenderers[id] ?? renderHistoryTab)(body, tabLife);
  };

  fill(container, createElement("div", { class: "page repo-page" }, createPageTitle("Repo"), tabSlot, body));
  showTab(tabs.some(([id]) => id === selectedRepoTab) ? selectedRepoTab : "history");
  life.addCleanup(() => tabLife?.dispose());
  return () => life.dispose();
}

function createSubTabs(tabs, selectedId, onSelect, label) {
  const buttons = tabs.map(([id, title]) =>
    createElement(
      "button",
      {
        class: "tab view-tab",
        type: "button",
        role: "tab",
        id: `view-tab-${id}`,
        "aria-selected": id === selectedId ? "true" : "false",
        tabindex: id === selectedId ? "0" : "-1",
        onclick: () => onSelect(id),
      },
      title,
    ),
  );
  const tabList = createElement("div", { class: "tabs view-tabs", role: "tablist", "aria-label": label }, buttons);
  tabList.addEventListener("keydown", (event) => {
    const index = tabs.findIndex(([id]) => id === selectedId);
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (step == null) return;
    event.preventDefault();
    const nextId = tabs[(index + step + tabs.length) % tabs.length][0];
    onSelect(nextId);
    tabList.querySelector(`#view-tab-${nextId}`)?.focus();
  });
  return tabList;
}

function renderHistoryTab(body, life) {
  const historyState = { commits: [], total: 0, head: null, fetchedAt: null, isLoading: false, error: null };
  const summaryLine = createElement("p", { class: "muted repo-meta" });
  const timelineSlot = createElement("div", { class: "repo-timeline-wrap" });
  const footer = createElement("div", { class: "repo-more" });
  fill(body, createPanel({ title: "Commits", actions: summaryLine, isWide: true }, timelineSlot, footer));

  const drawHistory = () => {
    fill(
      summaryLine,
      historyState.total ? `${formatPlural(historyState.total, "Commit", "Commits")} · ` : null,
      "gepullt ",
      historyState.fetchedAt ? createTimeElement(historyState.fetchedAt) : createElement("span", {}, "unbekannt"),
    );
    if (!historyState.commits.length) {
      fill(timelineSlot, historyState.isLoading ? createLoadingView() : historyState.error ? createErrorView(historyState.error, () => loadPage(true)) : createEmptyView("Noch keine Commits", null));
    } else {
      const authorCounts = new Map();
      for (const commit of historyState.commits) authorCounts.set(commit.author, (authorCounts.get(commit.author) ?? 0) + 1);
      const mainAuthor = authorCounts.size > 1 ? [...authorCounts].sort((left, right) => right[1] - left[1])[0][0] : null;
      fill(
        timelineSlot,
        createElement(
          "ol",
          { class: "repo-timeline" },
          groupByDay(historyState.commits, (commit) => commit.date).map((group) =>
            createElement(
              "li",
              { class: "repo-day" },
              createElement("h3", { class: "repo-day-title" }, group.title),
              createElement("ol", { class: "repo-commits" }, group.entries.map((commit) => createCommitItem(commit, mainAuthor))),
            ),
          ),
        ),
      );
    }
    const hasMore = historyState.commits.length < historyState.total;
    fill(
      footer,
      historyState.commits.length && historyState.error ? createErrorView(historyState.error, () => loadPage(false)) : null,
      hasMore
        ? createElement(
            "button",
            { class: "button", type: "button", disabled: historyState.isLoading, onclick: () => loadPage(false) },
            historyState.isLoading ? "Lädt …" : `Mehr laden (${numberFormat.format(historyState.total - historyState.commits.length)})`,
          )
        : null,
    );
  };

  const loadPage = async (isReload) => {
    if (historyState.isLoading) return;
    historyState.isLoading = true;
    historyState.error = null;
    if (isReload) timelineSlot.classList.add("view-refreshing");
    drawHistory();
    try {
      const skip = isReload ? 0 : historyState.commits.length;
      const page = await load(`/api/git/commits?skip=${skip}&limit=${commitPageSize}`, life);
      if (!life.isAlive) return;
      const commits = page?.commits ?? [];
      // Hat sich HEAD zwischendurch geändert, passt die Seite nicht mehr an die alte Liste
      if (!isReload && historyState.head && page?.head !== historyState.head) {
        historyState.isLoading = false;
        return loadPage(true);
      }
      historyState.commits = isReload ? commits : historyState.commits.concat(commits);
      historyState.total = page?.total ?? historyState.commits.length;
      historyState.head = page?.head ?? null;
      historyState.fetchedAt = page?.fetched_at ?? null;
    } catch (error) {
      if (!life.isAlive) return;
      historyState.error = error;
    } finally {
      historyState.isLoading = false;
      timelineSlot.classList.remove("view-refreshing");
    }
    if (life.isAlive) drawHistory();
  };

  loadPage(true);
}

// Der Autor steht nur in der Zeile, wenn er nicht der häufigste ist
function createCommitItem(commit, mainAuthor) {
  const shouldShowAuthor = mainAuthor != null && commit.author !== mainAuthor;
  const subject = parseCommitSubject(commit.subject);
  return createElement(
    "li",
    { class: "repo-commit" },
    createElement("span", { class: "repo-dot", "aria-hidden": "true" }),
    createElement(
      "div",
      { class: "repo-commit-main" },
      createElement(
        "p",
        { class: "repo-commit-subject" },
        subject.type ? createElement("span", { class: `chip repo-type repo-type-${subject.type}` }, commitTypes[subject.type]) : null,
        subject.scope ? createElement("span", { class: "repo-scope muted" }, subject.scope) : null,
        subject.isBreaking ? createElement("span", { class: "chip warn" }, "Bruch") : null,
        createElement("span", {}, subject.text),
      ),
      createElement(
        "p",
        { class: "repo-commit-meta muted" },
        shouldShowAuthor ? createElement("span", { class: "repo-author" }, commit.author) : null,
        createElement("span", { class: "mono repo-hash", title: commit.hash }, commit.short ?? String(commit.hash ?? "").slice(0, 7)),
        createElement("span", { class: "repo-clock" }, createClockElement(commit.date)),
        createElement("span", { class: "repo-files" }, commit.files != null ? formatPlural(commit.files, "Datei", "Dateien") : ""),
        createElement(
          "span",
          { class: "mono repo-diff", "aria-label": `${commit.insertions ?? 0} Zeilen hinzu, ${commit.deletions ?? 0} Zeilen entfernt` },
          createElement("span", { class: "repo-added" }, `+${numberFormat.format(commit.insertions ?? 0)}`),
          " ",
          createElement("span", { class: "repo-removed" }, `−${numberFormat.format(commit.deletions ?? 0)}`),
        ),
      ),
      commit.body?.trim() ? createElement("details", { class: "repo-commit-body" }, createElement("summary", {}, "Beschreibung"), createElement("p", {}, commit.body.trim())) : null,
    ),
  );
}

function parseCommitSubject(subject) {
  const match = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.*)$/.exec(subject ?? "");
  if (!match) return { type: null, scope: null, isBreaking: false, text: subject ?? "" };
  const commitType = match[1].toLowerCase();
  return { type: commitTypes[commitType] ? commitType : null, scope: match[2] || null, isBreaking: Boolean(match[3]), text: match[4] || subject };
}

function createClockElement(iso) {
  const date = parseDate(iso);
  if (!date) return createElement("span", { class: "muted" }, "–");
  return createElement("time", { datetime: date.toISOString(), title: formatDate(iso) }, timeFormat.format(date));
}

function renderStatisticsTab(body, life) {
  const slot = createElement("div", {});
  fill(body, slot);

  const drawStatistics = (statistics) => {
    const totalLines = (statistics.languages ?? []).reduce((sum, languageEntry) => sum + languageEntry.lines, 0);
    const totalFiles = (statistics.languages ?? []).reduce((sum, languageEntry) => sum + languageEntry.files, 0);
    const authors = [...(statistics.authors ?? [])].sort((left, right) => right.commits - left.commits);
    const authorText = authors.map((author) => `${author.name} ${numberFormat.format(author.commits)}`).join(" · ");
    // Autoren als sechste Kachel statt eines fast leeren eigenen Panels: 6 Kacheln teilen sich sauber in 6, 3 oder 2 Spalten
    const tiles = createTileRow([
      createTile("Commits", numberFormat.format(statistics.total_commits ?? 0)),
      createTile("Zeilen", numberFormat.format(totalLines)),
      createTile("Dateien", numberFormat.format(totalFiles)),
      createTile("Erster Commit", parseDate(statistics.first_commit_at) ? shortDateFormat.format(parseDate(statistics.first_commit_at)) : "–"),
      createTile("Letzter Commit", describeTime(statistics.last_commit_at)),
      createTile("Autoren", createElement("span", { title: authorText }, numberFormat.format(authors.length), authors.length ? createElement("small", { class: "muted view-tile-detail" }, authorText) : null)),
    ]);
    const weeks = statistics.weeks ?? [];
    const commitTypeCounts = [...(statistics.types ?? [])].sort((left, right) => right.commits - left.commits);
    const hotFiles = statistics.hot_files ?? [];
    return createElement(
      "div",
      { class: "grid" },
      createElement("div", { class: "view-wide" }, tiles),
      createPanel(
        { title: "Commits pro Woche", isWide: true },
        weeks.some((week) => week.commits > 0) ? createWeekChart(weeks, life) : createEmptyView("Keine Commits im letzten Jahr", null),
      ),
      // Ähnlich hohe Panels nebeneinander, die Liste füllt die Höhe ihres Panels
      createPanelPair(
        createPanel({ title: "Zeilen nach Sprache" }, statistics.languages?.length ? createLanguageChart(statistics.languages) : createEmptyView("Keine Dateien", null)),
        createPanel(
          { title: "Commit-Arten" },
          commitTypeCounts.length
            ? createBarList(commitTypeCounts, {
                readLabel: (commitTypeCount) => commitTypes[commitTypeCount.type] ?? commitTypeCount.type,
                readValue: (commitTypeCount) => commitTypeCount.commits,
                formatValue: (commitTypeCount) => numberFormat.format(commitTypeCount.commits),
                shouldFill: true,
              })
            : createEmptyView("Keine Commits", null),
        ),
      ),
      createPanel(
        { title: "Meistgeändert (90 Tage)", isWide: true },
        hotFiles.length
          ? createBarList(hotFiles, {
              readLabel: (hotFile) => hotFile.path,
              readValue: (hotFile) => hotFile.changes,
              formatValue: (hotFile) => numberFormat.format(hotFile.changes),
              isMonospace: true,
              className: "viz-barlist-paths",
            })
          : createEmptyView("Keine Änderungen", null),
      ),
    );
  };

  loadInto(slot, life, "/api/git/stats", drawStatistics);
}

function createWeekChart(allWeeks, life) {
  // Wochen vor dem ersten Commit wären nur leere Fläche
  const firstActiveIndex = allWeeks.findIndex((week) => week.commits > 0);
  const weeks = firstActiveIndex > 0 ? allWeeks.slice(firstActiveIndex) : allWeeks;
  const frame = createElement("div", { class: "viz-frame" });
  const chartSlot = createElement("div", {});
  frame.append(chartSlot);
  const tooltip = createTooltipLayer(frame);
  const totalCommits = weeks.reduce((sum, week) => sum + week.commits, 0);

  createResponsiveChart(frame, life, (width) => {
    const height = 200;
    const margin = { top: 12, right: 8, bottom: 26, left: 32 };
    const plotWidth = Math.max(10, width - margin.left - margin.right);
    const plotHeight = height - margin.top - margin.bottom;
    const ticks = computeNiceTicks(Math.max(1, ...weeks.map((week) => week.commits)), 4);
    const maximum = ticks.at(-1);
    const bandWidth = plotWidth / Math.max(1, weeks.length);
    const barWidth = Math.max(1, Math.min(24, bandWidth - 2));
    /** Rechnet eine Commit-Zahl in die y-Koordinate um */
    const computeY = (commitCount) => margin.top + plotHeight - (commitCount / maximum) * plotHeight;

    const grid = ticks.map((tick) =>
      createSvgElement(
        "g",
        {},
        createSvgElement("line", { class: tick === 0 ? "viz-baseline" : "viz-grid", x1: margin.left, x2: width - margin.right, y1: computeY(tick), y2: computeY(tick) }),
        createSvgElement("text", { class: "viz-axis-label", x: margin.left - 6, y: computeY(tick), "text-anchor": "end", "dominant-baseline": "middle" }, numberFormat.format(tick)),
      ),
    );

    // Monatsnamen nur mit genug Abstand, sonst überlappen sie auf schmalen Bildschirmen
    const monthLabels = [];
    const minimumLabelGap = 34;
    let lastMonth = null;
    let lastLabelX = -Infinity;
    weeks.forEach((week, index) => {
      const weekStart = parseDate(week.week_start);
      if (!weekStart) return;
      const month = weekStart.getMonth();
      if (month !== lastMonth) {
        const x = margin.left + bandWidth * index;
        if (lastMonth !== null && x - lastLabelX >= minimumLabelGap && x <= width - margin.right - 20) {
          monthLabels.push(createSvgElement("text", { class: "viz-axis-label", x, y: height - 8, "text-anchor": "start" }, monthFormat.format(weekStart)));
          lastLabelX = x;
        }
        lastMonth = month;
      }
    });

    const bars = weeks.map((week, index) => {
      const x = margin.left + bandWidth * index + (bandWidth - barWidth) / 2;
      const top = computeY(week.commits);
      return createSvgElement("path", { class: "viz-bar", d: buildColumnPath(x, top, barWidth, margin.top + plotHeight - top), "data-index": index });
    });

    const highlight = createSvgElement("rect", { class: "viz-band-highlight", x: 0, y: margin.top, width: bandWidth, height: plotHeight, visibility: "hidden" });
    const overlay = createSvgElement("rect", {
      class: "viz-overlay",
      x: margin.left,
      y: margin.top,
      width: plotWidth,
      height: plotHeight,
      tabindex: "0",
      role: "img",
      "aria-label": `Commits pro Woche, ${weeks.length} Wochen, zusammen ${totalCommits}. Pfeiltasten wählen eine Woche.`,
    });
    const chart = createSvgElement(
      "svg",
      { class: "viz-svg", width, height, viewBox: `0 0 ${width} ${height}` },
      grid,
      highlight,
      bars,
      monthLabels,
      overlay,
    );
    fill(chartSlot, chart);

    attachIndexedPointer(
      overlay,
      weeks.length,
      (x) => Math.floor(x / bandWidth),
      (index) => {
        const week = weeks[index];
        const weekStart = parseDate(week.week_start);
        highlight.setAttribute("x", String(margin.left + bandWidth * index));
        highlight.setAttribute("visibility", "visible");
        tooltip.show(margin.left + bandWidth * index + bandWidth / 2, computeY(week.commits), [
          { primaryText: formatPlural(week.commits, "Commit", "Commits"), label: weekStart ? `Woche ab ${shortDayFormat.format(weekStart)}` : "" },
        ]);
      },
      () => {
        highlight.setAttribute("visibility", "hidden");
        tooltip.hide();
      },
    );
  });

  const tableView = createElement(
    "details",
    { class: "viz-table-toggle" },
    createElement("summary", {}, "Als Tabelle"),
    createTable(
      ["Woche ab", { label: "Commits", isNumeric: true }],
      [...weeks].reverse().map((week) =>
        createElement("tr", {}, createCell(parseDate(week.week_start) ? shortDayFormat.format(parseDate(week.week_start)) : "–"), createCell(numberFormat.format(week.commits), { isNumeric: true })),
      ),
    ),
  );
  return [frame, tableView];
}

// Säule mit 4 px runder Oberkante, unten eckig auf der Grundlinie
function buildColumnPath(x, y, width, height) {
  if (height <= 0) return "";
  const radius = Math.min(4, height, width / 2);
  return [
    `M${x},${y + height}`,
    `V${y + radius}`,
    `Q${x},${y} ${x + radius},${y}`,
    `H${x + width - radius}`,
    `Q${x + width},${y} ${x + width},${y + radius}`,
    `V${y + height}`,
    "Z",
  ].join(" ");
}

/** Stellt zwei Panels gleich breit über die ganze Zeile, damit das Raster nie halb leer bleibt */
function createPanelPair(...panels) {
  return createElement("div", { class: "view-pair" }, ...panels);
}

function createLanguageChart(languages) {
  // "Andere" vom Server landet immer im grauen Rest, nie auf einem Farbplatz
  const sortedLanguages = languages.filter((languageEntry) => languageEntry.language !== "Andere").sort((left, right) => right.lines - left.lines);
  const shownLanguages = sortedLanguages.slice(0, languageColorSlotCount);
  const restLanguages = sortedLanguages.slice(languageColorSlotCount).concat(languages.filter((languageEntry) => languageEntry.language === "Andere"));
  if (restLanguages.length) {
    shownLanguages.push({
      language: "Andere",
      files: restLanguages.reduce((sum, languageEntry) => sum + languageEntry.files, 0),
      lines: restLanguages.reduce((sum, languageEntry) => sum + languageEntry.lines, 0),
      isOther: true,
    });
  }
  const totalLines = shownLanguages.reduce((sum, languageEntry) => sum + languageEntry.lines, 0);
  const languagesWithLines = shownLanguages.filter((languageEntry) => languageEntry.lines > 0);
  /** Gibt die Farbklasse für [languageEntry] an Stelle [index] zurück, „Andere“ immer grau */
  const formatSlotClass = (languageEntry, index) => (languageEntry.isOther ? "viz-series-other" : `viz-series-${index + 1}`);

  const frame = createElement("div", { class: "viz-frame" });
  const tooltip = createTooltipLayer(frame);
  const segmentedBar = createElement(
    "div",
    { class: "viz-segmented", role: "group", "aria-label": "Zeilen pro Sprache" },
    languagesWithLines.map((languageEntry, index) => {
      const share = totalLines ? languageEntry.lines / totalLines : 0;
      const label = `${languageEntry.language}: ${numberFormat.format(languageEntry.lines)} Zeilen, ${percentFormat.format(share)}`;
      const segment = createElement(
        "div",
        {
          class: `viz-segment ${formatSlotClass(languageEntry, index)}`,
          style: `flex-grow: ${languageEntry.lines}`,
          tabindex: "0",
          role: "img",
          "aria-label": label,
        },
        share >= 0.09 ? createElement("span", { class: "viz-segment-label" }, percentFormat.format(share)) : null,
      );
      const showTooltip = () => {
        const frameBox = frame.getBoundingClientRect();
        const segmentBox = segment.getBoundingClientRect();
        tooltip.show(segmentBox.left - frameBox.left + segmentBox.width / 2, segmentBox.top - frameBox.top, [
          { primaryText: `${numberFormat.format(languageEntry.lines)} Zeilen`, label: `${languageEntry.language} · ${percentFormat.format(share)}`, keyClass: formatSlotClass(languageEntry, index) },
        ]);
      };
      segment.addEventListener("pointerenter", showTooltip);
      segment.addEventListener("focus", showTooltip);
      segment.addEventListener("pointerleave", () => tooltip.hide());
      segment.addEventListener("blur", () => tooltip.hide());
      return segment;
    }),
  );
  frame.prepend(segmentedBar);

  // Die Tabelle mit Farbfeldern ist zugleich die Legende
  const rows = shownLanguages.map((languageEntry, index) =>
    createElement(
      "tr",
      {},
      createCell(createElement("span", { class: "viz-legend-cell" }, createElement("span", { class: `viz-swatch ${formatSlotClass(languageEntry, index)}`, "aria-hidden": "true" }), languageEntry.language)),
      createCell(numberFormat.format(languageEntry.files), { isNumeric: true }),
      createCell(numberFormat.format(languageEntry.lines), { isNumeric: true }),
      createCell(totalLines ? percentFormat.format(languageEntry.lines / totalLines) : "–", { isNumeric: true }),
    ),
  );
  const legend = createTable(["Sprache", { label: "Dateien", isNumeric: true }, { label: "Zeilen", isNumeric: true }, { label: "Anteil", isNumeric: true }], rows, "viz-data-table");
  legend.classList.add("view-fill");
  return [frame, legend];
}

// Waagerechte Balkenliste, Wert am Balkenende
function createBarList(barEntries, { readLabel, readValue, formatValue, isMonospace = false, shouldFill = false, className = "" }) {
  const maximum = Math.max(1, ...barEntries.map(readValue));
  return createElement(
    "ol",
    { class: ["viz-barlist", shouldFill ? "view-fill" : "", className].filter(Boolean).join(" ") },
    barEntries.map((barEntry) =>
      createElement(
        "li",
        {},
        createElement("span", { class: `viz-barlist-label${isMonospace ? " mono" : ""}`, title: readLabel(barEntry) }, readLabel(barEntry)),
        createElement(
          "span",
          { class: "viz-barlist-track" },
          createElement("span", { class: "viz-barlist-bar", style: `width: ${Math.max(2, (readValue(barEntry) / maximum) * 100)}%` }),
          createElement("span", { class: "viz-barlist-value" }, formatValue(barEntry)),
        ),
      ),
    ),
  );
}

function renderReadmeTab(body, life) {
  const slot = createElement("div", {});
  fill(body, slot);
  loadInto(slot, life, "/api/readme", (readme) => {
    // renderMarkdown filtert über DOMPurify und liefert ein DocumentFragment
    const article = createElement("article", { class: "markdown repo-readme" }, renderMarkdown(readme?.markdown ?? ""));

    // Überschriften bekommen Anker wie auf GitHub, mit Präfix gegen Kollisionen mit der Seite
    const slugCounts = new Map();
    const headings = [...article.querySelectorAll("h1, h2, h3, h4")];
    for (const heading of headings) {
      const baseSlug = slugify(heading.textContent ?? "");
      const count = slugCounts.get(baseSlug) ?? 0;
      slugCounts.set(baseSlug, count + 1);
      heading.id = `readme-${count ? `${baseSlug}-${count}` : baseSlug}`;
      heading.tabIndex = -1;
    }
    for (const link of article.querySelectorAll("a[href]")) {
      const linkAddress = link.getAttribute("href") ?? "";
      if (linkAddress.startsWith("#")) {
        // Sonst würde der Hash-Router der Seite den Bereich wechseln
        link.addEventListener("click", (event) => {
          event.preventDefault();
          let targetHeading = null;
          try {
            targetHeading = article.querySelector(`#readme-${CSS.escape(decodeURIComponent(linkAddress.slice(1)).toLowerCase())}`);
          } catch {
            targetHeading = null;
          }
          if (targetHeading) scrollToHeading(targetHeading);
        });
      } else if (/^https?:\/\//i.test(linkAddress)) {
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      } else {
        // Relative Links zeigen auf Dateien im Repo, die die Seite nicht ausliefert
        link.removeAttribute("href");
        link.classList.add("repo-readme-file");
        link.title = `Datei im Repo: ${linkAddress}`;
      }
    }

    // Das eigene Inhaltsverzeichnis der README doppelt sonst diese Liste
    const contentsHeadings = headings.filter((heading) => heading.tagName === "H2" && heading.textContent?.trim().toLowerCase() !== "inhalt");
    const contentsNavigation = contentsHeadings.length
      ? createElement(
          "nav",
          { class: "panel repo-readme-toc", "aria-label": "Inhalt der README" },
          createElement(
            "ol",
            {},
            contentsHeadings.map((heading) =>
              createElement(
                "li",
                {},
                createElement(
                  "a",
                  {
                    href: `#${heading.id}`,
                    onclick: (event) => {
                      event.preventDefault();
                      scrollToHeading(heading);
                    },
                  },
                  heading.textContent,
                ),
              ),
            ),
          ),
        )
      : null;

    return createElement(
      "div",
      { class: "repo-readme-layout" },
      contentsNavigation,
      createElement("div", { class: "panel repo-readme-panel" }, article),
    );
  });
}

function slugify(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Scrollt zu [heading] und setzt den Fokus darauf, bei reduzierter Bewegung ohne Animation */
function scrollToHeading(heading) {
  heading.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  heading.focus({ preventScroll: true });
}

function renderCiTab(body, life) {
  const slot = createElement("div", {});
  let refreshTimer = null;
  life.addCleanup(() => clearTimeout(refreshTimer));
  let isRunning = false;
  const refresh = async () => {
    clearTimeout(refreshTimer);
    const ciData = await loadInto(slot, life, "/api/ci", drawCi);
    if (!life.isAlive) return;
    // Erneut versuchen im Fehlerfall soll auch das Nachsehen wieder starten
    const retryButton = slot.querySelector(":scope > .error-box button");
    if (retryButton) {
      retryButton.onclick = null;
      retryButton.replaceWith(createElement("button", { class: "button small", type: "button", onclick: refresh }, "Erneut versuchen"));
    }
    // Solange ein Lauf nicht fertig ist, jede Minute nachsehen, auch nach einem Fehler beim Abruf
    if (ciData) isRunning = Boolean(ciData.runs?.[0] && ciData.runs[0].status !== "completed");
    if (isRunning) scheduleRefresh();
  };

  function drawCi(ciData) {
    if (!ciData?.configured) {
      return createPanel(
        { title: "GitHub Actions", isWide: true },
        createEmptyView(
          "Nicht verbunden",
          createElement("span", {}, createElement("code", {}, "GITHUB_TOKEN"), " in dev/.env setzen (fine-grained, nur zamaric, Actions + Metadata lesen)."),
        ),
      );
    }
    const runs = ciData.runs ?? [];
    if (!runs.length) return createPanel({ title: "GitHub Actions", isWide: true }, createEmptyView("Noch keine Läufe", null));
    const [latestRun, ...olderRuns] = runs;
    const latestState = describeRunState(latestRun);
    const latestUrl = filterSafeExternalUrl(latestRun.url, "https://github.com/");
    return createElement(
      "div",
      { class: "grid" },
      createPanel(
        { title: "Letzter Lauf", isWide: true, className: `repo-ci-latest repo-ci-${latestState.kind}` },
        createElement(
          "div",
          { class: "repo-ci-hero" },
          createStatusChip(latestState.kind, latestState.label),
          createElement("p", { class: "repo-ci-title" }, latestRun.title ?? "Ohne Titel"),
          createElement(
            "p",
            { class: "muted repo-commit-meta" },
            latestRun.branch && latestRun.branch !== "main" ? createElement("span", {}, latestRun.branch) : null,
            createElement("span", { class: "mono" }, String(latestRun.commit ?? "").slice(0, 7) || "–"),
            createTimeElement(latestRun.started_at),
            createElement("span", {}, formatDuration(latestRun.started_at, latestRun.updated_at)),
            latestUrl ? createElement("a", { href: latestUrl, target: "_blank", rel: "noopener noreferrer" }, "GitHub ↗") : null,
          ),
        ),
        (ciData.latest_jobs ?? []).map((job) => {
          const jobState = describeRunState(job);
          return createElement(
            "div",
            { class: "repo-ci-job" },
            // Status am Job nur, wenn er vom Lauf abweicht
            createElement("h3", {}, jobState.label !== latestState.label ? createStatusChip(jobState.kind, jobState.label) : null, createElement("span", {}, job.name)),
            createElement(
              "ol",
              { class: "repo-ci-steps" },
              (job.steps ?? []).map((step) => {
                const stepState = describeRunState(step);
                return createElement(
                  "li",
                  { class: `repo-ci-step repo-ci-step-${stepState.kind}` },
                  createElement("span", { class: "view-chip-symbol", role: "img", "aria-label": stepState.label }, { ok: "✓", error: "✕", warn: "…", muted: "–" }[stepState.kind]),
                  createElement("span", {}, step.name),
                  stepState.kind === "ok" ? null : createElement("span", { class: "muted" }, stepState.label),
                );
              }),
            ),
          );
        }),
      ),
      olderRuns.length
        ? createPanel(
            { title: "Frühere Läufe", isWide: true },
            createTable(
              ["Status", "Titel", "Commit", "Start", "Dauer"],
              olderRuns.map((run) => {
                const olderRunState = describeRunState(run);
                const runUrl = filterSafeExternalUrl(run.url, "https://github.com/");
                return createElement(
                  "tr",
                  {},
                  createCell(createStatusChip(olderRunState.kind, olderRunState.label)),
                  createCell(runUrl ? createElement("a", { href: runUrl, target: "_blank", rel: "noopener noreferrer" }, run.title ?? "Ohne Titel") : (run.title ?? "Ohne Titel")),
                  createCell(String(run.commit ?? "").slice(0, 7) || "–", { isMonospace: true }),
                  createCell(createTimeElement(run.started_at)),
                  createCell(formatDuration(run.started_at, run.updated_at), { isNumeric: true }),
                );
              }),
            ),
          )
        : null,
    );
  }

  const scheduleRefresh = () => {
    refreshTimer = setTimeout(() => {
      if (document.visibilityState === "visible") refresh();
      else scheduleRefresh();
    }, ciRefreshMilliseconds);
  };
  fill(body, slot);

  refresh();
}

function describeRunState(run) {
  if (!run) return { kind: "muted", label: "Unbekannt" };
  if (run.status && run.status !== "completed") {
    return { kind: "warn", label: run.status === "queued" || run.status === "waiting" || run.status === "pending" || run.status === "requested" ? "Wartet" : "Läuft" };
  }
  const conclusions = {
    success: { kind: "ok", label: "Bestanden" },
    failure: { kind: "error", label: "Fehlgeschlagen" },
    timed_out: { kind: "error", label: "Zeit überschritten" },
    startup_failure: { kind: "error", label: "Start fehlgeschlagen" },
    cancelled: { kind: "muted", label: "Abgebrochen" },
    skipped: { kind: "muted", label: "Übersprungen" },
    neutral: { kind: "muted", label: "Neutral" },
    stale: { kind: "muted", label: "Veraltet" },
    action_required: { kind: "warn", label: "Aktion nötig" },
  };
  return conclusions[run.conclusion] ?? { kind: "muted", label: run.conclusion ?? "Unbekannt" };
}

/** Gibt [url] nur zurück, wenn sie mit [allowedPrefix] beginnt, sonst null */
function filterSafeExternalUrl(url, allowedPrefix) {
  return typeof url === "string" && url.startsWith(allowedPrefix) ? url : null;
}

// Datenbank

export function renderDatabase(container, { signal } = {}) {
  const life = createLifecycle(signal);
  const slots = {
    checks: createElement("div", { class: "db-checks" }),
    checkActions: createElement("div", { class: "db-checks-actions" }),
    unusedFiles: createElement("div", {}),
    sha256Backfill: createElement("div", { class: "db-checksums" }),
    fileCheckJob: createElement("div", { class: "db-checksums" }),
    mp3Conversion: createElement("div", { class: "db-checksums" }),
    mp3ConversionDetails: createElement("div", { class: "db-conversion" }),
    storage: createElement("div", {}),
    releases: createElement("div", {}),
    cron: createElement("div", {}),
  };
  const checkState = {
    database: { isRunning: false, checkedAt: null, findings: null, error: null },
    content: { isRunning: false, checkedAt: null, findings: null, error: null },
    files: { progress: null, results: {}, lastRunResults: {}, signature: null },
    hiddenKeys: new Set(),
    hiddenError: null,
    isLoadingHidden: false,
    hiddenRequest: null,
    hiddenChangesDuringLoad: new Map(),
    changingKeys: new Set(),
    shouldShowHidden: false,
    openRowIds: new Set(),
  };
  const mp3ConversionState = { progress: null, originals: null, originalsError: null, isReverting: false, revertResult: null };

  const loadAll = () => {
    runAllChecks();
    loadHiddenFindings();
    loadUnusedFiles();
    loadInto(slots.storage, life, "/api/storage", drawStorage);
    loadInto(slots.releases, life, "/api/releases", drawReleases);
    loadInto(slots.cron, life, "/api/cron", drawCron);
    sha256Backfill.poll();
    fileCheckJob.poll();
    mp3Conversion.poll();
    loadOriginals();
  };

  /** Lädt die Liste der unbenutzten Dateien neu */
  const loadUnusedFiles = () => loadInto(slots.unusedFiles, life, "/api/files", drawUnusedFiles);

  function drawUnusedFiles(fileList) {
    const unusedFiles = fileList?.unused ?? [];
    const cleanupButton = createElement(
      "button",
      {
        class: "button danger small",
        type: "button",
        title: unusedFilesHint,
        disabled: unusedFiles.length === 0,
        onclick: async () => {
          const isConfirmed = await showConfirmDialog({
            title: "Unbenutzte Dateien löschen?",
            message: `${formatPlural(unusedFiles.length, "Datei", "Dateien")} endgültig löschen.`,
            confirmLabel: "Löschen",
            isDangerous: true,
          });
          if (!isConfirmed || !life.isAlive) return;
          cleanupButton.disabled = true;
          cleanupButton.textContent = "Löscht …";
          try {
            const cleanupResult = await load("/api/files/cleanup", life, { method: "POST" });
            if (!life.isAlive) return;
            loadInto(slots.storage, life, "/api/storage", drawStorage);
            runDatabaseChecks();
            await loadUnusedFiles();
            slots.unusedFiles.prepend(createElement("p", { class: "db-notice", role: "status" }, `${formatPlural(cleanupResult?.removed ?? 0, "Datei", "Dateien")} gelöscht.`));
          } catch (error) {
            if (!life.isAlive) return;
            cleanupButton.disabled = false;
            cleanupButton.textContent = "Löschen";
            // Bei wiederholtem Fehler den alten Kasten ersetzen statt zu stapeln
            slots.unusedFiles.querySelector(":scope > .error-box")?.remove();
            slots.unusedFiles.prepend(createErrorView(error));
          }
        },
      },
      "Löschen",
    );
    // Fehlende Dateien stehen schon in der Integrität ("Datei fehlt im Bucket")
    if (!unusedFiles.length) return createElement("p", { class: "muted", title: unusedFilesHint }, "Keine");
    return createElement(
      "div",
      { class: "db-files" },
      createElement("div", { class: "db-subhead" }, createElement("span", { class: "muted", title: unusedFilesHint }, formatPlural(unusedFiles.length, "Datei", "Dateien")), cleanupButton),
      createTable(
        ["Bucket", "Datei"],
        unusedFiles.map((file) => createElement("tr", {}, createCell(file.bucket), createCell(file.name, { isMonospace: true, className: "db-path" }))),
      ),
    );
  }

  function drawStorage(storageUsage) {
    const buckets = storageUsage?.buckets ?? [];
    const largestFiles = storageUsage?.largest ?? [];
    const bucketNames = { audio: "Audio", sheet_music: "Noten" };
    return [
      buckets.length
        ? createTileRow(
            buckets.map((bucket) => createTile(bucketNames[bucket.bucket] ?? bucket.bucket, createElement("span", {}, formatBytes(bucket.total_bytes), createElement("small", { class: "muted" }, formatPlural(bucket.file_count, "Datei", "Dateien"))))),
          )
        : createEmptyView("Keine Dateien", null),
      largestFiles.length
        ? createElement(
            "details",
            { class: "db-largest" },
            createElement("summary", {}, `${largestFiles.length} größte Dateien`),
            createTable(
              ["Datei", "Song", { label: "Größe", isNumeric: true }],
              largestFiles.map((file) =>
                createElement(
                  "tr",
                  {},
                  createCell(createElement("span", { title: `${file.bucket}/${file.name}` }, file.name), { isMonospace: true, className: "db-path" }),
                  createCell(file.song_name ? `${file.song_name}${file.table_name ? ` · ${tableNames[file.table_name] ?? file.table_name}` : ""}` : createElement("span", { class: "muted" }, "ohne Zeile")),
                  createCell(formatBytes(file.bytes), { isNumeric: true }),
                ),
              ),
            ),
          )
        : null,
    ];
  }

  function drawReleases(pendingReleaseList) {
    const pendingReleases = [...(pendingReleaseList?.pending ?? [])].sort((left, right) => String(left.release_at).localeCompare(String(right.release_at)));
    if (!pendingReleases.length) return createElement("p", { class: "muted" }, "Nichts wartet.");
    // Neue Songs mit Chip am Namen, Kategorie und Umfang als zweite Zeile: so passt die Tabelle in eine halbe Zeile
    const describeContents = (row) =>
      [
        [row.playbacks, "Playback", "Playbacks"],
        [row.sheet_music, "Noten", "Noten"],
        [row.count_ins, "Einzähler", "Einzähler"],
      ]
        .filter(([count]) => count)
        .map(([count, singular, plural]) => formatPlural(count, singular, plural))
        .join(" · ");
    return createTable(
      ["Song", "Freigabe"],
      pendingReleases.map((row) => {
        const isOverdue = parseDate(row.release_at) && parseDate(row.release_at) < new Date();
        const details = [row.category_name, describeContents(row)].filter(Boolean).join(" · ");
        return createElement(
          "tr",
          {},
          createCell(
            createElement(
              "span",
              {},
              createElement("span", { class: "db-nowrap" }, row.song_name ?? `Song ${row.song_id}`, row.is_new_song ? createElement("span", { class: "chip db-new" }, "Neu") : null),
              details ? createElement("small", { class: "muted db-category" }, details) : null,
            ),
          ),
          createCell(createElement("span", { class: "db-nowrap" }, createTimeElement(row.release_at), isOverdue ? createElement("span", { class: "db-overdue" }, createStatusChip("warn", "fällig")) : null)),
        );
      }),
    );
  }

  function drawCron(cronHistory, isFromBalance = false) {
    const runs = cronHistory?.runs ?? [];
    cronRuns = runs;
    if (!isFromBalance) requestAnimationFrame(() => balanceCron());
    if (!runs.length) return createElement("p", { class: "muted" }, "Noch keine Läufe.");
    const hasSeveralJobs = new Set(runs.map((run) => run.job_name)).size > 1;
    const describeCronState = (status) =>
      ({
        succeeded: ["ok", "OK"],
        failed: ["error", "Fehlgeschlagen"],
        running: ["warn", "Läuft"],
        starting: ["warn", "Startet"],
        sending: ["warn", "Läuft"],
        connecting: ["warn", "Verbindet"],
      })[status] ?? ["muted", status ?? "Unbekannt"];
    const latestRun = runs[0];
    const latestStart = parseDate(latestRun?.started_at);
    const isStale = latestStart && Date.now() - latestStart.getTime() > 2 * 3600 * 1000;
    const failureCount = runs.filter((run) => run.status === "failed").length;
    return [
      createElement(
        "p",
        { class: "db-summary" },
        isStale ? createStatusChip("warn", "Kein Lauf seit über 2 Std.") : createStatusChip("ok", "Aktiv"),
        failureCount ? createStatusChip("error", `${formatPlural(failureCount, "Fehlschlag", "Fehlschläge")} / ${runs.length}`) : null,
      ),
      createCronTable(runs.slice(0, visibleCronRunCount)),
      runs.length > visibleCronRunCount
        ? createElement("details", { class: "viz-table-toggle" }, createElement("summary", {}, `Ältere (${runs.length - visibleCronRunCount})`), createCronTable(runs.slice(visibleCronRunCount)))
        : null,
    ];

    // Job nur bei mehreren Jobs, Meldung nur bei Fehlschlag als zweite Zeile unter dem Status
    function createCronTable(shownRuns) {
      return createTable(
        [...(hasSeveralJobs ? ["Job"] : []), "Status", "Start", { label: "Dauer", isNumeric: true }],
        shownRuns.map((run) => {
          const [kind, label] = describeCronState(run.status);
          const messageElement = run.status === "failed" && run.message ? createElement("small", { class: "db-detail db-cron-message mono" }, run.message) : null;
          return createElement(
            "tr",
            {},
            hasSeveralJobs ? createCell(run.job_name ?? "–", { isMonospace: true }) : null,
            createCell([createStatusChip(kind, label), messageElement]),
            createCell(createElement("span", { class: "db-nowrap" }, createTimeElement(run.started_at))),
            createCell(formatDuration(run.started_at, run.finished_at), { isNumeric: true }),
          );
        }),
        "db-cron-table",
      );
    }
  }

  const sha256Backfill = createBackgroundJob({
    life,
    slot: slots.sha256Backfill,
    url: "/api/checksums",
    buttonLabel: "Prüfsummen nachtragen",
    progressLabel: "Prüfsummen",
    drawResult: drawSha256BackfillResult,
    // Nach dem Durchgang stimmen Integrität und Dateien nicht mehr
    onFinished: () => {
      runDatabaseChecks();
      loadUnusedFiles();
    },
  });
  const fileCheckJob = createBackgroundJob({
    life,
    slot: slots.fileCheckJob,
    url: "/api/file-checks",
    buttonLabel: "Alle Dateiprüfungen",
    progressLabel: "Dateiprüfungen",
    drawResult: drawFileCheckJobResult,
    shouldShowLastResult: true,
    buildRequestBody: () => ({ checks: Object.keys(fileChecks) }),
    onProgress: applyFileProgress,
  });
  const mp3Conversion = createBackgroundJob({
    life,
    slot: slots.mp3Conversion,
    url: "/api/mp3-conversion",
    buttonLabel: "In CBR 320 umwandeln",
    progressLabel: "MP3-Umwandlung",
    drawResult: drawMp3ConversionResult,
    shouldShowLastResult: true,
    confirmStart: () =>
      showConfirmDialog({
        title: "VBR-MP3 in CBR 320 umwandeln?",
        message: "Playbacks und Einzähler mit wechselnder Bitrate bekommen eine neue Datei, die App lädt sie neu. Die Originale bleiben 14 Tage zum Zurücknehmen.",
        confirmLabel: "Umwandeln",
        isDangerous: false,
      }),
    onProgress: (progress) => {
      mp3ConversionState.progress = progress;
      drawMp3ConversionDetails();
    },
    onFinished: () => {
      fileCheckJob.start({ checks: ["mp3_variable_bitrate"] });
      loadUnusedFiles();
      loadInto(slots.storage, life, "/api/storage", drawStorage);
      loadOriginals();
    },
  });
  const leftColumn = createElement(
    "div",
    { class: "db-stack" },
    createPanel({ title: "Wartende Freigaben" }, slots.releases),
    createPanel({ title: "Speicher" }, slots.storage),
    createPanel({ title: "Unbenutzte Dateien" }, slots.unusedFiles),
  );
  const cronPanel = createPanel({ title: "Cron-Läufe", className: "db-cron" }, slots.cron);

  fill(
    container,
    createElement(
      "div",
      { class: "page db-page" },
      createPageTitle("Datenbank"),
      createElement(
        "div",
        { class: "grid" },
        createPanel({ title: "Prüfungen", isWide: true, actions: slots.checkActions }, slots.checks),
        // Links drei kleine Panels übereinander, rechts die Cron-Läufe. Die Zahl der sichtbaren
        // Läufe richtet sich nach der Höhe links, so enden beide Spalten bündig.
        createElement(
          "div",
          { class: "db-columns" },
          leftColumn,
          cronPanel,
        ),
      ),
    ),
  );

  let cronRuns = [];
  let visibleCronRunCount = defaultVisibleCronRunCount;
  const balanceObserver = new ResizeObserver(() => balanceCron());
  for (const slot of [slots.releases, slots.storage, slots.unusedFiles]) balanceObserver.observe(slot);
  life.addCleanup(() => balanceObserver.disconnect());

  // Zeigt so viele Cron-Läufe, wie neben die linke Spalte passen (mindestens 3)
  function balanceCron(depth = 0) {
    if (!life.isAlive || !cronRuns.length) return;
    const isSideBySide = getComputedStyle(leftColumn.parentElement).gridTemplateColumns.split(" ").length > 1;
    let wantedCount = defaultVisibleCronRunCount;
    if (isSideBySide) {
      const cronRows = slots.cron.querySelectorAll(".db-cron-table tbody tr");
      const rowHeight = cronRows.length ? cronRows[0].getBoundingClientRect().height : 0;
      if (rowHeight > 0) {
        // Beide Spalten sind auf die Zeilenhöhe gestreckt, verglichen werden die natürlichen Höhen
        const leftPanels = [...leftColumn.children];
        const gap = parseFloat(getComputedStyle(leftColumn).rowGap) || 0;
        const leftNaturalHeight = leftPanels.reduce((sum, element) => sum + measureNaturalPanelHeight(element), 0) + gap * Math.max(0, leftPanels.length - 1);
        const spareHeight = leftNaturalHeight - measureNaturalPanelHeight(cronPanel);
        // Gerundet: der Rest von höchstens einer halben Zeile landet in der längeren Spalte unten
        wantedCount = Math.max(3, Math.min(cronRuns.length, visibleCronRunCount + Math.round(spareHeight / rowHeight)));
      }
    }
    // Höchstens ein paar Durchgänge, damit unterschiedlich hohe Zeilen nicht hin und her springen
    if (wantedCount !== visibleCronRunCount && depth < 4) {
      visibleCronRunCount = wantedCount;
      fill(slots.cron, drawCron({ runs: cronRuns }, true));
      // Nach dem Neuzeichnen kann der Toggle für ältere Läufe wegfallen oder dazukommen
      requestAnimationFrame(() => balanceCron(depth + 1));
    }
  }

  /** Startet die Datenbank- und Inhaltsprüfungen, die Dateiprüfungen nicht */
  function runAllChecks() {
    runDatabaseChecks();
    runContentChecks();
  }

  function runDatabaseChecks() {
    return runCheckGroup(checkState.database, "/api/integrity", (integrityReport) => ({
      checkedAt: integrityReport?.checked_at ?? new Date().toISOString(),
      findings: (integrityReport?.findings ?? []).map(createDatabaseFinding),
    }));
  }

  function createDatabaseFinding(row) {
    const finding = {
      ...row,
      kind: "database",
      check: row.check_name,
      subject: `${row.table_name ?? "-"}:${row.row_id ?? "-"}`,
      detail: row.detail ?? "",
      state: null,
    };
    return { ...finding, key: computeFindingKey(finding) };
  }

  function runContentChecks() {
    return runCheckGroup(checkState.content, "/api/content", (contentSnapshot) => ({
      checkedAt: contentSnapshot?.generated_at ?? new Date().toISOString(),
      findings: evaluateContent(contentSnapshot ?? {}, new Date()),
    }));
  }

  async function runCheckGroup(group, path, buildResult) {
    if (group.isRunning) {
      group.isQueued = true;
      drawChecks();
      return;
    }
    group.isRunning = true;
    drawChecks();
    try {
      const data = await load(path, life);
      if (!life.isAlive) return;
      Object.assign(group, buildResult(data), { error: null });
    } catch (error) {
      if (!life.isAlive) return;
      group.error = error;
    } finally {
      if (life.isAlive) {
        group.isRunning = false;
        if (group.isQueued) {
          group.isQueued = false;
          runCheckGroup(group, path, buildResult);
        } else {
          drawChecks();
        }
      }
    }
  }

  function loadHiddenFindings() {
    checkState.hiddenRequest ??= fetchHiddenFindings().finally(() => {
      checkState.hiddenRequest = null;
    });
    return checkState.hiddenRequest;
  }

  async function fetchHiddenFindings() {
    checkState.isLoadingHidden = true;
    checkState.hiddenChangesDuringLoad.clear();
    try {
      const hiddenFindings = await load("/api/hidden-findings", life);
      if (!life.isAlive) return;
      const hiddenKeys = new Set((hiddenFindings?.hidden ?? []).map((entry) => entry.key));
      for (const [key, isHidden] of checkState.hiddenChangesDuringLoad) {
        if (isHidden) hiddenKeys.add(key);
        else hiddenKeys.delete(key);
      }
      checkState.hiddenKeys = hiddenKeys;
      checkState.hiddenError = null;
    } catch (error) {
      if (!life.isAlive) return;
      checkState.hiddenError = error;
    } finally {
      checkState.isLoadingHidden = false;
      checkState.hiddenChangesDuringLoad.clear();
    }
    drawChecks();
  }

  function applyFileProgress(progress) {
    const signature = JSON.stringify([
      progress?.running,
      progress?.finished_at,
      progress?.checks,
      Boolean(progress?.error),
      Object.values(progress?.results ?? {}).map((result) => result.finished_at),
      Object.values(progress?.last_run_results ?? {}).map((result) => result.finished_at),
    ]);
    if (signature === checkState.files.signature) return;
    checkState.files.signature = signature;
    checkState.files.progress = progress;
    if (progress?.results) checkState.files.results = convertFileResults(progress.results);
    if (progress?.last_run_results) checkState.files.lastRunResults = convertFileResults(progress.last_run_results);
    drawChecks();
  }

  /** Wandelt die Ergebnisse je Dateiprüfung um, jeder Fund bekommt Zustand und Schlüssel */
  function convertFileResults(results) {
    return Object.fromEntries(
      Object.entries(results ?? {}).map(([name, result]) => [name, { ...result, findings: (result.findings ?? []).map(createFileFinding) }]),
    );
  }

  function createFileFinding(row) {
    const songReleaseAt = parseDate(row.song_release_at);
    const findingState = row.release_at
      ? { kind: "coming", release_at: row.release_at }
      : songReleaseAt && songReleaseAt > new Date()
        ? { kind: "waiting", release_at: row.song_release_at }
        : null;
    const finding = { ...row, kind: "file", check: row.check_name, subject: `${row.table_name}:${row.row_id}`, detail: row.detail ?? "", state: findingState };
    return { ...finding, key: computeFindingKey(finding) };
  }

  function drawSha256BackfillResult(progress) {
    const addedCount = progress.done - progress.failed;
    return createElement(
      "p",
      { class: "muted", role: "status" },
      progress.total === 0
        ? "Alle vorhanden."
        : `${addedCount} nachgetragen${progress.failed ? `, ${progress.failed} fehlgeschlagen` : ""}.`,
    );
  }

  function drawFileCheckJobResult(progress) {
    const phrases = [`${formatPlural(progress.done - progress.failed, "Datei", "Dateien")} geprüft`];
    if (progress.failed) phrases.push(`${numberFormat.format(progress.failed)} nicht abrufbar oder nicht in R2`);
    if (progress.aborted) phrases.push(`abgebrochen: ${fileCheckAbortReasons[progress.aborted] ?? progress.aborted}`);
    return createElement("p", { class: "muted", role: "status" }, `${phrases.join(", ")} · `, createTimeElement(progress.finished_at));
  }

  function drawMp3ConversionResult(progress) {
    const phrases = [`${formatPlural(progress.converted ?? 0, "Datei", "Dateien")} umgewandelt`];
    if (progress.skipped) phrases.push(`${numberFormat.format(progress.skipped)} übersprungen`);
    if (progress.failed) phrases.push(`${numberFormat.format(progress.failed)} bleiben VBR`);
    if (progress.aborted) phrases.push(`abgebrochen: ${mp3ConversionAbortReasons[progress.aborted] ?? progress.aborted}`);
    return createElement("p", { class: "muted", role: "status" }, `${phrases.join(", ")} · `, createTimeElement(progress.finished_at));
  }

  function drawMp3ConversionDetails() {
    if (!life.isAlive) return;
    const { progress, originals, originalsError, revertResult } = mp3ConversionState;
    const failures = progress && !progress.running ? (progress.failures ?? []) : [];
    fill(
      slots.mp3ConversionDetails,
      failures.length ? createMp3ConversionFailures(failures, progress.failed ?? failures.length) : null,
      originalsError ? createErrorView(originalsError, loadOriginals) : null,
      originals?.count ? createOriginalsLine(originals, Boolean(progress?.running)) : null,
      revertResult?.error ? createErrorView(revertResult.error) : null,
      revertResult && !revertResult.error
        ? createElement("p", { class: "db-notice", role: "status" }, `${formatPlural(revertResult.count, "Datei", "Dateien")} zurückgenommen.`)
        : null,
    );
  }

  function createMp3ConversionFailures(failures, failedCount) {
    const shownNote = failedCount > failures.length ? `, die ersten ${numberFormat.format(failures.length)}` : "";
    return createElement(
      "details",
      { class: "db-conversion-failures" },
      createElement("summary", {}, `${formatPlural(failedCount, "Datei bleibt", "Dateien bleiben")} VBR${shownNote}`),
      createTable(
        ["Song", "Datei", "Grund"],
        failures.map((failure) =>
          createElement(
            "tr",
            {},
            createCell(failure.song_name ?? "–"),
            createCell(`${tableNames[failure.table_name] ?? failure.table_name} ${failure.row_id}`),
            createCell(mp3ConversionFailureReasons[failure.reason] ?? failure.reason, { className: "db-detail" }),
          ),
        ),
      ),
    );
  }

  function createOriginalsLine(originals, isRunning) {
    const deletableFrom = parseDate(originals.deletable_from);
    const deletionNote = deletableFrom ? `, gelöscht ab ${shortDateFormat.format(deletableFrom)}` : "";
    return createElement(
      "div",
      { class: "db-subhead" },
      createElement("span", { class: "muted" }, `Originale aufbewahrt: ${numberFormat.format(originals.count)} (${formatBytes(originals.bytes)})${deletionNote}`),
      createElement(
        "button",
        { class: "button danger small", type: "button", disabled: isRunning || mp3ConversionState.isReverting, onclick: revertMp3Conversion },
        mp3ConversionState.isReverting ? "Nimmt zurück …" : "Zurücknehmen",
      ),
    );
  }

  async function revertMp3Conversion() {
    const isConfirmed = await showConfirmDialog({
      title: "Umwandlung zurücknehmen?",
      message: `${formatPlural(mp3ConversionState.originals?.count ?? 0, "Datei zeigt", "Dateien zeigen")} wieder auf ihr Original, die App lädt sie neu.`,
      confirmLabel: "Zurücknehmen",
      isDangerous: true,
    });
    if (!isConfirmed || !life.isAlive) return;
    mp3ConversionState.isReverting = true;
    mp3ConversionState.revertResult = null;
    drawMp3ConversionDetails();
    try {
      const revertResult = await load("/api/mp3-conversion/revert", life, { method: "POST" });
      if (!life.isAlive) return;
      mp3ConversionState.revertResult = { count: revertResult?.reverted ?? 0 };
      fileCheckJob.start({ checks: ["mp3_variable_bitrate"] });
    } catch (error) {
      if (!life.isAlive) return;
      mp3ConversionState.revertResult = { error };
    } finally {
      mp3ConversionState.isReverting = false;
    }
    await loadOriginals();
  }

  async function loadOriginals() {
    try {
      const originals = await load("/api/mp3-conversion/originals", life);
      if (!life.isAlive) return;
      mp3ConversionState.originals = originals;
      mp3ConversionState.originalsError = null;
    } catch (error) {
      if (!life.isAlive || isSessionExpired(error)) return;
      mp3ConversionState.originalsError = error;
    }
    drawMp3ConversionDetails();
  }

  function drawChecks() {
    if (!life.isAlive) return;
    const focusSnapshot = captureFocus();
    const knownDatabaseChecks = Object.entries(integrityChecks);
    for (const finding of checkState.database.findings ?? []) {
      if (!knownDatabaseChecks.some(([name]) => name === finding.check)) {
        knownDatabaseChecks.push([finding.check, { title: finding.check }]);
      }
    }
    const groups = [
      {
        kind: "database",
        title: "Datenbank",
        error: checkState.database.error,
        retry: runDatabaseChecks,
        models: knownDatabaseChecks.map(([name, description]) => {
          const rowState = createGroupRowState(checkState.database, name, runDatabaseChecks);
          if (name === "missing_sha256") rowState.extraAction = slots.sha256Backfill;
          return createRowModel("database", name, description, rowState);
        }),
      },
      {
        kind: "content",
        title: "Inhalt",
        error: checkState.content.error,
        retry: runContentChecks,
        models: contentCheckNames.map((name) =>
          createRowModel("content", name, contentChecks[name] ?? { title: name }, createGroupRowState(checkState.content, name, runContentChecks)),
        ),
      },
      {
        kind: "file",
        title: "Dateien",
        headerContent: slots.fileCheckJob,
        models: Object.entries(fileChecks).map(([name, description]) => createRowModel("file", name, description, createFileRowState(name))),
      },
    ];
    const models = groups.flatMap((group) => group.models);
    const errorCount = models.reduce((sum, model) => sum + model.errorCount, 0);
    const warningCount = models.reduce((sum, model) => sum + model.warningCount, 0);
    const hiddenCount = models.reduce((sum, model) => sum + model.allFindings.length - model.visibleFindings.length, 0);
    const isRunning = checkState.database.isRunning || checkState.content.isRunning;
    const neutralStatus = createHeaderStatus(groups);
    fill(
      slots.checkActions,
      errorCount ? createStatusChip("error", formatPlural(errorCount, "Fehler", "Fehler")) : (neutralStatus ?? createStatusChip("ok", "Keine Fehler")),
      errorCount && neutralStatus ? neutralStatus : null,
      warningCount ? createStatusChip("warn", formatPlural(warningCount, "Warnung", "Warnungen")) : null,
      hiddenCount || checkState.shouldShowHidden
        ? createElement(
            "button",
            {
              class: "button small",
              type: "button",
              "data-focus-key": "show-hidden",
              "aria-pressed": String(checkState.shouldShowHidden),
              onclick: () => {
                checkState.shouldShowHidden = !checkState.shouldShowHidden;
                drawChecks();
              },
            },
            `Ausgeblendete zeigen (${numberFormat.format(hiddenCount)})`,
          )
        : null,
      createElement(
        "button",
        {
          class: "button small primary",
          type: "button",
          "data-focus-key": "run-all",
          "aria-label": isRunning ? "Läuft: Alle prüfen" : "Alle prüfen",
          onclick: runAllChecks,
        },
        isRunning ? "Läuft …" : "Alle prüfen",
      ),
    );
    fill(
      slots.checks,
      checkState.hiddenError ? createErrorView(checkState.hiddenError, loadHiddenFindings) : null,
      groups.map((group) =>
        createElement(
          "section",
          { class: "db-check-group" },
          createElement("div", { class: "db-subhead" }, createElement("h3", {}, group.title), group.headerContent ?? null),
          group.error ? createErrorView(group.error, group.retry) : null,
          createElement("div", { class: "db-findings" }, [...group.models].sort((left, right) => left.rank - right.rank).map(createCheckRow)),
        ),
      ),
    );
    restoreFocus(focusSnapshot);
  }

  function captureFocus() {
    const activeElement = document.activeElement;
    if (!activeElement || !(slots.checks.contains(activeElement) || slots.checkActions.contains(activeElement))) return null;
    return {
      element: activeElement,
      keys: [activeElement.getAttribute("data-focus-key"), ...(activeElement.getAttribute("data-focus-fallback") ?? "").split(" ")].filter(Boolean),
    };
  }

  function createGroupRowState(group, name, runCheck) {
    return {
      isRunning: group.isRunning,
      error: group.error,
      checkedAt: group.checkedAt,
      findings: group.findings ? group.findings.filter((finding) => finding.check === name) : null,
      isBlocked: false,
      runCheck,
    };
  }

  function createRowModel(kind, name, description, rowState) {
    const allFindings = rowState.findings ?? [];
    const visibleFindings = allFindings.filter((finding) => !checkState.hiddenKeys.has(finding.key));
    const errorCount = visibleFindings.filter((finding) => finding.severity === "error").length;
    const warningCount = visibleFindings.length - errorCount;
    return { kind, name, description, rowState, allFindings, visibleFindings, errorCount, warningCount, rank: errorCount ? 0 : warningCount ? 1 : 2 };
  }

  function createFileRowState(name) {
    const progress = checkState.files.progress;
    const completeResult = checkState.files.results[name] ?? null;
    const lastRunResult = checkState.files.lastRunResults[name] ?? null;
    const incompleteResult =
      lastRunResult && !lastRunResult.complete && (!completeResult || String(lastRunResult.finished_at) > String(completeResult.finished_at)) ? lastRunResult : null;
    const shownResult = completeResult ?? incompleteResult;
    let note = null;
    if (incompleteResult) {
      note = describeIncompleteRun(incompleteResult, completeResult != null);
    } else if (shownResult) {
      const phrases = [
        shownResult.skipped ? `${formatPlural(shownResult.skipped, "Datei", "Dateien")} ohne Prüfsumme übersprungen` : null,
        describeMissingFiles(shownResult),
      ].filter(Boolean);
      note = phrases.length ? phrases.join(", ") : null;
    }
    return {
      isRunning: Boolean(progress?.running) && (progress.checks ?? []).includes(name),
      error: null,
      checkedAt: shownResult?.finished_at ?? null,
      findings: shownResult ? shownResult.findings : null,
      note,
      extraAction: name === "mp3_variable_bitrate" ? slots.mp3Conversion : null,
      extraContent: name === "mp3_variable_bitrate" ? slots.mp3ConversionDetails : null,
      isBlocked: Boolean(progress?.running),
      runCheck: () => fileCheckJob.start({ checks: [name] }),
    };
  }

  function describeIncompleteRun(runResult, isOlderResultShown) {
    const unreachableCount = (runResult.failed ?? 0) - (runResult.missing ?? 0);
    const phrases = [`${numberFormat.format(runResult.checked)} von ${numberFormat.format(runResult.total)} geprüft`];
    if (unreachableCount > 0) phrases.push(`${numberFormat.format(unreachableCount)} nicht abrufbar`);
    if (runResult.missing) phrases.push(describeMissingFiles(runResult));
    if (runResult.aborted) phrases.push(`abgebrochen: ${fileCheckAbortReasons[runResult.aborted] ?? runResult.aborted}`);
    if (isOlderResultShown) phrases.push(`${formatPlural(runResult.findings?.length ?? 0, "Fund", "Funde")} im abgebrochenen Lauf`);
    return [`Letzter Durchgang unvollständig (${phrases.join(", ")}) · `, createTimeElement(runResult.finished_at)];
  }

  /** Beschreibt die in R2 fehlenden Dateien von [runResult], null wenn keine fehlen */
  function describeMissingFiles(runResult) {
    return runResult.missing ? `${formatPlural(runResult.missing, "Datei fehlt", "Dateien fehlen")} in R2 (siehe „Datei fehlt im Bucket“)` : null;
  }

  function createHeaderStatus(groups) {
    const hasFileResults = Object.keys(checkState.files.results).length > 0 || Object.keys(checkState.files.lastRunResults).length > 0;
    if (checkState.database.isRunning || checkState.content.isRunning || checkState.files.progress?.running) return createStatusChip("muted", "Läuft …");
    const isIncomplete =
      groups.some((group) => group.error) ||
      checkState.database.findings == null ||
      checkState.content.findings == null ||
      Boolean(checkState.files.progress?.error) ||
      (hasFileResults && Object.values(checkState.files.lastRunResults).some((result) => !result.complete));
    if (isIncomplete) return createStatusChip("muted", "Unvollständig");
    return null;
  }

  function createCheckRow(model) {
    const { kind, name, description, rowState } = model;
    const rowId = `${kind}:${name}`;
    const shownFindings = checkState.shouldShowHidden ? model.allFindings : model.visibleFindings;
    const hiddenCount = model.allFindings.length - model.visibleFindings.length;
    const isOpen = checkState.openRowIds.has(rowId) && shownFindings.length > 0;
    const tableId = `db-check-${kind}-${name}`;
    let statusElement;
    if (rowState.isRunning) statusElement = createStatusChip("muted", "Läuft …");
    else if (rowState.error) statusElement = createStatusChip("error", "Fehlgeschlagen");
    else if (rowState.findings == null) statusElement = createStatusChip("muted", "Nicht geprüft");
    else if (model.errorCount) statusElement = createStatusChip("error", formatPlural(model.errorCount, "Fehler", "Fehler"));
    else if (model.warningCount) statusElement = createStatusChip("warn", formatPlural(model.warningCount, "Warnung", "Warnungen"));
    else statusElement = createStatusChip("ok", "OK");
    const severity = model.errorCount ? "error" : model.warningCount ? "warning" : null;
    return createElement(
      "div",
      { class: `db-finding db-check${severity ? ` db-finding-${severity}` : ""}` },
      createElement(
        "div",
        { class: "db-check-head" },
        statusElement,
        model.errorCount && model.warningCount ? createStatusChip("warn", formatPlural(model.warningCount, "Warnung", "Warnungen")) : null,
        createElement("span", { class: "db-finding-title" }, description.title),
        hiddenCount ? createElement("span", { class: "chip muted" }, `${numberFormat.format(hiddenCount)} ausgeblendet`) : null,
        description.text ? createElement("span", { class: "muted db-finding-text" }, description.text) : null,
        createElement(
          "span",
          { class: "db-check-actions" },
          rowState.checkedAt ? createElement("span", { class: "muted db-check-time" }, "geprüft ", createTimeElement(rowState.checkedAt)) : null,
          rowState.extraAction ?? null,
          shownFindings.length
            ? createElement(
                "button",
                {
                  class: "button small",
                  type: "button",
                  "data-focus-key": `toggle:${rowId}`,
                  "data-focus-fallback": `run:${rowId}`,
                  "aria-expanded": String(isOpen),
                  "aria-controls": isOpen ? tableId : null,
                  "aria-label": `${isOpen ? "Zuklappen" : formatPlural(shownFindings.length, "Fund", "Funde")}: ${description.title}`,
                  onclick: () => {
                    if (checkState.openRowIds.has(rowId)) checkState.openRowIds.delete(rowId);
                    else checkState.openRowIds.add(rowId);
                    drawChecks();
                  },
                },
                isOpen ? "Zuklappen" : formatPlural(shownFindings.length, "Fund", "Funde"),
              )
            : null,
          createElement(
            "button",
            {
              class: "button small",
              type: "button",
              disabled: rowState.isBlocked,
              "data-focus-key": `run:${rowId}`,
              "aria-label": `${rowState.isRunning ? "Läuft" : "Prüfen"}: ${description.title}`,
              onclick: () => rowState.runCheck(),
            },
            rowState.isRunning ? "Läuft …" : "Prüfen",
          ),
        ),
      ),
      rowState.note ? createElement("p", { class: "muted db-check-note" }, rowState.note) : null,
      rowState.extraContent ?? null,
      isOpen ? createElement("div", { id: tableId, class: "db-check-findings" }, createFindingTable(model, shownFindings)) : null,
    );
  }

  function createFindingTable(model, findings) {
    /** Erzeugt die Song-Zelle, ohne Songnamen mit der Song-ID */
    const createSongCell = (finding) => createCell(finding.song_name ?? (finding.song_id != null ? `Song ${finding.song_id}` : "–"));
    const actionHeader = { label: createElement("span", { class: "visually-hidden" }, "Aktion") };
    const headers = {
      database: ["Song", "Tabelle", { label: "ID", isNumeric: true }, "Detail", actionHeader],
      content: ["Song", "Stand", "Betroffen", "Detail", actionHeader],
      file: ["Song", "Stand", "Datei", "Detail", actionHeader],
    }[model.kind];
    const createKindCells = (finding) => {
      if (model.kind === "database") {
        return [
          createSongCell(finding),
          createCell(tableNames[finding.table_name] ?? finding.table_name ?? "–"),
          createCell(finding.row_id != null ? String(finding.row_id) : "–", { isNumeric: true, isMonospace: true }),
        ];
      }
      if (model.kind === "content") return [createSongCell(finding), createCell(createFindingStateChip(finding.state)), createCell(finding.target)];
      return [
        createSongCell(finding),
        createCell(createFindingStateChip(finding.state)),
        createCell([
          `${tableNames[finding.table_name] ?? finding.table_name} ${finding.row_id}`,
          createElement("small", { class: "mono db-path db-file-path" }, `${finding.bucket}/${finding.path}`),
        ]),
      ];
    };
    return createTable(
      headers,
      findings.map((finding) =>
        createElement(
          "tr",
          { class: checkState.hiddenKeys.has(finding.key) ? "db-hidden" : null },
          createKindCells(finding),
          createCell(finding.usage ? `${finding.detail} · ${finding.usage}` : finding.detail, { className: "db-detail" }),
          createCell(createHideButton(finding, model.description.title, `toggle:${model.kind}:${model.name} run:${model.kind}:${model.name}`), {
            className: "db-hide",
          }),
        ),
      ),
      `db-finding-table db-finding-table-${model.kind}`,
    );
  }

  function createHideButton(finding, title, fallbackFocusKey) {
    const isHidden = checkState.hiddenKeys.has(finding.key);
    const label = isHidden ? "Einblenden" : "Ausblenden";
    return createElement(
      "button",
      {
        class: "button small",
        type: "button",
        "aria-busy": checkState.changingKeys.has(finding.key) ? "true" : null,
        "data-focus-key": `hide:${finding.key}`,
        "data-focus-fallback": fallbackFocusKey,
        "aria-label": `${label}: ${title}, ${finding.song_name ?? finding.target ?? ""} ${finding.detail}`.trim(),
        onclick: () => toggleHidden(finding),
      },
      label,
    );
  }

  async function toggleHidden(finding) {
    const key = finding.key;
    if (checkState.changingKeys.has(key)) return;
    const shouldHide = !checkState.hiddenKeys.has(key);
    checkState.changingKeys.add(key);
    setHidden(key, shouldHide);
    checkState.hiddenError = null;
    drawChecks();
    try {
      if (shouldHide) await load("/api/hidden-findings", life, { method: "POST", body: { key, check_name: finding.check } });
      else await load(`/api/hidden-findings/${key}`, life, { method: "DELETE" });
    } catch (error) {
      if (!life.isAlive || (!shouldHide && error?.code === "not_found")) return;
      setHidden(key, !shouldHide);
      checkState.hiddenError = error;
    } finally {
      checkState.changingKeys.delete(key);
      if (life.isAlive) drawChecks();
    }
  }

  function setHidden(key, isHidden) {
    if (isHidden) checkState.hiddenKeys.add(key);
    else checkState.hiddenKeys.delete(key);
    if (checkState.isLoadingHidden) checkState.hiddenChangesDuringLoad.set(key, isHidden);
  }

  function restoreFocus(focusSnapshot) {
    if (!focusSnapshot) return;
    if (!focusSnapshot.element.disabled && (slots.checks.contains(focusSnapshot.element) || slots.checkActions.contains(focusSnapshot.element))) {
      if (document.activeElement !== focusSnapshot.element) focusSnapshot.element.focus();
      return;
    }
    for (const key of focusSnapshot.keys) {
      const selector = `[data-focus-key="${CSS.escape(key)}"]`;
      const target = slots.checks.querySelector(selector) ?? slots.checkActions.querySelector(selector);
      if (target && !target.disabled) {
        target.focus();
        return;
      }
    }
  }

  sha256Backfill.draw();
  fileCheckJob.draw();
  mp3Conversion.draw();
  drawChecks();
  loadAll();
  return () => life.dispose();
}

function createBackgroundJob({
  life,
  slot,
  url,
  buttonLabel,
  progressLabel,
  drawResult,
  shouldShowLastResult = false,
  onFinished = null,
  buildRequestBody = null,
  onProgress = null,
  confirmStart = null,
}) {
  const idleProgress = { running: false, total: 0, done: 0, failed: 0 };
  const jobState = { progress: null, pollTimer: null, isStarting: false, failureCount: 0, pollError: null };
  life.addCleanup(() => clearTimeout(jobState.pollTimer));

  function draw() {
    const progress = jobState.progress;
    const isRunning = Boolean(progress?.running) || jobState.isStarting;
    let statusContent = null;
    if (progress?.error) {
      statusContent = createErrorView(progress.error);
    } else if (jobState.pollError) {
      // Stand nicht mehr abrufbar: Fehler mit Ausweg statt eines ewig gesperrten Knopfs
      statusContent = createElement(
        "p",
        { class: "muted", role: "status" },
        `${describeViewError(jobState.pollError)} `,
        createElement("button", { class: "button small", type: "button", onclick: retryPolling }, "Erneut versuchen"),
      );
    } else if (isRunning) {
      const percent = progress?.total ? Math.round((progress.done / progress.total) * 100) : 0;
      statusContent = [
        createElement(
          "div",
          { class: "progress", role: "progressbar", "aria-label": progressLabel, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(percent) },
          createElement("span", { style: `width: ${percent}%` }),
        ),
        createElement("p", { class: "muted", role: "status" }, progress?.total ? `${progress.done} / ${progress.total}` : "Sucht …"),
      ];
    } else if (progress?.isFinished || (shouldShowLastResult && progress?.finished_at)) {
      statusContent = drawResult(progress);
    }
    const wasFocused = slot.contains(document.activeElement);
    fill(
      slot,
      statusContent,
      jobState.pollError
        ? null
        : createElement(
            "button",
            { class: "button small", type: "button", disabled: isRunning, onclick: confirmAndStart },
            isRunning ? "Läuft …" : buttonLabel,
          ),
    );
    if (wasFocused) slot.querySelector("button:not(:disabled)")?.focus();
  }

  /** Fragt mit [confirmStart] nach, falls gesetzt, und startet dann den Durchgang */
  async function confirmAndStart() {
    if (confirmStart && !(await confirmStart())) return;
    if (life.isAlive) start();
  }

  function retryPolling() {
    jobState.failureCount = 0;
    jobState.pollError = null;
    draw();
    poll();
  }

  async function poll() {
    if (!life.isAlive) return;
    try {
      const progress = await load(url, life);
      if (!life.isAlive) return;
      jobState.failureCount = 0;
      jobState.pollError = null;
      applyProgress(progress ?? idleProgress);
    } catch (error) {
      if (!life.isAlive) return;
      clearTimeout(jobState.pollTimer);
      if (isSessionExpired(error)) return;
      if (!jobState.progress) {
        jobState.progress = { running: false, error };
        draw();
        reportError(error);
        return;
      }
      if (!jobState.progress.running) return;
      // Ein einzelner Netzfehler während eines Durchgangs: später erneut fragen
      jobState.failureCount += 1;
      if (jobState.failureCount >= maximumBackgroundJobFailures) {
        jobState.pollError = error;
        draw();
        reportError(error);
        return;
      }
      jobState.pollTimer = setTimeout(poll, backgroundJobRetryMilliseconds);
    }
  }

  /** Meldet [error] an onProgress als Stand, der nicht mehr läuft */
  function reportError(error) {
    onProgress?.({ ...jobState.progress, running: false, error });
  }

  function applyProgress(progress) {
    const wasRunning = jobState.progress?.running ?? false;
    jobState.progress = { ...progress, isFinished: !progress.running && (wasRunning || jobState.progress?.isFinished) };
    draw();
    onProgress?.(jobState.progress);
    if (wasRunning && !progress.running && !jobState.isStarting) onFinished?.(progress);
    clearTimeout(jobState.pollTimer);
    if (progress.running) jobState.pollTimer = setTimeout(poll, backgroundJobPollMilliseconds);
  }

  async function start(requestBody = buildRequestBody?.()) {
    if (jobState.isStarting || (jobState.progress?.running && !jobState.pollError)) return;
    jobState.isStarting = true;
    jobState.failureCount = 0;
    jobState.pollError = null;
    clearTimeout(jobState.pollTimer);
    jobState.progress = {
      ...idleProgress,
      results: jobState.progress?.results,
      last_run_results: jobState.progress?.last_run_results,
      checks: requestBody?.checks,
      running: true,
      isFinished: false,
    };
    draw();
    onProgress?.(jobState.progress);
    try {
      const progress = await load(url, life, requestBody === undefined ? { method: "POST" } : { method: "POST", body: requestBody });
      if (!life.isAlive) return;
      jobState.isStarting = false;
      applyProgress(progress ?? idleProgress);
    } catch (error) {
      if (!life.isAlive) return;
      jobState.isStarting = false;
      jobState.progress = { running: false, error };
      draw();
      onProgress?.(jobState.progress);
    }
  }

  return { draw, poll, start };
}

// Höhe eines Panels ohne Streckung: Oberkante bis Ende des letzten Inhalts plus Innenabstand unten
function measureNaturalPanelHeight(element) {
  const lastChild = element.lastElementChild;
  if (!lastChild) return element.getBoundingClientRect().height;
  const style = getComputedStyle(element);
  return lastChild.getBoundingClientRect().bottom - element.getBoundingClientRect().top + parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth);
}

function createFindingStateChip(findingState) {
  if (!findingState) return createElement("span", { class: "muted" }, "–");
  const releaseDate = parseDate(findingState.release_at);
  const [kind, describeState] = findingStates[findingState.kind] ?? ["muted", () => findingState.kind];
  return createElement("span", { class: `chip ${kind}`, title: releaseDate ? formatDate(releaseDate) : null }, describeState(releaseDate ? shortDateFormat.format(releaseDate) : ""));
}

// Nachrichten

export function renderMessages(container, { signal } = {}) {
  const life = createLifecycle(signal);
  const slot = createElement("div", {});
  let notifications = [];
  let searchQuery = "";
  const notificationList = createElement("div", { class: "msg-list" });
  const searchInput = createElement("input", {
    class: "input msg-search",
    type: "search",
    placeholder: "Suchen",
    "aria-label": "Nachrichten durchsuchen",
    oninput: (event) => {
      searchQuery = event.target.value.trim().toLowerCase();
      drawNotifications();
    },
  });
  const loadNotifications = () =>
    loadInto(slot, life, "/api/notifications", (feed) => {
      notifications = feed?.notifications ?? [];
      drawNotifications();
      return notificationList;
    });

  fill(
    container,
    createElement(
      "div",
      { class: "page msg-page" },
      createPageTitle("Nachrichten"),
      searchInput,
      slot,
    ),
  );

  function drawNotifications() {
    const visibleNotifications = searchQuery
      ? notifications.filter((notification) => `${notification.title ?? ""} ${notification.message ?? ""}`.toLowerCase().includes(searchQuery))
      : notifications;
    if (!notifications.length) {
      fill(notificationList, createEmptyView("Noch keine Nachrichten", null));
      return;
    }
    if (!visibleNotifications.length) {
      fill(notificationList, createEmptyView("Nichts gefunden", null));
      return;
    }
    const sortedNotifications = [...visibleNotifications].sort((left, right) => String(right.sent_at).localeCompare(String(left.sent_at)));
    fill(
      notificationList,
      groupByDay(sortedNotifications, (notification) => notification.sent_at).map((group) =>
        createElement(
          "section",
          { class: "msg-day" },
          createElement("h2", { class: "msg-day-title" }, group.title),
          createElement(
            "ol",
            { class: "panel msg-items" },
            group.entries.map((notification) => {
              const sentAt = parseDate(notification.sent_at);
              // Eine Zeile pro Nachricht: Uhrzeit, Titel, Text (Zeilen mit · verbunden), Zustellung
              return createElement(
                "li",
                { class: "msg-item" },
                createElement("time", { class: "muted mono msg-time", datetime: sentAt?.toISOString() ?? "", title: formatDate(notification.sent_at) }, sentAt ? timeFormat.format(sentAt) : "–"),
                createElement("h3", { class: "msg-title" }, notification.title ?? "Ohne Titel"),
                createElement("p", { class: "msg-text" }, (notification.message ?? "").split("\n").map((line) => line.trim()).filter(Boolean).join(" · ")),
                createElement("span", { class: "msg-delivery" }, createDeliveryChip(notification.status_code)),
              );
            }),
          ),
        ),
      ),
    );
  }

  loadNotifications();
  return () => life.dispose();
}

function createDeliveryChip(statusCode) {
  if (statusCode == null) return null;
  if (statusCode >= 200 && statusCode < 300) return createStatusChip("ok", "Zugestellt");
  return createStatusChip("error", `Fehler ${statusCode}`);
}

// Server

export function renderServer(container, { signal } = {}) {
  const life = createLifecycle(signal);
  const slot = createElement("div", {});
  let refreshTimer = null;
  let isLoading = false;

  const refresh = async () => {
    if (isLoading || !life.isAlive) return;
    isLoading = true;
    clearTimeout(refreshTimer);
    await loadInto(slot, life, "/api/latency", drawLatency);
    isLoading = false;
    scheduleRefresh();
  };

  function drawLatency(latencyData) {
    chartLife?.dispose();
    chartLife = createLifecycle();
    const intervalSeconds = latencyData?.interval_seconds ?? 60;
    return [createLatencySection("Supabase", latencyData?.samples ?? [], intervalSeconds), createLatencySection("Speicher", latencyData?.storage_samples ?? [], intervalSeconds)];
  }

  function createLatencySection(targetName, samples, intervalSeconds) {
    const heading = createElement("h2", { class: "srv-heading" }, targetName);
    if (!samples.length) {
      return createElement("section", { class: "srv-section" }, heading, createEmptyView("Noch keine Messungen", null));
    }
    const okLatencies = samples.filter((sample) => sample.ok && sample.ms != null).map((sample) => sample.ms).sort((left, right) => left - right);
    const failedSamples = samples.filter((sample) => !sample.ok);
    const latestSample = [...samples].sort((left, right) => String(right.at).localeCompare(String(left.at)))[0];
    const median = findPercentile(okLatencies, 0.5);
    const percentile95 = findPercentile(okLatencies, 0.95);
    const failureRate = failedSamples.length / samples.length;
    /** Formatiert eine Antwortzeit in ms, ohne Wert als Strich */
    const formatLatency = (latency) => (latency == null ? "–" : `${numberFormat.format(Math.round(latency))} ms`);

    const tiles = createTileRow([
      createTile("Aktuell", latestSample?.ok ? formatLatency(latestSample.ms) : createElement("span", {}, createStatusChip("error", "Ausfall"))),
      createTile("Median", formatLatency(median)),
      createTile("P95", formatLatency(percentile95)),
      createTile("Fehlmessungen", createElement("span", {}, numberFormat.format(failedSamples.length), createElement("small", { class: "muted" }, percentFormat.format(failureRate)))),
    ]);
    const outages = groupOutageRanges(failedSamples, intervalSeconds);
    const latencyChart = createLatencyChart(samples, intervalSeconds, chartLife, targetName);

    // Stundenweise Zusammenfassung als Tabellenansicht des Diagramms
    const hourEntries = new Map();
    for (const sample of samples) {
      const sampleDate = parseDate(sample.at);
      if (!sampleDate) continue;
      const hour = new Date(sampleDate);
      hour.setMinutes(0, 0, 0);
      const hourKey = hour.getTime();
      const hourEntry = hourEntries.get(hourKey) ?? { hour, latencies: [], failureCount: 0 };
      if (sample.ok && sample.ms != null) hourEntry.latencies.push(sample.ms);
      else hourEntry.failureCount += 1;
      hourEntries.set(hourKey, hourEntry);
    }
    const hourRows = [...hourEntries.values()]
      .sort((left, right) => right.hour - left.hour)
      .map((hourEntry) => {
        const sortedLatencies = hourEntry.latencies.sort((left, right) => left - right);
        return createElement(
          "tr",
          {},
          createCell(`${timeFormat.format(hourEntry.hour)} Uhr`, { isMonospace: true }),
          createCell(formatLatency(findPercentile(sortedLatencies, 0.5)), { isNumeric: true }),
          createCell(formatLatency(sortedLatencies.at(-1) ?? null), { isNumeric: true }),
          createCell(hourEntry.failureCount ? createElement("span", { class: "srv-failures" }, numberFormat.format(hourEntry.failureCount)) : "0", { isNumeric: true }),
        );
      });

    const sectionGrid = createElement(
      "div",
      { class: "grid" },
      createElement("div", { class: "view-wide" }, tiles),
      createPanel(
        { title: "Antwortzeit (24 h)", isWide: true, headingLevel: 3 },
        latencyChart.elements,
        createElement(
          "details",
          { class: "viz-table-toggle" },
          createElement("summary", {}, "Pro Stunde"),
          createTable(["Stunde", { label: "Median", isNumeric: true }, { label: "Max", isNumeric: true }, { label: "Fehlmessungen", isNumeric: true }], hourRows),
        ),
      ),
      outages.length
        ? createPanel(
            { title: "Ausfälle", isWide: true, headingLevel: 3 },
            createElement(
              "ol",
              { class: "srv-outages" },
              outages.slice(0, 50).map((outageRange) =>
                createElement(
                  "li",
                  {},
                  createElement(
                    "time",
                    { datetime: outageRange.start.toISOString(), title: formatDate(outageRange.start.toISOString()) },
                    `${shortDayFormat.format(outageRange.start)} ${timeFormat.format(outageRange.start)}${outageRange.count > 1 ? `–${timeFormat.format(outageRange.end)}` : ""}`,
                  ),
                  createElement("span", { class: "muted" }, `${outageRange.minutes} Min.`),
                ),
              ),
            ),
          )
        : null,
    );
    return createElement("section", { class: "srv-section" }, heading, sectionGrid);
  }

  const scheduleRefresh = () => {
    clearTimeout(refreshTimer);
    if (!life.isAlive || document.visibilityState !== "visible") return;
    refreshTimer = setTimeout(refresh, latencyRefreshMilliseconds);
  };
  /** Lädt neu, sobald der Tab sichtbar wird, und hält den Timer an, solange er verborgen ist */
  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") refresh();
    else clearTimeout(refreshTimer);
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  life.addCleanup(() => {
    clearTimeout(refreshTimer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  });

  fill(
    container,
    createElement(
      "div",
      { class: "page srv-page" },
      createPageTitle("Server"),
      slot,
    ),
  );

  let chartLife = null;
  life.addCleanup(() => chartLife?.dispose());

  refresh();
  return () => life.dispose();
}

function findPercentile(sortedValues, fraction) {
  if (!sortedValues.length) return null;
  const index = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(fraction * sortedValues.length) - 1));
  return sortedValues[index];
}

// Aufeinanderfolgende Fehlmessungen als ein Ausfall, neueste zuerst
function groupOutageRanges(failedSamples, intervalSeconds) {
  const failureDates = failedSamples
    .map((sample) => parseDate(sample.at))
    .filter(Boolean)
    .sort((left, right) => left - right);
  const maximumGapMilliseconds = intervalSeconds * 1000 * 1.5;
  const ranges = [];
  for (const failureDate of failureDates) {
    const lastRange = ranges.at(-1);
    if (lastRange && failureDate - lastRange.end <= maximumGapMilliseconds) {
      lastRange.end = failureDate;
      lastRange.count += 1;
    } else {
      ranges.push({ start: failureDate, end: failureDate, count: 1 });
    }
  }
  for (const range of ranges) range.minutes = Math.max(1, Math.round((range.count * intervalSeconds) / 60));
  return ranges.reverse();
}

function createLatencyChart(samples, intervalSeconds, life, targetName) {
  const frame = createElement("div", { class: "viz-frame" });
  const chartSlot = createElement("div", {});
  frame.append(chartSlot);
  const tooltip = createTooltipLayer(frame);
  const datedSamples = samples
    .map((sample) => ({ ...sample, date: parseDate(sample.at) }))
    .filter((sample) => sample.date)
    .sort((left, right) => left.date - right.date);
  const endTime = datedSamples.length ? Math.max(Date.now(), datedSamples.at(-1).date.getTime()) : Date.now();
  const startTime = endTime - 24 * 3600 * 1000;
  const maximumGapMilliseconds = intervalSeconds * 1000 * 2.5;

  const responsiveChart = createResponsiveChart(frame, life, (width) => {
    const height = 240;
    const margin = { top: 14, right: 12, bottom: 28, left: 48 };
    const plotWidth = Math.max(10, width - margin.left - margin.right);
    const plotHeight = height - margin.top - margin.bottom;
    const okLatencies = datedSamples.filter((sample) => sample.ok && sample.ms != null).map((sample) => sample.ms);
    const ticks = computeNiceTicks(Math.max(50, ...okLatencies), 4);
    const maximum = ticks.at(-1);
    /** Rechnet einen Zeitpunkt in die x-Koordinate um */
    const computeX = (time) => margin.left + ((time - startTime) / (endTime - startTime)) * plotWidth;
    /** Rechnet eine Antwortzeit in die y-Koordinate um, oben auf die Skala begrenzt */
    const computeY = (latency) => margin.top + plotHeight - (Math.min(latency, maximum) / maximum) * plotHeight;

    const grid = ticks.map((tick) =>
      createSvgElement(
        "g",
        {},
        createSvgElement("line", { class: tick === 0 ? "viz-baseline" : "viz-grid", x1: margin.left, x2: width - margin.right, y1: computeY(tick), y2: computeY(tick) }),
        createSvgElement("text", { class: "viz-axis-label", x: margin.left - 6, y: computeY(tick), "text-anchor": "end", "dominant-baseline": "middle" }, `${numberFormat.format(tick)} ms`),
      ),
    );

    const hourLabels = [];
    const firstHour = new Date(startTime);
    firstHour.setMinutes(0, 0, 0);
    const labelStep = plotWidth < 480 ? 6 : 3;
    for (let time = firstHour.getTime() + 3600 * 1000; time <= endTime; time += 3600 * 1000) {
      const date = new Date(time);
      if (date.getHours() % labelStep !== 0) continue;
      hourLabels.push(createSvgElement("text", { class: "viz-axis-label", x: computeX(time), y: height - 8, "text-anchor": "middle" }, `${String(date.getHours()).padStart(2, "0")}:00`));
    }

    // Linie und Fläche brechen bei Ausfällen und Messlücken ab
    const segments = [];
    let currentSegment = [];
    let previousSample = null;
    for (const sample of datedSamples) {
      const isBroken = !sample.ok || sample.ms == null || (previousSample && sample.date - previousSample.date > maximumGapMilliseconds);
      if (isBroken && currentSegment.length) {
        segments.push(currentSegment);
        currentSegment = [];
      }
      if (sample.ok && sample.ms != null) currentSegment.push(sample);
      previousSample = sample;
    }
    if (currentSegment.length) segments.push(currentSegment);
    const linePaths = segments.map((segment) =>
      segment.length === 1
        ? createSvgElement("circle", { class: "viz-line-dot", cx: computeX(segment[0].date.getTime()), cy: computeY(segment[0].ms), r: 2 })
        : createSvgElement("path", { class: "viz-line", d: segment.map((sample, index) => `${index ? "L" : "M"}${computeX(sample.date.getTime()).toFixed(1)},${computeY(sample.ms).toFixed(1)}`).join(" ") }),
    );
    const areaPaths = segments
      .filter((segment) => segment.length > 1)
      .map((segment) => {
        const firstX = computeX(segment[0].date.getTime()).toFixed(1);
        const lastX = computeX(segment.at(-1).date.getTime()).toFixed(1);
        const linePath = segment.map((sample) => `L${computeX(sample.date.getTime()).toFixed(1)},${computeY(sample.ms).toFixed(1)}`).join(" ");
        return createSvgElement("path", { class: "viz-area", d: `M${firstX},${margin.top + plotHeight} ${linePath} L${lastX},${margin.top + plotHeight} Z` });
      });

    // Zusammenhängende Ausfälle als ein roter Bereich, unten ein kräftiger Streifen
    const outages = [];
    for (const sample of datedSamples) {
      if (sample.ok) continue;
      const lastOutage = outages.at(-1);
      const time = sample.date.getTime();
      if (lastOutage && time - lastOutage.end <= maximumGapMilliseconds) lastOutage.end = time;
      else outages.push({ start: time, end: time });
    }
    const outageMarks = outages.map((outage) => {
      const left = computeX(outage.start - (intervalSeconds * 1000) / 2);
      const right = computeX(outage.end + (intervalSeconds * 1000) / 2);
      const outageWidth = Math.max(3, right - left);
      return createSvgElement(
        "g",
        {},
        createSvgElement("rect", { class: "viz-outage", x: left, y: margin.top, width: outageWidth, height: plotHeight }),
        createSvgElement("rect", { class: "viz-outage-strip", x: left, y: margin.top + plotHeight - 4, width: outageWidth, height: 4 }),
      );
    });

    const crosshair = createSvgElement("line", { class: "viz-crosshair", x1: 0, x2: 0, y1: margin.top, y2: margin.top + plotHeight, visibility: "hidden" });
    const marker = createSvgElement("circle", { class: "viz-marker", r: 4, cx: 0, cy: 0, visibility: "hidden" });
    const overlay = createSvgElement("rect", {
      class: "viz-overlay",
      x: margin.left,
      y: margin.top,
      width: plotWidth,
      height: plotHeight,
      tabindex: "0",
      role: "img",
      "aria-label": `Antwortzeit von ${targetName} der letzten 24 Stunden, ${datedSamples.length} Messungen, ${outages.length} Ausfälle. Pfeiltasten wählen eine Messung.`,
    });
    fill(
      chartSlot,
      createSvgElement("svg", { class: "viz-svg", width, height, viewBox: `0 0 ${width} ${height}` }, grid, outageMarks, areaPaths, linePaths, hourLabels, crosshair, marker, overlay),
    );

    if (!datedSamples.length) return;
    const sampleTimes = datedSamples.map((sample) => sample.date.getTime());
    const findNearestIndex = (offsetX) => {
      const time = startTime + ((offsetX - margin.left) / plotWidth) * (endTime - startTime);
      let low = 0;
      let high = sampleTimes.length - 1;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (sampleTimes[middle] < time) low = middle + 1;
        else high = middle;
      }
      return low > 0 && Math.abs(sampleTimes[low - 1] - time) < Math.abs(sampleTimes[low] - time) ? low - 1 : low;
    };
    attachIndexedPointer(
      overlay,
      datedSamples.length,
      (offsetX) => findNearestIndex(offsetX + margin.left),
      (index) => {
        const sample = datedSamples[index];
        const sampleX = computeX(sample.date.getTime());
        crosshair.setAttribute("x1", String(sampleX));
        crosshair.setAttribute("x2", String(sampleX));
        crosshair.setAttribute("visibility", "visible");
        if (sample.ok && sample.ms != null) {
          marker.setAttribute("cx", String(sampleX));
          marker.setAttribute("cy", String(computeY(sample.ms)));
          marker.setAttribute("visibility", "visible");
        } else {
          marker.setAttribute("visibility", "hidden");
        }
        tooltip.show(sampleX, sample.ok && sample.ms != null ? computeY(sample.ms) : margin.top + plotHeight / 2, [
          sample.ok && sample.ms != null
            ? { primaryText: `${numberFormat.format(Math.round(sample.ms))} ms`, label: timeFormat.format(sample.date), keyClass: "viz-key-line" }
            : { primaryText: "Ausfall", label: timeFormat.format(sample.date), keyClass: "viz-key-outage" },
        ]);
      },
      () => {
        crosshair.setAttribute("visibility", "hidden");
        marker.setAttribute("visibility", "hidden");
        tooltip.hide();
      },
    );
  });

  const legend = createElement(
    "ul",
    { class: "viz-legend" },
    createElement("li", {}, createElement("span", { class: "viz-key viz-key-line", "aria-hidden": "true" }), "Antwortzeit"),
    createElement("li", {}, createElement("span", { class: "viz-swatch viz-swatch-outage", "aria-hidden": "true" }), "Ausfall"),
  );
  return {
    elements: [frame, legend],
    /** Zeichnet das Diagramm sofort neu, auch bei gleicher Breite */
    redraw: () => responsiveChart.forceRedraw(),
  };
}
