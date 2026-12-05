// Pakete
import { sha256 } from "./vendor/sha256.min.js";

// Eigene Dateien
import {
  checkCountInTempo,
  checkFirstRehearsalMarkAtStart,
  compareVariants,
  createVariantRules,
  findDuplicateRehearsalMarkIndexes,
  formatMinutes,
} from "./content_rules.js";

export const contentCheckNames = [ // Prüfnamen in der Reihenfolge der Anzeige
  "ambiguous_type_instrument",
  "duplicate_letter",
  "unknown_type_instrument",
  "visibility_differs_from_type",
  "playback_without_letters",
  "first_letter_not_at_start",
  "count_in_tempo_mismatch",
  "letters_differ_between_variants",
  "letter_time_differs_between_variants",
  "part_without_viewers",
];

// Auswertung

export function evaluateContent(snapshot, now = new Date()) {
  const nowMilliseconds = now instanceof Date ? now.getTime() : Number(now);
  const instruments = (snapshot.instruments ?? []).map(normalizeEntry);
  const context = {
    variantRules: createVariantRules(instruments),
    instrumentLabels: new Map(instruments.map((instrument) => [instrument.id, formatNameWithTransposition(instrument)])),
  };
  const findings = [];
  const sheetMusicUsageByPartId = new Map();
  for (const song of snapshot.songs ?? []) {
    const releasedState = buildSongState(song, selectReleasedRows);
    for (const sheetMusic of releasedState.sheetMusic) {
      const sheetMusicUsage = sheetMusicUsageByPartId.get(sheetMusic.part_id) ?? { sheetMusicCount: 0, songIds: new Set() };
      sheetMusicUsage.sheetMusicCount += 1;
      sheetMusicUsage.songIds.add(song.id);
      sheetMusicUsageByPartId.set(sheetMusic.part_id, sheetMusicUsage);
    }
    if (song.release_at != null && Date.parse(song.release_at) > nowMilliseconds) {
      const pendingState = { kind: "waiting", release_at: song.release_at };
      for (const finding of indexFindingsByKey(collectSongFindings(song, releasedState, context)).values()) {
        findings.push({ ...finding, state: pendingState });
      }
      continue;
    }
    const visibleFindingsByKey = indexFindingsByKey(collectSongFindings(song, buildSongState(song, selectVisibleRows), context));
    const pendingReleaseDates = [...(song.count_ins ?? []), ...(song.playbacks ?? []), ...(song.sheet_music ?? [])]
      .filter(isPending)
      .map((row) => row.release_at)
      .sort((left, right) => Date.parse(left) - Date.parse(right));
    if (pendingReleaseDates.length === 0) {
      for (const finding of visibleFindingsByKey.values()) findings.push({ ...finding, state: null });
      continue;
    }
    const releaseAt = pendingReleaseDates[0];
    const releasedFindingsByKey = indexFindingsByKey(collectSongFindings(song, releasedState, context));
    for (const [key, finding] of visibleFindingsByKey) {
      const findingState = releasedFindingsByKey.has(key)
        ? { kind: "visible", release_at: null }
        : { kind: "fixed", release_at: releaseAt };
      findings.push({ ...finding, state: findingState });
    }
    for (const [key, finding] of releasedFindingsByKey) {
      if (!visibleFindingsByKey.has(key)) findings.push({ ...finding, state: { kind: "coming", release_at: releaseAt } });
    }
  }
  findings.push(...collectPartFindings(snapshot, sheetMusicUsageByPartId));
  const checkIndexByName = new Map(contentCheckNames.map((name, index) => [name, index]));
  return findings.sort(
    (left, right) =>
      checkIndexByName.get(left.check) - checkIndexByName.get(right.check) ||
      (left.song_name ?? "").localeCompare(right.song_name ?? "", "de") ||
      left.target.localeCompare(right.target, "de") ||
      left.detail.localeCompare(right.detail, "de"),
  );
}

// Namen

/** Bringt Name und Stimmung eines Instruments oder einer Stimme in die Unicode-Form NFC, fehlende Stimmung wird zu "" */
function normalizeEntry(entry) {
  return { ...entry, name: entry.name.normalize("NFC"), transposition: (entry.transposition ?? "").normalize("NFC") };
}

/** Gibt den Namen mit Stimmung zurück, z. B. „Trompete in B“, ohne Stimmung nur den Namen */
function formatNameWithTransposition(entry) {
  return entry.transposition ? `${entry.name} in ${entry.transposition}` : entry.name;
}

/** Bringt [text] in die Unicode-Form NFC, andere Werte als Strings bleiben unverändert */
function normalizeText(text) {
  return typeof text === "string" ? text.normalize("NFC") : text;
}

// Freigabestand

function buildSongState(song, selectRows) {
  return {
    countIns: selectRows(song.count_ins ?? []).map((countIn) => ({ ...countIn, name: normalizeText(countIn.name) })),
    playbacks: selectRows(song.playbacks ?? []).map((playback) => ({
      ...playback,
      type: normalizeText(playback.type),
      letters: (playback.letters ?? []).map((rehearsalMark) => ({ ...rehearsalMark, name: normalizeText(rehearsalMark.name) })),
    })),
    sheetMusic: selectRows(song.sheet_music ?? []),
  };
}

function selectReleasedRows(rows) {
  const visibleRows = selectVisibleRows(rows);
  const visibleIds = new Set(visibleRows.map((row) => row.id));
  const replacementsByReplacedId = new Map();
  const addedRows = [];
  for (const row of rows.filter(isPending)) {
    if (row.replaces_id != null && visibleIds.has(row.replaces_id)) replacementsByReplacedId.set(row.replaces_id, row);
    else addedRows.push(row);
  }
  return [
    ...visibleRows.map((row) => {
      const replacement = replacementsByReplacedId.get(row.id);
      return replacement ? { ...replacement, id: row.id, source_id: replacement.id } : row;
    }),
    ...addedRows,
  ];
}

/** Gibt die Zeilen ohne ausstehende Freigabe zurück, also den Stand, den die App gerade zeigt */
function selectVisibleRows(rows) {
  return rows.filter((row) => !isPending(row));
}

/** Prüft, ob [row] noch auf ihre Freigabe wartet (release_at gesetzt) */
function isPending(row) {
  return row.release_at != null;
}

// Songfunde

function collectSongFindings(song, songState, context) {
  const findings = [];
  const addFinding = (check, severity, rowId, target, detail) =>
    findings.push({
      kind: "content",
      check,
      severity,
      song_id: song.id,
      song_name: normalizeText(song.name),
      table_name: "playback",
      row_id: rowId,
      subject: `playback:${rowId}`,
      target,
      detail,
    });
  const formatInstrumentNames = (instrumentIds) =>
    instrumentIds.map((id) => context.instrumentLabels.get(id) ?? `Instrument ${id}`).join(", ");
  const describeVisibility = (playback) => {
    const instrumentNames = formatInstrumentNames(playback.instrument_ids ?? []);
    if (playback.instrument_mode === "only") return `nur für ${instrumentNames || "niemanden"}`;
    if (playback.instrument_mode === "except") return `für alle außer ${instrumentNames}`;
    return "für alle";
  };
  const countInNamesById = new Map();
  for (const countIn of songState.countIns) {
    countInNamesById.set(countIn.id, countIn.name);
    if (countIn.source_id != null) countInNamesById.set(countIn.source_id, countIn.name);
  }
  const allCountInNames = songState.countIns.map((countIn) => countIn.name);
  const sequences = [];
  for (const playback of songState.playbacks) {
    const target = `Playback „${playback.type}“`;
    const addPlaybackFinding = (check, severity, detail) => addFinding(check, severity, playback.id, target, detail);
    for (const finding of context.variantRules.checkVariantSegments(playback.type)) {
      addPlaybackFinding(finding.code, finding.severity, finding.replacement ? `${finding.text} → „${finding.replacement}“` : finding.text);
    }
    const unseenInstrumentIds = context.variantRules
      .findVariantInstrumentIds(playback.type)
      .filter((instrumentId) => !isVisibleToInstrument(playback, instrumentId));
    if (unseenInstrumentIds.length > 0) {
      addPlaybackFinding(
        "visibility_differs_from_type",
        "warning",
        `Im Zusatz genannt, sieht es nicht: ${formatInstrumentNames(unseenInstrumentIds)} (${describeVisibility(playback)})`,
      );
    }
    const rehearsalMarks = (playback.letters ?? []).map((rehearsalMark) => ({
      name: rehearsalMark.name,
      position_ms: rehearsalMark.position_ms,
      count_in: countInNamesById.get(rehearsalMark.count_in_id) ?? "",
    }));
    if (rehearsalMarks.length === 0) {
      addPlaybackFinding("playback_without_letters", "warning", "Keine Buchstaben");
      continue;
    }
    for (const index of findDuplicateRehearsalMarkIndexes(rehearsalMarks)) {
      addPlaybackFinding(
        "duplicate_letter",
        "error",
        `„${rehearsalMarks[index].name}“ doppelt bei ${formatMinutes(rehearsalMarks[index].position_ms)}`,
      );
    }
    const firstRehearsalMarkFinding = checkFirstRehearsalMarkAtStart(rehearsalMarks);
    if (firstRehearsalMarkFinding) addPlaybackFinding("first_letter_not_at_start", "warning", firstRehearsalMarkFinding.text);
    for (const finding of checkCountInTempo(playback.type, rehearsalMarks, allCountInNames)) {
      addPlaybackFinding("count_in_tempo_mismatch", "warning", finding.text);
    }
    sequences.push({ variant: playback.type, group: context.variantRules.findVariantGroup(playback.type), playback, rehearsalMarks });
  }
  for (const finding of compareVariants(sequences)) {
    addFinding(finding.code, "warning", finding.sequence.playback.id, `Playback „${finding.sequence.variant}“`, finding.text);
  }
  return findings;
}

function isVisibleToInstrument(playback, instrumentId) {
  const isListed = (playback.instrument_ids ?? []).includes(instrumentId);
  if (playback.instrument_mode === "only") return isListed;
  if (playback.instrument_mode === "except") return !isListed;
  return true;
}

// Stimmenfunde

function collectPartFindings(snapshot, sheetMusicUsageByPartId) {
  const viewedPartIds = new Set((snapshot.instrument_parts ?? []).map((instrumentPart) => instrumentPart.part_id));
  const findings = [];
  for (const part of (snapshot.parts ?? []).map(normalizeEntry)) {
    const sheetMusicUsage = sheetMusicUsageByPartId.get(part.id);
    if (!sheetMusicUsage || viewedPartIds.has(part.id)) continue;
    const partLabel = formatNameWithTransposition(part);
    const sheetMusicCount = sheetMusicUsage.sheetMusicCount;
    const songCount = sheetMusicUsage.songIds.size;
    findings.push({
      kind: "content",
      check: "part_without_viewers",
      severity: "warning",
      song_id: null,
      song_name: null,
      table_name: "part",
      row_id: part.id,
      subject: `part:${part.id}`,
      target: `Stimme „${partLabel}“`,
      detail: `„${partLabel}“`,
      usage: `${sheetMusicCount} ${sheetMusicCount === 1 ? "Notenblatt" : "Notenblätter"} in ${songCount} ${songCount === 1 ? "Song" : "Songs"}`,
    });
  }
  return [...indexFindingsByKey(findings).values()].map((finding) => ({ ...finding, state: null }));
}

// Schlüssel

function indexFindingsByKey(findings) {
  const findingsByKey = new Map();
  for (const finding of findings) {
    const key = computeFindingKey(finding);
    if (!findingsByKey.has(key)) findingsByKey.set(key, { ...finding, key });
  }
  return findingsByKey;
}

/** Berechnet den Schlüssel eines Funds als SHA-256 über kind, check, subject und detail; target und usage gehen nicht ein */
export function computeFindingKey(finding) {
  return sha256(JSON.stringify([finding.kind, finding.check, finding.subject, finding.detail]));
}
