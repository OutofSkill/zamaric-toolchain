# Claude Inline (VS-Code-Erweiterung)

Fragen und Änderungswünsche zu markiertem Code an die laufende Claude-Code-Sitzung im integrierten Terminal schicken. Die Antwort erscheint als Popup an der markierten Stelle, Änderungen an der Datei werden im Editor hervorgehoben.

## Einrichten

1. In VS Code die Befehlspalette öffnen und **Developer: Install Extension from Location…** ausführen.
2. Diesen Ordner (`zamaric-toolchain/vscode-inline`) wählen, danach **Developer: Reload Window**.
3. Claude Code im integrierten Terminal von VS Code starten.

Nach Änderungen am Code der Erweiterung reicht **Developer: Reload Window**.

Die Zeilen über dem Code sind CodeLens: `editor.codeLens` muss an sein (Standard).

### Hinweise „fertig“ / „wartet auf dich“ (empfohlen)

Dafür in `~/.claude/settings.json` unter `hooks` drei Einträge ergänzen (bestehende Hooks behalten):

```json
"Stop": [
  { "hooks": [{ "type": "command", "command": "sh /Users/phil_ps/Developer/zamaric-toolchain/vscode-inline/hooks/notify.sh stop" }] }
],
"PermissionRequest": [
  { "hooks": [{ "type": "command", "command": "sh /Users/phil_ps/Developer/zamaric-toolchain/vscode-inline/hooks/notify.sh permission" }] }
],
"Notification": [
  { "matcher": "permission_prompt|elicitation_dialog", "hooks": [{ "type": "command", "command": "sh /Users/phil_ps/Developer/zamaric-toolchain/vscode-inline/hooks/notify.sh notification" }] }
]
```

Das Skript hängt jedes Ereignis als Zeile an `~/.claude-inline/events.jsonl` (ab 1 MB wird nach `events.jsonl.old` rotiert) und gibt nichts aus, entscheidet also keine Freigabe. Die Erweiterung liest die Datei und zeigt nur Ereignisse aus Sitzungen dieses Workspaces: im Vordergrund eine Meldung mit „Zum Terminal“, im Hintergrund eine macOS-Mitteilung. Standardmäßig aus; einschalten über `claudeInline.notifyOnFinish` („fertig“) und `claudeInline.notifyOnAttention` („wartet auf dich“), einen Ton dazu über `claudeInline.notificationSound`. Die Zeile über dem Code („Claude wartet im Terminal auf dich“) erscheint unabhängig davon.

Ohne diese Hooks erkennt die Erweiterung Freigabe-Abfragen während einer Inline-Frage nicht; nur Rückfragen per Umfrage (AskUserQuestion) werden dann als „wartet“ angezeigt.

## Bedienung

- Code markieren (ohne Markierung gilt die aktuelle Zeile), **Cmd+I** drücken. Oben öffnet sich ein Eingabefeld, **Enter** sendet.
- Über der markierten Stelle zeigt eine Zeile den Stand („Claude arbeitet …“). Ist die Antwort da und steht der Cursor noch sichtbar in der Markierung, öffnet sie sich als Popup, ohne den Fokus zu wechseln; sonst kommt eine Meldung mit „Anzeigen“, oder über **Claude: Antwort anzeigen**. Das Popup lässt sich am Rand größer ziehen.
- Eine neue Frage auf eine Stelle mit noch offenen Änderungen lässt die alte Anfrage stehen (Behalten/Verwerfen bleiben möglich).
- Hat Claude die Datei geändert, sind die Zeilen grün hinterlegt, gelöschte Stellen haben eine rote Linie. Darüber: **Behalten**, **Verwerfen** (setzt nur diese Datei auf den Stand vor der Anfrage zurück; wurde sie seit der Antwort weiter geändert, öffnet sich stattdessen der Vergleich), **Vergleich**, **Schließen**.
- Nachfragen: einfach erneut Cmd+I, die Frage geht in dieselbe Claude-Sitzung.
- Gesendet wird nur in ein Terminal, in dem Claude Code läuft: erkannt über die Prozessliste (`ps`, ein `claude`-Prozess unter der Shell des Terminals), sonst über die Shell-Integration von VS Code oder den Terminal-Namen. Ist das nicht eindeutig, fragt die Erweiterung einmal nach; ändern mit **Claude Inline: Terminal wählen** oder der Einstellung `claudeInline.terminalName`. Ist Claude dort beendet, wird nicht mehr hineingetippt.
- Wartet Claude im Terminal auf eine Rückfrage oder Freigabe, zeigt die Zeile über dem Code „Claude wartet im Terminal auf dich“ (Klick springt ins Terminal), dazu einmal eine Meldung.
- Arbeitet Claude gerade oder wartet auf eine Freigabe, fragt die Erweiterung vor dem Senden nach, damit der Text nicht in eine offene Abfrage getippt wird.

## Aufbau

```
Editor ── Cmd+I ──► Eingabefeld (showInputBox), Enter
   │                    │
   │                    ▼
   │        Terminal.sendText:  "[inline:<id>] <Pfad> Zeilen a-b: <Frage> (Hinweis zum Antwortformat)" + Enter
   │                    │
   │                    ▼
   │        Claude Code im integrierten Terminal (normale Sitzung, eigenes Modell und eigene Regeln)
   │                    │ schreibt sein Gesprächsprotokoll
   │                    ▼
   │        ~/.claude/projects/<Projekt>/<Sitzung>.jsonl
   │                    │ alle 500 ms neue Zeilen lesen, Zeile mit <id> suchen,
   │                    │ danach Text-Antworten und Edit/Write-Aufrufe sammeln bis end_turn
   ▼                    ▼
CodeLens (Stand, Behalten/Verwerfen) · Hover-Popup (Antwort) · Hervorhebung ◄── Zeilenvergleich (Myers) vorher ↔ jetzt
```

- In normalem VS Code dürfen Erweiterungen kein eigenes Fenster in den Editor setzen (nur mit einer experimentellen API in VS Code Insiders). Deshalb Eingabefeld oben, Antwort als Hover, Aktionen als CodeLens.
- Kein offizieller Weg: Das Format der Protokolldatei ist nicht dokumentiert und kann sich mit Updates von Claude Code ändern. Dann passt `processLine` in `extension.js` nicht mehr.
- Ist Claude beim Senden beschäftigt, wird die Nachricht wie getippter Text eingereiht. Die Antwort kann dann Text aus der laufenden Aufgabe enthalten.
- Zeilenumbrüche in der Frage werden zu Leerzeichen, weil Enter im Terminal sofort absendet.
- Die Datei wird vor dem Senden gespeichert, damit Claude den aktuellen Stand liest.
