'use strict';

// Pakete
const { execFile } = require('child_process');
const crypto = require('crypto');
const fileSystem = require('fs');
const operatingSystem = require('os');
const path = require('path');
const vscode = require('vscode');

const snapshotScheme = 'claude-inline-snapshot'; // URI-Schema für den Dateistand vor Claude im Vergleich
const answerHint = // Hinweis an Claude, der an jede Frage angehängt wird
  '(Antwort erscheint als Popup im Editor: knapp antworten, keine Umfrage oder Auswahl-Dialoge, Rückfragen als Text mit Optionen.)';
const submitDelayMilliseconds = 150; // Pause zwischen Prompt-Text und Enter im Terminal
const processIdTimeoutMilliseconds = 1000; // Höchste Wartezeit auf die Prozess-ID eines Terminals
const claudeTerminalPattern = /claude|[✳✶✻✽✢]/i; // Muster für Terminalnamen, hinter denen Claude Code läuft
const claudeCommandPattern = /^\s*(\S*\/)?claude(\s|$)/; // Muster für Shell-Befehle, die Claude Code starten
const claudeProcessPattern = /(^|\/)claude(\s|$)|@anthropic-ai\/claude-code/; // Muster für Claude-Code-Prozesse in der Prozessliste
const transcriptTailBytes = 512 * 1024; // Größe des Transkript-Endes für die Suche nach dem letzten Eintrag
const interruptionMarker = '[Request interrupted'; // Textanfang eines Abbruchs im Transkript
const newlineByte = 0x0a; // Zeilenumbruch als Byte für die Suche im Buffer
const pollIntervalMilliseconds = 500; // Abstand zwischen zwei Blicken ins Transkript einer Anfrage
const recentTranscriptWindowMilliseconds = 2000; // Spielraum vor dem Start einer Anfrage für die Änderungszeit eines Transkripts
const knownFolderGraceMilliseconds = 10000; // Zeitspanne, in der nur im zuletzt benutzten Transkript-Ordner gesucht wird
const settleDelayMilliseconds = 800; // Wartezeit nach dem Antwortende bis zum Abschluss der Anfrage
const editingTools = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']); // Werkzeuge, die Dateien ändern
const recomputeDelayMilliseconds = 300; // Entprellzeit für das Neuberechnen der Änderungen nach dem Tippen
const maximumDiffDepth = 800; // Höchste Suchtiefe des Diffs
const maximumDiffLines = 6000; // Höchste Zeilenzahl beider Stände für den Diff
const eventPollIntervalMilliseconds = 1000; // Abstand zwischen zwei Blicken in die Ereignisdatei
const recentAnswerWindowMilliseconds = 3000; // Zeitspanne nach einer Inline-Antwort ohne eigene Fertig-Meldung
const finishSound = '/System/Library/Sounds/Glass.aiff'; // Ton für eine fertige Antwort
const attentionSound = '/System/Library/Sounds/Ping.aiff'; // Ton für eine wartende Freigabe oder Eingabe

let addedDecoration; // Markierung neuer oder geänderter Zeilen
let removedDecoration; // Linie über Stellen mit gelöschten Zeilen
let removedAfterDecoration; // Linie unter der letzten Zeile für Löschungen am Dateiende
let chosenTerminal; // Terminal, an das die Fragen gehen
let isTerminalChosenManually = false; // Merker für ein von Hand gewähltes Terminal
let lastTranscriptFile; // Pfad des zuletzt gefundenen Transkripts
let lastAnswerFinishedAt = 0; // Zeitpunkt der letzten fertigen Inline-Antwort
let eventTimer; // Timer bis zum nächsten Blick in die Ereignisdatei
let eventOffset; // Leseposition in der Ereignisdatei
let isEventPollingStopped = false; // Merker für das Ende der Ereignis-Abfrage nach deactivate
const requests = []; // Angezeigte Inline-Anfragen
const snapshots = new Map(); // Dateistand vor Claude je Anfrage-ID
const recomputeTimers = new Map(); // Entprell-Timer je Datei-URI
const terminalsRunningClaude = new Set(); // Terminals mit gestartetem Claude-Befehl
const terminalsWithEndedClaude = new Set(); // Terminals mit beendetem Claude-Befehl
const codeLensChangeEmitter = new vscode.EventEmitter(); // Signal an VS Code zum Neuladen der CodeLenses

// Gemeinsam

/** Gibt ein Promise zurück, das nach der Wartezeit erfüllt wird */
function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Prüft, ob die fertige Anfrage Änderungen hat, die weder behalten noch verworfen sind */
function hasOpenChanges(request) {
  return request.isDone && !request.isResolved && (request.addedLines.length > 0 || request.removedLines.length > 0);
}

function isWaitingForUser(request) {
  if (request.isDone) return false;
  if (request.isPermissionPending) return true;
  return request.status === 'AskUserQuestion' && request.toolPendingSince !== undefined;
}

function computeRequestRange(request, document) {
  const lastDocumentLine = Math.max(document.lineCount - 1, 0);
  const startLine = Math.min(request.range.start.line, lastDocumentLine);
  const endLine = Math.min(Math.max(request.range.end.line, startLine), lastDocumentLine);
  return new vscode.Range(startLine, 0, endLine, document.lineAt(endLine).range.end.character);
}

function getProjectsFolder() {
  const configuredFolder = vscode.workspace.getConfiguration('claudeInline').get('projectsDirectory');
  if (configuredFolder) return configuredFolder.replace(/^~(?=$|\/)/, operatingSystem.homedir());
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(operatingSystem.homedir(), '.claude'), 'projects');
}

async function listTranscripts(onlyFolder) {
  const projectsFolder = getProjectsFolder();
  let folders;
  if (onlyFolder) {
    folders = [onlyFolder];
  } else {
    try {
      folders = (await fileSystem.promises.readdir(projectsFolder, { withFileTypes: true }))
        .filter((projectEntry) => projectEntry.isDirectory())
        .map((projectEntry) => path.join(projectsFolder, projectEntry.name));
    } catch {
      return [];
    }
  }
  const transcripts = [];
  for (const folder of folders) {
    let folderEntries;
    try {
      folderEntries = await fileSystem.promises.readdir(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const folderEntry of folderEntries) {
      if (!folderEntry.isFile() || !folderEntry.name.endsWith('.jsonl')) continue;
      const file = path.join(folder, folderEntry.name);
      try {
        const fileStats = await fileSystem.promises.stat(file);
        transcripts.push({ file, size: fileStats.size, modifiedAt: fileStats.mtimeMs });
      } catch {
        continue;
      }
    }
  }
  return transcripts;
}

function extractPromptText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some((block) => block && block.type === 'tool_result')) return null;
  const text = extractText(content);
  return text.length > 0 ? text : null;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// Lebenszyklus

function activate(context) {
  addedDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  removedDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    borderStyle: 'solid',
    borderWidth: '2px 0 0 0',
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  removedAfterDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    borderStyle: 'solid',
    borderWidth: '0 0 2px 0',
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });

  const fileSelector = { scheme: 'file' };
  context.subscriptions.push(
    addedDecoration,
    removedDecoration,
    removedAfterDecoration,
    codeLensChangeEmitter,
    vscode.workspace.registerTextDocumentContentProvider(snapshotScheme, {
      provideTextDocumentContent: (uri) => snapshots.get(uri.query) ?? '',
    }),
    vscode.languages.registerCodeLensProvider(fileSelector, {
      onDidChangeCodeLenses: codeLensChangeEmitter.event,
      provideCodeLenses,
    }),
    vscode.languages.registerHoverProvider(fileSelector, { provideHover }),
    vscode.commands.registerCommand('claudeInline.ask', ask),
    vscode.commands.registerCommand('claudeInline.chooseTerminal', () => resolveTerminal(true)),
    vscode.commands.registerCommand('claudeInline.showAnswer', (id) => showAnswer(findRequestById(id))),
    vscode.commands.registerCommand('claudeInline.close', (id) => close(findRequestById(id))),
    vscode.commands.registerCommand('claudeInline.openDiff', (id) => openDiff(findRequestById(id))),
    vscode.commands.registerCommand('claudeInline.keep', (id) => keep(findRequestById(id))),
    vscode.commands.registerCommand('claudeInline.discard', (id) => discard(findRequestById(id))),
    vscode.commands.registerCommand('claudeInline.showTerminal', showTerminal),
    vscode.window.onDidChangeVisibleTextEditors(refreshDecorations),
    vscode.window.onDidChangeTextEditorSelection(disarmHovers),
    vscode.window.onDidStartTerminalShellExecution((event) => {
      if (!claudeCommandPattern.test(event.execution.commandLine.value)) return;
      terminalsRunningClaude.add(event.terminal);
      terminalsWithEndedClaude.delete(event.terminal);
    }),
    vscode.window.onDidEndTerminalShellExecution((event) => {
      if (!claudeCommandPattern.test(event.execution.commandLine.value)) return;
      terminalsRunningClaude.delete(event.terminal);
      terminalsWithEndedClaude.add(event.terminal);
    }),
    vscode.window.onDidCloseTerminal((terminal) => {
      terminalsRunningClaude.delete(terminal);
      terminalsWithEndedClaude.delete(terminal);
      if (terminal === chosenTerminal) {
        chosenTerminal = undefined;
        isTerminalChosenManually = false;
      }
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      shiftRanges(event);
      scheduleRecompute(event.document.uri);
    }),
  );
  scheduleEventPoll();
}

/** Sucht die Anfrage zur [id] aus den Argumenten eines CodeLens-Befehls */
function findRequestById(id) {
  return requests.find((request) => request.id === id);
}

function deactivate() {
  for (const request of requests) clearTimeout(request.pollTimer);
  for (const timer of recomputeTimers.values()) clearTimeout(timer);
  isEventPollingStopped = true;
  clearTimeout(eventTimer);
}

// Frage senden

async function ask() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== 'file') return;
  const document = editor.document;
  const selection = editor.selection;
  const firstLine = selection.start.line;
  let lastLine = selection.isEmpty ? firstLine : selection.end.line;
  if (lastLine > firstLine && selection.end.character === 0) lastLine -= 1;
  const lineLabel = firstLine === lastLine ? `Zeile ${firstLine + 1}` : `Zeilen ${firstLine + 1}–${lastLine + 1}`;

  const question = await vscode.window.showInputBox({
    title: `Claude · ${path.basename(document.uri.fsPath)} · ${lineLabel}`,
    placeHolder: 'Frage oder Änderungswunsch, Enter sendet, Esc bricht ab',
    ignoreFocusOut: true,
  });
  if (!question || !question.trim()) return;
  await sendQuestion(document, firstLine, lastLine, question.trim());
}

async function sendQuestion(document, firstLine, lastLine, question) {
  const terminal = await resolveTerminal(false);
  if (!terminal) {
    vscode.window.showWarningMessage(
      'Kein Terminal mit Claude Code gefunden. Claude im Terminal von VS Code starten oder mit „Claude Inline: Terminal wählen“ festlegen.',
    );
    return;
  }
  if (await isClaudeBusy()) {
    const confirmation = 'Trotzdem senden';
    const choice = await vscode.window.showWarningMessage(
      'Claude ist gerade beschäftigt oder wartet auf eine Freigabe. Die Nachricht könnte in eine offene Abfrage getippt werden.',
      { modal: true },
      confirmation,
    );
    if (choice !== confirmation) return;
  }
  if (document.isDirty) await document.save();

  const range = new vscode.Range(firstLine, 0, lastLine, 0);
  for (const existingRequest of [...requests]) {
    if (existingRequest.uri.toString() !== document.uri.toString()) continue;
    if (existingRequest.range.end.line < firstLine || existingRequest.range.start.line > lastLine) continue;
    if (existingRequest.isDone && !hasOpenChanges(existingRequest)) close(existingRequest);
  }

  const id = crypto.randomBytes(4).toString('hex');
  const request = {
    id,
    tag: `[inline:${id}]`,
    uri: document.uri,
    range,
    question,
    snapshot: document.getText(),
    answerParts: [],
    status: '',
    changedFiles: new Set(),
    addedLines: [],
    removedLines: [],
    isDone: false,
    isResolved: false,
    isClosed: false,
    isHoverArmed: false,
    startedAt: Date.now(),
  };
  snapshots.set(id, request.snapshot);
  requests.push(request);

  request.tracker = await startTracking(request.startedAt);
  if (request.isClosed) return;
  const lineLabel = firstLine === lastLine ? `Zeile ${firstLine + 1}` : `Zeilen ${firstLine + 1}-${lastLine + 1}`;
  const prompt = `${request.tag} ${document.uri.fsPath} ${lineLabel}: ${flatten(question)} ${answerHint} `;
  terminal.sendText(prompt, false);
  await delay(submitDelayMilliseconds);
  terminal.sendText('\r', false);

  codeLensChangeEmitter.fire();
  schedulePoll(request);
}

async function isClaudeBusy() {
  const folder = lastTranscriptFile ? path.dirname(lastTranscriptFile) : getWorkspaceTranscriptFolder();
  let transcriptFile = folder ? await findNewestTranscript(folder) : undefined;
  if (!transcriptFile) transcriptFile = await findNewestTranscript();
  if (!transcriptFile) return false;
  const entry = await readLastTranscriptEntry(transcriptFile);
  if (!entry) return false;
  if (entry.type === 'assistant') return entry.message?.stop_reason === 'tool_use';
  return !extractText(entry.message?.content).includes(interruptionMarker);
}

function getWorkspaceTranscriptFolder() {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) return undefined;
  return path.join(getProjectsFolder(), workspaceFolder.uri.fsPath.replace(/[^a-zA-Z0-9]/g, '-'));
}

/** Gibt den Pfad des zuletzt geänderten Transkripts zurück, nur in [folder], falls angegeben */
async function findNewestTranscript(folder) {
  const transcripts = await listTranscripts(folder);
  return transcripts.sort((first, second) => second.modifiedAt - first.modifiedAt)[0]?.file;
}

async function readLastTranscriptEntry(file) {
  let tailText;
  try {
    const fileStats = await fileSystem.promises.stat(file);
    const startOffset = Math.max(0, fileStats.size - transcriptTailBytes);
    const fileHandle = await fileSystem.promises.open(file, 'r');
    try {
      const buffer = Buffer.alloc(fileStats.size - startOffset);
      await fileHandle.read(buffer, 0, buffer.length, startOffset);
      tailText = buffer.toString('utf8');
    } finally {
      await fileHandle.close();
    }
  } catch {
    return undefined;
  }
  const lines = tailText.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    let entry;
    try {
      entry = JSON.parse(lines[index]);
    } catch {
      continue;
    }
    if (!entry || entry.isSidechain || entry.isMeta || entry.isCompactSummary) continue;
    if (entry.type === 'user') {
      const prompt = extractPromptText(entry.message && entry.message.content);
      if (prompt !== null && prompt.startsWith('<')) continue;
      return entry;
    }
    if (entry.type === 'assistant') return entry;
  }
  return undefined;
}

async function startTracking(startedAt) {
  const offsets = new Map();
  for (const transcript of await listTranscripts()) offsets.set(transcript.file, transcript.size);
  return { offsets, remainders: new Map(), startedAt, file: undefined };
}

/** Macht den Text einzeilig: Steuerzeichen und Leerraum-Folgen werden zu einem Leerzeichen, Ränder entfallen */
function flatten(text) {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

// Terminal

async function resolveTerminal(shouldForcePick) {
  const terminals = vscode.window.terminals;
  const terminalsWithClaudeProcess = await findTerminalsWithClaudeProcess(terminals);
  const isRunningClaude = (terminal) =>
    terminalsWithClaudeProcess ? terminalsWithClaudeProcess.has(terminal) : isClaudeTerminal(terminal);
  if (!shouldForcePick) {
    if (
      chosenTerminal &&
      isTerminalChosenManually &&
      terminals.includes(chosenTerminal) &&
      !terminalsWithEndedClaude.has(chosenTerminal)
    ) {
      return chosenTerminal;
    }
    if (chosenTerminal && terminals.includes(chosenTerminal)) {
      if (terminalsWithClaudeProcess) {
        if (terminalsWithClaudeProcess.has(chosenTerminal)) return chosenTerminal;
      } else if (
        !terminalsWithEndedClaude.has(chosenTerminal) &&
        (isClaudeTerminal(chosenTerminal) || !chosenTerminal.shellIntegration)
      ) {
        return chosenTerminal;
      }
    }
    const claudeTerminals = terminals.filter(isRunningClaude);
    if (claudeTerminals.length === 1) return (chosenTerminal = claudeTerminals[0]);
    if (terminalsWithClaudeProcess && claudeTerminals.length === 0) return undefined;
  }
  const selectableTerminals = shouldForcePick
    ? terminals
    : terminalsWithClaudeProcess
      ? terminals.filter(isRunningClaude)
      : terminals.filter((terminal) => !terminalsWithEndedClaude.has(terminal));
  if (selectableTerminals.length === 0) return undefined;
  const pickedItem = await vscode.window.showQuickPick(
    selectableTerminals.map((terminal) => ({
      label: terminal.name,
      description: isRunningClaude(terminal) ? 'Claude Code' : 'nur wählen, wenn dort Claude Code läuft',
      terminal,
    })),
    { placeHolder: 'In welchem Terminal läuft Claude Code?' },
  );
  if (pickedItem) {
    chosenTerminal = pickedItem.terminal;
    isTerminalChosenManually = true;
    terminalsRunningClaude.add(pickedItem.terminal);
    terminalsWithEndedClaude.delete(pickedItem.terminal);
  }
  return pickedItem?.terminal;
}

async function findTerminalsWithClaudeProcess(terminals) {
  const processRows = await readProcessTable();
  if (!processRows) return null;
  const childRowsByParentId = new Map();
  for (const row of processRows) {
    if (!childRowsByParentId.has(row.parentProcessId)) childRowsByParentId.set(row.parentProcessId, []);
    childRowsByParentId.get(row.parentProcessId).push(row);
  }
  const rowsByProcessId = new Map(processRows.map((row) => [row.processId, row]));
  const terminalsWithClaudeProcess = new Set();
  for (const terminal of terminals) {
    let shellProcessId;
    try {
      shellProcessId = await Promise.race([
        terminal.processId,
        delay(processIdTimeoutMilliseconds).then(() => undefined),
      ]);
    } catch {
      continue;
    }
    if (!shellProcessId) continue;
    const shellRow = rowsByProcessId.get(shellProcessId);
    const queue = shellRow ? [shellRow] : [...(childRowsByParentId.get(shellProcessId) || [])];
    const visitedProcessIds = new Set();
    while (queue.length > 0) {
      const row = queue.shift();
      if (visitedProcessIds.has(row.processId)) continue;
      visitedProcessIds.add(row.processId);
      if (claudeProcessPattern.test(row.command)) {
        terminalsWithClaudeProcess.add(terminal);
        break;
      }
      queue.push(...(childRowsByParentId.get(row.processId) || []));
    }
  }
  return terminalsWithClaudeProcess;
}

function readProcessTable() {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      resolve(null);
      return;
    }
    try {
      execFile('ps', ['-A', '-o', 'pid=,ppid=,args='], { maxBuffer: 8 * 1024 * 1024 }, (error, standardOutput) => {
        if (error) {
          resolve(null);
          return;
        }
        const processRows = [];
        for (const line of standardOutput.split('\n')) {
          const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
          if (match) {
            processRows.push({ processId: Number(match[1]), parentProcessId: Number(match[2]), command: match[3] });
          }
        }
        resolve(processRows);
      });
    } catch {
      resolve(null);
    }
  });
}

function isClaudeTerminal(terminal) {
  if (terminalsRunningClaude.has(terminal)) return true;
  if (terminalsWithEndedClaude.has(terminal)) return false;
  const configuredName = vscode.workspace.getConfiguration('claudeInline').get('terminalName');
  if (configuredName) return terminal.name === configuredName;
  return claudeTerminalPattern.test(terminal.name);
}

/** Zeigt das gewählte Terminal, solange es noch offen ist */
function showTerminal() {
  if (chosenTerminal && vscode.window.terminals.includes(chosenTerminal)) chosenTerminal.show(false);
}

// Antwort verfolgen

function schedulePoll(request) {
  request.pollTimer = setTimeout(() => {
    pollTranscript(request).catch((error) => finish(request, `Fehler beim Lesen des Protokolls: ${error.message}`));
  }, pollIntervalMilliseconds);
}

async function pollTranscript(request) {
  if (request.isDone || request.isClosed) return;
  const tracker = request.tracker;
  const lensStateBefore = `${tracker.file}|${request.status}|${isWaitingForUser(request)}`;
  if (!tracker.file) {
    const knownFolder =
      lastTranscriptFile && Date.now() - request.startedAt < knownFolderGraceMilliseconds
        ? path.dirname(lastTranscriptFile)
        : undefined;
    for (const transcript of await listTranscripts(knownFolder)) {
      if (transcript.modifiedAt < tracker.startedAt - recentTranscriptWindowMilliseconds) continue;
      const lines = await readNewLines(tracker, transcript.file, transcript.size);
      const tagIndex = lines.findIndex((line) => isTagLine(line, request.tag));
      if (tagIndex < 0) continue;
      tracker.file = transcript.file;
      lastTranscriptFile = transcript.file;
      for (const line of lines.slice(tagIndex + 1)) processLine(request, line);
      break;
    }
  } else {
    const fileStats = await fileSystem.promises.stat(tracker.file);
    for (const line of await readNewLines(tracker, tracker.file, fileStats.size)) processLine(request, line);
  }
  if (request.isDone || request.isClosed) return;
  const isWaiting = isWaitingForUser(request);
  if (`${tracker.file}|${request.status}|${isWaiting}` !== lensStateBefore) codeLensChangeEmitter.fire();
  if (
    isWaiting &&
    !request.didNotifyWaiting &&
    vscode.workspace.getConfiguration('claudeInline').get('notifyOnAttention')
  ) {
    request.didNotifyWaiting = true;
    vscode.window
      .showInformationMessage('Claude wartet im Terminal auf dich (Rückfrage oder Freigabe).', 'Zum Terminal')
      .then((choice) => {
        if (choice) showTerminal();
      });
  }

  if (request.endSeenAt !== undefined && Date.now() - request.endSeenAt >= settleDelayMilliseconds) {
    await finish(request);
    return;
  }
  const timeoutMinutes = vscode.workspace.getConfiguration('claudeInline').get('answerTimeoutMinutes') || 30;
  if (Date.now() - request.startedAt > timeoutMinutes * 60000) {
    await finish(request, 'Zeitlimit erreicht, die Antwort ist eventuell unvollständig.');
    return;
  }
  schedulePoll(request);
}

async function readNewLines(tracker, file, fileSize) {
  const readOffset = tracker.offsets.get(file) ?? 0;
  if (fileSize < readOffset) {
    tracker.offsets.set(file, fileSize);
    tracker.remainders.delete(file);
    return [];
  }
  if (fileSize === readOffset) return [];
  const fileHandle = await fileSystem.promises.open(file, 'r');
  let chunk;
  try {
    chunk = Buffer.alloc(fileSize - readOffset);
    await fileHandle.read(chunk, 0, chunk.length, readOffset);
  } finally {
    await fileHandle.close();
  }
  tracker.offsets.set(file, fileSize);
  const remainder = tracker.remainders.get(file);
  const combinedBuffer = remainder ? Buffer.concat([remainder, chunk]) : chunk;
  const lastNewlineIndex = combinedBuffer.lastIndexOf(newlineByte);
  if (lastNewlineIndex < 0) {
    tracker.remainders.set(file, combinedBuffer);
    return [];
  }
  tracker.remainders.set(file, combinedBuffer.subarray(lastNewlineIndex + 1));
  return combinedBuffer
    .subarray(0, lastNewlineIndex)
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0);
}

function isTagLine(line, tag) {
  if (!line.includes(tag)) return false;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return false;
  }
  if (!entry || entry.isSidechain) return false;
  if (entry.type === 'user') {
    const prompt = extractPromptText(entry.message && entry.message.content);
    return prompt !== null && prompt.includes(tag);
  }
  if (entry.type === 'attachment') return /queued/i.test(String(entry.attachment && entry.attachment.type));
  return false;
}

function processLine(request, line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (!entry || entry.isSidechain) return;
  const message = entry.message;

  if (entry.type === 'user' && message && !entry.isMeta && !entry.isCompactSummary) {
    if (Array.isArray(message.content) && message.content.some((block) => block && block.type === 'tool_result')) {
      request.toolPendingSince = undefined;
      request.isPermissionPending = false;
      request.didNotifyWaiting = false;
    }
    if (extractText(message.content).includes(interruptionMarker)) {
      request.note = 'Abgebrochen.';
      request.endSeenAt = 0;
      return;
    }
    const prompt = extractPromptText(message.content);
    if (prompt === null) return;
    if (prompt.includes(request.tag)) {
      request.answerParts = [];
      request.status = '';
      request.changedFiles.clear();
      request.endSeenAt = undefined;
      return;
    }
    if (prompt.startsWith('<')) return;
    if (request.answerParts.length > 0 || request.status) request.endSeenAt = 0;
    return;
  }

  if (entry.type !== 'assistant' || !message || !Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (block.type === 'text' && block.text) {
      request.answerParts.push(block.text);
    } else if (block.type === 'tool_use') {
      request.status = block.name;
      request.toolPendingSince = Date.now();
      const toolInput = block.input || {};
      const file = toolInput.file_path || toolInput.notebook_path;
      if (editingTools.has(block.name) && typeof file === 'string') request.changedFiles.add(file);
    }
  }
  const stopReason = message.stop_reason;
  request.endSeenAt = stopReason && stopReason !== 'tool_use' ? Date.now() : undefined;
}

async function finish(request, note) {
  if (request.isDone) return;
  request.isDone = true;
  lastAnswerFinishedAt = Date.now();
  clearTimeout(request.pollTimer);
  if (note) request.note = note;
  try {
    request.finalText = (await fileSystem.promises.readFile(request.uri.fsPath, 'utf8')).replace(/^﻿/, '');
  } catch {
    request.finalText = undefined;
  }
  await recompute(request);
  codeLensChangeEmitter.fire();
  if (request.isClosed) return;

  const editor = vscode.window.activeTextEditor;
  const cursor = editor?.selection.active;
  const requestRange = editor ? computeRequestRange(request, editor.document) : undefined;
  const isCursorInRange =
    editor &&
    editor.document.uri.toString() === request.uri.toString() &&
    cursor.line >= requestRange.start.line &&
    cursor.line <= requestRange.end.line &&
    (editor.visibleRanges || []).some((visibleRange) => visibleRange.contains(cursor));
  if (!vscode.window.state.focused && vscode.workspace.getConfiguration('claudeInline').get('notifyOnFinish')) {
    notifyOutside(`Claude hat geantwortet: ${path.basename(request.uri.fsPath)}`, finishSound);
  }
  if (isCursorInRange) {
    for (const otherRequest of requests) otherRequest.isHoverArmed = otherRequest === request;
    await vscode.commands.executeCommand('editor.action.showHover', { focus: 'noAutoFocus' });
  } else {
    void offerAnswer(request);
  }
}

async function offerAnswer(request) {
  const choice = await vscode.window.showInformationMessage(
    `Claude hat geantwortet: ${path.basename(request.uri.fsPath)}, Zeile ${request.range.start.line + 1}`,
    'Anzeigen',
  );
  if (choice) await showAnswer(request);
}

// CodeLens

function provideCodeLenses(document) {
  const uriKey = document.uri.toString();
  const codeLenses = [];
  for (const request of requests) {
    if (request.isClosed || request.uri.toString() !== uriKey) continue;
    const lensLine = computeLensLine(request, document);
    const lensRange = new vscode.Range(lensLine, 0, lensLine, 0);
    const addLens = (title, command) =>
      codeLenses.push(new vscode.CodeLens(lensRange, { title, command, arguments: [request.id] }));
    if (!request.isDone) {
      if (isWaitingForUser(request)) {
        addLens('$(bell) Claude wartet im Terminal auf dich', 'claudeInline.showTerminal');
      } else if (!request.tracker || !request.tracker.file) {
        addLens('$(loading~spin) Nachricht wartet auf Annahme …', 'claudeInline.showAnswer');
      } else {
        addLens(
          `$(loading~spin) Claude arbeitet${request.status ? ` (${request.status})` : ''} …`,
          'claudeInline.showAnswer',
        );
      }
      addLens('$(close) Ausblenden', 'claudeInline.close');
      continue;
    }
    addLens('$(comment) Claude: Antwort anzeigen', 'claudeInline.showAnswer');
    if (hasOpenChanges(request)) {
      addLens('$(check) Behalten', 'claudeInline.keep');
      addLens('$(discard) Verwerfen', 'claudeInline.discard');
      addLens('$(diff) Vergleich', 'claudeInline.openDiff');
    }
    addLens('$(close) Schließen', 'claudeInline.close');
  }
  return codeLenses;
}

/** Gibt die Zeile der CodeLens zurück: den Anfang der Anfrage, höchstens die letzte Zeile des Dokuments */
function computeLensLine(request, document) {
  return Math.min(request.range.start.line, Math.max(document.lineCount - 1, 0));
}

// Hover

function provideHover(document, position) {
  const uriKey = document.uri.toString();
  for (let index = requests.length - 1; index >= 0; index--) {
    const request = requests[index];
    if (request.isClosed || !request.isHoverArmed || request.uri.toString() !== uriKey) continue;
    const requestRange = computeRequestRange(request, document);
    if (position.line < requestRange.start.line || position.line > requestRange.end.line) continue;
    return new vscode.Hover(buildAnswerMarkdown(request), requestRange);
  }
  return undefined;
}

function buildAnswerMarkdown(request) {
  const markdownParts = [`**Claude** · ${request.question.replace(/[\\`*_{}[\]()#+\-.!<>~|$]/g, '\\$&')}`];
  const answer = request.answerParts.join('\n\n');
  if (answer) markdownParts.push(answer);
  if (!request.isDone) {
    markdownParts.push('_Claude arbeitet noch …_');
  } else {
    if (!answer && !request.note) markdownParts.push('_Keine Textantwort._');
    if (hasOpenChanges(request)) {
      markdownParts.push(
        `Geändert in dieser Datei: ${new Set(request.addedLines).size} Zeilen neu oder anders, ${request.removedLines.length} Stellen mit gelöschten Zeilen.`,
      );
    }
    const otherFiles = [...request.changedFiles].filter((file) => file !== request.uri.fsPath);
    if (otherFiles.length > 0) {
      markdownParts.push(
        'Außerdem geändert:\n' +
          otherFiles
            .map((file) => `- [${vscode.workspace.asRelativePath(file)}](${vscode.Uri.file(file).toString()})`)
            .join('\n'),
      );
    }
    if (request.resolution) markdownParts.push(`_${request.resolution}_`);
    if (request.note) markdownParts.push(`_${request.note}_`);
  }
  return new vscode.MarkdownString(markdownParts.join('\n\n'));
}

function disarmHovers(event) {
  const uriKey = event.textEditor.document.uri.toString();
  const cursorLine = event.selections[0]?.active.line;
  for (const request of requests) {
    if (!request.isHoverArmed || request.uri.toString() !== uriKey) continue;
    const requestRange = computeRequestRange(request, event.textEditor.document);
    if (cursorLine === undefined || cursorLine < requestRange.start.line || cursorLine > requestRange.end.line) {
      request.isHoverArmed = false;
    }
  }
}

async function showAnswer(request) {
  if (!request || request.isClosed) return;
  const editor = await showEditorFor(request.uri);
  const requestRange = computeRequestRange(request, editor.document);
  for (const otherRequest of requests) otherRequest.isHoverArmed = otherRequest === request;
  editor.selection = new vscode.Selection(requestRange.start, requestRange.start);
  editor.revealRange(requestRange, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  await vscode.commands.executeCommand('editor.action.showHover', { focus: 'noAutoFocus' });
}

async function showEditorFor(uri) {
  const uriKey = uri.toString();
  const visibleEditor = vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === uriKey);
  if (visibleEditor) {
    return vscode.window.showTextDocument(visibleEditor.document, {
      viewColumn: visibleEditor.viewColumn,
      preserveFocus: false,
    });
  }
  const tabGroup = vscode.window.tabGroups.all.find((candidateGroup) =>
    candidateGroup.tabs.some((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uriKey),
  );
  return vscode.window.showTextDocument(uri, {
    viewColumn: tabGroup ? tabGroup.viewColumn : vscode.ViewColumn.One,
    preserveFocus: false,
    preview: false,
  });
}

// Änderungen

function shiftRanges(event) {
  const uriKey = event.document.uri.toString();
  const affectedRequests = requests.filter((request) => !request.isClosed && request.uri.toString() === uriKey);
  if (affectedRequests.length === 0) return;
  let didShift = false;
  for (const change of event.contentChanges) {
    for (const request of affectedRequests) {
      const shiftedRange = computeShiftedRange(request.range, change);
      if (shiftedRange === request.range) continue;
      request.range = shiftedRange;
      didShift = true;
    }
  }
  if (didShift) codeLensChangeEmitter.fire();
}

function computeShiftedRange(requestRange, change) {
  const changeStartLine = change.range.start.line;
  const changeEndLine = change.range.end.line;
  const insertedLineCount = (change.text.match(/\n/g) || []).length;
  const lineDelta = insertedLineCount - (changeEndLine - changeStartLine);
  if (lineDelta === 0) return requestRange;
  const requestStartLine = requestRange.start.line;
  const requestEndLine = requestRange.end.line;
  if (changeStartLine <= requestStartLine && changeEndLine > requestEndLine) {
    return new vscode.Range(requestStartLine, 0, Math.max(requestStartLine, requestEndLine + lineDelta), 0);
  }
  const isChangeEndAtLineStart = change.range.end.character === 0;
  const mapStartLine = (line) => {
    if (line < changeStartLine) return line;
    if (line > changeEndLine || (line === changeEndLine && isChangeEndAtLineStart)) return line + lineDelta;
    return changeStartLine;
  };
  const mapEndLine = (line) => {
    if (line < changeStartLine) return line;
    if (line > changeEndLine) return line + lineDelta;
    return changeStartLine + insertedLineCount - (isChangeEndAtLineStart && line < changeEndLine ? 1 : 0);
  };
  const newStartLine = Math.max(0, mapStartLine(requestStartLine));
  return new vscode.Range(newStartLine, 0, Math.max(newStartLine, mapEndLine(requestEndLine)), 0);
}

function scheduleRecompute(uri) {
  const uriKey = uri.toString();
  const affectedRequests = requests.filter(
    (request) => request.isDone && !request.isResolved && !request.isClosed && request.uri.toString() === uriKey,
  );
  if (affectedRequests.length === 0) return;
  clearTimeout(recomputeTimers.get(uriKey));
  recomputeTimers.set(
    uriKey,
    setTimeout(async () => {
      recomputeTimers.delete(uriKey);
      for (const request of affectedRequests) await recompute(request);
      codeLensChangeEmitter.fire();
    }, recomputeDelayMilliseconds),
  );
}

async function recompute(request) {
  if (request.isResolved || request.isClosed) return;
  const document = await vscode.workspace.openTextDocument(request.uri);
  const changedLines = findChangedLines(request.snapshot, document.getText());
  request.addedLines = changedLines.addedLines;
  request.removedLines = changedLines.removedLines;
  refreshDecorations();
}

function findChangedLines(textBefore, textAfter) {
  const oldLineTexts = textBefore.split(/\r?\n/);
  const newLineTexts = textAfter.split(/\r?\n/);
  let prefixLength = 0;
  while (
    prefixLength < oldLineTexts.length &&
    prefixLength < newLineTexts.length &&
    oldLineTexts[prefixLength] === newLineTexts[prefixLength]
  ) {
    prefixLength++;
  }
  let oldEnd = oldLineTexts.length;
  let newEnd = newLineTexts.length;
  while (
    oldEnd > prefixLength &&
    newEnd > prefixLength &&
    oldLineTexts[oldEnd - 1] === newLineTexts[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }
  const addedLines = [];
  const removedLines = [];
  if (prefixLength === oldEnd && prefixLength === newEnd) return { addedLines, removedLines };

  const steps = findShortestEdit(
    oldLineTexts.slice(prefixLength, oldEnd),
    newLineTexts.slice(prefixLength, newEnd),
  );
  if (!steps) {
    for (let line = prefixLength; line < newEnd; line++) addedLines.push(line);
    if (oldEnd > prefixLength && newEnd === prefixLength) removedLines.push(prefixLength);
    return { addedLines, removedLines };
  }
  for (const step of steps) {
    if (step.isInsertion) addedLines.push(prefixLength + step.newIndex);
    else removedLines.push(prefixLength + step.newIndex);
  }
  const addedLineSet = new Set(addedLines);
  return { addedLines, removedLines: [...new Set(removedLines)].filter((line) => !addedLineSet.has(line)) };
}

function findShortestEdit(oldLineTexts, newLineTexts) {
  const oldCount = oldLineTexts.length;
  const newCount = newLineTexts.length;
  const maximumEditCount = oldCount + newCount;
  if (maximumEditCount > maximumDiffLines) return null;
  const diagonalOffset = maximumEditCount + 1;
  const furthestX = new Int32Array(2 * maximumEditCount + 3);
  const trace = [];
  for (let depth = 0; depth <= Math.min(maximumEditCount, maximumDiffDepth); depth++) {
    trace.push({
      startIndex: diagonalOffset - depth - 1,
      furthestValues: furthestX.slice(diagonalOffset - depth - 1, diagonalOffset + depth + 2),
    });
    for (let diagonal = -depth; diagonal <= depth; diagonal += 2) {
      let x =
        diagonal === -depth ||
        (diagonal !== depth && furthestX[diagonalOffset + diagonal - 1] < furthestX[diagonalOffset + diagonal + 1])
          ? furthestX[diagonalOffset + diagonal + 1]
          : furthestX[diagonalOffset + diagonal - 1] + 1;
      let y = x - diagonal;
      while (x < oldCount && y < newCount && oldLineTexts[x] === newLineTexts[y]) {
        x++;
        y++;
      }
      furthestX[diagonalOffset + diagonal] = x;
      if (x >= oldCount && y >= newCount) return backtrack(trace, diagonalOffset, oldCount, newCount);
    }
  }
  return null;
}

function backtrack(trace, diagonalOffset, oldCount, newCount) {
  const steps = [];
  let x = oldCount;
  let y = newCount;
  for (let depth = trace.length - 1; depth > 0; depth--) {
    const traceEntry = trace[depth];
    const readFurthestX = (requestedDiagonal) =>
      traceEntry.furthestValues[diagonalOffset + requestedDiagonal - traceEntry.startIndex];
    const diagonal = x - y;
    const previousDiagonal =
      diagonal === -depth || (diagonal !== depth && readFurthestX(diagonal - 1) < readFurthestX(diagonal + 1))
        ? diagonal + 1
        : diagonal - 1;
    const previousX = readFurthestX(previousDiagonal);
    const previousY = previousX - previousDiagonal;
    steps.push({ isInsertion: previousDiagonal === diagonal + 1, newIndex: previousY });
    x = previousX;
    y = previousY;
  }
  return steps;
}

function refreshDecorations() {
  for (const editor of vscode.window.visibleTextEditors) {
    const uriKey = editor.document.uri.toString();
    const lastDocumentLine = editor.document.lineCount - 1;
    const addedRanges = [];
    const removedRanges = [];
    const removedAfterRanges = [];
    for (const request of requests) {
      if (request.isResolved || request.isClosed || request.uri.toString() !== uriKey) continue;
      for (const line of request.addedLines) {
        if (line <= lastDocumentLine) addedRanges.push(new vscode.Range(line, 0, line, 0));
      }
      for (const line of request.removedLines) {
        if (line > lastDocumentLine) removedAfterRanges.push(new vscode.Range(lastDocumentLine, 0, lastDocumentLine, 0));
        else removedRanges.push(new vscode.Range(line, 0, line, 0));
      }
    }
    editor.setDecorations(addedDecoration, addedRanges);
    editor.setDecorations(removedDecoration, removedRanges);
    editor.setDecorations(removedAfterDecoration, removedAfterRanges);
  }
}

function keep(request) {
  if (!request || request.isResolved) return;
  request.resolution = 'Änderung behalten.';
  resolveChanges(request);
  codeLensChangeEmitter.fire();
}

function resolveChanges(request) {
  request.isResolved = true;
  request.addedLines = [];
  request.removedLines = [];
  snapshots.delete(request.id);
  refreshDecorations();
}

async function discard(request) {
  if (!request || request.isResolved) return;
  const document = await vscode.workspace.openTextDocument(request.uri);
  if (document.isDirty || request.finalText === undefined || document.getText() !== request.finalText) {
    vscode.window.showWarningMessage(
      'Die Datei wurde seit Claudes Antwort geändert. Zurücksetzen würde diese Änderungen löschen, deshalb öffnet sich stattdessen der Vergleich.',
    );
    await openDiff(request);
    return;
  }
  const confirmation = 'Zurücksetzen';
  const choice = await vscode.window.showWarningMessage(
    `${path.basename(request.uri.fsPath)} auf den Stand vor dieser Anfrage zurücksetzen? Andere Dateien bleiben unverändert.`,
    { modal: true },
    confirmation,
  );
  if (choice !== confirmation) return;
  const workspaceEdit = new vscode.WorkspaceEdit();
  workspaceEdit.replace(
    request.uri,
    new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
    request.snapshot,
  );
  if (!(await vscode.workspace.applyEdit(workspaceEdit))) {
    vscode.window.showErrorMessage('Zurücksetzen fehlgeschlagen.');
    return;
  }
  await document.save();
  request.resolution = 'Änderung verworfen.';
  resolveChanges(request);
  codeLensChangeEmitter.fire();
}

async function openDiff(request) {
  if (!request || request.isResolved) return;
  const snapshotUri = vscode.Uri.from({ scheme: snapshotScheme, path: request.uri.path, query: request.id });
  await vscode.commands.executeCommand(
    'vscode.diff',
    snapshotUri,
    request.uri,
    `${path.basename(request.uri.fsPath)} (vor Claude ↔ jetzt)`,
  );
}

function close(request) {
  if (!request) return;
  request.isClosed = true;
  request.isHoverArmed = false;
  clearTimeout(request.pollTimer);
  resolveChanges(request);
  const index = requests.indexOf(request);
  if (index >= 0) requests.splice(index, 1);
  codeLensChangeEmitter.fire();
}

// Hook-Ereignisse

function scheduleEventPoll() {
  if (isEventPollingStopped) return;
  eventTimer = setTimeout(() => {
    pollEvents()
      .catch(() => undefined)
      .finally(scheduleEventPoll);
  }, eventPollIntervalMilliseconds);
}

async function pollEvents() {
  let fileStats;
  try {
    fileStats = await fileSystem.promises.stat(getEventsFilePath());
  } catch {
    eventOffset = 0;
    return;
  }
  if (eventOffset === undefined) {
    eventOffset = fileStats.size;
    return;
  }
  if (fileStats.size < eventOffset) eventOffset = 0;
  if (fileStats.size === eventOffset) return;
  const fileHandle = await fileSystem.promises.open(getEventsFilePath(), 'r');
  let newEventsText;
  try {
    const buffer = Buffer.alloc(fileStats.size - eventOffset);
    await fileHandle.read(buffer, 0, buffer.length, eventOffset);
    const lastNewlineIndex = buffer.lastIndexOf(newlineByte);
    if (lastNewlineIndex < 0) return;
    eventOffset += lastNewlineIndex + 1;
    newEventsText = buffer.subarray(0, lastNewlineIndex).toString('utf8');
  } finally {
    await fileHandle.close();
  }
  for (const line of newEventsText.split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    handleClaudeEvent(event);
  }
}

/** Gibt den Pfad der Ereignisdatei zurück, in die hooks/notify.sh schreibt */
function getEventsFilePath() {
  return path.join(operatingSystem.homedir(), '.claude-inline', 'events.jsonl');
}

function handleClaudeEvent(event) {
  const configuration = vscode.workspace.getConfiguration('claudeInline');
  const payload = event && event.payload;
  if (!payload || !belongsToWorkspace(payload.cwd)) return;
  const inlineRequest = findRequestOfSession(payload.session_id);
  let notificationText;
  let soundPath;
  if (event.event === 'stop') {
    if (inlineRequest) return;
    if (!configuration.get('notifyOnFinish')) return;
    if (Date.now() - lastAnswerFinishedAt < recentAnswerWindowMilliseconds) return;
    notificationText = 'Claude ist fertig.';
    soundPath = finishSound;
  } else if (event.event === 'permission' || event.event === 'notification') {
    const notificationType = payload.notification_type;
    if (
      event.event === 'notification' &&
      notificationType &&
      notificationType !== 'permission_prompt' &&
      notificationType !== 'elicitation_dialog'
    ) {
      return;
    }
    if (inlineRequest) {
      inlineRequest.isPermissionPending = true;
      codeLensChangeEmitter.fire();
      return;
    }
    if (!configuration.get('notifyOnAttention')) return;
    const payloadMessage = typeof payload.message === 'string' ? payload.message : '';
    notificationText = `Claude wartet auf eine Freigabe oder Eingabe${payloadMessage ? `: ${payloadMessage}` : '.'}`;
    soundPath = attentionSound;
  } else {
    return;
  }

  if (!vscode.window.state.focused) {
    notifyOutside(notificationText, soundPath);
    return;
  }
  const terminal = findNotificationTerminal();
  if (terminal && isUserInTerminal(terminal)) return;
  if (
    configuration.get('notificationSound') &&
    process.platform === 'darwin' &&
    (!terminal || vscode.window.activeTerminal !== terminal)
  ) {
    runQuietly('afplay', [soundPath]);
  }
  const action = terminal ? 'Zum Terminal' : undefined;
  const messagePromise = action
    ? vscode.window.showInformationMessage(notificationText, action)
    : vscode.window.showInformationMessage(notificationText);
  messagePromise.then((choice) => {
    if (choice === action && terminal) terminal.show(false);
  });
}

function belongsToWorkspace(folderPath) {
  if (typeof folderPath !== 'string') return false;
  return (vscode.workspace.workspaceFolders || []).some((workspaceFolder) => {
    const rootPath = workspaceFolder.uri.fsPath;
    return folderPath === rootPath || folderPath.startsWith(rootPath + path.sep);
  });
}

/** Sucht die laufende, nicht geschlossene Anfrage zur Claude-Session [sessionId] */
function findRequestOfSession(sessionId) {
  if (typeof sessionId !== 'string') return undefined;
  return requests.find((request) => !request.isDone && !request.isClosed && getSessionId(request) === sessionId);
}

/** Gibt die Session-ID der Anfrage zurück, also den Namen ihres Transkripts ohne Endung */
function getSessionId(request) {
  return request.tracker && request.tracker.file ? path.basename(request.tracker.file, '.jsonl') : undefined;
}

function notifyOutside(notificationText, soundPath) {
  if (process.platform !== 'darwin') return;
  if (vscode.workspace.getConfiguration('claudeInline').get('notificationSound')) runQuietly('afplay', [soundPath]);
  runQuietly('osascript', [
    '-e',
    'on run arguments',
    '-e',
    'display notification (item 1 of arguments) with title "Claude Code"',
    '-e',
    'end run',
    notificationText,
  ]);
}

function runQuietly(command, commandArguments) {
  try {
    execFile(command, commandArguments, () => undefined);
  } catch {
    return;
  }
}

function findNotificationTerminal() {
  const terminals = vscode.window.terminals;
  if (chosenTerminal && terminals.includes(chosenTerminal)) return chosenTerminal;
  const activeTerminal = vscode.window.activeTerminal;
  if (activeTerminal && isClaudeTerminal(activeTerminal)) return activeTerminal;
  const claudeTerminals = terminals.filter(isClaudeTerminal);
  return claudeTerminals.length === 1 ? claudeTerminals[0] : undefined;
}

function isUserInTerminal(terminal) {
  if (vscode.window.activeTerminal !== terminal) return false;
  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (activeTab && activeTab.input instanceof vscode.TabInputTerminal) return true;
  return !vscode.window.activeTextEditor;
}

module.exports = { activate, deactivate };
