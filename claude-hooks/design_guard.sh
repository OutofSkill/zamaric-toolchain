#!/bin/sh
INPUT=$(cat)
IS_DESIGN=$(printf '%s' "$INPUT" | /usr/bin/jq -r '
  (.tool_input.scriptPath // "") + " " + (.tool_input.script // "") + " " + (.tool_input.name // "")
  | test("app-design")')
if [ "$IS_DESIGN" != "true" ]; then
  exit 0
fi
IS_CONTINUATION=$(printf '%s' "$INPUT" | /usr/bin/jq -r '
  (.tool_input.args // {}) as $a
  | ($a | type) == "object" and (
      $a.followUpRound == true
      or $a.refinement == true
      or (($a.previousWorkDirectory // "") != "")
      or (($a.workDirectory // "") | test("round[0-9]"))
    )')
if [ "$IS_CONTINUATION" != "true" ]; then
  cat <<'EOF'
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"Design-Lauf (viele Agenten, viele Tokens). Nur bestaetigen, wenn es ein NEUES Thema ist. Baut es auf einer frueheren Runde auf: ablehnen, dann macht ein einzelner Agent eine Fassung."}}
EOF
  exit 0
fi
cat <<'EOF'
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Gesperrt (Phil, 11.12.2026): Ein Design, das auf einer frueheren Runde aufbaut, wird nicht als Design-Workflow gestartet. Stattdessen pro Thema EIN Agent: gewaehlte Variante + Phils Aenderungen + bestaetigte Funde -> eine Fassung, hoechstens 6 Zustaende, kurze unabhaengige Pruefung."}}
EOF
exit 0
