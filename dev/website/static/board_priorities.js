// Prioritäten
export const cardPriorities = [ // Prioritäten von der höchsten zur niedrigsten, value ist die gespeicherte Farbe
  { value: "red", label: "Dringend", colorName: "Rot" },
  { value: "orange", label: "Hoch", colorName: "Orange" },
  { value: "yellow", label: "Mittel", colorName: "Gelb" },
  { value: "green", label: "Niedrig", colorName: "Grün" },
  { value: "blue", label: "Standard", colorName: "Blau" },
];
export const defaultPriority = "blue"; // Priorität neuer Karten und unbekannter Farben

/** Gibt die Priorität der Karte zurück, unbekannte Farben als Standard */
export function getCardPriority(card) {
  return cardPriorities.some((priority) => priority.value === card?.color) ? card.color : defaultPriority;
}

/** Gibt den Namen einer Priorität zurück, z. B. „Dringend“ */
export function getPriorityLabel(value) {
  return cardPriorities.find((priority) => priority.value === value).label;
}

// Ansichten
export const boardViews = [ // Ansichten des Boards in der Reihenfolge der Umschalter
  { value: "area", label: "Nach Bereich" },
  { value: "priority", label: "Nach Priorität" },
];

/** Gibt die gespeicherte Ansicht zurück, unbekannte Werte als „area“ */
export function resolveBoardView(storedView) {
  return boardViews.some((view) => view.value === storedView) ? storedView : "area";
}

/** Verteilt alle Karten auf die Prioritäten, je Gruppe in der Reihenfolge der Spalten und ihrer Karten */
export function groupCardsByPriority(columns) {
  const entries = columns.flatMap((column) => column.cards.map((card) => ({ card, column })));
  return cardPriorities.map((priority) => ({ priority, entries: entries.filter((entry) => getCardPriority(entry.card) === priority.value) }));
}
