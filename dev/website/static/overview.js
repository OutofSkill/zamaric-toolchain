// Bereich Übersicht: Startseite der Entwicklerseite mit Statusleiste und Kacheln.
// Holt alles über GET /api/overview. Jeder Teil der Antwort ist {data} oder
// {error}, ein Fehler betrifft also nur seine Kachel. Lädt jede Minute neu,
// solange der Bereich offen und der Tab sichtbar ist. Beim Neuladen bleiben die
// alten Werte stehen, bis die neuen da sind.

// Eigene Dateien
import { createElement, describeError, describeTime, formatBytes, formatDate, formatNumber, formatRelativeTime, request } from "./app.js";

const refreshIntervalMilliseconds = 60 * 1000; // Abstand zwischen zwei Ladevorgängen
const cronStaleMilliseconds = 2 * 60 * 60 * 1000; // Zeit ohne Cron-Lauf, ab der der Cron als hängend gilt
const svgNamespace = "http://www.w3.org/2000/svg"; // Namespace für SVG-Elemente

const shortDayFormat = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", timeZone: "Europe/Berlin" }); // Datumsformat Tag.Monat für die Wochenachse
const timeFormat = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" }); // Uhrzeitformat der Statusleiste
const releaseDateFormat = new Intl.DateTimeFormat("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" }); // Format für den Zeitpunkt einer Freigabe

const commitTypes = { // Anzeigenamen der Commit-Typen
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
};

const buckets = [ // Buckets in fester Reihenfolge, damit jeder immer dieselbe Farbe hat
  { id: "audio", name: "Audio", slot: 1 },
  { id: "sheet_music", name: "Noten", slot: 2 },
];

const statusSymbols = { ok: "✓", error: "✕", warn: "!", muted: "•" }; // Zeichen je Statusart
const statusWords = { ok: "in Ordnung", error: "Fehler", warn: "Achtung", muted: "unbekannt" }; // Vorlesetext je Statusart
const latencyKeys = new Set(["supabase", "storage"]); // Statuseinträge, deren Detail sich auf 24 h bezieht

// Übersicht

export function renderOverview(container, { signal } = {}) {
  const abortController = new AbortController();
  const staleNotice = createElement("p", { class: "ov-notice", role: "status", "aria-live": "polite" });
  const pageBody = createElement("div", { class: "ov-body", "aria-busy": "true" }, createElement("p", { class: "loading", role: "status" }, "Lädt …"));
  let refreshTimer = null;
  let isLoading = false;
  let hasData = false;
  let isAlive = true;
  let shownMarkup = null;

  const dispose = () => {
    if (!isAlive) return;
    isAlive = false;
    clearTimeout(refreshTimer);
    abortController.abort();
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
  if (signal) {
    if (signal.aborted) dispose();
    else signal.addEventListener("abort", dispose, { once: true });
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    if (!isAlive || document.visibilityState !== "visible") return;
    refreshTimer = setTimeout(refresh, refreshIntervalMilliseconds);
  }

  /** Lädt neu, sobald der Tab sichtbar wird, und hält den Timer sonst an */
  function onVisibilityChange() {
    if (document.visibilityState === "visible") refresh();
    else clearTimeout(refreshTimer);
  }

  // Ersetzt den Inhalt in einem Rutsch und gibt den Fokus an dasselbe Element zurück.
  // Sieht der neue Inhalt genauso aus wie der alte, bleibt der alte stehen:
  // Textauswahl, Tooltips und die Leseposition des Screenreaders gehen dann
  // nicht verloren. Verglichen wird das Ergebnis, nicht die Antwort, damit
  // relative Zeiten wie "vor 5 Min." und die Cron-Ampel trotzdem mitlaufen.
  function showOverview(overview) {
    const newElements = [createStatusStrip(overview), createTiles(overview)];
    const markup = newElements.map((element) => element.outerHTML).join("");
    if (markup === shownMarkup) return;
    shownMarkup = markup;
    const focusKey = document.activeElement?.closest?.("[data-focus-key]")?.dataset.focusKey ?? null;
    const releasesScrollTop = pageBody.querySelector(".ov-releases")?.scrollTop ?? 0;
    pageBody.replaceChildren(...newElements);
    const releasesList = pageBody.querySelector(".ov-releases");
    if (releasesList) releasesList.scrollTop = releasesScrollTop;
    if (focusKey) pageBody.querySelector(`[data-focus-key="${focusKey}"]`)?.focus({ preventScroll: true });
  }

  async function refresh() {
    if (isLoading || !isAlive) return;
    isLoading = true;
    clearTimeout(refreshTimer);
    pageBody.setAttribute("aria-busy", "true");
    try {
      const overview = await request("/api/overview", { signal: abortController.signal });
      if (!isAlive) return;
      showOverview(overview ?? {});
      hasData = true;
      staleNotice.textContent = "";
      staleNotice.removeAttribute("title");
    } catch (error) {
      if (!isAlive || error?.name === "AbortError") return;
      if (isSessionExpired(error)) {
        dispose();
        return;
      }
      const errorText = describeError(error?.code);
      if (hasData) {
        staleNotice.textContent = `Nicht aktuell: ${errorText}`;
      } else {
        pageBody.replaceChildren(createElement("div", { class: "error-box", role: "alert" }, createElement("p", {}, errorText)));
        shownMarkup = null;
      }
    } finally {
      isLoading = false;
      if (isAlive) {
        pageBody.removeAttribute("aria-busy");
        scheduleRefresh();
      }
    }
  }

  if (isAlive) document.addEventListener("visibilitychange", onVisibilityChange);

  container.replaceChildren(
    createElement("div", { class: "page ov-page" }, createElement("h1", { class: "visually-hidden" }, "Übersicht"), staleNotice, pageBody),
  );

  refresh();
  return dispose;
}

/** Prüft, ob [error] eine abgelaufene Session meldet */
function isSessionExpired(error) {
  return error?.name === "SessionExpired" || error?.constructor?.name === "SessionExpired" || error?.code === "unauthorized";
}

// Gemeinsam

/** Formatiert [count] mit Einzahl oder Mehrzahl, etwa „1 Datei“ oder „3 Dateien“ */
function formatCount(count, singular, plural) {
  return `${formatNumber(count)} ${count === 1 ? singular : plural}`;
}

function parseDate(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Gibt den Fehlertext eines Antwortteils zurück oder null */
function readSectionError(section) {
  return section && typeof section === "object" && typeof section.error === "string" ? section.error : null;
}

/** Gibt die Daten eines Antwortteils zurück, wenn sie ein Objekt sind, sonst null */
function readSectionData(section) {
  return section && typeof section === "object" && section.data && typeof section.data === "object" ? section.data : null;
}

// Statusleiste

function createStatusStrip(overview) {
  return createElement(
    "ul",
    { class: "ov-status", "aria-label": "Status" },
    [
      buildSupabaseStatus(overview.latency),
      buildStorageStatus(overview.storage_latency),
      buildGithubStatus(overview.ci),
      buildIntegrityStatus(overview.integrity),
      buildCronStatus(overview.cron),
    ].map(createStatusItem),
  );
}

/** Baut den Statuseintrag für die Antwortzeit von Supabase */
function buildSupabaseStatus(section) {
  return buildLatencyStatus(section, { key: "supabase", href: "#server", label: "Supabase" });
}

function buildLatencyStatus(section, base) {
  const error = readSectionError(section);
  if (error) return { ...base, kind: "muted", valueText: "unbekannt", detail: describeError(error) };
  const latency = readSectionData(section);
  const lastSample = latency?.last;
  const failureCount = latency?.failures ?? 0;
  if (!lastSample) return { ...base, kind: "muted", valueText: "noch keine Messung", detail: null };
  const failureText = failureCount ? `${formatCount(failureCount, "Fehlmessung", "Fehlmessungen")} in 24 h` : null;
  if (!lastSample.ok) {
    const downSince = parseDate(latency?.down_since);
    const sinceText = downSince ? `seit ${timeFormat.format(downSince)} Uhr` : `geprüft ${timeFormat.format(parseDate(lastSample.at) ?? new Date())} Uhr`;
    return { ...base, kind: "error", valueText: "nicht erreichbar", detail: [sinceText, failureText].filter(Boolean).join(" · ") };
  }
  // Beides passt bei 1200 px nicht in eine Zeile: Fehlmessungen haben Vorrang, der Median rückt dann zum Wert
  const medianText = latency?.median_ms != null ? `Median ${formatNumber(latency.median_ms)} ms` : null;
  if (failureText) {
    const valueText = medianText ? `${formatNumber(lastSample.ms)} ms · ${medianText.replace(" ms", "")}` : `${formatNumber(lastSample.ms)} ms`;
    return { ...base, kind: "ok", valueText, detail: failureText };
  }
  return { ...base, kind: "ok", valueText: `${formatNumber(lastSample.ms)} ms`, detail: medianText };
}

/** Baut den Statuseintrag für die Antwortzeit des Speichers */
function buildStorageStatus(section) {
  return buildLatencyStatus(section, { key: "storage", href: "#server", label: "Speicher" });
}

function buildGithubStatus(section) {
  const base = { key: "github", href: "#repo", label: "GitHub" };
  const error = readSectionError(section);
  if (error) return { ...base, kind: "muted", valueText: "unbekannt", detail: describeError(error) };
  const ci = readSectionData(section);
  if (!ci?.configured) return { ...base, kind: "muted", valueText: "nicht eingerichtet", detail: "GITHUB_TOKEN fehlt" };
  const latestRun = ci.latest;
  const runState = describeCiRun(latestRun);
  if (!latestRun) return { ...base, kind: runState.kind, valueText: runState.label, detail: null };
  const shortCommitHash = String(latestRun.commit ?? "").slice(0, 7);
  return { ...base, kind: runState.kind, valueText: runState.label, detail: [shortCommitHash, describeTime(latestRun.updated_at ?? latestRun.started_at)].filter(Boolean).join(" · ") };
}

function describeCiRun(run) {
  if (!run) return { kind: "muted", label: "noch kein Lauf" };
  if (run.status && run.status !== "completed") {
    return { kind: "warn", label: ["queued", "waiting", "pending", "requested"].includes(run.status) ? "wartet" : "läuft" };
  }
  const conclusions = {
    success: { kind: "ok", label: "bestanden" },
    failure: { kind: "error", label: "fehlgeschlagen" },
    timed_out: { kind: "error", label: "Zeit überschritten" },
    startup_failure: { kind: "error", label: "Start fehlgeschlagen" },
    cancelled: { kind: "muted", label: "abgebrochen" },
    skipped: { kind: "muted", label: "übersprungen" },
    action_required: { kind: "warn", label: "Aktion nötig" },
  };
  return conclusions[run.conclusion] ?? { kind: "muted", label: run.conclusion ?? "unbekannt" };
}

function buildIntegrityStatus(section) {
  const base = { key: "integrity", href: "#database", label: "Integrität" };
  const error = readSectionError(section);
  if (error) return { ...base, kind: "muted", valueText: "unbekannt", detail: describeError(error) };
  const integrity = readSectionData(section);
  const errorCount = integrity?.errors ?? 0;
  const warningCount = integrity?.warnings ?? 0;
  if (!errorCount && !warningCount) return { ...base, kind: "ok", valueText: "keine Funde", detail: null };
  const warningText = warningCount ? formatCount(warningCount, "Warnung", "Warnungen") : null;
  if (!errorCount) return { ...base, kind: "warn", valueText: warningText, detail: null };
  return { ...base, kind: "error", valueText: formatCount(errorCount, "Fehler", "Fehler"), detail: warningText };
}

function buildCronStatus(section) {
  const base = { key: "cron", href: "#database", label: "Cron" };
  const error = readSectionError(section);
  if (error) return { ...base, kind: "muted", valueText: "unbekannt", detail: describeError(error) };
  const cron = readSectionData(section);
  const latestRun = cron?.latest;
  const runState = describeCronRun(latestRun);
  const failedCount = cron?.failed_24h ?? 0;
  const failedText = failedCount ? `${formatCount(failedCount, "Fehlschlag", "Fehlschläge")} in 24 h` : null;
  if (!latestRun) return { ...base, kind: runState.kind, valueText: runState.label, detail: null };
  // Der Job läuft stündlich. Kam seit 2 Stunden keiner, hängt der Cron.
  const startedAt = parseDate(latestRun.started_at);
  if (startedAt && Date.now() - startedAt.getTime() > cronStaleMilliseconds && runState.kind !== "error") {
    return { ...base, kind: "warn", valueText: `kein Lauf seit ${formatRelativeTime(latestRun.started_at).replace(/^vor /, "")}`, detail: failedText };
  }
  return { ...base, kind: runState.kind, valueText: `${runState.label} · ${describeTime(latestRun.started_at)}`, detail: failedText };
}

function describeCronRun(run) {
  if (!run) return { kind: "muted", label: "noch kein Lauf" };
  if (run.status === "succeeded") return { kind: "ok", label: "ok" };
  if (run.status === "failed") return { kind: "error", label: "fehlgeschlagen" };
  if (run.status === "running" || run.status === "starting") return { kind: "warn", label: "läuft" };
  return { kind: "muted", label: run.status ?? "unbekannt" };
}

function createStatusItem({ key, href, label, kind, valueText, detail }) {
  return createElement(
    "li",
    { class: "ov-status-item" },
    createElement(
      "a",
      { class: `ov-status-link ov-${kind}`, href, "data-focus-key": `status-${key}` },
      createElement("span", { class: "ov-light", "aria-hidden": "true" }, statusSymbols[kind] ?? "•"),
      createElement(
        "span",
        { class: "ov-status-text" },
        createElement("span", { class: "ov-status-label" }, label, createElement("span", { class: "ov-hidden" }, `: ${statusWords[kind] ?? ""}`)),
        createElement("span", { class: "ov-status-value", title: typeof valueText === "string" ? valueText : null }, valueText),
        detail ? createElement("span", { class: "ov-status-detail muted", title: latencyKeys.has(key) ? `${detail} (letzte 24 h)` : detail }, detail) : null,
      ),
    ),
  );
}

// Kacheln

function createTiles(overview) {
  return createElement(
    "div",
    { class: "ov-grid" },
    createTile({ key: "content", title: "Inhalt", href: null }, overview.content, createContentBody, formatContentMeta),
    createTile({ key: "storage", title: "Speicher", href: "#database" }, overview.storage, createStorageBody),
    createTile({ key: "releases", title: "Warteliste", href: "#database" }, overview.releases, createReleasesBody, formatReleasesMeta),
    createTile({ key: "repo", title: "Repo", href: "#repo" }, overview.repo, createRepoBody, createRepoMeta),
    createTile({ key: "notifications", title: "Nachrichten", href: "#messages" }, overview.notifications, createNotificationsBody),
  );
}

// Die ganze Kachel ist anklickbar: Der Link sitzt in der Überschrift und
// spannt per CSS über die Kachel. So bleibt der Name des Links kurz.
function createTile({ key, title, href }, section, createBody, createMeta) {
  const sectionError = readSectionError(section);
  const sectionData = readSectionData(section);
  let body;
  if (sectionError) {
    body = createElement("p", { class: "ov-error", role: "status" }, createStatusSymbol("error"), describeError(sectionError));
  } else if (!sectionData) {
    body = createElement("p", { class: "muted" }, "Keine Daten");
  } else {
    body = createBody(sectionData);
  }
  const metaContent = !sectionError && sectionData && createMeta ? createMeta(sectionData) : null;
  // Klick irgendwo auf die Kachel öffnet den Bereich, außer beim Markieren von Text.
  // Die Tastatur nimmt den Link in der Überschrift.
  // Ohne href (Inhalt) gibt es keinen Bereich mit mehr Details, die Kachel ist dann nur Anzeige.
  const openArea = (event) => {
    if (event.target.closest?.("a")) return;
    if (String(window.getSelection?.() ?? "")) return;
    location.hash = href;
  };
  return createElement(
    "section",
    { class: `panel ov-tile ov-tile-${key}${href ? " ov-tile-linked" : ""}`, "aria-labelledby": `ov-title-${key}`, onclick: href ? openArea : null },
    createElement(
      "div",
      { class: "ov-tile-head" },
      createElement("h2", { id: `ov-title-${key}` }, href ? createElement("a", { class: "ov-tile-link", href, "data-focus-key": `tile-${key}` }, title) : title),
      metaContent ? createElement("span", { class: "ov-tile-meta muted" }, metaContent) : null,
    ),
    createElement("div", { class: "ov-tile-body" }, body),
  );
}

function createStatusSymbol(kind) {
  return createElement(
    "span",
    { class: `ov-symbol ov-${kind}` },
    createElement("span", { "aria-hidden": "true" }, statusSymbols[kind] ?? "•"),
    createElement("span", { class: "ov-hidden" }, statusWords[kind] ?? ""),
  );
}

function createContentBody(content) {
  const songCount = content.songs ?? 0;
  const pendingCount = Math.min(content.pending_songs ?? 0, songCount);
  const barRows = [
    { label: "Songs", count: songCount, pendingCount },
    { label: "Playbacks", count: content.playbacks ?? 0 },
    { label: "Noten", count: content.sheet_music ?? 0 },
    { label: "Einzähler", count: content.count_ins ?? 0 },
  ];
  const maximumCount = Math.max(1, ...barRows.map((barRow) => barRow.count));
  return createElement(
    "div",
    { class: "ov-content" },
    createElement(
      "ul",
      { class: "ov-bars", "aria-label": "Inhalt" },
      barRows.map((barRow) => {
        const visibleCount = barRow.count - (barRow.pendingCount ?? 0);
        const tooltip = barRow.pendingCount ? `${barRow.label}: ${formatNumber(barRow.count)}, davon ${formatNumber(barRow.pendingCount)} wartend` : `${barRow.label}: ${formatNumber(barRow.count)}`;
        return createElement(
          "li",
          { class: "ov-bar-row", title: tooltip },
          createElement("span", { class: "ov-bar-label" }, barRow.label),
          createElement(
            "span",
            { class: "ov-bar-track", "aria-hidden": "true" },
            visibleCount > 0 ? createElement("span", { class: "ov-bar", style: `width: ${(visibleCount / maximumCount) * 100}%` }) : null,
            barRow.pendingCount ? createElement("span", { class: "ov-bar ov-bar-pending", style: `width: ${(barRow.pendingCount / maximumCount) * 100}%` }) : null,
          ),
          createElement("span", { class: "ov-bar-value" }, formatNumber(barRow.count), barRow.pendingCount ? createElement("span", { class: "ov-hidden" }, `, davon ${formatNumber(barRow.pendingCount)} wartend`) : null),
        );
      }),
    ),
    pendingCount
      ? createElement(
          "p",
          { class: "ov-legend muted" },
          createElement("span", { class: "ov-swatch", "aria-hidden": "true" }),
          "sichtbar",
          createElement("span", { class: "ov-swatch ov-swatch-pending", "aria-hidden": "true" }),
          `${formatNumber(pendingCount)} wartend`,
        )
      : null,
  );
}

/** Gibt die Zahl der Kategorien für den Kachelkopf zurück */
function formatContentMeta(content) {
  return formatCount(content.categories ?? 0, "Kategorie", "Kategorien");
}

function createStorageBody(storage) {
  const bucketRows = Array.isArray(storage.buckets) ? storage.buckets : [];
  const bucketUsages = buckets.map((bucket) => {
    const bucketRow = bucketRows.find((candidate) => candidate.bucket === bucket.id);
    return { ...bucket, bytes: bucketRow?.total_bytes ?? 0, fileCount: bucketRow?.file_count ?? 0 };
  });
  const totalBytes = storage.total_bytes ?? bucketUsages.reduce((sum, bucketUsage) => sum + bucketUsage.bytes, 0);
  if (!totalBytes) return createElement("p", { class: "muted" }, "Keine Dateien");
  return createElement(
    "div",
    { class: "ov-storage" },
    createStorageRing(bucketUsages, totalBytes),
    createElement(
      "ul",
      { class: "ov-storage-list" },
      bucketUsages.map((bucketUsage) =>
        createElement(
          "li",
          {},
          createElement("span", { class: "ov-storage-name" }, createElement("span", { class: `ov-swatch ov-slot-${bucketUsage.slot}`, "aria-hidden": "true" }), bucketUsage.name),
          createElement("span", { class: "ov-storage-size" }, formatBytes(bucketUsage.bytes)),
          createElement("span", { class: "ov-storage-files muted" }, formatCount(bucketUsage.fileCount, "Datei", "Dateien")),
        ),
      ),
    ),
  );
}

// Ring mit 2 px Lücke zwischen den Teilen, Gesamtgröße in der Mitte
function createStorageRing(bucketUsages, totalBytes) {
  const radius = 42;
  const circumference = 2 * Math.PI * radius;
  const gap = bucketUsages.filter((bucketUsage) => bucketUsage.bytes > 0).length > 1 ? 2 : 0;
  let offset = 0;
  const segments = bucketUsages.map((bucketUsage) => {
    const segmentLength = totalBytes > 0 ? (bucketUsage.bytes / totalBytes) * circumference : 0;
    const visibleLength = Math.max(0, segmentLength - gap);
    const segment =
      visibleLength > 0
        ? createSvgElement(
            "circle",
            {
              class: `ov-ring-part ov-slot-${bucketUsage.slot}`,
              cx: 50,
              cy: 50,
              r: radius,
              "stroke-dasharray": `${visibleLength} ${circumference - visibleLength}`,
              "stroke-dashoffset": -offset,
            },
            createSvgElement("title", {}, `${bucketUsage.name}: ${formatBytes(bucketUsage.bytes)}`),
          )
        : null;
    offset += segmentLength;
    return segment;
  });
  return createElement(
    "div",
    { class: "ov-ring" },
    createSvgElement(
      "svg",
      { viewBox: "0 0 100 100", role: "img", "aria-label": `Speicher: ${bucketUsages.map((bucketUsage) => `${bucketUsage.name} ${formatBytes(bucketUsage.bytes)}`).join(", ")}` },
      createSvgElement("circle", { class: "ov-ring-track", cx: 50, cy: 50, r: radius }),
      createSvgElement("g", { transform: "rotate(-90 50 50)" }, segments),
    ),
    createElement("span", { class: "ov-ring-total" }, formatBytes(totalBytes)),
  );
}

function createSvgElement(tag, attributes = {}, ...children) {
  const element = document.createElementNS(svgNamespace, tag);
  for (const [attributeName, attributeValue] of Object.entries(attributes)) {
    if (attributeValue != null) element.setAttribute(attributeName, String(attributeValue));
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

function createReleasesBody(releases) {
  const pendingReleases = releases.pending;
  if (!Array.isArray(pendingReleases)) return createElement("p", { class: "muted" }, "Keine Daten");
  if (!pendingReleases.length) return createElement("p", { class: "ov-quiet" }, "Nichts wartet");
  return createElement(
    "ul",
    { class: "ov-releases", tabindex: "0", "aria-label": "Warteliste", "data-focus-key": "releases-list" },
    pendingReleases.map(createReleaseItem),
  );
}

function createReleaseItem(release) {
  const contentsText = formatReleaseContents(release);
  const releaseAt = parseDate(release.release_at);
  const isDue = (releaseAt?.getTime() ?? Infinity) <= Date.now();
  return createElement(
    "li",
    { class: "ov-release" },
    createElement(
      "p",
      { class: "ov-release-song" },
      createElement("strong", {}, release.song_name ?? "Unbekannter Song"),
      release.category_name ? createElement("span", { class: "muted" }, ` · ${release.category_name}`) : null,
    ),
    createElement(
      "p",
      { class: "ov-release-time" },
      isDue ? "fällig, beim nächsten Cron-Lauf" : releaseAt ? createElement("time", { datetime: releaseAt.toISOString() }, `${releaseDateFormat.format(releaseAt)} Uhr`) : "–",
    ),
    createElement(
      "p",
      { class: "ov-release-kind" },
      createElement("span", { class: `chip ${release.is_new_song ? "warn" : "muted"}` }, release.is_new_song ? "Neuer Song" : "Änderung"),
      contentsText ? createElement("span", { class: "muted" }, contentsText) : null,
    ),
  );
}

function formatReleaseContents(release) {
  const contentTexts = [];
  if (release.playbacks) contentTexts.push(formatCount(release.playbacks, "Playback", "Playbacks"));
  if (release.sheet_music) contentTexts.push(formatCount(release.sheet_music, "Note", "Noten"));
  if (release.count_ins) contentTexts.push(formatCount(release.count_ins, "Einzähler", "Einzähler"));
  return contentTexts.join(" · ");
}

function createTimeElement(iso) {
  const date = parseDate(iso);
  if (!date) return createElement("span", { class: "muted" }, "–");
  return createElement("time", { datetime: date.toISOString(), title: formatDate(iso) }, describeTime(iso));
}

/** Gibt die Länge der Warteliste als Text zurück oder null, wenn nichts wartet */
function formatReleasesMeta(releases) {
  return Array.isArray(releases.pending) && releases.pending.length ? formatCount(releases.pending.length, "wartet", "warten") : null;
}

function createRepoBody(repo) {
  const latestCommit = repo.latest;
  const commitSubject = parseCommitSubject(latestCommit?.subject);
  const commitsThisWeek = repo.this_week ?? 0;
  const commitsLastWeek = repo.last_week ?? 0;
  const weeks = Array.isArray(repo.weeks) ? repo.weeks : [];
  return createElement(
    "div",
    { class: "ov-repo" },
    createElement(
      "div",
      { class: "ov-repo-facts" },
      latestCommit
        ? createElement(
            "p",
            { class: "ov-commit", title: latestCommit.subject ?? "" },
            commitSubject.type ? createElement("span", { class: `chip repo-type repo-type-${commitSubject.type}` }, commitTypes[commitSubject.type]) : null,
            createElement("span", { class: "ov-commit-text" }, commitSubject.text),
          )
        : createElement("p", { class: "muted" }, "Noch keine Commits"),
      latestCommit
        ? createElement(
            "p",
            { class: "ov-commit-meta muted" },
            createElement("span", { class: "mono", title: latestCommit.hash ?? "" }, latestCommit.short ?? String(latestCommit.hash ?? "").slice(0, 7)),
            " · ",
            createTimeElement(latestCommit.date),
          )
        : null,
      createElement(
        "p",
        { class: "ov-week-compare" },
        createElement("span", { class: "ov-big" }, formatNumber(commitsThisWeek)),
        createElement("span", {}, " diese Woche"),
        createElement("span", { class: "muted" }, ` · ${formatNumber(commitsLastWeek)} Vorwoche`),
      ),
    ),
    weeks.length ? createWeekColumns(weeks) : null,
    weeks.length
      ? createElement(
          "p",
          { class: "ov-weeks-axis muted", "aria-hidden": "true" },
          createElement("span", {}, parseDate(weeks[0].week_start) ? shortDayFormat.format(parseDate(weeks[0].week_start)) : ""),
          createElement("span", {}, "diese Woche"),
        )
      : null,
  );
}

function parseCommitSubject(subject) {
  const match = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.*)$/.exec(subject ?? "");
  if (!match) return { type: null, text: subject ?? "" };
  const commitType = match[1].toLowerCase();
  return { type: commitTypes[commitType] ? commitType : null, text: match[4] || subject };
}

function createWeekColumns(weeks) {
  const maximumCommits = Math.max(1, ...weeks.map((week) => week.commits ?? 0));
  const totalCommits = weeks.reduce((sum, week) => sum + (week.commits ?? 0), 0);
  return createElement(
    "ol",
    { class: "ov-weeks", "aria-label": `Commits pro Woche, letzte ${weeks.length} Wochen, zusammen ${totalCommits}` },
    weeks.map((week, index) => {
      const commitCount = week.commits ?? 0;
      const weekStart = parseDate(week.week_start);
      const isCurrentWeek = index === weeks.length - 1;
      const label = `${weekStart ? `ab ${shortDayFormat.format(weekStart)}` : "Woche"}: ${formatCount(commitCount, "Commit", "Commits")}${isCurrentWeek ? " (laufend)" : ""}`;
      return createElement(
        "li",
        { class: `ov-week${isCurrentWeek ? " ov-week-current" : ""}`, title: label },
        createElement("span", { class: "ov-hidden" }, label),
        commitCount > 0 ? createElement("span", { class: "ov-week-bar", style: `height: ${(commitCount / maximumCommits) * 100}%`, "aria-hidden": "true" }) : null,
      );
    }),
  );
}

/** Gibt „gepullt“ mit der Zeit des letzten Fetch zurück oder null */
function createRepoMeta(repo) {
  return repo.fetched_at ? ["gepullt ", createTimeElement(repo.fetched_at)] : null;
}

function createNotificationsBody(notifications) {
  const latestNotifications = Array.isArray(notifications.latest) ? notifications.latest.slice(0, 3) : [];
  if (!latestNotifications.length) return createElement("p", { class: "ov-quiet" }, "Noch keine Nachrichten");
  return createElement(
    "ol",
    { class: "ov-messages" },
    latestNotifications.map((notification) => {
      const delivery = describeDelivery(notification.status_code);
      return createElement(
        "li",
        { class: "ov-message" },
        createElement(
          "span",
          { class: `ov-symbol ov-${delivery.kind}`, title: delivery.label },
          createElement("span", { "aria-hidden": "true" }, statusSymbols[delivery.kind]),
          createElement("span", { class: "ov-hidden" }, `${delivery.label}: `),
        ),
        createElement("strong", { class: "ov-message-title" }, notification.title ?? "Nachricht"),
        createElement("span", { class: "ov-message-text muted" }, String(notification.message ?? "").split("\n")[0]),
        createElement("span", { class: "ov-message-time muted" }, createTimeElement(notification.sent_at)),
      );
    }),
  );
}

function describeDelivery(statusCode) {
  if (statusCode == null) return { kind: "muted", label: "Zustellung unbekannt" };
  if (statusCode >= 200 && statusCode < 300) return { kind: "ok", label: "zugestellt" };
  return { kind: "error", label: `Fehler ${statusCode}` };
}
