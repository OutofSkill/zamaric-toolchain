// Pakete
import assert from "node:assert/strict";
import { describe, test } from "node:test";

// Eigene Dateien
import {
  checkCountInTempo,
  checkFirstRehearsalMarkAtStart,
  compareVariants,
  computeSimilarity,
  createVariantRules,
  findBestMatch,
  findDuplicateRehearsalMarkIndexes,
  findInstrumentFamilies,
  findRehearsalMarkChanges,
  findTimingOutliers,
  formatMinutes,
} from "../../../shared/content_rules.js";

const lineFeed = String.fromCharCode(10); // Zeilenumbruch in mehrzeiligen Fundtexten

describe("Gemeinsame Inhaltsregeln", () => {
  test("computeSimilarity ignoriert Groß-/Kleinschreibung", () => {
    assert.equal(computeSimilarity("Tuba", "tuba"), 1);
    assert.equal(computeSimilarity("Tubxy", "Tuba"), 0.6);
    assert.equal(computeSimilarity("", ""), 1);
  });

  test("findBestMatch wählt den besten Treffer und keinen bei Gleichstand", () => {
    assert.equal(findBestMatch("Trompete in Cc", ["Trompete in B", "Trompete in C"], 0.6), "Trompete in C");
    assert.equal(findBestMatch("Trompete", ["Trompete in B", "Trompete in C"], 0.6), null);
    assert.equal(findBestMatch("xyz", ["Tuba"], 0.6), null);
  });

  test("formatMinutes rundet auf Sekunden", () => {
    assert.equal(formatMinutes(150400), "2:30");
    assert.equal(formatMinutes(-5), "0:00");
  });

  test("findRehearsalMarkChanges findet fehlende und zusätzliche Buchstaben", () => {
    assert.deepEqual(findRehearsalMarkChanges([..."ACF"], [..."AEF"]), { missing: ["C"], extra: ["E"] });
    assert.deepEqual(findRehearsalMarkChanges([..."BD"], [..."BCDF"]), { missing: [], extra: ["C", "F"] });
  });

  test("findTimingOutliers meldet nur echte Ausreißer", () => {
    const referenceRehearsalMarks = [createRehearsalMark("A", 0), createRehearsalMark("B", 10), createRehearsalMark("C", 20)];
    assert.deepEqual(
      findTimingOutliers(referenceRehearsalMarks, [createRehearsalMark("A", 0), createRehearsalMark("B", 10), createRehearsalMark("C", 20)]),
      [],
    );
    assert.deepEqual(
      findTimingOutliers(referenceRehearsalMarks, [createRehearsalMark("A", 0), createRehearsalMark("B", 15), createRehearsalMark("C", 20)]).map(
        ({ index }) => index,
      ),
      [1],
    );
  });

  test("findInstrumentFamilies bildet Familien ab fünf gemeinsamen Endbuchstaben", () => {
    const families = findInstrumentFamilies(["Altsaxophon", "Tenorsaxophon", "Tuba", "Althorn", "Tenorhorn"]);
    assert.deepEqual(families, [
      { name: "Saxophon", members: ["Altsaxophon", "Tenorsaxophon"], preferred: "Altsaxophon" },
    ]);
  });

  test("findDuplicateRehearsalMarkIndexes beginnt nach D.S. und D.C. neu", () => {
    const rehearsalMarks = ["A", "B", "A", "D.S.", "A", "B", "D.C.", "B", "B"].map((name, index) => createRehearsalMark(name, index));
    assert.deepEqual([...findDuplicateRehearsalMarkIndexes(rehearsalMarks)], [2, 8]);
  });

  test("checkFirstRehearsalMarkAtStart nur, wenn der erste Buchstabe nicht bei 0 liegt", () => {
    assert.equal(checkFirstRehearsalMarkAtStart([]), null);
    assert.equal(checkFirstRehearsalMarkAtStart([createRehearsalMark("A", 0)]), null);
    assert.deepEqual(checkFirstRehearsalMarkAtStart([createRehearsalMark("A", 1, 3)]), { line: 3, text: "„A“ beginnt nicht bei 0:00" });
  });

  test("checkCountInTempo in beide Richtungen", () => {
    assert.deepEqual(checkCountInTempo("Strophe - langsamer", [createRehearsalMark("A", 0, 1, "4-4")], ["4-4", "4-4langsamer"]), [
      { line: 1, text: "Langsames Playback mit Einzähler „4-4“ bei „A“, gemeint „4-4langsamer“?" },
    ]);
    assert.deepEqual(checkCountInTempo("Strophe", [createRehearsalMark("A", 0, 2, "4-4langsamer")], ["4-4langsamer"]), [
      { line: 2, text: "Normales Playback mit langsamem Einzähler „4-4langsamer“ bei „A“" },
    ]);
    assert.deepEqual(checkCountInTempo("Strophe - langsamer", [createRehearsalMark("A", 0, 1, "4-4")], ["4-4"]), []);
  });

  test("createVariantRules gruppiert Varianten und erkennt Instrumente im Zusatz", () => {
    const variantRules = createVariantRules([
      { id: 1, name: "Altsaxophon" },
      { id: 2, name: "Tenorsaxophon" },
      { id: 3, name: "DrumSet" },
    ]);
    assert.equal(variantRules.findVariantGroup("Strophe - lauter_langsamer"), "strophe");
    assert.equal(variantRules.findVariantGroup("Altsaxophon - lauter"), "normal");
    assert.deepEqual(variantRules.findVariantInstrumentIds("ohne Drums"), [3]);
    assert.deepEqual(variantRules.checkVariantSegments("Altsaxofon"), [
      { code: "unknown_type_instrument", severity: "warning", index: 0, text: "Tippfehler im Zusatz: „Altsaxofon“", replacement: "Altsaxophon" },
    ]);
    assert.deepEqual(variantRules.checkVariantSegments("Saxophon - lauter"), [
      {
        code: "ambiguous_type_instrument",
        severity: "error",
        index: 0,
        text: "„Saxophon“ ist kein genaues Instrument, gemeint ist eines von: Altsaxophon, Tenorsaxophon",
        replacement: "Altsaxophon",
      },
    ]);
  });

  test("compareVariants vergleicht innerhalb einer Gruppe mit der Referenz", () => {
    const normalSequence = {
      variant: "Normal",
      group: "normal",
      rehearsalMarks: [createRehearsalMark("A", 0, 1), createRehearsalMark("B", 10, 2), createRehearsalMark("C", 20, 3), createRehearsalMark("D", 30, 4)],
    };
    const slowSequence = {
      variant: "langsamer",
      group: "normal",
      rehearsalMarks: [createRehearsalMark("A", 0, 1), createRehearsalMark("D", 10, 2), createRehearsalMark("E", 20, 3)],
    };
    const soloSequence = { variant: "Solo", group: "solo", rehearsalMarks: [createRehearsalMark("A", 0, 1)] };
    assert.deepEqual(compareVariants([slowSequence, normalSequence, soloSequence]), [
      {
        code: "letters_differ_between_variants",
        sequence: slowSequence,
        line: null,
        text: `Andere Buchstaben als Normal:${lineFeed}Hier: A D E${lineFeed}Normal: A B C D`,
      },
    ]);
  });

  test("compareVariants nennt bis zu zwei Unterschiede in der Kurzform", () => {
    const normalSequence = {
      variant: "Normal",
      group: "normal",
      rehearsalMarks: [createRehearsalMark("A", 0, 1), createRehearsalMark("C", 10, 2), createRehearsalMark("F", 20, 3)],
    };
    const slowSequence = {
      variant: "langsamer",
      group: "normal",
      rehearsalMarks: [createRehearsalMark("A", 0, 1), createRehearsalMark("E", 10, 2), createRehearsalMark("F", 20, 3)],
    };
    assert.deepEqual(compareVariants([normalSequence, slowSequence]), [
      { code: "letters_differ_between_variants", sequence: slowSequence, line: null, text: "Fehlt „C“, zusätzlich „E“ (vgl. „Normal“)" },
    ]);
  });

  test("compareVariants meldet zeitlich verschobene Buchstaben bei gleicher Folge", () => {
    const normalSequence = {
      variant: "Normal",
      group: "normal",
      rehearsalMarks: [createRehearsalMark("A", 0, 1), createRehearsalMark("B", 10, 2), createRehearsalMark("C", 20, 3)],
    };
    const slowSequence = {
      variant: "langsamer",
      group: "normal",
      rehearsalMarks: [createRehearsalMark("A", 0, 1), createRehearsalMark("B", 15, 2), createRehearsalMark("C", 20, 3)],
    };
    assert.deepEqual(compareVariants([normalSequence, slowSequence]), [
      { code: "letter_time_differs_between_variants", sequence: slowSequence, line: 2, text: "„B“ bei 0:15, erwartet ~0:10" },
    ]);
  });
});

/** Baut einen Buchstaben wie aus der Timestamp-Datei, Position in [seconds] */
function createRehearsalMark(name, seconds, line = 1, countIn = "4-4") {
  return { name, position_ms: seconds * 1000, line, count_in: countIn };
}
