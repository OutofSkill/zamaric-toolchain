// Pakete
import Sortable from "./vendor/sortable.esm.js";

// Eigene Dateien
import { createElement, createIcon, describeError, formatRelativeTime, prefersReducedMotion, renderMarkdown, request, SessionExpired, showConfirmDialog } from "./app.js";
import { boardViews, cardPriorities, defaultPriority, getCardPriority, getPriorityLabel, groupCardsByPriority, resolveBoardView } from "./board_priorities.js";

const maximumColumnTitleLength = 200; // Höchstlänge eines Spaltentitels
const maximumCardTitleLength = 200; // Höchstlänge eines Kartentitels
const maximumCardBodyLength = 20000; // Höchstlänge des Kartentexts
const minimumColumnWidth = 280; // Mindestbreite einer Spalte in px
const maximumColumnWidth = 480; // Höchstbreite einer Spalte in px
const narrowAddColumnWidth = 56; // Breite des schmalen Zettels „+ Spalte“ in px
const clickLockAfterDragMilliseconds = 300; // Sperre für Klicks auf Karten nach dem Ziehen
const wheelPauseMilliseconds = 180; // Pause, nach der eine Scrollbewegung als beendet gilt
const wheelLineHeight = 16; // Höhe einer Zeile in px, wenn das Mausrad Zeilen meldet
const boardViewStorageKey = "zamaric-dev.board-view"; // localStorage-Schlüssel der gewählten Ansicht

let board = null; // Geladenes Board mit Spalten und Karten
let boardView = "area"; // Gewählte Ansicht, „area“ oder „priority“
const latestPriorityChangeByCardId = new Map(); // Laufende Nummer der letzten Prioritätswahl je Karte
const queuedPriorityChangeByCardId = new Map(); // Promise der zuletzt eingereihten Prioritätsänderung je Karte, liefert, ob sie gespeichert wurde
let sortables = []; // Sortable-Instanzen der Spalten und Kartenlisten
let columnsElement = null; // Container der Spalten
let addColumnElement = null; // Zettel „+ Spalte“ rechts neben den Spalten
let scrollerElement = null; // Scrollbare Fläche des Boards
let statusElement = null; // Statuszeile für Meldungen
let statusTimer = null; // Timer zum Leeren der Statuszeile
let openedMenu = null; // Offenes Spaltenmenü mit Button und Menü-Element
let signal = null; // AbortSignal der aktuellen Ansicht
let isCreatingColumn = false; // Anlegemodus für eine neue Spalte
let lastDragEndTime = 0; // Zeitpunkt des letzten Ziehens in ms
let lastWheelTime = 0; // Zeitpunkt des letzten Scrollens in ms
let isWheelSideways = false; // Laufende Scrollbewegung geht seitwärts
let isWheelSettling = false; // Board gleitet nach dem Scrollen auf eine ganze Spalte
let wheelTimer = null; // Timer für das Ende der Scrollbewegung

// Aufbau

export async function renderBoard(container, options = {}) {
  signal = options.signal ?? null;
  board = null;
  isCreatingColumn = false;
  boardView = readStoredBoardView();
  statusElement = createElement("p", { class: "board-status", role: "status", "aria-live": "polite" });
  columnsElement = createElement("div", { class: "board-columns" });
  // „+ Spalte“ steht wie „+ Karte“ als leerer Zettel rechts neben der letzten Spalte
  addColumnElement = createElement(
    "button",
    { class: "add-column", type: "button", "data-focus-key": "new-column", "aria-label": "Spalte anlegen", hidden: true, onclick: startNewColumn },
    createIcon("plus", 18),
    createElement("span", { "aria-hidden": "true" }, "Spalte"),
  );
  scrollerElement = createElement(
    "div",
    { class: "board", role: "region", "aria-label": "Spalten", tabindex: "0" },
    createElement("div", { class: "board-row" }, columnsElement, addColumnElement),
  );
  container.replaceChildren(
    createElement(
      "section",
      { class: "page page-board" },
      createElement("h1", { class: "visually-hidden" }, "Board"),
      createViewSwitch(),
      createElement("div", { class: "board-surface" }, scrollerElement, statusElement),
    ),
  );
  const resizeObserver = new ResizeObserver(() => fitColumns());
  resizeObserver.observe(scrollerElement);
  signal?.addEventListener("abort", () => {
    resizeObserver.disconnect();
    clearTimeout(wheelTimer);
    destroySortables();
    closeMenu();
  });
  isWheelSettling = false;
  container.firstElementChild.addEventListener("wheel", onBoardWheel, { passive: false });
  scrollerElement.addEventListener("scrollend", () => {
    if (isWheelSettling) finishWheelSettling();
  });
  document.addEventListener("pointerdown", onDocumentPointerDown, { signal });
  document.addEventListener("keydown", onDocumentKeyDown, { signal });
  await loadBoard();
}

function readStoredBoardView() {
  try {
    return resolveBoardView(localStorage.getItem(boardViewStorageKey));
  } catch {
    return "area";
  }
}

function createViewSwitch() {
  const viewButtons = boardViews.map((view) =>
    createElement(
      "button",
      { class: "tab", type: "button", "aria-pressed": String(view.value === boardView), "data-view": view.value, onclick: () => showBoardView(view.value, viewButtons) },
      view.label,
    ),
  );
  return createElement("div", { class: "tabs board-views", role: "group", "aria-label": "Karten ordnen" }, viewButtons);
}

function showBoardView(selectedView, viewButtons) {
  if (selectedView === boardView) return;
  boardView = selectedView;
  for (const viewButton of viewButtons) viewButton.setAttribute("aria-pressed", String(viewButton.dataset.view === selectedView));
  try {
    localStorage.setItem(boardViewStorageKey, selectedView);
  } catch {}
  isCreatingColumn = false;
  drawBoard();
  scrollerElement.scrollTo({ left: 0, behavior: "instant" });
}

function startNewColumn() {
  if (!board) return;
  isCreatingColumn = true;
  drawBoard({ focusSelector: ".column-new input" });
  columnsElement.querySelector(".column-new")?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", inline: "end", block: "nearest" });
}

function onDocumentPointerDown(event) {
  if (!openedMenu) return;
  if (openedMenu.menuElement.contains(event.target) || openedMenu.menuButton.contains(event.target)) return;
  closeMenu();
}

function onDocumentKeyDown(event) {
  if (event.key === "Escape" && openedMenu) {
    event.preventDefault();
    closeMenu({ shouldRestoreFocus: true });
  }
}

// Mausrad

// Senkrechtes Scrollen bewegt das Board seitwärts, außer über einer Kartenliste,
// die selbst scrollt, oder wenn die ganze Seite scrollt (schmale Fenster).
// Die Richtung gilt bis zur nächsten Pause, auch wenn dabei andere Spalten unter
// den Zeiger wandern.
function onBoardWheel(event) {
  if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
  const isNewMovement = event.timeStamp - lastWheelTime > wheelPauseMilliseconds;
  lastWheelTime = event.timeStamp;
  if (isNewMovement) isWheelSideways = canScrollSideways(event.target);
  if (!isWheelSideways) return;
  event.preventDefault();
  const pixelsPerUnit = [1, wheelLineHeight, scrollerElement.clientWidth][event.deltaMode];
  const distance = event.deltaY * pixelsPerUnit;
  // Das Einrasten würde kleine Schritte sofort zurückziehen
  isWheelSettling = false;
  scrollerElement.style.scrollSnapType = "none";
  scrollerElement.scrollBy({ left: distance, behavior: "instant" });
  clearTimeout(wheelTimer);
  wheelTimer = setTimeout(() => settleOnColumn(Math.sign(distance)), wheelPauseMilliseconds);
}

function canScrollSideways(target) {
  const pageElement = document.scrollingElement;
  if (pageElement.scrollHeight > pageElement.clientHeight + 1) return false;
  if (scrollerElement.scrollWidth <= scrollerElement.clientWidth + 1) return false;
  const cardList = target.closest(".card-list");
  return !cardList || cardList.scrollHeight <= cardList.clientHeight + 1;
}

// Gleitet in Scrollrichtung bis zur nächsten ganzen Spalte weiter
function settleOnColumn(direction) {
  const currentLeft = scrollerElement.scrollLeft;
  const maximumLeft = scrollerElement.scrollWidth - scrollerElement.clientWidth;
  const startEdge = scrollerElement.getBoundingClientRect().left + parseFloat(getComputedStyle(scrollerElement).paddingLeft);
  const columnOffsets = [...columnsElement.querySelectorAll(".column, .column-new")].map((column) => column.getBoundingClientRect().left - startEdge);
  const nextOffsets = columnOffsets.filter((offset) => offset * direction > -1);
  const nextOffset = direction > 0 ? Math.min(...nextOffsets) : Math.max(...nextOffsets);
  const targetLeft = Math.min(maximumLeft, Math.max(0, currentLeft + nextOffset));
  if (Math.abs(targetLeft - currentLeft) <= 1) {
    finishWheelSettling();
    return;
  }
  isWheelSettling = true;
  scrollerElement.scrollTo({ left: targetLeft, behavior: prefersReducedMotion() ? "instant" : "smooth" });
  // Für Browser ohne „scrollend“
  if (!("onscrollend" in window)) wheelTimer = setTimeout(finishWheelSettling, 800);
}

/** Beendet das Einrasten und gibt das Scroll-Snapping wieder frei */
function finishWheelSettling() {
  isWheelSettling = false;
  scrollerElement.style.scrollSnapType = "";
}

// Spalten so breit, dass im Ruhezustand nur ganze Spalten zu sehen sind. Weniger
// Spalten als Platz werden breiter, höchstens maximumColumnWidth.
// Passen alle Spalten, bleibt rechts Platz für den schmalen Zettel „+ Spalte“.
// Passen sie nicht, scrollt das Board; „+ Spalte“ steht am Ende und ist dann so
// breit wie eine Spalte, damit auch am Ende des Scrollens keine Spalte angeschnitten ist.
function fitColumns() {
  if (!scrollerElement || !columnsElement) return;
  const scrollerStyle = getComputedStyle(scrollerElement);
  const availableWidth = scrollerElement.clientWidth - parseFloat(scrollerStyle.paddingLeft) - parseFloat(scrollerStyle.paddingRight);
  if (availableWidth <= 0) return;
  const columnGap = parseFloat(getComputedStyle(columnsElement).columnGap) || 0;
  const shownColumnCount = isPriorityViewShown() ? cardPriorities.length : (board?.columns.length ?? 0);
  const wantedColumnCount = Math.max(1, shownColumnCount + (isCreatingColumn ? 1 : 0));
  const isAddColumnShown = !isCreatingColumn && !isPriorityViewShown();
  const roomForColumns = isAddColumnShown ? availableWidth - narrowAddColumnWidth - columnGap : availableWidth;
  const fittingCountBesideAddColumn = Math.max(1, Math.floor((roomForColumns + columnGap) / (minimumColumnWidth + columnGap)));
  let columnWidth;
  let addColumnWidth = narrowAddColumnWidth;
  if (wantedColumnCount <= fittingCountBesideAddColumn) {
    columnWidth = Math.min(maximumColumnWidth, (roomForColumns - (wantedColumnCount - 1) * columnGap) / wantedColumnCount);
  } else {
    const fittingCountAcrossFullWidth = Math.max(1, Math.floor((availableWidth + columnGap) / (minimumColumnWidth + columnGap)));
    // Ohne Abrunden: sonst ragt die nächste Spalte um den Rest in die Fläche
    columnWidth = (availableWidth - (fittingCountAcrossFullWidth - 1) * columnGap) / fittingCountAcrossFullWidth;
    addColumnWidth = columnWidth;
  }
  const rowElement = columnsElement.parentElement;
  rowElement.style.setProperty("--column-width", `${columnWidth}px`);
  rowElement.style.setProperty("--add-column-width", `${addColumnWidth}px`);
  addColumnElement?.classList.toggle("is-wide", columnsElement.hidden || addColumnWidth !== narrowAddColumnWidth);
}

/** Prüft, ob das Board nach Priorität geordnet ist, ohne Spalten und beim Anlegen einer Spalte gilt immer die Ansicht nach Bereich */
function isPriorityViewShown() {
  return boardView === "priority" && !isCreatingColumn && Boolean(board?.columns.length);
}

/** Baut alle Sortable-Instanzen ab */
function destroySortables() {
  for (const sortable of sortables) sortable.destroy();
  sortables = [];
}

// Gemeinsam

async function attempt(action, failureMessage) {
  try {
    await action();
    return true;
  } catch (error) {
    if (error instanceof SessionExpired || signal?.aborted) return false;
    await reloadBoard(failureMessage, error?.code);
    return false;
  }
}

async function reloadBoard(failureMessage, failureCode) {
  try {
    await loadBoard();
    if (failureMessage) notify(`${failureMessage} ${describeError(failureCode)}`);
  } catch (error) {
    if (error instanceof SessionExpired || signal?.aborted) return;
    // Board evtl. nicht aktuell: Fehler bleibt stehen, bis neu geladen ist
    notify(`${failureMessage ?? "Laden fehlgeschlagen."} ${describeError(error?.code)}`, { canRetry: true });
  }
}

function notify(message, { canRetry = false } = {}) {
  if (!statusElement) return;
  clearTimeout(statusTimer);
  statusElement.classList.toggle("board-status-error", canRetry);
  if (!canRetry) {
    statusElement.replaceChildren(message);
    statusTimer = setTimeout(() => {
      if (statusElement) statusElement.replaceChildren();
    }, 6000);
    return;
  }
  statusElement.replaceChildren(
    message,
    " ",
    createElement("button", { class: "button small", type: "button", onclick: () => reloadBoard() }, "Erneut versuchen"),
  );
}

// Laden

async function loadBoard() {
  // Beim Neuladen bleiben die alten Spalten stehen, bis die neuen da sind
  if (!board) columnsElement.replaceChildren(createElement("p", { class: "loading" }, "Lädt …"));
  const boardResponse = await request("/api/board", { signal });
  if (signal?.aborted) return;
  board = { columns: Array.isArray(boardResponse?.columns) ? boardResponse.columns : [] };
  if (statusElement?.classList.contains("board-status-error")) {
    statusElement.classList.remove("board-status-error");
    statusElement.replaceChildren();
  }
  drawBoard();
}

// Zeichnen

function drawBoard({ focusSelector } = {}) {
  if (!board || signal?.aborted) return;
  closeMenu();
  destroySortables();

  // Ohne Spalten steht nur der Zettel „+ Spalte“ da, dann so breit wie eine Spalte
  const isEmpty = !board.columns.length && !isCreatingColumn;
  columnsElement.hidden = isEmpty;
  addColumnElement.hidden = isCreatingColumn || isPriorityViewShown();
  addColumnElement.querySelector("span").textContent = isEmpty ? "Spalte anlegen" : "Spalte";
  if (isEmpty) {
    columnsElement.replaceChildren();
    fitColumns();
    if (focusSelector) focusElement(focusSelector);
    return;
  }

  if (isPriorityViewShown()) {
    columnsElement.replaceChildren(...groupCardsByPriority(board.columns).map(createPriorityGroupElement));
    fitColumns();
    makePriorityGroupsSortable();
  } else {
    columnsElement.replaceChildren(...board.columns.map(createColumnElement), ...(isCreatingColumn ? [createNewColumnElement()] : []));
    fitColumns();
    makeColumnsSortable();
  }

  for (const cardBody of columnsElement.querySelectorAll(".board-card-body")) {
    if (cardBody.scrollHeight > cardBody.clientHeight + 1) cardBody.classList.add("is-clipped");
  }
  if (focusSelector) focusElement(focusSelector);
}

function makeColumnsSortable() {
  const animationMilliseconds = prefersReducedMotion() ? 0 : 160;
  sortables.push(
    Sortable.create(columnsElement, {
      draggable: ".column",
      handle: ".column-handle",
      animation: animationMilliseconds,
      delay: 120,
      delayOnTouchOnly: true,
      ghostClass: "is-ghost",
      chosenClass: "is-chosen",
      dragClass: "is-dragging",
      onEnd: (event) => {
        if (event.oldDraggableIndex === event.newDraggableIndex) return;
        const [movedColumn] = board.columns.splice(event.oldDraggableIndex, 1);
        board.columns.splice(event.newDraggableIndex, 0, movedColumn);
        lastDragEndTime = Date.now();
        setTimeout(() => drawBoard(), 0);
        void moveColumnOnServer(movedColumn.id, event.newDraggableIndex);
      },
    }),
  );

  for (const cardList of columnsElement.querySelectorAll(".card-list")) {
    sortables.push(
      Sortable.create(cardList, {
        group: "cards",
        draggable: ".board-card",
        // Leere Listen füllen die Spalte unter „+ Karte“; so landen Karten auch auf Kopf und „+ Karte“
        emptyInsertThreshold: 96,
        animation: animationMilliseconds,
        delay: 120,
        delayOnTouchOnly: true,
        ghostClass: "is-ghost",
        chosenClass: "is-chosen",
        dragClass: "is-dragging",
        onEnd: (event) => {
          const fromColumn = findColumn(Number(event.from.dataset.columnId));
          const toColumn = findColumn(Number(event.to.dataset.columnId));
          if (!fromColumn || !toColumn) return;
          if (fromColumn === toColumn && event.oldDraggableIndex === event.newDraggableIndex) return;
          const [movedCard] = fromColumn.cards.splice(event.oldDraggableIndex, 1);
          toColumn.cards.splice(event.newDraggableIndex, 0, movedCard);
          lastDragEndTime = Date.now();
          setTimeout(() => drawBoard(), 0);
          void moveCardOnServer(movedCard.id, toColumn.id, event.newDraggableIndex);
        },
      }),
    );
  }
}

function makePriorityGroupsSortable() {
  const animationMilliseconds = prefersReducedMotion() ? 0 : 160;
  for (const cardList of columnsElement.querySelectorAll(".card-list")) {
    sortables.push(
      Sortable.create(cardList, {
        group: "priorities",
        sort: false,
        draggable: ".board-card",
        emptyInsertThreshold: 96,
        animation: animationMilliseconds,
        delay: 120,
        delayOnTouchOnly: true,
        ghostClass: "is-ghost",
        chosenClass: "is-chosen",
        dragClass: "is-dragging",
        onEnd: (event) => {
          lastDragEndTime = Date.now();
          const movedCard = findCard(Number(event.item.dataset.cardId));
          const priority = event.to.dataset.priority;
          if (!movedCard || event.from === event.to || getCardPriority(movedCard) === priority) return;
          Object.assign(movedCard, { color: priority, updated_at: new Date().toISOString() });
          setTimeout(() => drawBoard(), 0);
          changePriorityOnServer(movedCard.id, priority);
        },
      }),
    );
  }
}

function createPriorityGroupElement({ priority, entries }) {
  const titleId = `priority-title-${priority.value}`;
  const addButtonKey = `add-${priority.value}`;
  return createElement(
    "section",
    { class: "column", "aria-labelledby": titleId },
    createElement(
      "header",
      { class: "column-head" },
      createElement("span", { class: "color-swatch priority-mark", "data-color": priority.value, "aria-hidden": "true" }),
      createElement("h2", { class: "column-title", id: titleId }, priority.label),
      createCardCount(entries.length),
    ),
    createElement(
      "div",
      { class: "card-list", "data-priority": priority.value },
      entries.map(({ card, column }) => createCardElement(card, column)),
    ),
    createElement(
      "button",
      {
        class: "add-card",
        type: "button",
        "data-focus-key": addButtonKey,
        "aria-label": `Karte mit Priorität „${priority.label}“ hinzufügen`,
        onclick: () => openCardEditor(null, board.columns[0], priority.value),
      },
      createIcon("plus", 16),
      "Karte",
    ),
  );
}

function createCardCount(cardCount) {
  return createElement(
    "span",
    { class: "column-count mono" },
    createElement("span", { "aria-hidden": "true" }, String(cardCount)),
    createElement("span", { class: "visually-hidden" }, formatCount(cardCount, "Karte", "Karten")),
  );
}

function createColumnElement(column, columnIndex) {
  const titleId = `column-title-${column.id}`;
  return createElement(
    "section",
    { class: "column", "data-column-id": String(column.id), "aria-labelledby": titleId },
    createElement(
      "header",
      { class: "column-head" },
      createElement("h2", { class: "column-title", id: titleId }, column.title),
      createCardCount(column.cards.length),
      createElement(
        "button",
        // Nur für die Maus: per Tastatur verschiebt das Menü (nach links/rechts)
        { class: "icon-button column-handle", type: "button", tabindex: "-1", "aria-label": `Spalte „${column.title}“ verschieben (ziehen)`, title: "Ziehen zum Verschieben" },
        createIcon("grip", 16),
      ),
      createElement(
        "button",
        {
          class: "icon-button column-menu-button",
          type: "button",
          "aria-label": `Aktionen für Spalte „${column.title}“`,
          "aria-haspopup": "menu",
          "aria-expanded": "false",
          "data-focus-key": `menu-${column.id}`,
          onclick: (event) => toggleMenu(event.currentTarget, column, columnIndex),
        },
        createIcon("more", 18),
      ),
    ),
    createElement(
      "div",
      { class: "card-list", "data-column-id": String(column.id) },
      column.cards.map((card) => createCardElement(card, column)),
    ),
    createElement(
      "button",
      {
        class: "add-card",
        type: "button",
        "data-focus-key": `add-${column.id}`,
        "aria-label": `Karte in „${column.title}“ hinzufügen`,
        onclick: () => openCardEditor(null, column),
      },
      createIcon("plus", 16),
      "Karte",
    ),
  );
}

/** Formatiert [count] mit dem passenden Wort, z. B. „1 Karte“ oder „3 Karten“ */
function formatCount(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function createCardElement(card, column) {
  const titleId = `card-title-${card.id}`;
  const hasTitle = card.title.trim() !== "";
  const openEditor = () => openCardEditor(card, column);
  return createElement(
    "article",
    {
      class: "board-card",
      "data-color": getCardPriority(card),
      tabindex: "0",
      "data-card-id": String(card.id),
      "data-focus-key": `card-${card.id}`,
      "aria-labelledby": hasTitle ? titleId : null,
      "aria-keyshortcuts": "Enter",
      onclick: (event) => {
        if (event.target.closest("a") || Date.now() - lastDragEndTime < clickLockAfterDragMilliseconds) return;
        openEditor();
      },
      onkeydown: (event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openEditor();
        }
      },
    },
    hasTitle ? createElement("h3", { class: "board-card-title", id: titleId }, card.title) : null,
    card.body.trim() ? createElement("div", { class: "board-card-body markdown" }, renderMarkdown(card.body)) : null,
    createElement(
      "p",
      { class: "board-card-meta muted" },
      createElement("span", { class: "board-card-label" }, isPriorityViewShown() ? column.title : getPriorityLabel(getCardPriority(card))),
      card.updated_at ? [" · ", createElement("time", { datetime: card.updated_at }, formatRelativeTime(card.updated_at))] : null,
    ),
  );
}

function createNewColumnElement() {
  const titleInput = createElement("input", {
    type: "text",
    class: "input",
    maxlength: String(maximumColumnTitleLength),
    placeholder: "Titel der Spalte",
    "aria-label": "Titel der neuen Spalte",
    required: true,
  });
  return createElement(
    "form",
    {
      class: "column-new is-editing",
      onsubmit: async (event) => {
        event.preventDefault();
        const title = titleInput.value.trim();
        if (!title) {
          titleInput.focus();
          return;
        }
        titleInput.disabled = true;
        const wasCreated = await attempt(async () => {
          const createdColumn = await request("/api/board/columns", { method: "POST", body: { title } });
          board.columns.push({ id: createdColumn.id, title: createdColumn.title, cards: [] });
        }, "Spalte nicht angelegt.");
        if (!wasCreated) return;
        isCreatingColumn = true;
        drawBoard({ focusSelector: ".column-new input" });
        notify(`Spalte „${title}“ angelegt.`);
      },
      onkeydown: (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          closeNewColumn();
        }
      },
    },
    titleInput,
    createElement(
      "div",
      { class: "inline-actions" },
      createElement("button", { class: "button small", type: "button", onclick: () => closeNewColumn() }, "Fertig"),
      createElement("button", { class: "button small primary", type: "submit" }, "Anlegen"),
    ),
  );
}

/** Beendet das Anlegen neuer Spalten und fokussiert „+ Spalte“, in der Ansicht nach Priorität das erste „+ Karte“ */
function closeNewColumn() {
  isCreatingColumn = false;
  drawBoard({ focusSelector: isPriorityViewShown() ? ".add-card" : '[data-focus-key="new-column"]' });
}

/** Fokussiert das Element zu [selector], auch „+ Spalte“ neben der Spaltenliste */
function focusElement(selector) {
  (columnsElement.querySelector(selector) ?? columnsElement.closest(".page")?.querySelector(selector))?.focus();
}

async function moveCardOnServer(cardId, columnId, targetIndex) {
  await attempt(
    () => request(`/api/board/cards/${cardId}/move`, { method: "POST", body: { column_id: columnId, index: targetIndex } }),
    "Verschieben fehlgeschlagen.",
  );
}

function changePriorityOnServer(cardId, priority) {
  const changeNumber = (latestPriorityChangeByCardId.get(cardId) ?? 0) + 1;
  latestPriorityChangeByCardId.set(cardId, changeNumber);
  const sendChange = () => sendPriorityChange(cardId, priority, changeNumber);
  const previousChange = queuedPriorityChangeByCardId.get(cardId) ?? Promise.resolve();
  queuedPriorityChangeByCardId.set(cardId, previousChange.then(sendChange, sendChange));
}

async function sendPriorityChange(cardId, priority, changeNumber) {
  let savedCard = null;
  const wasSaved = await attempt(async () => {
    savedCard = await request(`/api/board/cards/${cardId}`, { method: "PATCH", body: { color: priority } });
  }, "Priorität nicht geändert.");
  if (!wasSaved) return false;
  if (latestPriorityChangeByCardId.get(cardId) === changeNumber) correctShownPriority(cardId, priority, savedCard);
  if (statusElement?.classList.contains("board-status-error")) {
    await reloadBoard();
  } else {
    notify(`Priorität „${getPriorityLabel(priority)}“ gesetzt.`);
  }
  return true;
}

function correctShownPriority(cardId, priority, savedCard) {
  const shownCard = board ? findCard(cardId) : null;
  if (!shownCard || getCardPriority(shownCard) === priority) return;
  const hasNewerState = Date.parse(shownCard.updated_at) > Date.parse(savedCard?.updated_at);
  if (hasNewerState) return;
  Object.assign(shownCard, { color: priority, updated_at: savedCard?.updated_at ?? shownCard.updated_at });
  drawBoard();
}

/** Verschiebt die Spalte auf dem Server an die Stelle [targetIndex] */
async function moveColumnOnServer(columnId, targetIndex) {
  await attempt(() => request(`/api/board/columns/${columnId}/move`, { method: "POST", body: { index: targetIndex } }), "Verschieben fehlgeschlagen.");
}

/** Sucht die Spalte mit [columnId] im geladenen Board */
function findColumn(columnId) {
  return board?.columns.find((column) => column.id === columnId);
}

/** Sucht die Karte mit [cardId] in allen Spalten des geladenen Boards */
function findCard(cardId) {
  return board.columns.flatMap((column) => column.cards).find((card) => card.id === cardId);
}

// Spaltenmenü

function toggleMenu(menuButton, column, columnIndex) {
  if (openedMenu?.menuButton === menuButton) {
    closeMenu({ shouldRestoreFocus: true });
    return;
  }
  closeMenu();
  const createMenuItem = (label, onSelect, { isDangerous = false, isDisabled = false } = {}) =>
    createElement(
      "button",
      {
        class: isDangerous ? "menu-item danger" : "menu-item",
        type: "button",
        role: "menuitem",
        disabled: isDisabled,
        onclick: () => {
          closeMenu();
          onSelect();
        },
      },
      label,
    );
  const menuElement = createElement(
    "div",
    { class: "menu", role: "menu", "aria-label": `Spalte „${column.title}“` },
    createMenuItem("Umbenennen", () => startColumnRename(column)),
    createMenuItem("Nach links", () => shiftColumn(column, -1), { isDisabled: columnIndex === 0 }),
    createMenuItem("Nach rechts", () => shiftColumn(column, 1), { isDisabled: columnIndex === board.columns.length - 1 }),
    createMenuItem("Spalte löschen", () => deleteColumn(column), { isDangerous: true }),
  );
  menuElement.addEventListener("keydown", (event) => {
    const enabledItems = [...menuElement.querySelectorAll(".menu-item:not(:disabled)")];
    const focusedIndex = enabledItems.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      enabledItems[(focusedIndex + step + enabledItems.length) % enabledItems.length]?.focus();
    } else if (event.key === "Tab") {
      closeMenu();
    }
  });
  menuButton.setAttribute("aria-expanded", "true");
  menuButton.closest(".column-head").append(menuElement);
  openedMenu = { menuButton, menuElement };
  menuElement.querySelector(".menu-item:not(:disabled)")?.focus();
}

function startColumnRename(column) {
  const columnSection = columnsElement.querySelector(`.column[data-column-id="${column.id}"]`);
  const titleHeading = columnSection?.querySelector(".column-title");
  if (!titleHeading) return;
  const titleInput = createElement("input", {
    type: "text",
    class: "input column-title-input",
    value: column.title,
    maxlength: String(maximumColumnTitleLength),
    "aria-label": "Neuer Titel der Spalte",
  });
  let isFinished = false;
  const finishRename = async (shouldSave) => {
    if (isFinished) return;
    isFinished = true;
    const title = titleInput.value.trim();
    if (!shouldSave || !title || title === column.title) {
      drawBoard({ focusSelector: `[data-focus-key="menu-${column.id}"]` });
      return;
    }
    column.title = title;
    drawBoard({ focusSelector: `[data-focus-key="menu-${column.id}"]` });
    const wasSaved = await attempt(() => request(`/api/board/columns/${column.id}`, { method: "PATCH", body: { title } }), "Umbenennen fehlgeschlagen.");
    if (wasSaved) notify(`Umbenannt in „${title}“.`);
  };
  titleInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finishRename(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      finishRename(false);
    }
  });
  titleInput.addEventListener("blur", () => finishRename(true));
  titleHeading.replaceWith(titleInput);
  titleInput.focus();
  titleInput.select();
}

function shiftColumn(column, direction) {
  const currentIndex = board.columns.indexOf(column);
  const targetIndex = currentIndex + direction;
  if (currentIndex < 0 || targetIndex < 0 || targetIndex >= board.columns.length) return;
  board.columns.splice(currentIndex, 1);
  board.columns.splice(targetIndex, 0, column);
  drawBoard({ focusSelector: `[data-focus-key="menu-${column.id}"]` });
  void moveColumnOnServer(column.id, targetIndex);
}

async function deleteColumn(column) {
  const cardCount = column.cards.length;
  if (cardCount > 0) {
    const isConfirmed = await showConfirmDialog({
      title: `Spalte „${column.title}“ mit ${formatCount(cardCount, "Karte", "Karten")} löschen?`,
      confirmLabel: "Löschen",
    });
    if (!isConfirmed) return;
  }
  board.columns = board.columns.filter((otherColumn) => otherColumn !== column);
  drawBoard({ focusSelector: '[data-focus-key="new-column"]' });
  const wasDeleted = await attempt(() => request(`/api/board/columns/${column.id}`, { method: "DELETE" }), "Löschen fehlgeschlagen.");
  if (wasDeleted) notify(`Spalte „${column.title}“ gelöscht.`);
}

function closeMenu({ shouldRestoreFocus = false } = {}) {
  if (!openedMenu) return;
  const { menuButton, menuElement } = openedMenu;
  openedMenu = null;
  menuButton.setAttribute("aria-expanded", "false");
  menuElement.remove();
  if (shouldRestoreFocus) menuButton.focus();
}

// Karteneditor

function openCardEditor(initialCard, initialColumn, initialPriority = getCardPriority(initialCard)) {
  const isNew = initialCard == null;
  const addButtonKey = `add-${isPriorityViewShown() ? initialPriority : initialColumn.id}`;
  const titleInput = createElement("input", {
    id: "card-title",
    type: "text",
    class: "input",
    maxlength: String(maximumCardTitleLength),
    value: initialCard?.title ?? "",
    placeholder: "Optional",
  });
  const bodyInput = createElement("textarea", {
    id: "card-body",
    class: "input textarea mono-soft",
    maxlength: String(maximumCardBodyLength),
    rows: "10",
    placeholder: "Markdown",
  });
  bodyInput.value = initialCard?.body ?? "";
  const columnSelect = createElement(
    "select",
    { id: "card-column", class: "input" },
    board.columns.map((optionColumn) => createElement("option", { value: String(optionColumn.id), selected: optionColumn === initialColumn }, optionColumn.title)),
  );
  const priorityPicker = createPriorityPicker(initialPriority);
  const readSelectedPriority = () => priorityPicker.querySelector(".color-input:checked")?.value ?? defaultPriority;
  const previewElement = createElement("div", { class: "card-preview markdown", id: "card-preview", role: "tabpanel", "aria-labelledby": "tab-preview", hidden: true });
  const errorElement = createElement("p", { class: "form-error", role: "alert" });
  const characterCounter = createElement("span", { class: "muted mono field-counter", "aria-live": "off" });
  const updateCharacterCounter = () => {
    characterCounter.textContent = `${bodyInput.value.length.toLocaleString("de-DE")} / ${maximumCardBodyLength.toLocaleString("de-DE")}`;
  };
  updateCharacterCounter();
  bodyInput.addEventListener("input", updateCharacterCounter);

  const tabList = createTextTabList(bodyInput, previewElement);

  const originalValues = { title: initialCard?.title ?? "", body: initialCard?.body ?? "", color: initialPriority, columnId: initialColumn.id };
  let savedCard = initialCard;
  let isMoving = false;
  const hasUnsavedChanges = () =>
    titleInput.value !== originalValues.title ||
    bodyInput.value !== originalValues.body ||
    readSelectedPriority() !== originalValues.color ||
    Number(columnSelect.value) !== originalValues.columnId;

  const saveButton = createElement(
    "button",
    { class: "button primary", type: "submit", title: "⌘/Strg + Enter", "aria-keyshortcuts": "Meta+Enter Control+Enter" },
    isNew ? "Anlegen" : "Speichern",
  );
  let isClosing = false;
  const closeEditor = (focusKey) => {
    isClosing = true;
    dialog.close();
    dialog.remove();
    const focusTarget = focusKey ? columnsElement?.querySelector(`[data-focus-key="${focusKey}"]`) : null;
    focusTarget?.focus();
  };
  const requestClose = async () => {
    if (hasUnsavedChanges()) {
      const shouldDiscard = await showConfirmDialog({ title: "Änderungen verwerfen?", confirmLabel: "Verwerfen" });
      if (!shouldDiscard) return;
    }
    closeEditor(isNew ? addButtonKey : `card-${initialCard.id}`);
  };

  const saveCard = async () => {
    if (saveButton.disabled) return;
    const title = titleInput.value.trim();
    const body = bodyInput.value.replace(/\s+$/, "");
    const color = readSelectedPriority();
    const targetColumnId = Number(columnSelect.value);
    if (!title && !body.trim()) {
      errorElement.textContent = "Titel oder Text eingeben.";
      titleInput.focus();
      return;
    }
    errorElement.textContent = "";
    saveButton.disabled = true;
    try {
      const wasPrioritySaved = await queuedPriorityChangeByCardId.get(savedCard?.id)?.catch(() => false);
      const targetColumn = findColumn(targetColumnId) ?? { id: targetColumnId, cards: [] };
      if (isNew) {
        const createdCard = await request("/api/board/cards", { method: "POST", body: { column_id: targetColumn.id, title, body, color } });
        targetColumn.cards.push(createdCard);
        closeEditor();
        drawBoard({ focusSelector: `[data-focus-key="card-${createdCard.id}"]` });
        notify("Karte angelegt.");
        return;
      }
      // Karten immer über die ID suchen: Nach einem Teilfehler (PATCH ok,
      // Verschieben nicht) ist das alte Objekt schon ersetzt
      const findHolderColumn = () => board?.columns.find((boardColumn) => boardColumn.cards.some((boardCard) => boardCard.id === savedCard.id)) ?? null;
      if (title !== savedCard.title || body !== savedCard.body || color !== getCardPriority(savedCard) || wasPrioritySaved === false) {
        const updatedCard = await request(`/api/board/cards/${savedCard.id}`, { method: "PATCH", body: { title, body, color } });
        savedCard = { ...savedCard, ...updatedCard };
        const holderColumn = findHolderColumn();
        if (holderColumn) holderColumn.cards = holderColumn.cards.map((existingCard) => (existingCard.id === savedCard.id ? savedCard : existingCard));
        Object.assign(originalValues, { title: savedCard.title, body: savedCard.body, color: getCardPriority(savedCard) });
      }
      const currentColumn = findHolderColumn() ?? initialColumn;
      if (targetColumn.id !== currentColumn.id) {
        const targetIndex = targetColumn.cards.length;
        isMoving = true;
        await request(`/api/board/cards/${savedCard.id}/move`, { method: "POST", body: { column_id: targetColumn.id, index: targetIndex } });
        isMoving = false;
        currentColumn.cards = currentColumn.cards.filter((otherCard) => otherCard.id !== savedCard.id);
        targetColumn.cards.push(savedCard);
        originalValues.columnId = targetColumn.id;
      }
      closeEditor();
      drawBoard({ focusSelector: `[data-focus-key="card-${savedCard.id}"]` });
      notify("Karte gespeichert.");
    } catch (error) {
      if (error instanceof SessionExpired) {
        saveButton.disabled = false;
        return;
      }
      errorElement.textContent = `Nicht gespeichert. ${describeError(error?.code)}`;
      saveButton.disabled = false;
      // Zielspalte kann serverseitig weg sein: Board neu laden, Editor bleibt offen
      if (isMoving) {
        isMoving = false;
        void reloadBoard();
      }
    }
  };

  const deleteButton = isNew
    ? null
    : createElement(
        "button",
        {
          class: "button danger",
          type: "button",
          onclick: async () => {
            const isConfirmed = await showConfirmDialog({ title: "Karte löschen?", confirmLabel: "Löschen" });
            if (!isConfirmed) return;
            initialColumn.cards = initialColumn.cards.filter((otherCard) => otherCard.id !== initialCard.id);
            closeEditor();
            drawBoard({ focusSelector: `[data-focus-key="${addButtonKey}"]` });
            const wasDeleted = await attempt(() => request(`/api/board/cards/${initialCard.id}`, { method: "DELETE" }), "Löschen fehlgeschlagen.");
            if (wasDeleted) notify("Karte gelöscht.");
          },
        },
        "Löschen",
      );

  const editorForm = createElement(
    "form",
    {
      class: "modal-body card-editor",
      onsubmit: (event) => {
        event.preventDefault();
        saveCard();
      },
      onkeydown: (event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          saveCard();
        }
      },
    },
    createElement(
      "div",
      { class: "modal-head" },
      createElement("h2", { id: "card-editor-title" }, isNew ? "Neue Karte" : "Karte bearbeiten"),
      createElement("button", { class: "icon-button", type: "button", "aria-label": "Schließen", onclick: requestClose }, createIcon("close", 18)),
    ),
    createElement("label", { for: "card-title" }, "Titel"),
    titleInput,
    priorityPicker,
    createElement("div", { class: "field-row" }, createElement("label", { for: "card-body" }, "Text"), tabList),
    bodyInput,
    previewElement,
    createElement("div", { class: "field-hint" }, characterCounter),
    createElement("label", { for: "card-column" }, "Spalte"),
    columnSelect,
    errorElement,
    createElement("div", { class: "modal-actions" }, deleteButton, createElement("span", { class: "spacer" }), createElement("button", { class: "button", type: "button", onclick: requestClose }, "Abbrechen"), saveButton),
  );

  const dialog = createElement("dialog", { class: "modal card-dialog", "aria-labelledby": "card-editor-title" }, editorForm);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!isClosing) requestClose();
  });
  signal?.addEventListener("abort", () => {
    if (dialog.isConnected) closeEditor();
  });
  document.body.append(dialog);
  dialog.showModal();
  (isNew ? bodyInput : titleInput).focus();
}

function createPriorityPicker(initialPriority) {
  return createElement(
    "fieldset",
    { class: "color-picker" },
    createElement("legend", {}, "Priorität"),
    createElement(
      "div",
      { class: "color-options" },
      cardPriorities.map((priority) =>
        createElement(
          "label",
          { class: "color-option", title: priority.colorName },
          createElement("input", { type: "radio", name: "card-color", value: priority.value, checked: priority.value === initialPriority, class: "color-input" }),
          createElement("span", { class: "color-swatch", "data-color": priority.value, "aria-hidden": "true" }),
          createElement("span", {}, priority.label),
        ),
      ),
    ),
  );
}

function createTextTabList(bodyInput, previewElement) {
  const writeTab = createElement("button", { class: "tab", type: "button", role: "tab", id: "tab-write", "aria-selected": "true", "aria-controls": "card-body" }, "Schreiben");
  const previewTab = createElement("button", { class: "tab", type: "button", role: "tab", id: "tab-preview", "aria-selected": "false", "aria-controls": "card-preview", tabindex: "-1" }, "Vorschau");
  const showPreview = (isVisible) => {
    writeTab.setAttribute("aria-selected", String(!isVisible));
    previewTab.setAttribute("aria-selected", String(isVisible));
    writeTab.tabIndex = isVisible ? -1 : 0;
    previewTab.tabIndex = isVisible ? 0 : -1;
    bodyInput.hidden = isVisible;
    previewElement.hidden = !isVisible;
    if (isVisible) {
      previewElement.replaceChildren(bodyInput.value.trim() ? renderMarkdown(bodyInput.value) : createElement("p", { class: "muted" }, "Leer."));
    }
  };
  writeTab.addEventListener("click", () => {
    showPreview(false);
    bodyInput.focus();
  });
  previewTab.addEventListener("click", () => showPreview(true));
  const tabList = createElement("div", { class: "tabs", role: "tablist", "aria-label": "Text" }, writeTab, previewTab);
  tabList.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const shouldShowPreview = previewTab.getAttribute("aria-selected") !== "true";
    showPreview(shouldShowPreview);
    (shouldShowPreview ? previewTab : writeTab).focus();
  });
  return tabList;
}
