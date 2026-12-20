#!/bin/sh
RULE=$(/usr/bin/sed -n 's/^> \(BASH RULE.*\)$/\1/p' /Users/phil_ps/Developer/zamaric/CLAUDE.md) # Shell-Regel für Agenten
if [ -z "$RULE" ]; then
  echo "subagent_rules.sh: BASH RULE nicht in CLAUDE.md gefunden" >&2
  exit 2
fi
/usr/bin/jq -n --arg rule "$RULE" '{
  hookSpecificOutput: {
    hookEventName: "SubagentStart",
    additionalContext: $rule
  }
}'
