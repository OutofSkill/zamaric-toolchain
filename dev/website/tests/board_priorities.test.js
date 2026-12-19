// Pakete
import assert from "node:assert/strict";
import { describe, test } from "node:test";

// Eigene Dateien
import { boardViews, cardPriorities, defaultPriority, getCardPriority, getPriorityLabel, groupCardsByPriority, resolveBoardView } from "../static/board_priorities.js";

describe("Prioritäten des Boards", () => {
  test("gehen von Rot bis Blau, Blau ist der Standard", () => {
    assert.deepEqual(cardPriorities.map((priority) => priority.value), ["red", "orange", "yellow", "green", "blue"]);
    assert.equal(defaultPriority, "blue");
    assert.equal(new Set(cardPriorities.map((priority) => priority.label)).size, cardPriorities.length);
  });

  test("ordnen frühere, unbekannte und fehlende Farben dem Standard zu", () => {
    assert.equal(getCardPriority({ color: "red" }), "red");
    assert.equal(getCardPriority({ color: "default" }), "blue");
    assert.equal(getCardPriority({ color: "purple" }), "blue");
    assert.equal(getCardPriority(null), "blue");
    assert.equal(getPriorityLabel("red"), "Dringend");
  });
});

describe("Ansicht nach Priorität", () => {
  const columns = [
    { id: 1, title: "Player", cards: [{ id: 11, color: "blue" }, { id: 12, color: "red" }, { id: 13, color: "purple" }] },
    { id: 2, title: "Noten", cards: [{ id: 21, color: "red" }, { id: 22, color: "green" }] },
  ];

  test("zeigt jede Karte genau einmal, sortiert nach Spalte und Platz in der Spalte", () => {
    const cardIdsByPriority = groupCardsByPriority(columns).map(({ priority, entries }) => [priority.value, entries.map((entry) => entry.card.id)]);
    assert.deepEqual(cardIdsByPriority, [
      ["red", [12, 21]],
      ["orange", []],
      ["yellow", []],
      ["green", [22]],
      ["blue", [11, 13]],
    ]);
  });

  test("merkt sich zu jeder Karte ihre Spalte", () => {
    const [redGroup] = groupCardsByPriority(columns);
    assert.deepEqual(redGroup.entries.map((entry) => entry.column.title), ["Player", "Noten"]);
  });

  test("hat auch ohne Spalten alle Gruppen", () => {
    assert.equal(groupCardsByPriority([]).length, cardPriorities.length);
  });

  test("fällt bei unbekannter gespeicherter Ansicht auf „Nach Bereich“ zurück", () => {
    assert.deepEqual(boardViews.map((view) => resolveBoardView(view.value)), ["area", "priority"]);
    assert.equal(resolveBoardView(null), "area");
    assert.equal(resolveBoardView("color"), "area");
  });
});
