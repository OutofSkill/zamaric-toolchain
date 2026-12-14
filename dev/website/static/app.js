// Pakete
import { marked } from "./vendor/marked.esm.js";
import DOMPurify from "./vendor/purify.es.js";

export const isDemo = new URLSearchParams(location.search).has("demo"); // Demo-Modus über ?demo in der URL

const root = document.getElementById("app"); // Wurzelelement der Seite
const sessionCheckIntervalMilliseconds = 60 * 1000; // Abstand der regelmäßigen Session-Prüfung

const routes = [ // Bereiche der Navigation mit Modul und Name der render-Funktion
  { id: "overview", label: "Übersicht", icon: "overview", module: "./overview.js", render: "renderOverview" },
  { id: "board", label: "Board", icon: "board", module: "./board.js", render: "renderBoard" },
  { id: "repo", label: "Repo", icon: "repo", module: "./views.js", render: "renderRepo" },
  { id: "database", label: "Datenbank", icon: "database", module: "./views.js", render: "renderDatabase" },
  { id: "messages", label: "Nachrichten", icon: "messages", module: "./views.js", render: "renderMessages" },
  { id: "server", label: "Server", icon: "server", module: "./views.js", render: "renderServer" },
];

const errorMessages = { // Deutsche Fehlertexte je Fehlercode der API
  unauthorized: "Abgemeldet.",
  forbidden: "Kein Admin-Account.",
  invalid_credentials: "Passwort falsch.",
  too_many_attempts: "Zu viele Versuche, kurz warten.",
  invalid_request: "Eingabe ungültig.",
  not_found: "Nicht gefunden.",
  method_not_allowed: "Aktion nicht erlaubt.",
  internal_error: "Serverfehler, siehe Log.",
  database_failed: "Supabase nicht erreichbar.",
  storage_failed: "Speicher nicht erreichbar.",
  repo_unavailable: "Repo nicht gefunden (REPO_PATH prüfen).",
  github_failed: "GitHub nicht erreichbar oder Token abgelehnt.",
  not_configured: "Nicht eingerichtet.",
  timeout: "Zeitüberschreitung.",
  too_large: "Zu groß.",
  conversion_running: "Umwandlung läuft noch.",
  api_unreachable: "API nicht erreichbar.",
  network: "Pi nicht erreichbar.",
};

const iconPaths = { // SVG-Pfade der Symbole je Symbolname
  overview: ["M4 4h7v7H4z", "M13 4h7v4h-7z", "M13 10h7v10h-7z", "M4 13h7v7H4z"],
  board: ["M4 5h4v14H4z", "M10 5h4v9h-4z", "M16 5h4v11h-4z"],
  repo: ["M6 3v12", "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M18 9a9 9 0 0 1-9 9"],
  database: ["M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z", "M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6", "M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"],
  messages: ["M4 5h16v11H8l-4 4z"],
  server: ["M3 12h4l3-8 4 16 3-8h4"],
  plus: ["M12 5v14", "M5 12h14"],
  more: ["M5 12h.01", "M12 12h.01", "M19 12h.01"],
  grip: ["M9 6h.01", "M15 6h.01", "M9 12h.01", "M15 12h.01", "M9 18h.01", "M15 18h.01"],
  close: ["M6 6l12 12", "M18 6L6 18"],
  logout: ["M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3", "M10 17l5-5-5-5", "M15 12H4"],
  sidebar: ["M4 5h16v14H4z", "M9 5v14"],
};

const dateFormat = new Intl.DateTimeFormat("de-DE", { // Datum mit Uhrzeit in Berliner Zeit
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Berlin",
});

const relativeTimeFormat = new Intl.RelativeTimeFormat("de-DE", { numeric: "auto", style: "short" }); // Kurze relative Zeitangabe wie „vor 3 Min.“
const berlinDayFormat = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Europe/Berlin" }); // Kalendertag in Berlin als JJJJ-MM-TT
const numberFormat = new Intl.NumberFormat("de-DE"); // Zahl mit deutschen Tausenderpunkten

const sidebarStorageKey = "zamaric-dev.sidebar"; // localStorage-Schlüssel der eingeklappten Seitenleiste (nur Symbole, Namen als Tooltip)
const wideScreenQuery = window.matchMedia("(min-width: 900px)"); // Media-Query für breite Fenster ab 900 px (Seitenleiste links statt oben)

let isSignedIn = false; // Anmeldestatus der Session
let loginDialog = null; // Offener Login-Dialog
let viewController = null; // AbortController des gerade geladenen Bereichs
let shell = null; // Seitengerüst aus Seitenleiste und Inhaltsbereich

// Anfragen

export class SessionExpired extends Error {
  constructor() {
    super("unauthorized");
    this.code = "unauthorized"; // Fehlercode wie bei RequestError
  }
}

export class RequestError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code; // Fehlercode der API oder des Netzwerks
    this.status = status; // HTTP-Status, 0 ohne Antwort
  }
}

export async function request(path, options = {}) {
  const { body, ...optionsWithoutBody } = options;
  const method = (optionsWithoutBody.method ?? "GET").toUpperCase();
  const fetchOptions = { credentials: "same-origin", ...optionsWithoutBody, method, headers: { Accept: "application/json", ...(optionsWithoutBody.headers ?? {}) } };
  if (body !== undefined) {
    fetchOptions.headers["Content-Type"] = "application/json";
    fetchOptions.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  if (isDemo) {
    const { buildDemoResponse } = await import("./demo.js");
    return buildDemoResponse(path, fetchOptions);
  }
  let response;
  try {
    response = await fetch(path, fetchOptions);
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new RequestError("network", 0);
  }
  if (response.status === 401 && path !== "/api/login") {
    renderLogin(errorMessages.unauthorized);
    throw new SessionExpired();
  }
  if (!response.ok) {
    throw new RequestError(await readErrorCode(response), response.status);
  }
  if (response.status === 204) return null;
  const responseText = await response.text();
  return responseText ? JSON.parse(responseText) : null;
}

async function readErrorCode(response) {
  try {
    const body = await response.json();
    if (body && typeof body.error === "string") return body.error;
  } catch {
    // Antwort ohne JSON, z. B. eine Fehlerseite von nginx
  }
  // nginx antwortet so, wenn Container 2 nicht läuft oder nicht antwortet
  if ([502, 503, 504].includes(response.status)) return "api_unreachable";
  return response.status >= 500 ? "internal_error" : "invalid_request";
}

/** Gibt den deutschen Fehlertext zu [code] zurück, für unbekannte Codes einen allgemeinen */
export function describeError(code) {
  return Object.hasOwn(errorMessages, code) ? errorMessages[code] : "Unbekannter Fehler.";
}

// Elemente

export function createElement(tag, properties = {}, ...children) {
  const element = document.createElement(tag);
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

/** Erzeugt das Symbol [name] als SVG-Element, ohne [size] 18 px groß */
export function createIcon(name, size) {
  return createIconSvg(name, size);
}

function createIconSvg(name, size = 18) {
  const namespace = "http://www.w3.org/2000/svg";
  const svgElement = document.createElementNS(namespace, "svg");
  svgElement.setAttribute("viewBox", "0 0 24 24");
  svgElement.setAttribute("width", String(size));
  svgElement.setAttribute("height", String(size));
  svgElement.setAttribute("aria-hidden", "true");
  svgElement.setAttribute("focusable", "false");
  svgElement.setAttribute("class", "icon");
  for (const pathData of iconPaths[name] ?? []) {
    const pathElement = document.createElementNS(namespace, "path");
    pathElement.setAttribute("d", pathData);
    svgElement.append(pathElement);
  }
  return svgElement;
}

// Formatierung

export function formatDate(time) {
  if (!time) return "–";
  const date = time instanceof Date ? time : new Date(time);
  return Number.isNaN(date.getTime()) ? "–" : dateFormat.format(date);
}

export function formatRelativeTime(time, now = new Date()) {
  if (!time) return "–";
  const date = time instanceof Date ? time : new Date(time);
  if (Number.isNaN(date.getTime())) return "–";
  const seconds = Math.round((date.getTime() - now.getTime()) / 1000);
  const unitSteps = [
    [60, "second"],
    [60, "minute"],
    [24, "hour"],
    [7, "day"],
    [4.35, "week"],
    [12, "month"],
    [Infinity, "year"],
  ];
  let amount = seconds;
  for (const [unitsPerNextUnit, unit] of unitSteps) {
    if (Math.abs(amount) < unitsPerNextUnit) return relativeTimeFormat.format(Math.round(amount), unit);
    amount /= unitsPerNextUnit;
  }
  return formatDate(date);
}

// Vergangene Zeitpunkte wie formatRelativeTime, künftige als "in 3 Std.",
// ab einem anderen Kalendertag als "morgen", "übermorgen", "in 4 Tagen"
export function describeTime(time, now = new Date()) {
  if (!time) return "–";
  const date = time instanceof Date ? time : new Date(time);
  if (Number.isNaN(date.getTime())) return "–";
  const seconds = (date.getTime() - now.getTime()) / 1000;
  if (seconds <= 30) return formatRelativeTime(date, now);
  const days = computeBerlinDayNumber(date) - computeBerlinDayNumber(now);
  if (days >= 1) return relativeTimeFormat.format(days, "day");
  for (const [unit, secondsPerUnit] of [["hour", 3600], ["minute", 60]]) {
    if (seconds >= secondsPerUnit) return relativeTimeFormat.format(Math.floor(seconds / secondsPerUnit), unit);
  }
  return relativeTimeFormat.format(Math.round(seconds), "second");
}

/**
 * Gibt den Kalendertag in Berlin als fortlaufende Zahl zurück
 * Damit ist "morgen" der nächste Tag und nicht "in 24 Stunden"
 */
function computeBerlinDayNumber(date) {
  const [year, month, day] = berlinDayFormat.format(date).split("-").map(Number);
  return Math.round(Date.UTC(year, month - 1, day) / 86400000);
}

/** Formatiert [value] mit deutschen Tausenderpunkten, ohne Wert als „–“ */
export function formatNumber(value) {
  return value == null ? "–" : numberFormat.format(value);
}

export function formatBytes(bytes) {
  if (bytes == null) return "–";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let amount = Number(bytes);
  let unitIndex = 0;
  while (Math.abs(amount) >= 1024 && unitIndex < units.length - 1) {
    amount /= 1024;
    unitIndex += 1;
  }
  const fractionDigits = unitIndex === 0 || amount >= 100 ? 0 : 1;
  return `${amount.toLocaleString("de-DE", { maximumFractionDigits: fractionDigits, minimumFractionDigits: fractionDigits })} ${units[unitIndex]}`;
}

// Markdown

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A" && node.getAttribute("href")) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

export function renderMarkdown(markdown) {
  const html = marked.parse(markdown ?? "", { gfm: true, breaks: true, async: false });
  const fragment = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ["style", "form", "input", "button"] });
  // Fremde und relative Bilder blockt die CSP ohnehin, statt kaputter Bilder steht der Alt-Text da
  for (const image of fragment.querySelectorAll("img")) {
    if (!(image.getAttribute("src") ?? "").startsWith("data:image/")) {
      image.replaceWith(document.createTextNode(image.getAttribute("alt") ?? ""));
    }
  }
  return fragment;
}

// Bewegung

/** Prüft, ob im System reduzierte Bewegung eingestellt ist */
export function prefersReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// Bestätigung

export function showConfirmDialog({ title, message, confirmLabel = "Löschen", isDangerous = true }) {
  return new Promise((resolve) => {
    const confirmButton = createElement("button", { class: isDangerous ? "button danger" : "button primary", type: "submit", value: "confirm" }, confirmLabel);
    const dialog = createElement(
      "dialog",
      { class: "modal confirm-dialog", "aria-labelledby": "confirm-title" },
      createElement(
        "form",
        { method: "dialog", class: "modal-body" },
        createElement("h2", { id: "confirm-title" }, title),
        message ? createElement("p", { class: "muted" }, message) : null,
        createElement(
          "div",
          { class: "modal-actions" },
          createElement("button", { class: "button", type: "submit", value: "cancel" }, "Abbrechen"),
          confirmButton,
        ),
      ),
    );
    dialog.addEventListener("close", () => {
      resolve(dialog.returnValue === "confirm");
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
    confirmButton.focus();
  });
}

// Seitengerüst

async function renderRoute({ shouldFocus = false } = {}) {
  if (!isSignedIn) return;
  if (!shell) {
    shell = buildShell();
    setSidebarCollapsed(readStoredSidebarCollapsed(), { shouldRemember: false });
    root.replaceChildren(shell.element);
    // Erst nach dem ersten Bild animieren, sonst klappt die gemerkte Leiste beim Laden sichtbar ein
    requestAnimationFrame(() => requestAnimationFrame(() => shell?.element.classList.add("shell-ready")));
  }
  const route = findCurrentRoute();
  for (const link of shell.element.querySelectorAll(".nav-link")) {
    if (link.dataset.route === route.id) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  document.title = `${route.label} · Zamaric Dev`;
  viewController?.abort();
  viewController = new AbortController();
  const signal = viewController.signal;
  const container = createElement("div", { class: "view-inner", "data-route": route.id }, createElement("p", { class: "loading" }, "Lädt …"));
  shell.main.replaceChildren(container);
  if (shouldFocus) shell.main.focus({ preventScroll: true });
  try {
    const routeModule = await import(route.module);
    if (signal.aborted) return;
    await routeModule[route.render](container, { signal });
  } catch (error) {
    if (error instanceof SessionExpired || error?.name === "AbortError" || signal.aborted) return;
    console.error(error);
    container.replaceChildren(
      createElement(
        "div",
        { class: "page" },
        createElement("h1", { class: "visually-hidden" }, route.label),
        createElement(
          "div",
          { class: "error-box", role: "alert" },
          createElement("p", {}, describeError(error?.code)),
          createElement("button", { class: "button small", type: "button", onclick: () => renderRoute() }, "Erneut versuchen"),
        ),
      ),
    );
  }
}

function readStoredSidebarCollapsed() {
  try {
    return localStorage.getItem(sidebarStorageKey) === "collapsed";
  } catch {
    return false;
  }
}

function buildShell() {
  const main = createElement("main", { class: "view", id: "view", tabindex: "-1" });
  const logoutButton = isDemo
    ? createElement("span", { class: "chip muted demo-chip" }, "Demo")
    : createElement("button", { class: "nav-logout", type: "button", onclick: logOut, "aria-label": "Abmelden" }, createIconSvg("logout"), createElement("span", { class: "nav-label", "aria-hidden": "true" }, "Abmelden"));
  const sidebarToggle = createElement(
    "button",
    { class: "sidebar-toggle", type: "button", "aria-keyshortcuts": "[", onclick: () => setSidebarCollapsed(!isSidebarCollapsed()) },
    createIconSvg("sidebar"),
    createElement("span", { class: "nav-label", "aria-hidden": "true" }),
  );
  const shellElement = createElement(
    "div",
    { class: "shell" },
    createElement(
      "header",
      { class: "sidebar" },
      createElement(
        "div",
        { class: "sidebar-top" },
        createElement("a", { class: "brand", href: "#overview", "aria-label": "Zamaric Dev, zur Übersicht" }, createElement("span", { class: "brand-mark", "aria-hidden": "true" }), createElement("span", { class: "brand-name" }, "zamaric"), createElement("span", { class: "brand-tag mono" }, "dev")),
        sidebarToggle,
      ),
      buildNavigation(),
      createElement("div", { class: "sidebar-end" }, logoutButton),
    ),
    main,
  );
  return { element: shellElement, main, sidebarToggle };
}

async function logOut() {
  try {
    await request("/api/logout", { method: "POST" });
  } catch (error) {
    if (error instanceof SessionExpired) return;
  }
  viewController?.abort();
  shell = null;
  renderLogin();
}

function buildNavigation() {
  return createElement(
    "nav",
    { class: "nav", "aria-label": "Bereiche" },
    createElement(
      "ul",
      {},
      routes.map((route) =>
        createElement("li", {}, createElement("a", { href: `#${route.id}`, class: "nav-link", "data-route": route.id }, createIconSvg(route.icon), createElement("span", { class: "nav-label" }, route.label))),
      ),
    ),
  );
}

/** Gibt den Bereich zum URL-Hash zurück, ohne passenden Bereich die Übersicht */
function findCurrentRoute() {
  const id = location.hash.replace(/^#/, "").split("/")[0];
  return routes.find((route) => route.id === id) ?? routes[0];
}

// Seitenleiste

function toggleSidebarByKey(event) {
  // Auf deutschen Mac-Tastaturen braucht „[“ die Wahltaste, deshalb zählt altKey nicht
  if (event.key !== "[" || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
  if (!shell || !wideScreenQuery.matches || document.querySelector("dialog[open]")) return;
  const target = event.target;
  if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), dialog")) return;
  event.preventDefault();
  setSidebarCollapsed(!isSidebarCollapsed());
}

function setSidebarCollapsed(isCollapsed, { shouldRemember = true } = {}) {
  if (!shell) return;
  shell.element.classList.toggle("sidebar-collapsed", isCollapsed);
  shell.sidebarToggle.setAttribute("aria-expanded", String(!isCollapsed));
  shell.sidebarToggle.setAttribute("aria-label", isCollapsed ? "Seitenleiste ausklappen" : "Seitenleiste einklappen");
  shell.sidebarToggle.querySelector(".nav-label").textContent = isCollapsed ? "Ausklappen [" : "Einklappen [";
  if (!shouldRemember) return;
  try {
    localStorage.setItem(sidebarStorageKey, isCollapsed ? "collapsed" : "expanded");
  } catch {
    // Ohne Speicher gilt der Zustand nur bis zum Neuladen
  }
}

/** Prüft, ob die Seitenleiste gerade eingeklappt ist */
function isSidebarCollapsed() {
  return shell?.element.classList.contains("sidebar-collapsed") ?? false;
}

// Anmeldung

function renderLogin(errorText = null) {
  isSignedIn = false;
  if (loginDialog?.open) {
    loginDialog.querySelector(".form-error").textContent = errorText ?? "";
    return;
  }
  if (!shell) root.replaceChildren(createElement("div", { class: "login-backdrop", "aria-hidden": "true" }));
  const passwordInput = createElement("input", { id: "password", type: "password", autocomplete: "current-password", required: true });
  const errorBox = createElement("p", { class: "form-error", role: "alert" }, errorText ?? "");
  const submitButton = createElement("button", { class: "button primary", type: "submit" }, "Anmelden");
  const form = createElement(
    "form",
    {
      class: "modal-body login",
      onsubmit: async (event) => {
        event.preventDefault();
        submitButton.disabled = true;
        errorBox.textContent = "";
        try {
          await request("/api/login", { method: "POST", body: { password: passwordInput.value } });
          dialog.close();
          dialog.remove();
          loginDialog = null;
          await start();
          return;
        } catch (error) {
          errorBox.textContent = error?.code === "unauthorized" || error?.code === "invalid_credentials"
            ? errorMessages.invalid_credentials
            : describeError(error?.code);
        }
        submitButton.disabled = false;
        passwordInput.select();
      },
    },
    createElement("p", { class: "login-brand" }, createElement("span", { class: "brand-mark", "aria-hidden": "true" }), createElement("span", { class: "brand-name" }, "zamaric"), createElement("span", { class: "brand-tag mono" }, "dev")),
    createElement("h1", { id: "login-title" }, "Anmelden"),
    createElement("label", { for: "password" }, "Passwort"),
    passwordInput,
    errorBox,
    submitButton,
  );
  const dialog = createElement("dialog", { class: "modal login-dialog", "aria-labelledby": "login-title", oncancel: (event) => event.preventDefault() }, form);
  loginDialog = dialog;
  document.body.append(dialog);
  dialog.showModal();
  passwordInput.focus();
}

// Start

async function start() {
  if (!isDemo) {
    try {
      await request("/api/session");
    } catch (error) {
      if (error instanceof SessionExpired) return;
      root.replaceChildren(
        createElement(
          "main",
          { class: "unreachable" },
          createElement(
            "section",
            { class: "panel" },
            createElement("h1", {}, "Server nicht erreichbar"),
            createElement("p", { class: "muted" }, describeError(error?.code)),
            createElement("button", { class: "button primary", type: "button", onclick: start }, "Erneut versuchen"),
          ),
        ),
      );
      return;
    }
  }
  isSignedIn = true;
  await renderRoute();
}

/** Fragt die Session ab, ohne sie zu verlängern; ist sie abgelaufen, zeigt request den Login */
async function checkSession() {
  if (isDemo || !isSignedIn) return;
  await request("/api/session").catch(() => null);
}

window.addEventListener("hashchange", () => renderRoute({ shouldFocus: true }));
document.addEventListener("keydown", toggleSidebarByKey);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkSession();
});
setInterval(() => {
  if (document.visibilityState === "visible") checkSession();
}, sessionCheckIntervalMilliseconds);

start();
