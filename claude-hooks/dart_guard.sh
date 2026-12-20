#!/bin/sh
/usr/bin/jq '
  (.tool_input.file_path // "") as $path
  | (.tool_input.new_string // .tool_input.content // "") as $text
  | if ($path | test("^/Users/phil_ps/Developer/zamaric/lib/.*\\.dart$") | not) then empty
    else
      [
        (if ($text | test("\\bshowDialog\\b")) then "showDialog -> showSystemDialog/showSystemConfirmation" else empty end),
        (if ($text | test("\\bStadiumBorder\\b")) then "StadiumBorder -> CapsuleBorder/capsuleOf()" else empty end),
        (if ($text | test("\\bClipRRect\\b")) then "ClipRRect -> G2-Form (RoundedSuperellipseBorder, CapsuleBorder)" else empty end)
      ] as $findings
      | if ($findings | length) == 0 then empty
        else {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: ("Gesperrt laut CLAUDE.md (Feste Bau-Regeln): " + ($findings | join("; ")) + ". Geht es nicht anders, Phil fragen statt umgehen.")
          }
        }
        end
    end
'
