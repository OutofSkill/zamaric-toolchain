// Grenzwerte und Muster
export const variantInstrumentCutoff = 0.8; // Mindestähnlichkeit für Instrumentnamen im Variantenzusatz
export const timingToleranceMilliseconds = 3000; // Erlaubte Abweichung eines Buchstabens von der erwarteten Zeit
export const maximumListedRehearsalMarkChanges = 2; // Höchstzahl an Unterschieden, die einzeln genannt werden
export const defaultVariant = "Normal"; // Standardvariante ohne Zusatz im Playback-Namen
export const jumpMarks = new Set(["D.S.", "D.C."]); // Sprungmarken, nach denen Buchstaben wieder vorkommen dürfen
const variantModifierPattern = /^(ohne Drums|lauter)?(_?langsamer)?$/i; // Muster für reine Zusätze ohne Instrument
const withoutDrumsPattern = /ohne drums/i; // Muster für Varianten ohne Schlagzeug
const slowTempoPattern = /langsam/i; // Muster für langsame Varianten und Einzähler
const slowTempoSuffixPattern = /[\s_-]*langsam(er)?/gi; // Muster für jedes „langsam“ bzw. „langsamer“ samt Trennzeichen davor
const drumInstrumentPrefix = "drum"; // Namensanfang der Schlagzeug-Instrumente
const minimumFamilySuffixLength = 5; // Mindestlänge der gemeinsamen Endung einer Instrumentfamilie
const preferredFamilyPrefix = "alt"; // Namensanfang des bevorzugten Familienmitglieds

// Gemeinsam

/** Gibt [text] in Kleinbuchstaben zurück, als Schlüssel für Vergleiche ohne Groß-/Kleinschreibung */
export function fold(text) {
  return text.toLowerCase();
}

/** Formatiert [milliseconds] als „m:ss“, auf Sekunden gerundet und negative Werte als 0:00 */
export function formatMinutes(milliseconds) {
  const totalSeconds = Math.round(Math.max(milliseconds, 0) / 1000);
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

// Ähnlichkeit

export function computeSimilarity(firstText, secondText) {
  const firstLowerCase = firstText.toLowerCase();
  const secondLowerCase = secondText.toLowerCase();
  const longestLength = Math.max(firstLowerCase.length, secondLowerCase.length);
  return longestLength === 0 ? 1 : 1 - computeLevenshteinDistance(firstLowerCase, secondLowerCase) / longestLength;
}

function computeLevenshteinDistance(firstText, secondText) {
  const distances = Array.from({ length: secondText.length + 1 }, (_, index) => index);
  for (let row = 1; row <= firstText.length; row++) {
    let diagonalDistance = distances[0];
    distances[0] = row;
    for (let column = 1; column <= secondText.length; column++) {
      const aboveDistance = distances[column];
      distances[column] = Math.min(
        distances[column] + 1,
        distances[column - 1] + 1,
        diagonalDistance + (firstText[row - 1] === secondText[column - 1] ? 0 : 1),
      );
      diagonalDistance = aboveDistance;
    }
  }
  return distances[secondText.length];
}

export function findBestMatch(searchText, candidates, cutoff) {
  const scoredCandidates = [...new Set(candidates)]
    .map((candidate) => ({ candidate, score: computeSimilarity(searchText, candidate) }))
    .filter((scoredCandidate) => scoredCandidate.score >= cutoff)
    .sort((left, right) => right.score - left.score);
  if (scoredCandidates.length === 0) return null;
  if (scoredCandidates.length > 1 && scoredCandidates[1].score === scoredCandidates[0].score) return null;
  return scoredCandidates[0].candidate;
}

export function findInstrumentFamilies(instrumentNames) {
  const nameKeys = new Set(instrumentNames.map(fold));
  const suffixes = new Set();
  for (const firstName of instrumentNames) {
    for (const secondName of instrumentNames) {
      if (fold(firstName) === fold(secondName)) continue;
      const suffix = findCommonSuffix(fold(firstName), fold(secondName));
      if (suffix.length >= minimumFamilySuffixLength && !nameKeys.has(suffix)) suffixes.add(suffix);
    }
  }
  return [...suffixes].map((suffix) => {
    const members = instrumentNames
      .filter((name) => fold(name).endsWith(suffix))
      .sort((left, right) => left.localeCompare(right, "de"));
    const spelledSuffix = members[0].slice(members[0].length - suffix.length);
    return {
      name: spelledSuffix.charAt(0).toUpperCase() + spelledSuffix.slice(1),
      members,
      preferred: members.find((name) => fold(name) === preferredFamilyPrefix + suffix) ?? null,
    };
  });
}

function findCommonSuffix(firstText, secondText) {
  let suffixLength = 0;
  while (
    suffixLength < firstText.length &&
    suffixLength < secondText.length &&
    firstText.at(-1 - suffixLength) === secondText.at(-1 - suffixLength)
  )
    suffixLength++;
  return firstText.slice(firstText.length - suffixLength);
}

// Buchstaben

export function findDuplicateRehearsalMarkIndexes(rehearsalMarks) {
  const duplicateIndexes = new Set();
  let seenNames = new Set();
  rehearsalMarks.forEach((rehearsalMark, index) => {
    if (jumpMarks.has(rehearsalMark.name)) seenNames = new Set();
    if (seenNames.has(rehearsalMark.name)) duplicateIndexes.add(index);
    seenNames.add(rehearsalMark.name);
  });
  return duplicateIndexes;
}

/** Gibt den Fund „beginnt nicht bei 0:00“ für den ersten Buchstaben zurück, sonst null */
export function checkFirstRehearsalMarkAtStart(rehearsalMarks) {
  if (rehearsalMarks.length === 0 || rehearsalMarks[0].position_ms === 0) return null;
  return { line: rehearsalMarks[0].line, text: `„${rehearsalMarks[0].name}“ beginnt nicht bei 0:00` };
}

// Varianten

export function createVariantRules(instruments) {
  const instrumentNames = [...new Set(instruments.map((instrument) => instrument.name))];
  const instrumentNameKeys = new Set(instrumentNames.map(fold));
  const findVariantGroup = (variant) => {
    if (fold(variant) === fold(defaultVariant) || isVariantModifier(variant)) return fold(defaultVariant);
    const separatorIndex = variant.lastIndexOf(" - ");
    if (separatorIndex < 0) return fold(variant);
    const leadingPart = variant.slice(0, separatorIndex);
    if (!isVariantModifier(variant.slice(separatorIndex + 3))) return fold(variant);
    return instrumentNameKeys.has(fold(leadingPart)) ? fold(defaultVariant) : findVariantGroup(leadingPart);
  };
  /** Prüft, ob [text] nur aus Zusätzen wie „ohne Drums“, „lauter“ oder „langsamer“ besteht */
  const isVariantModifier = (text) => text !== "" && variantModifierPattern.test(text);
  const findVariantInstrumentIds = (variant) => {
    const segmentKeys = new Set(variant.split(" - ").map(fold));
    const isWithoutDrums = withoutDrumsPattern.test(variant);
    return instruments
      .filter(
        (instrument) =>
          segmentKeys.has(fold(instrument.name)) || (isWithoutDrums && fold(instrument.name).startsWith(drumInstrumentPrefix)),
      )
      .map((instrument) => instrument.id);
  };
  const checkVariantSegments = (variant) => {
    if (fold(variant) === fold(defaultVariant)) return [];
    const findings = [];
    variant.split(" - ").forEach((segment, segmentIndex) => {
      if (isVariantModifier(segment) || instrumentNameKeys.has(fold(segment))) return;
      const similarInstrumentName = findBestMatch(segment, instrumentNames, variantInstrumentCutoff);
      if (similarInstrumentName) {
        findings.push({
          code: "unknown_type_instrument",
          severity: "warning",
          index: segmentIndex,
          text: `Tippfehler im Zusatz: „${segment}“`,
          replacement: similarInstrumentName,
        });
        return;
      }
      const family = findFamily(segment);
      if (!family) return;
      findings.push({
        code: "ambiguous_type_instrument",
        severity: "error",
        index: segmentIndex,
        text: `„${segment}“ ist kein genaues Instrument, gemeint ist eines von: ${family.members.join(", ")}`,
        replacement: family.preferred,
      });
    });
    return findings;
  };
  const families = findInstrumentFamilies(instrumentNames);
  const findFamily = (segment) => {
    const exactFamily = families.find((family) => fold(family.name) === fold(segment));
    if (exactFamily) return exactFamily;
    const similarFamilyName = findBestMatch(
      segment,
      families.map((family) => family.name),
      variantInstrumentCutoff,
    );
    return families.find((family) => family.name === similarFamilyName) ?? null;
  };
  return { findVariantGroup, findVariantInstrumentIds, checkVariantSegments };
}

export function checkCountInTempo(variant, rehearsalMarks, countInNames) {
  const countInNamesByKey = new Map(countInNames.map((name) => [fold(name), name]));
  /** Gibt [name] klein und ohne jedes „langsam“ bzw. „langsamer“ samt Trennzeichen zurück, damit beide Tempi eines Einzählers gleich heißen */
  const computeTempoKey = (name) => fold(name).replace(slowTempoSuffixPattern, "").trim();
  const isSlowVariant = slowTempoPattern.test(variant);
  const mismatchesByKey = new Map();
  for (const rehearsalMark of rehearsalMarks) {
    const usedName = countInNamesByKey.get(fold(rehearsalMark.count_in));
    if (!usedName || slowTempoPattern.test(usedName) === isSlowVariant) continue;
    const counterpartName = [...countInNamesByKey.values()].find(
      (candidateName) =>
        slowTempoPattern.test(candidateName) === isSlowVariant && computeTempoKey(candidateName) === computeTempoKey(usedName),
    );
    if (!counterpartName && isSlowVariant) continue;
    const usedKey = fold(usedName);
    if (!mismatchesByKey.has(usedKey)) {
      mismatchesByKey.set(usedKey, { usedName, expectedName: counterpartName ?? null, rehearsalMarks: [] });
    }
    mismatchesByKey.get(usedKey).rehearsalMarks.push(rehearsalMark);
  }
  return [...mismatchesByKey.values()].map(({ usedName, expectedName, rehearsalMarks: affectedRehearsalMarks }) => {
    const quotedNames = affectedRehearsalMarks.map((rehearsalMark) => `„${rehearsalMark.name}“`).join(", ");
    return {
      line: affectedRehearsalMarks[0].line,
      text:
        expectedName === null
          ? `Normales Playback mit langsamem Einzähler „${usedName}“ bei ${quotedNames}`
          : `${isSlowVariant ? "Langsames" : "Normales"} Playback mit Einzähler „${usedName}“ bei ${quotedNames}, gemeint „${expectedName}“?`,
    };
  });
}

export function compareVariants(sequences) {
  const findings = [];
  const sequencesByVariantGroup = new Map();
  for (const sequence of sequences) {
    if (!sequencesByVariantGroup.has(sequence.group)) sequencesByVariantGroup.set(sequence.group, []);
    sequencesByVariantGroup.get(sequence.group).push(sequence);
  }
  for (const [variantGroup, groupSequences] of sequencesByVariantGroup) {
    if (groupSequences.length < 2) continue;
    const referenceSequence =
      groupSequences.find((candidateSequence) => fold(candidateSequence.variant) === variantGroup) ?? groupSequences[0];
    const referenceVariant = referenceSequence.variant;
    const referenceNames = referenceSequence.rehearsalMarks.map((rehearsalMark) => rehearsalMark.name);
    for (const comparedSequence of groupSequences) {
      if (comparedSequence === referenceSequence) continue;
      const comparedNames = comparedSequence.rehearsalMarks.map((rehearsalMark) => rehearsalMark.name);
      if (comparedNames.join(" ") === referenceNames.join(" ")) {
        for (const outlier of findTimingOutliers(referenceSequence.rehearsalMarks, comparedSequence.rehearsalMarks)) {
          const rehearsalMark = comparedSequence.rehearsalMarks[outlier.index];
          findings.push({
            code: "letter_time_differs_between_variants",
            sequence: comparedSequence,
            line: rehearsalMark.line,
            text: `„${rehearsalMark.name}“ bei ${formatMinutes(rehearsalMark.position_ms)}, erwartet ~${formatMinutes(outlier.expected)}`,
          });
        }
        continue;
      }
      const { missing: missingNames, extra: extraNames } = findRehearsalMarkChanges(referenceNames, comparedNames);
      const changeTexts = [];
      if (missingNames.length > 0) changeTexts.push(`Fehlt ${missingNames.map((name) => `„${name}“`).join(", ")}`);
      if (extraNames.length > 0) {
        changeTexts.push(`${missingNames.length > 0 ? "zusätzlich" : "Zusätzlich"} ${extraNames.map((name) => `„${name}“`).join(", ")}`);
      }
      findings.push({
        code: "letters_differ_between_variants",
        sequence: comparedSequence,
        line: null,
        text:
          missingNames.length + extraNames.length <= maximumListedRehearsalMarkChanges
            ? `${changeTexts.join(", ")} (vgl. „${referenceVariant}“)`
            : `Andere Buchstaben als ${referenceVariant}:\nHier: ${comparedNames.join(" ")}\n${referenceVariant}: ${referenceNames.join(" ")}`,
      });
    }
  }
  return findings;
}

export function findRehearsalMarkChanges(referenceNames, comparedNames) {
  const commonLengths = Array.from({ length: referenceNames.length + 1 }, () => new Array(comparedNames.length + 1).fill(0));
  for (let row = referenceNames.length - 1; row >= 0; row--) {
    for (let column = comparedNames.length - 1; column >= 0; column--) {
      commonLengths[row][column] =
        referenceNames[row] === comparedNames[column]
          ? commonLengths[row + 1][column + 1] + 1
          : Math.max(commonLengths[row + 1][column], commonLengths[row][column + 1]);
    }
  }
  const missingNames = [];
  const extraNames = [];
  let referenceIndex = 0;
  let comparedIndex = 0;
  while (referenceIndex < referenceNames.length || comparedIndex < comparedNames.length) {
    if (
      referenceIndex < referenceNames.length &&
      comparedIndex < comparedNames.length &&
      referenceNames[referenceIndex] === comparedNames[comparedIndex]
    ) {
      referenceIndex++;
      comparedIndex++;
    } else if (
      comparedIndex >= comparedNames.length ||
      (referenceIndex < referenceNames.length &&
        commonLengths[referenceIndex + 1][comparedIndex] >= commonLengths[referenceIndex][comparedIndex + 1])
    ) {
      missingNames.push(referenceNames[referenceIndex++]);
    } else {
      extraNames.push(comparedNames[comparedIndex++]);
    }
  }
  return { missing: missingNames, extra: extraNames };
}

export function findTimingOutliers(referenceRehearsalMarks, comparedRehearsalMarks) {
  const referencePositions = referenceRehearsalMarks.map((rehearsalMark) => rehearsalMark.position_ms);
  const comparedPositions = comparedRehearsalMarks.map((rehearsalMark) => rehearsalMark.position_ms);
  const tempoRatios = [];
  for (let index = 0; index + 1 < referencePositions.length; index++) {
    if (referencePositions[index + 1] > referencePositions[index]) {
      tempoRatios.push(
        (comparedPositions[index + 1] - comparedPositions[index]) / (referencePositions[index + 1] - referencePositions[index]),
      );
    }
  }
  if (tempoRatios.length < 2) return [];
  tempoRatios.sort((left, right) => left - right);
  const middleIndex = Math.floor(tempoRatios.length / 2);
  const medianTempoRatio =
    tempoRatios.length % 2 === 1 ? tempoRatios[middleIndex] : (tempoRatios[middleIndex - 1] + tempoRatios[middleIndex]) / 2;
  const outliers = [];
  for (let index = 1; index + 1 < referencePositions.length; index++) {
    const referenceSpan = referencePositions[index + 1] - referencePositions[index - 1];
    if (referenceSpan <= 0) continue;
    const comparedSpan = comparedPositions[index + 1] - comparedPositions[index - 1];
    if (Math.abs(comparedSpan - medianTempoRatio * referenceSpan) >= timingToleranceMilliseconds) continue;
    const expectedPosition =
      comparedPositions[index - 1] + (comparedSpan * (referencePositions[index] - referencePositions[index - 1])) / referenceSpan;
    if (Math.abs(comparedPositions[index] - expectedPosition) > timingToleranceMilliseconds) {
      outliers.push({ index, expected: expectedPosition });
    }
  }
  return outliers;
}
