// Eigene Dateien
import {
  checkCountInTempo,
  checkFirstRehearsalMarkAtStart,
  compareVariants,
  createVariantRules,
  defaultVariant,
  findBestMatch,
  findDuplicateRehearsalMarkIndexes,
  fold,
  formatMinutes,
  jumpMarks,
} from "./content_rules.js";

const maximumFileBytes = 50 * 1024 * 1024; // Größte erlaubte Datei in Bytes, außer MP3
const maximumAudioFileBytes = 30 * 1024 * 1024; // Größte erlaubte MP3 in Bytes, wie im Storage-Worker
const suggestionCutoff = 0.6; // Mindestähnlichkeit für Vorschläge zu Stimmen und Varianten
const levelSuggestionCutoff = 0.75; // Mindestähnlichkeit für Vorschläge zu Leveln
const defaultLevelName = "normal"; // Level für Noten ohne Level im Namen
const invisibleCharacters = /[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu; // Unsichtbare Format- und Steuerzeichen außer Tab und Zeilenumbrüchen

export const warningOrder = [ // Reihenfolge der Warnungen in der Anzeige
  "letters_differ_between_variants",
  "letter_time_differs_between_variants",
  "count_in_tempo_mismatch",
  "missing_timestamps",
  "part_without_viewers",
  "missing_separator",
  "unknown_type_instrument",
  "first_letter_not_at_start",
];

export const groupableWarnings = new Set([ // Warnungen, die sich zu einer Karte bündeln lassen
  "missing_separator",
  "unknown_type_instrument",
  "first_letter_not_at_start",
]);

// Prüfung
export async function checkSong({
  songName,
  categoryId,
  files,
  folders,
  renames,
  reference,
  inspector,
  isUpdating = false,
}) {
  const messages = [];
  const addMessage = (severity, code, path, text, optionalFields = {}) => {
    messages.push({
      severity,
      code,
      path,
      line: optionalFields.line ?? null,
      text,
      suggestion: optionalFields.suggestion ?? null,
      suggestion_label: optionalFields.suggestionLabel ?? null,
      related: optionalFields.related ?? null,
    });
  };
  /** Fügt eine Meldung der Stufe „error“ hinzu, die den Upload sperrt */
  const addError = (code, path, text, optionalFields) => addMessage("error", code, path, text, optionalFields);
  /** Fügt eine Meldung der Stufe „warning“ hinzu, die den Upload nicht sperrt */
  const addWarning = (code, path, text, optionalFields) => addMessage("warning", code, path, text, optionalFields);

  if (!reference.categories.some((category) => category.id === categoryId)) {
    addError("unknown_category", null, "Kategorie gibt es nicht");
  }
  if (
    !isUpdating &&
    reference.songs.some(
      (song) => song.category_id === categoryId && fold(song.name.normalize("NFC")) === fold(songName),
    )
  ) {
    addError("song_exists", null, "Song gibt es in dieser Kategorie schon");
  }
  if (hasInvisibleCharacter(songName)) {
    addError("invisible_character", null, "Unsichtbares Zeichen im Namen des Song-Ordners");
  }

  const renamedEntries = files
    .filter((entry) => !isIgnoredName(entry.path.split("/").pop()))
    .map((entry) => ({
      ...entry,
      original: entry.path,
      path: Object.hasOwn(renames, entry.path) ? renames[entry.path] : entry.path,
    }));

  const sheetMusicEntries = [];
  const playbackEntries = [];
  const timestampEntries = [];
  const countInEntries = [];
  const reportedFolders = new Set();
  const reportFolder = (code, folder, text) => {
    if (reportedFolders.has(folder)) return;
    reportedFolders.add(folder);
    addError(code, folder, text);
  };

  for (const entry of renamedEntries) {
    const pathSegments = entry.path.split("/");
    const maximumBytes = hasExtension(entry.path, ".mp3") ? maximumAudioFileBytes : maximumFileBytes;
    if (entry.size > maximumBytes) {
      addError("file_too_large", entry.original, `Größer als ${maximumBytes / 1024 / 1024} MB`);
    }
    if (pathSegments.length === 1) {
      addError("unexpected_entry", entry.original, "Gehört in „Noten“ oder „Playbacks“");
      continue;
    }
    const topFolder = pathSegments[0];
    if (topFolder !== "Noten" && topFolder !== "Playbacks") {
      reportFolder("unexpected_entry", topFolder, "Nur „Noten“ und „Playbacks“ erlaubt");
      continue;
    }
    if (topFolder === "Noten") {
      if (pathSegments.length !== 2) {
        reportFolder("unexpected_folder", pathSegments.slice(0, -1).join("/"), "Unterordner nicht erlaubt");
      } else if (!hasExtension(entry.path, ".pdf")) {
        addError("wrong_file_type", entry.original, "Nur PDF erlaubt");
      } else {
        sheetMusicEntries.push(entry);
      }
      continue;
    }
    if (pathSegments.length === 2) {
      if (!hasExtension(entry.path, ".mp3")) {
        addError("wrong_file_type", entry.original, "Nur MP3 erlaubt");
      } else {
        playbackEntries.push(entry);
      }
      continue;
    }
    if (pathSegments.length === 3 && pathSegments[1] === "Timestamps") {
      if (!hasExtension(entry.path, ".txt")) {
        addError("wrong_file_type", entry.original, "Nur TXT erlaubt");
      } else {
        timestampEntries.push(entry);
      }
      continue;
    }
    if (pathSegments.length === 3 && pathSegments[1] === "Einzaehler") {
      if (!hasExtension(entry.path, ".mp3")) {
        addError("wrong_file_type", entry.original, "Nur MP3 erlaubt");
      } else {
        countInEntries.push(entry);
      }
      continue;
    }
    reportFolder(
      "unexpected_folder",
      pathSegments.slice(0, -1).join("/"),
      "Nur „Timestamps“ und „Einzaehler“ erlaubt",
    );
  }

  /** Prüft, ob mindestens eine Datei im obersten Ordner [topFolder] liegt */
  const hasTopFolder = (topFolder) => renamedEntries.some((entry) => entry.path.split("/")[0] === topFolder);
  if (!hasTopFolder("Noten") && !hasTopFolder("Playbacks")) {
    addError("no_content", null, "Keine Noten und keine Playbacks");
  }
  for (const folder of ["Noten", "Playbacks", "Playbacks/Timestamps", "Playbacks/Einzaehler"]) {
    if (!folders?.has(folder)) continue;
    const folderPrefix = `${folder}/`;
    if (!renamedEntries.some((entry) => entry.path.startsWith(folderPrefix))) {
      addError("empty_folder", folder, "Ordner ist leer");
    }
  }

  const cleanStem = (entry) => {
    const { folderSegments, stem, extension } = splitPath(entry.path);
    const visibleStem = stem.replace(invisibleCharacters, "");
    const cleanedStem = visibleStem.replace(/\s+/g, " ").trim();
    if (visibleStem !== stem) {
      addError("invisible_character", entry.original, "Unsichtbares Zeichen im Namen", {
        suggestion: joinPath(folderSegments, cleanedStem, extension),
        suggestionLabel: "Zeichen entfernen",
      });
    } else if (cleanedStem !== stem) {
      addError("whitespace_issue", entry.original, "Überflüssige Leerzeichen", {
        suggestion: joinPath(folderSegments, cleanedStem, extension),
        suggestionLabel: "Leerzeichen entfernen",
      });
    }
    return { folderSegments, stem: cleanedStem, extension };
  };

  const splitSongPrefix = (entry, cleanedName, separator, isSuffixOptional) => {
    const { folderSegments, stem, extension } = cleanedName;
    if (stem === songName) return isSuffixOptional ? { suffix: null } : null;
    if (stem.startsWith(songName + " ")) {
      const suffix = stem.slice(songName.length + 1);
      if (separator === " ") return { suffix };
      if (suffix.startsWith("- ")) return { suffix: suffix.slice(2) || null };
      addWarning("missing_separator", entry.original, `„ - “ fehlt → Zusatz „${suffix}“`);
      return { suffix };
    }
    const separatorIndex = separator === " " ? stem.lastIndexOf(" ") : stem.indexOf(separator);
    if (separatorIndex < 0) {
      if (!isSuffixOptional) return null;
      addError("prefix_mismatch", entry.original, `Beginnt nicht mit „${songName}“`, {
        suggestion: joinPath(folderSegments, songName, extension),
        suggestionLabel: songName,
      });
      return { suffix: null };
    }
    const suffix = stem.slice(separatorIndex + separator.length);
    addError("prefix_mismatch", entry.original, `„${stem.slice(0, separatorIndex)}“ statt „${songName}“`, {
      suggestion: joinPath(folderSegments, songName + separator + suffix, extension),
      suggestionLabel: songName,
    });
    return { suffix };
  };

  const levelsByName = new Map(
    reference.levels.map((level) => [level.name.normalize("NFC").toLowerCase(), level]),
  );
  const defaultLevel = levelsByName.get(defaultLevelName);
  const otherLevelNames = reference.levels
    .filter((level) => level !== defaultLevel)
    .map((level) => level.name.normalize("NFC"));
  const normalizeReferenceEntry = (referenceEntry) => ({
    ...referenceEntry,
    name: referenceEntry.name.normalize("NFC"),
    transposition: (referenceEntry.transposition ?? "").normalize("NFC"),
  });
  const instruments = reference.instruments.map(normalizeReferenceEntry);
  const parts = reference.parts.map(normalizeReferenceEntry);
  const partCandidates = listPartCandidates(parts);
  const viewedPartIds = new Set((reference.instrument_parts ?? []).map((instrumentPart) => instrumentPart.part_id));

  if (sheetMusicEntries.length > 0 && !defaultLevel) {
    addError("missing_default_level", null, "Level „Normal“ fehlt in der Datenbank");
  }

  const pdfCheckResults = await Promise.all(sheetMusicEntries.map((entry) => inspector.isValidPdf(entry)));
  const sheetMusicRows = [];
  const sheetMusicPathsByPartAndLevel = new Map();
  sheetMusicEntries.forEach((entry, index) => {
    if (!pdfCheckResults[index]) {
      addError("invalid_file_content", entry.original, "Kein gültiges PDF");
      return;
    }
    const cleanedName = cleanStem(entry);
    const songPrefixSplit = splitSongPrefix(entry, cleanedName, " - ", false);
    if (!songPrefixSplit || !songPrefixSplit.suffix) {
      addError("invalid_name_pattern", entry.original, "Stimme fehlt im Namen");
      return;
    }
    const words = songPrefixSplit.suffix.split(" ");
    let level = defaultLevel;
    let levelWord = null;
    let partText = songPrefixSplit.suffix;
    const trailingLevel = levelsByName.get(words.at(-1).toLowerCase());
    if (words.length > 1 && trailingLevel) {
      level = trailingLevel;
      levelWord = words.at(-1);
      partText = words.slice(0, -1).join(" ");
    }
    if (!level) return;

    const partResolution = resolvePart(partText, parts);
    /** Baut den Notenpfad im selben Ordner aus Songname und dem Zusatz [suffix] */
    const buildSheetMusicPath = (suffix) => joinPath(cleanedName.folderSegments, `${songName} - ${suffix}`, cleanedName.extension);
    if (partResolution.isAmbiguous) {
      const transpositions = parts
        .filter((part) => fold(part.name) === fold(partText))
        .map((part) => part.transposition)
        .join(" oder ");
      addError("ambiguous_part", entry.original, `Stimmung fehlt: ${transpositions}`);
      return;
    }
    if (partResolution.isUnknown) {
      if (!levelWord && words.length > 1) {
        const partTextWithoutLastWord = words.slice(0, -1).join(" ");
        if (!resolvePart(partTextWithoutLastWord, parts).isUnknown) {
          const similarLevel = findBestMatch(words.at(-1), otherLevelNames, levelSuggestionCutoff);
          addError("unknown_level", entry.original, `„${words.at(-1)}“ ist kein Level`, {
            suggestion: similarLevel ? buildSheetMusicPath(`${partTextWithoutLastWord} ${similarLevel}`) : null,
            suggestionLabel: similarLevel,
          });
          return;
        }
      }
      const similarPart = findBestMatch(partText, partCandidates, suggestionCutoff);
      addError("unknown_part", entry.original, `Stimme „${partText}“ unbekannt`, {
        suggestion: similarPart ? buildSheetMusicPath(levelWord ? `${similarPart} ${levelWord}` : similarPart) : null,
        suggestionLabel: similarPart,
      });
      return;
    }
    const partAndLevelKey = `${partResolution.part.id}:${level.id}`;
    if (sheetMusicPathsByPartAndLevel.has(partAndLevelKey)) {
      const otherPath = sheetMusicPathsByPartAndLevel.get(partAndLevelKey);
      addError("duplicate_sheet_music", entry.original, `Doppelt mit „${otherPath.split("/").pop()}“`, { related: otherPath });
      return;
    }
    sheetMusicPathsByPartAndLevel.set(partAndLevelKey, entry.original);
    if (!viewedPartIds.has(partResolution.part.id)) {
      addWarning("part_without_viewers", entry.original, "Sieht in der App niemand");
    }
    sheetMusicRows.push({
      path: entry.original,
      part_id: partResolution.part.id,
      part_label: formatNameWithTransposition(partResolution.part),
      level_id: level.id,
      level_name: level.name,
    });
  });

  const [countInDurations, playbackDurations, timestampTexts] = await Promise.all([
    Promise.all(countInEntries.map((entry) => inspector.measureAudioDuration(entry))),
    Promise.all(playbackEntries.map((entry) => inspector.measureAudioDuration(entry))),
    Promise.all(timestampEntries.map((entry) => inspector.readText(entry))),
  ]);

  const countInsByName = new Map();
  countInEntries.forEach((entry, index) => {
    const cleanedName = cleanStem(entry);
    const songPrefixSplit = splitSongPrefix(entry, cleanedName, " ", false);
    if (!songPrefixSplit || !songPrefixSplit.suffix) {
      addError("invalid_name_pattern", entry.original, "Einzähler-Name fehlt");
      return;
    }
    if (countInsByName.has(fold(songPrefixSplit.suffix))) {
      const otherPath = countInsByName.get(fold(songPrefixSplit.suffix)).path;
      addError("invalid_name_pattern", entry.original, `Gleicher Name wie „${otherPath.split("/").pop()}“`, { related: otherPath });
      return;
    }
    const duration = countInDurations[index];
    if (duration == null) {
      addError("invalid_file_content", entry.original, "MP3 nicht lesbar");
      return;
    }
    countInsByName.set(fold(songPrefixSplit.suffix), { path: entry.original, name: songPrefixSplit.suffix, duration_ms: duration });
  });

  const groupByVariant = (variantEntries, inspectionResultKey, inspectionResults) => {
    const entriesByVariant = new Map();
    variantEntries.forEach((entry, index) => {
      const cleanedName = cleanStem(entry);
      const songPrefixSplit = splitSongPrefix(entry, cleanedName, " - ", true);
      if (!songPrefixSplit || songPrefixSplit.suffix === "") {
        addError("invalid_name_pattern", entry.original, "Zusatz nach „ - “ fehlt");
        return;
      }
      const variant = songPrefixSplit.suffix ?? defaultVariant;
      const variantKey = fold(variant);
      if (entriesByVariant.has(variantKey)) {
        const otherPath = entriesByVariant.get(variantKey).entry.original;
        addError("invalid_name_pattern", entry.original, `Gleicher Zusatz wie „${otherPath.split("/").pop()}“`, { related: otherPath });
        return;
      }
      entriesByVariant.set(variantKey, { entry, variant, [inspectionResultKey]: inspectionResults[index] });
    });
    return entriesByVariant;
  };
  const playbacksByVariant = groupByVariant(playbackEntries, "duration", playbackDurations);
  const timestampFilesByVariant = groupByVariant(timestampEntries, "timestamps", timestampTexts);

  const { findVariantGroup, findVariantInstrumentIds, checkVariantSegments } = createVariantRules(instruments);
  const checkVariantInstruments = (entry, variant) => {
    const variantSegments = variant.split(" - ");
    const { folderSegments, extension } = splitPath(entry.path);
    const buildRenamedPath = (replacedIndex, replacement) =>
      joinPath(
        folderSegments,
        `${songName} - ${variantSegments.map((variantSegment, variantSegmentIndex) => (variantSegmentIndex === replacedIndex ? replacement : variantSegment)).join(" - ")}`,
        extension,
      );
    for (const finding of checkVariantSegments(variant)) {
      addMessage(
        finding.severity,
        finding.code,
        entry.original,
        finding.text,
        finding.replacement ? { suggestion: buildRenamedPath(finding.index, finding.replacement), suggestionLabel: finding.replacement } : {},
      );
    }
  };
  for (const playback of playbacksByVariant.values()) checkVariantInstruments(playback.entry, playback.variant);
  for (const timestampFile of timestampFilesByVariant.values()) checkVariantInstruments(timestampFile.entry, timestampFile.variant);

  const variantsWithoutTimestamps = [...playbacksByVariant]
    .filter(([variantKey]) => !timestampFilesByVariant.has(variantKey))
    .map(([, playback]) => playback.variant);
  for (const [variantKey, timestampFile] of timestampFilesByVariant) {
    if (playbacksByVariant.has(variantKey)) continue;
    const similarVariant = findBestMatch(timestampFile.variant, variantsWithoutTimestamps, suggestionCutoff);
    const { folderSegments, extension } = splitPath(timestampFile.entry.path);
    addError("orphan_timestamps", timestampFile.entry.original, "TXT ohne passende MP3", {
      suggestion:
        similarVariant == null
          ? null
          : joinPath(folderSegments, fold(similarVariant) === fold(defaultVariant) ? songName : `${songName} - ${similarVariant}`, extension),
      suggestionLabel: similarVariant,
    });
  }

  const usedCountInNames = new Set();
  const playbackRows = [];
  const rehearsalMarkSequences = [];
  for (const [variantKey, playback] of playbacksByVariant) {
    const playbackEntry = playback.entry;
    let isUsable = true;
    if (playback.duration == null) {
      addError("invalid_file_content", playbackEntry.original, "MP3 nicht lesbar");
      isUsable = false;
    }
    const timestampFile = timestampFilesByVariant.get(variantKey);
    if (!timestampFile) {
      addWarning("missing_timestamps", playbackEntry.original, "Keine TXT, also ohne Buchstaben");
      if (isUsable) {
        playbackRows.push({
          path: playbackEntry.original,
          type: playback.variant,
          duration_ms: playback.duration,
          suggested_instrument_ids: findVariantInstrumentIds(playback.variant),
          letters: [],
        });
      }
      continue;
    }
    const timestampPath = timestampFile.entry.original;
    if (timestampFile.timestamps == null) {
      addError("invalid_encoding", timestampPath, "TXT nicht als UTF-8 gespeichert");
      continue;
    }
    const { rehearsalMarks, lineFindings } = parseTimestamps(timestampFile.timestamps);
    for (const lineFinding of lineFindings) {
      addError(lineFinding.code, timestampPath, lineFinding.text, { line: lineFinding.line });
    }
    if (lineFindings.length > 0) isUsable = false;
    if (rehearsalMarks.length === 0 && lineFindings.length === 0) {
      addError("empty_timestamps", timestampPath, "TXT ist leer");
      continue;
    }
    const duplicateIndexes = findDuplicateRehearsalMarkIndexes(rehearsalMarks);
    rehearsalMarks.forEach((rehearsalMark, index) => {
      usedCountInNames.add(fold(rehearsalMark.count_in));
      if (!isValidRehearsalMark(rehearsalMark.name)) {
        addError("invalid_letter", timestampPath, `„${rehearsalMark.name}“ ist kein gültiger Buchstabe`, { line: rehearsalMark.line });
        isUsable = false;
      }
      if (duplicateIndexes.has(index)) {
        addError("duplicate_letter", timestampPath, `„${rehearsalMark.name}“ doppelt`, { line: rehearsalMark.line });
        isUsable = false;
      }
      if (index > 0 && rehearsalMark.position_ms === rehearsalMarks[index - 1].position_ms) {
        addError("duplicate_position", timestampPath, `„${rehearsalMark.name}“ an gleicher Stelle wie „${rehearsalMarks[index - 1].name}“`, { line: rehearsalMark.line });
        isUsable = false;
      } else if (index > 0 && rehearsalMark.position_ms < rehearsalMarks[index - 1].position_ms) {
        addError("letters_not_ascending", timestampPath, `„${rehearsalMark.name}“ liegt zeitlich vor „${rehearsalMarks[index - 1].name}“`, { line: rehearsalMark.line });
        isUsable = false;
      }
      if (playback.duration != null && rehearsalMark.position_ms > playback.duration) {
        addError("letter_after_end", timestampPath, `„${rehearsalMark.name}“ nach MP3-Ende (${formatMinutes(playback.duration)})`, { line: rehearsalMark.line });
        isUsable = false;
      }
      if (countInsByName.has(fold(rehearsalMark.count_in))) {
        rehearsalMark.count_in = countInsByName.get(fold(rehearsalMark.count_in)).name;
      } else {
        const longerCountInName = [...countInsByName.values()].map((countIn) => countIn.name).find((countInName) => fold(countInName).endsWith(` ${fold(rehearsalMark.count_in)}`));
        const countInHint = longerCountInName ? ` – Songname zu kurz? Es gibt „${longerCountInName}“` : "";
        addError("unknown_count_in", timestampPath, `Einzähler „${rehearsalMark.count_in}“ fehlt${countInHint}`, { line: rehearsalMark.line });
        isUsable = false;
      }
    });
    rehearsalMarkSequences.push({
      variant: playback.variant,
      group: findVariantGroup(playback.variant),
      path: timestampPath,
      rehearsalMarks,
    });
    const startFinding = checkFirstRehearsalMarkAtStart(rehearsalMarks);
    if (startFinding) {
      addWarning("first_letter_not_at_start", timestampPath, startFinding.text, { line: startFinding.line });
    }
    const countInNames = [...countInsByName.values()].map((countIn) => countIn.name);
    for (const tempoFinding of checkCountInTempo(playback.variant, rehearsalMarks, countInNames)) {
      addWarning("count_in_tempo_mismatch", timestampPath, tempoFinding.text, { line: tempoFinding.line });
    }
    if (!isUsable) continue;
    playbackRows.push({
      path: playbackEntry.original,
      type: playback.variant,
      duration_ms: playback.duration,
      suggested_instrument_ids: findVariantInstrumentIds(playback.variant),
      letters: rehearsalMarks.map((rehearsalMark) => ({
        name: rehearsalMark.name,
        position_ms: rehearsalMark.position_ms,
        count_in: rehearsalMark.count_in,
      })),
    });
  }

  for (const finding of compareVariants(rehearsalMarkSequences)) {
    addWarning(finding.code, finding.sequence.path, finding.text, { line: finding.line });
  }

  for (const countIn of countInsByName.values()) {
    if (!usedCountInNames.has(fold(countIn.name))) {
      addError("unused_count_in", countIn.path, "Von keiner TXT benutzt");
    }
  }

  return {
    song_name: songName,
    can_upload: !messages.some((message) => message.severity === "error"),
    messages,
    sheet_music: sheetMusicRows,
    playbacks: playbackRows,
    count_ins: [...countInsByName.values()],
    timestamp_pairs: [...playbacksByVariant]
      .filter(([variantKey]) => timestampFilesByVariant.has(variantKey))
      .map(([variantKey, playback]) => ({ audio_path: playback.entry.original, timestamps_path: timestampFilesByVariant.get(variantKey).entry.original })),
  };
}

// Pfade
/**
 * Prüft, ob die Datei in [path] die Endung [extension] hat, egal in welcher Schreibweise
 * [extension] klein und mit Punkt, z. B. ".pdf"
 */
function hasExtension(path, extension) {
  return splitPath(path).extension.toLowerCase() === extension;
}

function splitPath(path) {
  const pathSegments = path.split("/");
  const fileName = pathSegments.pop();
  const dotIndex = fileName.lastIndexOf(".");
  return {
    folderSegments: pathSegments,
    stem: dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName,
    extension: dotIndex > 0 ? fileName.slice(dotIndex) : "",
  };
}

/** Setzt Ordner, Dateinamen ohne Endung und Endung wieder zu einem Pfad zusammen */
function joinPath(folderSegments, stem, extension) {
  return [...folderSegments, stem + extension].join("/");
}

// Stimmen
function listPartCandidates(parts) {
  const partCandidates = [];
  for (const part of parts) {
    partCandidates.push(formatNameWithTransposition(part));
    const partsWithSameName = parts.filter((otherPart) => fold(otherPart.name) === fold(part.name));
    if (partsWithSameName.length === 1) partCandidates.push(part.name);
  }
  return partCandidates;
}

function resolvePart(partText, parts) {
  const transpositionMatch = /^(.+) in (\S+)$/.exec(partText);
  if (transpositionMatch) {
    const matchingParts = parts.filter(
      (part) =>
        fold(part.name) === fold(transpositionMatch[1]) &&
        fold(part.transposition) === fold(transpositionMatch[2]),
    );
    if (matchingParts.length === 1) return { part: matchingParts[0] };
  }
  const partsWithSameName = parts.filter((part) => fold(part.name) === fold(partText));
  if (partsWithSameName.length === 1) return { part: partsWithSameName[0] };
  if (partsWithSameName.length > 1) return { isAmbiguous: true };
  return { isUnknown: true };
}

// Timestamps
function parseTimestamps(timestamps) {
  const rehearsalMarks = [];
  const lineFindings = [];
  const lines = timestamps.replace(/^﻿/, "").split(/\r\n|\n|\r/);
  lines.forEach((rawLine, index) => {
    const lineNumber = index + 1;
    if (rawLine.trim() === "") return;
    if (hasInvisibleCharacter(rawLine)) {
      lineFindings.push({ code: "invisible_character_text", line: lineNumber, text: "Unsichtbares Zeichen in der Zeile" });
      return;
    }
    const fields = rawLine.trim().split(/\s+/);
    if (fields.length < 3) {
      lineFindings.push({
        code: "invalid_timestamp_line",
        line: lineNumber,
        text: "Zeile unvollständig (Buchstabe, Zeit, Einzähler)",
      });
      return;
    }
    const timeMatch = /^(\d{2}):(\d{2}):(\d{2})$/.exec(fields[1]);
    if (!timeMatch) {
      lineFindings.push({
        code: "invalid_timestamp_line",
        line: lineNumber,
        text: `„${fields[1]}“ ist keine Zeit (MM:SS:FF)`,
      });
      return;
    }
    const minutes = Number(timeMatch[1]);
    const seconds = Number(timeMatch[2]);
    const frames = Number(timeMatch[3]);
    if (seconds > 59 || frames > 29) {
      lineFindings.push({
        code: "invalid_frames",
        line: lineNumber,
        text: `„${fields[1]}“ ungültig (max. 59 s, 29 Frames)`,
      });
      return;
    }
    rehearsalMarks.push({
      name: fields[0],
      position_ms: (minutes * 60 + seconds) * 1000 + Math.round((frames / 30) * 1000),
      count_in: fields.slice(2).join(" "),
      line: lineNumber,
    });
  });
  return { rehearsalMarks, lineFindings };
}

/** Prüft, ob [name] ein gültiger Buchstabe ist: A bis Z, Zahl, Sprungmarke oder Coda */
function isValidRehearsalMark(name) {
  return /^[A-Z]$/.test(name) || /^\d+$/.test(name) || jumpMarks.has(name) || name === "Coda";
}

// Namen und Zeitangaben
/**
 * Prüft, ob der Text ein unsichtbares Format- oder Steuerzeichen enthält
 * Setzt vorher lastIndex zurück, weil der Ausdruck global ist
 */
export function hasInvisibleCharacter(text) {
  invisibleCharacters.lastIndex = 0;
  return invisibleCharacters.test(text);
}

/** Prüft, ob der Dateiname eine macOS-Nebendatei ist (.DS_Store oder ._…), die die Prüfung übergeht */
export function isIgnoredName(name) {
  return name === ".DS_Store" || name.startsWith("._");
}

export function formatNameWithTransposition(instrumentOrPart) {
  return instrumentOrPart.transposition
    ? `${instrumentOrPart.name} in ${instrumentOrPart.transposition}`
    : instrumentOrPart.name;
}

export function formatPosition(milliseconds) {
  const totalSeconds = Math.floor(milliseconds / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const remainingMilliseconds = milliseconds % 1000;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(remainingMilliseconds).padStart(3, "0")}`;
}
