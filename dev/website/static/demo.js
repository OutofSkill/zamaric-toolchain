// Beispieldaten für ?demo in der URL: keine Anfrage verlässt den Browser.
// buildDemoResponse(path, fetchOptions) bekommt dieselben fetchOptions wie fetch (method groß,
// body als JSON-String) und liefert die Daten, die die API liefern würde.
// Board-Änderungen leben nur im Speicher dieses Tabs. Die Übersicht setzt sich
// aus den Antworten der einzelnen Bereiche zusammen.

const minute = 60 * 1000; // Eine Minute in Millisekunden
const hour = 60 * minute; // Eine Stunde in Millisekunden
const day = 24 * hour; // Ein Tag in Millisekunden
const loadTime = Date.now(); // Ladezeitpunkt des Moduls, Bezug aller Beispielzeiten
const songNames = ["Alba", "Tequila", "Sonnenaufgang", "Marsch der Freunde", "Bolero Brass", "Abendrot", "Polka Nr. 3"]; // Songnamen für Speicher und Benachrichtigungen
let nextBoardId = 100; // Nächste freie ID für Spalten und Karten
const board = { // Board im Speicher dieses Tabs
  columns: [
    {
      id: 1,
      title: "Player",
      cards: [
        { id: 11, title: "Sprung zum Buchstaben ohne Pause", body: "Beim Wechsel des Buchstabens kurz pausieren **bleibt**, aber der Slider soll nicht zurückspringen.", color: "yellow", updated_at: formatIso(loadTime - 2 * hour) },
        { id: 12, title: "Tempo-Regler", body: "- 50 % bis 120 %\n- in 5er-Schritten\n- Einzähler mit anpassen", color: "default", updated_at: formatIso(loadTime - 3 * day) },
        { id: 13, title: "", body: "Lautstärke-Listener auf iOS nochmal prüfen, siehe `_startPlayer()`.", color: "red", updated_at: formatIso(loadTime - 9 * day) },
      ],
    },
    {
      id: 2,
      title: "Noten-Screen",
      cards: [
        { id: 21, title: "Vorladen nach Instrument", body: "Noten der gewählten Stimme schon beim Öffnen der Bibliothek in den Zwischenspeicher legen.", color: "blue", updated_at: formatIso(loadTime - 26 * hour) },
        { id: 22, title: "Querformat", body: "Banner verdeckt oben 16 px. Ist das okay?", color: "default", updated_at: formatIso(loadTime - 5 * day) },
      ],
    },
    {
      id: 3,
      title: "Backend",
      cards: [
        { id: 31, title: "Andere Benachrichtigung statt ntfy", body: "Ideen sammeln. [ntfy-Doku](https://docs.ntfy.sh/)", color: "purple", updated_at: formatIso(loadTime - 7 * day) },
        { id: 32, title: "Instrumentenliste aufräumen", body: "Doppelte Einträge mit unterschiedlicher Stimmung zusammenführen.", color: "green", updated_at: formatIso(loadTime - 12 * day) },
      ],
    },
    { id: 4, title: "Design", cards: [{ id: 41, title: "Kontrast der Typ-Chips", body: "Mindestens 4,5 : 1 im Dunkelmodus.", color: "orange", updated_at: formatIso(loadTime - 15 * day) }] },
    { id: 5, title: "Entscheidungen", cards: [] },
  ],
};
const cardColors = ["default", "red", "orange", "yellow", "green", "blue", "purple"]; // Erlaubte Kartenfarben
const commitSubjectsAndBodies = [ // Betreff und Text der Beispiel-Commits
  ["feat: basic sheet_music caching sheets that have already been opened", "Noten werden nach dem ersten Öffnen im Zwischenspeicher abgelegt, LRU bis 50 MB."],
  ["docs: updated README", ""],
  ["feat: connection banner to indicate when device is offline or has a slow connection", ""],
  ["feat: changed player loading", "Metadaten sofort aus der lokalen DB, Eingaben während des Ladens werden gemerkt."],
  ["fix: sheet music download waited on itself", "whenComplete mit Pfeil gab die eigene Future zurück."],
  ["feat(player): count-in cache for the current song", ""],
  ["refactor: standardized log format", "logfmt mit Konsolen-Layout, LogTiming für alles Messbare."],
  ["fix: letter jump inside clipped count-in source", ""],
  ["feat(library): segment Noten + Playback in pill switcher", ""],
  ["chore: removed skeletonizer", ""],
  ["test: player controller pending inputs", ""],
  ["fix(upload): reject manifest with duplicate letters", ""],
  ["feat(upload): update existing songs", ""],
  ["perf: batch signed audio urls", ""],
  ["style: dart format", ""],
  ["ci: run flutter test in analyze workflow", ""],
  ["feat: notes drawing with apple pencil", ""],
  ["fix: rotation delayed swap on iPad", ""],
  ["Merge branch 'main' of github.com:OutofSkill/zamaric", ""],
  ["build: android gradle 9.3.1", ""],
];
const commits = (() => { // 184 Beispiel-Commits, neuester zuerst
  const generateRandomNumber = createRandomGenerator(7);
  const generatedCommits = [];
  let commitTime = loadTime - 40 * minute;
  for (let index = 0; index < 184; index += 1) {
    const [subject, body] = index < commitSubjectsAndBodies.length ? commitSubjectsAndBodies[index] : commitSubjectsAndBodies[Math.floor(generateRandomNumber() * commitSubjectsAndBodies.length)];
    const commitHash = createHexString(generateRandomNumber, 40);
    const changedFileCount = 1 + Math.floor(generateRandomNumber() * 9);
    generatedCommits.push({
      hash: commitHash,
      short: commitHash.slice(0, 7),
      author: generateRandomNumber() < 0.93 ? "Phil Pereira Schultz" : "Claude",
      date: formatIso(commitTime),
      subject,
      body,
      files: changedFileCount,
      insertions: Math.floor(generateRandomNumber() * 40 * changedFileCount),
      deletions: Math.floor(generateRandomNumber() * 22 * changedFileCount),
    });
    commitTime -= (generateRandomNumber() < 0.25 ? 3 + generateRandomNumber() * 4 : 0.2 + generateRandomNumber() * 1.6) * day * (generateRandomNumber() < 0.1 ? 3 : 1) * 0.55;
  }
  return generatedCommits;
})();
const readmeMarkdown = // Beispiel-README des App-Repos
`# Zamaric

Musikapp für Bläserensembles: Noten (PDF) und Playbacks (MP3) mit Buchstaben-Navigation und Einzählern.

## Inhalt

1. [TODO](#todo)
2. [App](#app)
3. [Supabase](#supabase)

## TODO

- [ ] Noten nach Instrument vorladen
- [x] Zwischenspeicher für Noten
- [ ] „Log teilen“-Knopf

## App

Starten mit \`tool/run_logged.sh\`, die Ausgabe landet in \`logs/\`.

| Bereich | Datei |
|---|---|
| Player | \`lib/controller/player_controller.dart\` |
| Noten | \`lib/controller/sheet_music_controller.dart\` |

\`\`\`sh
flutter analyze
\`\`\`

## Supabase

> Projekt in Frankfurt. Migrationen liegen im Repo \`zamaric-database\`, Schalter in [lib/config](lib/config).

Mehr unter [supabase.com](https://supabase.com/docs).
`;
const unusedFiles = [ // Unbenutzte Dateien in den Buckets bis zur Bereinigung
  { bucket: "audio", name: "0f3c2b9e-1d7a-4c55-8e2f-6a1b9d0c4e77.mp3" },
  { bucket: "audio", name: "7a6e1c02-93b4-4f0e-a8d1-2c5b7e9f1a33.mp3" },
  { bucket: "sheet_music", name: "c41d8e5f-2a7b-4e19-b6c3-9d0e1f2a3b44.pdf" },
];
const hiddenFindings = new Map(); // Ausgeblendete Funde nach Schlüssel
const fileCheckNames = ["sha256_mismatch", "mp3_invalid", "mp3_variable_bitrate", "pdf_invalid"]; // Erlaubte Dateiprüfungen
const fileCheckFindings = { // Beispielfunde je Dateiprüfung
  sha256_mismatch: [
    { check_name: "sha256_mismatch", severity: "error", table_name: "playback", row_id: 412, song_id: 31, song_name: "Abendrot", song_release_at: null, release_at: null, bucket: "audio", path: "5b1c0e2a-8f8e-4d1f-9b2e-0c6a7d3e1f90.mp3", detail: "R2 9f2c41d0a7b3, DB 1e8a0c55f210" },
  ],
  mp3_invalid: [
    { check_name: "mp3_invalid", severity: "warning", table_name: "count_in", row_id: 120, song_id: 12, song_name: "Tequila", song_release_at: null, release_at: null, bucket: "audio", path: "a3f1c2d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d.mp3", detail: "gemessen 2140 ms, DB 2210 ms" },
    { check_name: "mp3_invalid", severity: "error", table_name: "playback", row_id: 125, song_id: 12, song_name: "Tequila", song_release_at: null, release_at: formatIso(loadTime + 26 * hour), bucket: "audio", path: "c7d8e9f0-1a2b-4c3d-9e4f-5a6b7c8d9e0f.mp3", detail: "MP3 nicht lesbar: can't sync to MPEG frame" },
  ],
  mp3_variable_bitrate: [
    { check_name: "mp3_variable_bitrate", severity: "warning", table_name: "playback", row_id: 126, song_id: 12, song_name: "Tequila", song_release_at: null, release_at: null, bucket: "audio", path: "d4e5f6a7-b8c9-4d0e-8f1a-2b3c4d5e6f70.mp3", detail: "VBR, Ø 263 kbit/s, 96–320 kbit/s" },
  ],
  pdf_invalid: [
    { check_name: "pdf_invalid", severity: "error", table_name: "sheet_music", row_id: 880, song_id: 44, song_name: "Sonnenaufgang", song_release_at: formatIso(loadTime + 5 * hour), release_at: null, bucket: "sheet_music", path: "e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b.pdf", detail: "endet nicht mit %%EOF" },
  ],
};
const fileCheckTotals = { sha256_mismatch: 2030, mp3_invalid: 412, mp3_variable_bitrate: 412, pdf_invalid: 1630 }; // Dateizahl je Dateiprüfung
const fileCheckJob = { // Zustand des Dateiprüfungs-Laufs mit letzten Ergebnissen
  running: false,
  checks: ["pdf_invalid"],
  total: 30,
  done: 12,
  failed: 5,
  finished_at: formatIso(loadTime - 3 * hour),
  aborted: "storage_failed",
  last_run_results: {
    pdf_invalid: createFileCheckResult("pdf_invalid", formatIso(loadTime - 3 * hour), {
      complete: false,
      aborted: "storage_failed",
      total: 1630,
      checked: 7,
      failed: 5,
      missing: 1,
      findings: [],
    }),
  },
  results: {
    sha256_mismatch: createFileCheckResult("sha256_mismatch", formatIso(loadTime - 2 * day)),
    mp3_invalid: createFileCheckResult("mp3_invalid", formatIso(loadTime - 2 * day)),
    mp3_variable_bitrate: createFileCheckResult("mp3_variable_bitrate", formatIso(loadTime - 2 * day)),
    pdf_invalid: createFileCheckResult("pdf_invalid", formatIso(loadTime - 9 * day)),
  },
};
const sha256Backfill = { running: false, total: 0, done: 0, failed: 0 }; // Fortschritt des Prüfsummen-Nachtrags
const mp3Conversion = { running: false, total: 0, done: 0, converted: 0, skipped: 0, failed: 0, finished_at: null, aborted: null, failures: [] }; // Fortschritt der MP3-Umwandlung
const mp3ConversionFailures = [ // Beispieldateien, die VBR bleiben
  { table_name: "playback", row_id: 233, song_name: "Bolero Brass", reason: "gapless_unsupported" },
  { table_name: "count_in", row_id: 41, song_name: "Polka Nr. 3", reason: "sample_rate_unsupported" },
];
const keptOriginals = { count: 0, bytes: 0, deletable_from: null }; // Aufbewahrte Originale nach der MP3-Umwandlung

// Gemeinsam

function createRandomGenerator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let scrambled = state;
    scrambled = Math.imul(scrambled ^ (scrambled >>> 15), scrambled | 1);
    scrambled ^= scrambled + Math.imul(scrambled ^ (scrambled >>> 7), scrambled | 61);
    return ((scrambled ^ (scrambled >>> 14)) >>> 0) / 4294967296;
  };
}

function createHexString(generateRandomNumber, length) {
  let hexText = "";
  while (hexText.length < length) hexText += Math.floor(generateRandomNumber() * 16).toString(16);
  return hexText;
}

/** Formatiert einen Zeitpunkt in Millisekunden als ISO-8601-Text */
function formatIso(time) {
  return new Date(time).toISOString();
}

function createDemoError(code, status) {
  const error = new Error(code);
  error.code = code;
  error.status = status;
  return error;
}

/** Gibt eine tiefe Kopie zurück, damit Aufrufer den Demo-Zustand nicht verändern */
function clone(value) {
  return structuredClone(value);
}

// Einstieg

export async function buildDemoResponse(path, fetchOptions = {}) {
  await simulateLatency();
  const url = new URL(path, "http://demo.invalid");
  const method = (fetchOptions.method ?? "GET").toUpperCase();
  let requestBody = {};
  if (typeof fetchOptions.body === "string" && fetchOptions.body) {
    try {
      requestBody = JSON.parse(fetchOptions.body);
    } catch {
      throw createDemoError("invalid_request", 422);
    }
  } else if (fetchOptions.body && typeof fetchOptions.body === "object") {
    requestBody = fetchOptions.body;
  }
  const pathSegments = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const route = `${method} /${pathSegments.join("/")}`;

  if (pathSegments[0] === "board") return answerBoardRequest(method, pathSegments.slice(1), requestBody);
  if (pathSegments[0] === "hidden-findings") return answerHiddenFindingsRequest(method, pathSegments.slice(1), requestBody);

  switch (route) {
    case "POST /login":
    case "POST /logout":
    case "GET /session":
      return null;
    case "GET /git/commits": {
      const skip = Math.max(0, Number(url.searchParams.get("skip") ?? 0) || 0);
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50) || 50));
      return { head: commits[0].hash, fetched_at: formatIso(loadTime - 3 * minute), total: commits.length, commits: clone(commits.slice(skip, skip + limit)) };
    }
    case "GET /git/stats":
      return buildGitStatsResponse();
    case "GET /readme":
      return { head: commits[0].hash, markdown: readmeMarkdown };
    case "GET /ci":
      return buildCiResponse();
    case "GET /integrity":
      return buildIntegrityResponse();
    case "GET /files":
      return buildFilesResponse();
    case "POST /files/cleanup": {
      const removedCount = unusedFiles.length;
      unusedFiles.splice(0);
      return { removed: removedCount };
    }
    case "GET /content":
      return buildContentResponse();
    case "GET /file-checks":
    case "POST /file-checks":
      return answerFileChecksRequest(method, requestBody);
    case "GET /checksums":
      advanceSha256Backfill();
      return { ...sha256Backfill };
    case "POST /checksums":
      if (!sha256Backfill.running) Object.assign(sha256Backfill, { running: true, total: 24, done: 0, failed: 0 });
      return { ...sha256Backfill };
    case "GET /mp3-conversion":
      advanceMp3Conversion();
      return clone(mp3Conversion);
    case "POST /mp3-conversion":
      if (!mp3Conversion.running) {
        Object.assign(mp3Conversion, { running: true, total: 30, done: 0, converted: 0, skipped: 0, failed: 0, finished_at: null, aborted: null, failures: [] });
      }
      return clone(mp3Conversion);
    case "GET /mp3-conversion/originals":
      return { ...keptOriginals };
    case "POST /mp3-conversion/revert":
      return revertMp3Conversion();
    case "GET /storage":
      return buildStorageResponse();
    case "GET /releases":
      return buildReleasesResponse();
    case "GET /cron":
      return buildCronResponse();
    case "GET /notifications":
      return buildNotificationsResponse();
    case "GET /latency":
      return buildLatencyResponse();
    case "GET /overview":
      return buildOverviewResponse();
    default:
      throw createDemoError("not_found", 404);
  }
}

/** Wartet 120 bis 380 ms, damit die Antwort wie eine echte Anfrage wirkt */
function simulateLatency() {
  return new Promise((resolve) => setTimeout(resolve, 120 + Math.random() * 260));
}

// Board

function answerBoardRequest(method, pathSegments, requestBody) {
  if (pathSegments.length === 0 && method === "GET") return clone(board);
  if (pathSegments[0] === "columns") {
    if (pathSegments.length === 1 && method === "POST") {
      const newColumn = { id: nextBoardId++, title: checkText(requestBody.title, 1, 200).trim() || "Spalte", cards: [] };
      board.columns.push(newColumn);
      return clone(newColumn);
    }
    const column = findColumn(Number(pathSegments[1]));
    if (pathSegments.length === 2 && method === "PATCH") {
      column.title = checkText(requestBody.title, 1, 200);
      return { id: column.id, title: column.title };
    }
    if (pathSegments.length === 2 && method === "DELETE") {
      board.columns.splice(board.columns.indexOf(column), 1);
      return null;
    }
    if (pathSegments[2] === "move" && method === "POST") {
      const targetIndex = Math.min(checkIndex(requestBody.index), board.columns.length - 1);
      board.columns.splice(board.columns.indexOf(column), 1);
      board.columns.splice(targetIndex, 0, column);
      return null;
    }
  }
  if (pathSegments[0] === "cards") {
    if (pathSegments.length === 1 && method === "POST") {
      const targetColumn = findColumn(Number(requestBody.column_id));
      const newCard = {
        id: nextBoardId++,
        title: checkText(requestBody.title ?? "", 0, 200),
        body: checkText(requestBody.body ?? "", 0, 20000),
        color: checkColor(requestBody.color ?? "default"),
        updated_at: formatIso(Date.now()),
      };
      targetColumn.cards.push(newCard);
      return clone(newCard);
    }
    const cardLocation = findCard(Number(pathSegments[1]));
    if (pathSegments.length === 2 && method === "PATCH") {
      cardLocation.card.title = checkText(requestBody.title ?? cardLocation.card.title, 0, 200);
      cardLocation.card.body = checkText(requestBody.body ?? cardLocation.card.body, 0, 20000);
      cardLocation.card.color = checkColor(requestBody.color ?? cardLocation.card.color);
      cardLocation.card.updated_at = formatIso(Date.now());
      return clone(cardLocation.card);
    }
    if (pathSegments.length === 2 && method === "DELETE") {
      cardLocation.column.cards.splice(cardLocation.index, 1);
      return null;
    }
    if (pathSegments[2] === "move" && method === "POST") {
      const targetColumn = findColumn(Number(requestBody.column_id));
      cardLocation.column.cards.splice(cardLocation.index, 1);
      targetColumn.cards.splice(Math.min(checkIndex(requestBody.index), targetColumn.cards.length), 0, cardLocation.card);
      return null;
    }
  }
  throw createDemoError(method === "GET" ? "not_found" : "method_not_allowed", method === "GET" ? 404 : 405);
}

function findColumn(columnId) {
  const column = board.columns.find((candidate) => candidate.id === columnId);
  if (!column) throw createDemoError("not_found", 404);
  return column;
}

function findCard(cardId) {
  for (const column of board.columns) {
    const index = column.cards.findIndex((card) => card.id === cardId);
    if (index >= 0) return { column, index, card: column.cards[index] };
  }
  throw createDemoError("not_found", 404);
}

/** Gibt [text] zurück oder wirft invalid_request, wenn es kein String mit [minimumLength] bis [maximumLength] Zeichen ist */
function checkText(text, minimumLength, maximumLength) {
  if (typeof text !== "string" || text.length < minimumLength || text.length > maximumLength) throw createDemoError("invalid_request", 422);
  return text;
}

/** Gibt [color] zurück oder wirft invalid_request, wenn es keine erlaubte Kartenfarbe ist */
function checkColor(color) {
  if (!cardColors.includes(color)) throw createDemoError("invalid_request", 422);
  return color;
}

/** Gibt [index] zurück oder wirft invalid_request, wenn er keine ganze Zahl ab 0 ist */
function checkIndex(index) {
  if (!Number.isInteger(index) || index < 0) throw createDemoError("invalid_request", 422);
  return index;
}

// Repo

function buildGitStatsResponse() {
  const weeks = [];
  const currentWeekStart = computeWeekStart(loadTime);
  for (let index = 51; index >= 0; index -= 1) {
    const weekStartDate = new Date(currentWeekStart);
    weekStartDate.setDate(weekStartDate.getDate() - index * 7);
    weeks.push({ week_start: formatIso(weekStartDate.getTime()), commits: 0 });
  }
  const commitCountsByType = new Map();
  for (const commit of commits) {
    const matchingWeek = weeks.find((candidateWeek) => {
      const candidateWeekStart = new Date(candidateWeek.week_start).getTime();
      const commitTime = new Date(commit.date).getTime();
      return commitTime >= candidateWeekStart && commitTime < candidateWeekStart + 7 * day;
    });
    if (matchingWeek) matchingWeek.commits += 1;
    const typeMatch = /^(\w+)(?:\([^)]*\))?!?:/.exec(commit.subject);
    const commitType = typeMatch ? typeMatch[1] : "other";
    commitCountsByType.set(commitType, (commitCountsByType.get(commitType) ?? 0) + 1);
  }
  return {
    head: commits[0].hash,
    total_commits: commits.length,
    first_commit_at: commits.at(-1).date,
    last_commit_at: commits[0].date,
    authors: [
      { name: "Phil Pereira Schultz", commits: commits.filter((commit) => commit.author === "Phil Pereira Schultz").length },
      { name: "Claude", commits: commits.filter((commit) => commit.author === "Claude").length },
    ],
    weeks,
    types: [...commitCountsByType].map(([commitType, commitCount]) => ({ type: commitType, commits: commitCount })),
    languages: [
      { language: "Dart", files: 96, lines: 41820 },
      { language: "JavaScript", files: 9, lines: 7480 },
      { language: "Python", files: 22, lines: 5210 },
      { language: "CSS", files: 3, lines: 3950 },
      { language: "SQL", files: 16, lines: 2870 },
      { language: "Markdown", files: 6, lines: 2410 },
      { language: "Swift", files: 7, lines: 1260 },
      { language: "Kotlin", files: 5, lines: 840 },
      { language: "Konfiguration", files: 31, lines: 1180 },
      { language: "Bilder", files: 42, lines: 0 },
      { language: "Schriften", files: 2, lines: 0 },
      { language: "Andere", files: 11, lines: 310 },
    ],
    hot_files: [
      { path: "lib/controller/player_controller.dart", changes: 38 },
      { path: "README.md", changes: 31 },
      { path: "lib/screens/player_expanded.dart", changes: 17 },
      { path: "lib/screens/library_screen.dart", changes: 15 },
      { path: "lib/controller/sheet_music_controller.dart", changes: 12 },
      { path: "lib/services/sync_service.dart", changes: 9 },
      { path: "lib/utils/logger.dart", changes: 8 },
      { path: "lib/screens/alphabet_scrubber.dart", changes: 7 },
      { path: "lib/services/database_service.dart", changes: 6 },
      { path: "pubspec.yaml", changes: 5 },
    ],
  };
}

function computeWeekStart(time) {
  const mondayDate = new Date(time);
  mondayDate.setHours(0, 0, 0, 0);
  mondayDate.setDate(mondayDate.getDate() - ((mondayDate.getDay() + 6) % 7));
  return mondayDate.getTime();
}

function buildCiResponse() {
  const generateRandomNumber = createRandomGenerator(11);
  const runTitles = commits.slice(0, 8).map((commit) => commit.subject);
  const runs = runTitles.map((runTitle, index) => {
    const startTime = loadTime - (index * 7 + 1) * hour - generateRandomNumber() * hour;
    const isFailed = index === 2;
    return {
      id: 9100 - index,
      status: "completed",
      conclusion: isFailed ? "failure" : index === 5 ? "cancelled" : "success",
      branch: "main",
      commit: commits[index].hash,
      title: runTitle,
      event: "push",
      started_at: formatIso(startTime),
      updated_at: formatIso(startTime + (2 + generateRandomNumber() * 3) * minute),
      url: `https://github.com/OutofSkill/zamaric/actions/runs/${9100 - index}`,
    };
  });
  const stepNames = ["Set up job", "Run actions/checkout@v5", "Run subosito/flutter-action@v2", "Run flutter pub get", "Run dart format --output=none --set-exit-if-changed lib test", "Run flutter analyze", "Run flutter test", "Complete job"];
  return {
    configured: true,
    runs,
    latest_jobs: [{ name: "analyze", status: "completed", conclusion: "success", steps: stepNames.map((stepName) => ({ name: stepName, status: "completed", conclusion: "success" })) }],
  };
}

// Integrität

function buildIntegrityResponse() {
  return {
    checked_at: formatIso(Date.now()),
    findings: [
      { check_name: "file_missing", severity: "error", table_name: "playback", row_id: 412, song_id: 31, song_name: "Abendrot", detail: "audio/5b1c0e2a-8f8e-4d1f-9b2e-0c6a7d3e1f90.mp3" },
      { check_name: "letter_out_of_range", severity: "error", table_name: "letter", row_id: 3318, song_id: 12, song_name: "Tequila", detail: "Buchstabe F bei 3:41,200, Playback endet bei 3:38,000" },
      { check_name: "missing_sha256", severity: "warning", table_name: "sheet_music", row_id: 801, song_id: 4, song_name: "Alba", detail: "Trompete 1 in B, Normal" },
      { check_name: "missing_sha256", severity: "warning", table_name: "sheet_music", row_id: 802, song_id: 4, song_name: "Alba", detail: "Trompete 2 in B, Normal" },
      { check_name: "missing_sha256", severity: "warning", table_name: "count_in", row_id: 77, song_id: 4, song_name: "Alba", detail: "Einzähler C" },
      { check_name: "count_in_unused", severity: "warning", table_name: "count_in", row_id: 91, song_id: 18, song_name: "Bolero Brass", detail: "Einzähler H" },
      { check_name: "display_without_effect", severity: "warning", table_name: "playback", row_id: 27, song_id: 27, song_name: "Polka Nr. 3", detail: "Playback Normal" },
      { check_name: "category_empty", severity: "warning", table_name: "category", row_id: 6, song_id: null, song_name: null, detail: "Weihnachten" },
      { check_name: "whitespace_in_name", severity: "warning", table_name: "playback", row_id: 58, song_id: 12, song_name: "Tequila", detail: "Playback „ohne  Drums“" },
    ],
  };
}

// Dateien

function buildFilesResponse() {
  return {
    unused: clone(unusedFiles),
    missing: [{ table_name: "playback", row_id: 412, song_id: 31, song_name: "Abendrot", bucket: "audio", path: "5b1c0e2a-8f8e-4d1f-9b2e-0c6a7d3e1f90.mp3" }],
  };
}

// Inhalt

function buildContentResponse() {
  const pendingReleaseAt = formatIso(loadTime + 26 * hour);
  return {
    generated_at: formatIso(Date.now()),
    categories: [
      { id: 1, name: "Konzert", position: 0 },
      { id: 2, name: "Party", position: 1 },
    ],
    levels: [
      { id: 1, name: "Normal" },
      { id: 2, name: "Leicht" },
    ],
    instruments: [
      { id: 1, name: "Trompete", transposition: "B" },
      { id: 2, name: "Posaune", transposition: "C" },
      { id: 3, name: "Tuba", transposition: "C" },
      { id: 4, name: "DrumSet", transposition: "" },
      { id: 5, name: "Altsaxophon", transposition: "Es" },
      { id: 6, name: "Tenorsaxophon", transposition: "B" },
    ],
    parts: [
      { id: 10, name: "Trompete", transposition: "B" },
      { id: 11, name: "Posaune", transposition: "C" },
      { id: 12, name: "Tuba", transposition: "C" },
      { id: 30, name: "Akkordblatt", transposition: "C" },
    ],
    instrument_parts: [
      { part_id: 10, instrument_id: 1 },
      { part_id: 11, instrument_id: 2 },
      { part_id: 12, instrument_id: 3 },
    ],
    songs: [
      {
        id: 4,
        name: "Alba",
        category_id: 1,
        release_at: null,
        count_ins: [createDemoCountIn(40, "4-4"), createDemoCountIn(41, "4-4 langsamer")],
        playbacks: [
          createDemoPlayback(401, "Normal", [createDemoRehearsalMark("A", 0, 40), createDemoRehearsalMark("B", 12.5, 40), createDemoRehearsalMark("C", 31, 40), createDemoRehearsalMark("D", 52, 40)]),
          createDemoPlayback(402, "ohne Drums", [createDemoRehearsalMark("A", 0, 40), createDemoRehearsalMark("C", 31, 40), createDemoRehearsalMark("D", 52, 40)], {
            instrument_mode: "only",
            instrument_ids: [4],
          }),
          createDemoPlayback(403, "Saxophon - langsamer", [createDemoRehearsalMark("A", 0, 40), createDemoRehearsalMark("B", 15, 41)]),
        ],
        sheet_music: [createDemoSheetMusic(801, 10), createDemoSheetMusic(802, 12), createDemoSheetMusic(803, 30)],
      },
      {
        id: 12,
        name: "Tequila",
        category_id: 2,
        release_at: null,
        count_ins: [createDemoCountIn(120, "3-4")],
        playbacks: [
          createDemoPlayback(121, "Normal", [createDemoRehearsalMark("A", 0, 120), createDemoRehearsalMark("B", 10, 120), createDemoRehearsalMark("A", 20, 120)]),
          createDemoPlayback(125, "Normal", [createDemoRehearsalMark("A", 2, 120), createDemoRehearsalMark("B", 10, 120), createDemoRehearsalMark("C", 20, 120)], {
            release_at: pendingReleaseAt,
            replaces_id: 121,
          }),
          createDemoPlayback(122, "Trompete", [createDemoRehearsalMark("A", 0, 120), createDemoRehearsalMark("B", 10, 120)], { instrument_mode: "only", instrument_ids: [2] }),
        ],
        sheet_music: [createDemoSheetMusic(811, 10), createDemoSheetMusic(812, 30), createDemoSheetMusic(813, 30, { level_id: 2 })],
      },
      {
        id: 44,
        name: "Sonnenaufgang",
        category_id: 1,
        release_at: formatIso(loadTime + 5 * hour),
        count_ins: [createDemoCountIn(440, "4-4")],
        playbacks: [
          createDemoPlayback(440, "Normal", []),
          createDemoPlayback(441, "Trompte", [createDemoRehearsalMark("A", 0, 440), createDemoRehearsalMark("B", 8, 440)], { instrument_mode: "only", instrument_ids: [1] }),
        ],
        sheet_music: [createDemoSheetMusic(880, 11)],
      },
    ],
  };
}

/** Erstellt eine Einzähler-Zeile von 2,1 s, [overrides] ersetzt einzelne Felder */
function createDemoCountIn(id, name, overrides = {}) {
  return { id, name, duration_ms: 2100, release_at: null, replaces_id: null, ...overrides };
}

/** Erstellt eine Playback-Zeile mit Variante und Buchstaben, [overrides] ersetzt einzelne Felder */
function createDemoPlayback(id, variant, rehearsalMarks, overrides = {}) {
  return { id, type: variant, duration_ms: 214000, instrument_mode: "all", instrument_ids: [], release_at: null, replaces_id: null, letters: rehearsalMarks, ...overrides };
}

/** Erstellt einen Buchstaben bei [seconds] Sekunden mit dem Einzähler [countInId] */
function createDemoRehearsalMark(name, seconds, countInId) {
  return { name, position_ms: Math.round(seconds * 1000), count_in_id: countInId };
}

/** Erstellt eine Noten-Zeile für die Stimme [partId] in Level 1, [overrides] ersetzt einzelne Felder */
function createDemoSheetMusic(id, partId, overrides = {}) {
  return { id, part_id: partId, level_id: 1, release_at: null, replaces_id: null, ...overrides };
}

// Ausgeblendete Funde

function answerHiddenFindingsRequest(method, pathSegments, requestBody) {
  if (method === "GET" && pathSegments.length === 0) return { hidden: [...hiddenFindings.values()].map((hiddenFinding) => clone(hiddenFinding)) };
  if (method === "POST" && pathSegments.length === 0) {
    if (!/^[0-9a-f]{64}$/.test(requestBody.key ?? "") || !/^[a-z0-9_]{1,64}$/.test(requestBody.check_name ?? "")) throw createDemoError("invalid_request", 422);
    if (!hiddenFindings.has(requestBody.key)) hiddenFindings.set(requestBody.key, { key: requestBody.key, check_name: requestBody.check_name, hidden_at: formatIso(Date.now()) });
    return null;
  }
  if (method === "DELETE" && pathSegments.length === 1) {
    if (!hiddenFindings.delete(pathSegments[0])) throw createDemoError("not_found", 404);
    return null;
  }
  throw createDemoError("not_found", 404);
}

// Dateiprüfungen

function answerFileChecksRequest(method, requestBody) {
  if (method === "POST") {
    const requestedCheckNames = [...new Set(Array.isArray(requestBody.checks) ? requestBody.checks : [])];
    if (requestedCheckNames.length === 0 || requestedCheckNames.some((checkName) => !fileCheckNames.includes(checkName))) throw createDemoError("invalid_request", 422);
    if (!fileCheckJob.running) {
      Object.assign(fileCheckJob, { running: true, checks: requestedCheckNames, total: 24, done: 0, failed: 0, finished_at: null, aborted: null, last_run_results: {} });
    }
  } else {
    advanceFileCheckJob();
  }
  return clone(fileCheckJob);
}

function advanceFileCheckJob() {
  if (!fileCheckJob.running) return;
  fileCheckJob.done = Math.min(fileCheckJob.total, fileCheckJob.done + 3 + Math.floor(Math.random() * 4));
  if (fileCheckJob.done < fileCheckJob.total) return;
  const finishedAt = formatIso(Date.now());
  const finishedResults = Object.fromEntries(fileCheckJob.checks.map((checkName) => [checkName, createFileCheckResult(checkName, finishedAt)]));
  Object.assign(fileCheckJob, { running: false, finished_at: finishedAt, last_run_results: finishedResults });
  Object.assign(fileCheckJob.results, clone(finishedResults));
}

function createFileCheckResult(checkName, finishedAt, overrides = {}) {
  const totalFileCount = fileCheckTotals[checkName];
  return {
    finished_at: finishedAt,
    complete: true,
    aborted: null,
    total: totalFileCount,
    checked: totalFileCount,
    skipped: checkName === "sha256_mismatch" ? 3 : 0,
    failed: 0,
    missing: 0,
    findings: clone(fileCheckFindings[checkName]),
    ...overrides,
  };
}

// Prüfsummen nachtragen

function advanceSha256Backfill() {
  if (!sha256Backfill.running) return;
  sha256Backfill.done = Math.min(sha256Backfill.total, sha256Backfill.done + 2 + Math.floor(Math.random() * 3));
  if (sha256Backfill.done >= 9 && sha256Backfill.failed === 0) sha256Backfill.failed = 1;
  if (sha256Backfill.done >= sha256Backfill.total) sha256Backfill.running = false;
}

// MP3-Umwandlung

function advanceMp3Conversion() {
  if (!mp3Conversion.running) return;
  mp3Conversion.done = Math.min(mp3Conversion.total, mp3Conversion.done + 2 + Math.floor(Math.random() * 3));
  mp3Conversion.failed = mp3Conversion.done >= 12 ? mp3ConversionFailures.length : 0;
  mp3Conversion.skipped = Math.min(4, Math.floor(mp3Conversion.done / 6));
  mp3Conversion.converted = mp3Conversion.done - mp3Conversion.failed - mp3Conversion.skipped;
  if (mp3Conversion.done < mp3Conversion.total) return;
  Object.assign(mp3Conversion, { running: false, finished_at: formatIso(Date.now()), failures: clone(mp3ConversionFailures) });
  Object.assign(keptOriginals, { count: mp3Conversion.converted, bytes: mp3Conversion.converted * 7_400_000, deletable_from: formatIso(Date.now() + 14 * day) });
}

function revertMp3Conversion() {
  if (mp3Conversion.running) throw createDemoError("conversion_running", 409);
  const revertedCount = keptOriginals.count;
  Object.assign(keptOriginals, { count: 0, bytes: 0, deletable_from: null });
  return { reverted: revertedCount };
}

// Speicher

function buildStorageResponse() {
  const generateRandomNumber = createRandomGenerator(23);
  return {
    buckets: [
      { bucket: "audio", file_count: 412, total_bytes: 1_930_000_000 },
      { bucket: "sheet_music", file_count: 1630, total_bytes: 214_000_000 },
    ],
    largest: Array.from({ length: 20 }, (_, index) => ({
      bucket: index < 17 ? "audio" : "sheet_music",
      name: `${createHexString(generateRandomNumber, 8)}-${createHexString(generateRandomNumber, 4)}-4${createHexString(generateRandomNumber, 3)}-a${createHexString(generateRandomNumber, 3)}-${createHexString(generateRandomNumber, 12)}.${index < 17 ? "mp3" : "pdf"}`,
      bytes: Math.round(14_800_000 - index * 520_000 - generateRandomNumber() * 200_000),
      created_at: formatIso(loadTime - generateRandomNumber() * 40 * day),
      table_name: index === 9 ? null : index < 17 ? "playback" : "sheet_music",
      song_name: index === 9 ? null : songNames[index % songNames.length],
    })),
  };
}

// Freigaben

function buildReleasesResponse() {
  return {
    pending: [
      { song_id: 44, song_name: "Sonnenaufgang", category_name: "Konzert", release_at: formatIso(loadTime + 5 * hour), is_new_song: true, count_ins: 6, playbacks: 3, sheet_music: 18 },
      { song_id: 12, song_name: "Tequila", category_name: "Party", release_at: formatIso(loadTime + 26 * hour), is_new_song: false, count_ins: 0, playbacks: 1, sheet_music: 2 },
      { song_id: 39, song_name: "Marsch der Freunde", category_name: "Marsch", release_at: formatIso(loadTime + 3 * day), is_new_song: true, count_ins: 4, playbacks: 2, sheet_music: 14 },
    ],
  };
}

// Cron

function buildCronResponse() {
  const lastFullHour = new Date(loadTime);
  lastFullHour.setMinutes(0, 0, 0);
  return {
    runs: Array.from({ length: 50 }, (_, index) => {
      const startTime = lastFullHour.getTime() - index * hour + 120;
      const isFailed = index === 17;
      return {
        job_name: "apply_song_changes",
        status: isFailed ? "failed" : "succeeded",
        started_at: formatIso(startTime),
        finished_at: formatIso(startTime + 40 + (index % 5) * 30),
        message: isFailed ? "ERROR: canceling statement due to statement timeout" : "1 row",
      };
    }),
  };
}

// Benachrichtigungen

function buildNotificationsResponse() {
  const generateRandomNumber = createRandomGenerator(31);
  return {
    notifications: Array.from({ length: 24 }, (_, index) => {
      const sentTime = loadTime - index * 14 * hour - generateRandomNumber() * 6 * hour - 20 * minute;
      const songName = songNames[index % songNames.length];
      const isNewSong = index % 3 !== 1;
      const releaseDate = new Date(sentTime + 2 * day);
      const releaseText = `${String(releaseDate.getDate()).padStart(2, "0")}.${String(releaseDate.getMonth() + 1).padStart(2, "0")}.${releaseDate.getFullYear()} 18:00`;
      return {
        id: 500 - index,
        title: isNewSong ? "Neuer Song wartet auf Freigabe" : "Song geändert",
        message: isNewSong
          ? `${songName} (Konzert)\nHochgeladen: ${new Date(sentTime).toLocaleString("de-DE", { dateStyle: "medium", timeStyle: "short" })}\nFreigabe: ${releaseText}`
          : `${songName}: 1 neues Playback, 2 geänderte Noten\nFreigabe: ${releaseText}`,
        sent_at: formatIso(sentTime),
        status_code: loadTime - sentTime < 6 * hour ? (index === 0 ? 200 : 200) : index === 4 ? 429 : null,
      };
    }),
  };
}

// Antwortzeit

function buildLatencyResponse() {
  const seed = Math.floor(loadTime / minute);
  return {
    interval_seconds: 60,
    samples: createLatencySamples(seed, 78, 410, [1100, 87]),
    storage_samples: createLatencySamples(seed + 1, 52, 900, [300]),
  };
}

function createLatencySamples(seed, baseLatencyMilliseconds, outageStartIndex, singleFailureIndexes) {
  const generateRandomNumber = createRandomGenerator(seed);
  const samples = [];
  const lastMinute = Math.floor(loadTime / minute) * minute;
  for (let index = 1439; index >= 0; index -= 1) {
    const sampleTime = lastMinute - index * minute;
    const hourOfDay = new Date(sampleTime).getHours();
    const isInOutage = index >= outageStartIndex && index < outageStartIndex + 6;
    const isSingleFailure = singleFailureIndexes.includes(index);
    const isOk = !(isInOutage || isSingleFailure);
    const eveningLoadMilliseconds = hourOfDay >= 18 && hourOfDay <= 22 ? 30 : 0;
    const spikeMilliseconds = generateRandomNumber() < 0.02 ? 300 + generateRandomNumber() * 900 : 0;
    samples.push({ at: formatIso(sampleTime), ms: isOk ? Math.round(baseLatencyMilliseconds + eveningLoadMilliseconds + generateRandomNumber() * 45 + spikeMilliseconds) : null, ok: isOk });
  }
  return samples;
}

// Übersicht

function buildOverviewResponse() {
  const latencyResponse = buildLatencyResponse();
  const ciResponse = buildCiResponse();
  const integrityFindings = buildIntegrityResponse().findings;
  const cronRuns = buildCronResponse().runs;
  const recentWeeks = buildGitStatsResponse().weeks.slice(-12);
  const pendingReleases = [...buildReleasesResponse().pending].sort((left, right) => left.release_at.localeCompare(right.release_at));
  const storageBuckets = buildStorageResponse().buckets;
  const oneDayAgo = loadTime - day;
  return {
    generated_at: formatIso(Date.now()),
    latency: { data: summarizeLatency(latencyResponse.samples) },
    storage_latency: { data: summarizeLatency(latencyResponse.storage_samples) },
    ci: { data: { configured: ciResponse.configured, workflow: "analyze.yml", latest: ciResponse.runs[0] ?? null } },
    integrity: {
      data: {
        errors: integrityFindings.filter((finding) => finding.severity === "error").length,
        warnings: integrityFindings.filter((finding) => finding.severity === "warning").length,
      },
    },
    cron: {
      data: {
        latest: cronRuns[0] ?? null,
        failed_24h: cronRuns.filter((run) => run.status === "failed" && new Date(run.started_at).getTime() >= oneDayAgo).length,
      },
    },
    content: { data: { songs: 142, pending_songs: 2, playbacks: 410, sheet_music: 1630, count_ins: 388, categories: 7 } },
    repo: {
      data: {
        head: commits[0].hash,
        fetched_at: formatIso(loadTime - 3 * minute),
        latest: clone(commits[0]),
        this_week: recentWeeks.at(-1)?.commits ?? 0,
        last_week: recentWeeks.at(-2)?.commits ?? 0,
        weeks: recentWeeks,
      },
    },
    releases: { data: { next: pendingReleases[0] ?? null, more: Math.max(0, pendingReleases.length - 1) } },
    storage: { data: { buckets: storageBuckets, total_bytes: storageBuckets.reduce((totalBytes, bucket) => totalBytes + bucket.total_bytes, 0) } },
    notifications: { data: { latest: buildNotificationsResponse().notifications.slice(0, 3) } },
  };
}

function summarizeLatency(samples) {
  const okLatencies = samples.filter((sample) => sample.ok).map((sample) => sample.ms).sort((left, right) => left - right);
  return {
    last: samples.at(-1) ?? null,
    median_ms: okLatencies.length ? okLatencies[Math.ceil(okLatencies.length / 2) - 1] : null,
    failures: samples.filter((sample) => !sample.ok).length,
    samples: samples.length,
    down_since: null,
  };
}
