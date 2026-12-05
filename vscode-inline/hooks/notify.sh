#!/bin/sh
folder="$HOME/.claude-inline" # Ordner für die Ereignisse der Erweiterung
events_file="$folder/events.jsonl" # Ereignisdatei, eine JSON-Zeile je Hook-Aufruf
mkdir -p "$folder" 2>/dev/null || exit 0
payload=$(cat | tr -d '\n\r') # Hook-JSON von stdin ohne Zeilenumbrüche
if [ -z "$payload" ]; then
  payload=null
fi
if [ -f "$events_file" ] && [ "$(wc -c < "$events_file")" -gt 1000000 ]; then
  mv -f "$events_file" "$events_file.old" 2>/dev/null
fi
temporary_file=$(mktemp "$folder/.event.XXXXXX" 2>/dev/null) || exit 0 # Zwischendatei für die neue Zeile
printf '{"event":"%s","time":%s,"payload":%s}\n' "$1" "$(date +%s)" "$payload" > "$temporary_file"
cat "$temporary_file" >> "$events_file" 2>/dev/null
rm -f "$temporary_file"
exit 0
