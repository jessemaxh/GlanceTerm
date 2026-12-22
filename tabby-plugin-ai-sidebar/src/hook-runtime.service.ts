import { Injectable } from '@angular/core'
import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

import { SHARED_CODEX_LOG_MAX_BYTES } from './codex-routing'

/**
 * Embedded POSIX-sh hook handler — written to `~/.glanceterm/handlers/glanceterm-hook.sh`
 * on macOS / Linux. The platform-specific runtime path is picked at install time
 * (see `handlerInvocation()`).
 *
 * Contract — invoked by an AI agent's hook system:
 *   stdin  : the agent's JSON event payload (Claude format today)
 *   $1     : the agent identifier ("claude", "codex", "gemini", …)
 *   env    : GLANCETERM_TAB_ID is inherited from the spawning Tabby shell
 *
 * Output: APPENDS one NDJSON line per event to `~/.glanceterm/hooks/<TAB_ID>.log`.
 * Always exits 0 — failed status writes must not stall the agent's main loop.
 *
 * Why append-only (was: overwrite-single-file `<TAB_ID>.json` + atomic rename):
 *   Claude fires multiple hook events for one tool invocation within
 *   milliseconds — PreToolUse → PermissionRequest for permission-gated tools,
 *   PreToolUse → PostToolUse for sub-100ms tools like Read/Glob. fs.watch
 *   coalesces rapid writes on macOS (FSEvents has a ~10ms latency window)
 *   and sometimes on Linux too, so the watcher's single-file read used to
 *   see ONLY the last event in such bursts — silently dropping any earlier
 *   PreToolUse's tool_name (sidebar needs it to render `working · Bash`
 *   inline) and any same-second SubagentStop pair (subagent counter would
 *   stick one too high). Append-only lets the watcher read every event in
 *   the order it fired, by tracking a byte offset per file.
 *
 * Hardening notes (carried over from the overwrite-pattern handler):
 *   - Extracted fields are run through `tr -d '\\\000-\037'` to strip
 *     backslashes + every ASCII control byte (0x00-0x1F, the full RFC 8259
 *     forbidden range for JSON strings); without this a malicious cwd /
 *     matcher containing `\` or a literal control character would produce
 *     unparseable JSON that the watcher silently drops (issue C1 in the
 *     v0.2 review).
 *   - If `GLANCETERM_TAB_ID` is missing/empty/"unknown", exit silently instead
 *     of writing to `hooks/unknown.log` — that file would otherwise grow
 *     forever with every pre-injection Claude session's events and never
 *     match a real tab (issue M3).
 */
const HANDLER_SH = `#!/bin/sh
# GlanceTerm hook handler (POSIX) — see hook-runtime.service.ts for the contract.
# DO NOT EDIT BY HAND — regenerated on every GlanceTerm launch.
set -u

# Restrict mode of every file we create here to 0600. Both the per-tab
# NDJSON log and the auto-approve audit log contain tool names and cwds
# (and, in the audit log, every command Claude was permitted to run); on
# multi-user hosts the default umask 022 leaves them world-readable.
# Setting it at the top covers all later >> redirections without per-call
# chmod fiddling. The flag-file write (in the Angular service) is already
# 0600 via fs.writeFile mode.
umask 077

AGENT="\${1:-unknown}"
# Tab id resolution. All agents inherit GLANCETERM_TAB_ID into the hook env, so
# the env read below is the primary (and usually only) path — including Gemini:
# gemini-cli runs hooks via \`bash -c\`/PowerShell with the FULL inherited env
# (source-confirmed; "sanitization" is opt-in and off by default), so the var
# is present here. As belt-and-braces, Gemini's installed command also appends
# the id as a 2nd arg (the shell expands it from gemini's env), which we use
# ONLY when the env var is somehow absent (e.g. a future build that sanitizes).
# An arg that arrives as an unexpanded literal (still containing '$', i.e. a
# shell that didn't expand it) is ignored so we never make a garbage-named log.
TAB_ID="\${GLANCETERM_TAB_ID:-}"
if [ -z "$TAB_ID" ]; then
    _arg="\${2:-}"
    case "$_arg" in
        ''|*'$'*) : ;;            # empty or unexpanded placeholder → ignore
        *) TAB_ID="$_arg" ;;      # a real id (UUID never contains '$')
    esac
fi

# Read and discard whatever is left on stdin. EVERY exit path must consume
# the whole payload: the agent writes it into a pipe, and if we exit with it
# unread the pipe closes under the writer, which fails with EPIPE. A small
# payload usually fits in the pipe buffer so this only bites when we exit
# before the write lands (it surfaced as an intermittent CI failure); a large
# one — a big tool_response, or anything past our 1 MiB cap — fails every time.
drain_stdin () { cat >/dev/null 2>&1; }

# No env var / arg = pre-injection session (started before GlanceTerm) or a tab
# we can't attribute. Emit nothing rather than poisoning a shared "unknown.json".
# Codex is the exception: a codex hook can run inside codex's shared background
# server, whose environment is that of whatever started it (possibly outside
# GlanceTerm, so no tab id at all). Its line still names a session that a tab
# may be showing, so it goes to the shared codex log below and HookWatcher
# routes it by session id.
[ "$TAB_ID" = "unknown" ] && TAB_ID=""
if [ -z "$TAB_ID" ] && [ "$AGENT" != "codex" ]; then drain_stdin; exit 0; fi

STATE_DIR="\${HOME}/.glanceterm/hooks"
mkdir -p "$STATE_DIR" 2>/dev/null || { drain_stdin; exit 0; }

# Cap stdin at 1 MiB so a runaway agent can't blow up our memory, then drain
# the rest so the writer isn't left holding a closed pipe.
PAYLOAD=$(head -c 1048576)
drain_stdin
# Empty-stdin default \`{}\` — without this, an agent that fires the hook
# with no payload would let the wrapper-JSON writer in the relay branch
# emit \`{"tab_id":"X","payload":}\` which is invalid JSON, the JS-side
# parser drops it silently, and the handler then polls for 25 min with
# no chance of getting a verdict.
[ -z "\$PAYLOAD" ] && PAYLOAD='{}'

# Cheap field extraction without jq. Values are user-supplied: sed's [^"]*
# class blocks injected quotes, then tr strips backslashes + ASCII control
# bytes so a literal backslash or newline in the payload cannot break the
# JSON we emit downstream.
# tr range \\000-\\037 covers ALL ASCII control bytes (NUL through US, i.e. all
# RFC 8259 forbidden chars in JSON strings) plus the literal backslash. An
# earlier draft listed only \\000-\\031 and let 0x1A-0x1F (SUB/ESC/FS/GS/RS/US)
# through — those bytes pass the sed regex but break JSON.parse downstream,
# making the watcher silently drop the event.
SAN='tr -d "\\\\\\\\\\000-\\037"'

# Field extraction uses grep -o "key":"val" | head -1 rather than a greedy
# sed regex. The earlier sed pattern (.*"tool_name".*) matches the LAST
# occurrence of the key on the line — fine for fields Claude only ever puts at
# the top level (event/session_id/cwd) but broken for tool_name once a Task
# subagent's free-form tool_response content contains a literal
# "tool_name":"..." substring on PostToolUse, which would mis-classify the
# event and corrupt the in-flight counter. grep -o emits each match on its
# own line; head -1 takes the FIRST one, which in Claude top-level-keys-
# first payload order is the real top-level field.
#
# IMPORTANT: $1 is interpolated INTO the grep regex without escaping. All
# call sites pass static identifiers (lowercase + underscore) so this is
# safe today; if you add a caller, pass only [a-z_]+ keys — anything with
# a regex metacharacter would silently match nested fields.
extract () {
    printf '%s' "$PAYLOAD" \\
        | grep -o "\\"$1\\"[[:space:]]*:[[:space:]]*\\"[^\\"]*\\"" \\
        | head -1 \\
        | sed -n 's/.*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' \\
        | eval "$SAN"
}

EVENT=$(extract hook_event_name)
SESSION_ID=$(extract session_id)
MATCHER=$(extract matcher)
# SessionStart \`source\` — "startup" | "resume" | "clear" | "compact". Only the
# \`compact\` value matters downstream: a post-compaction SessionStart is a
# mid-turn continuation (the agent keeps working), NOT a fresh idle session, so
# HookWatcher must NOT flip the row to idle/"ready" on it. Scoped to SessionStart
# so a nested "source" key inside some tool's payload can't leak in on other
# events. Empty on every non-SessionStart event / agents that don't send it.
SOURCE=""
if [ "\$EVENT" = "SessionStart" ]; then SOURCE=$(extract source); fi
# Active model slug. Codex sends a top-level "model" on EVERY hook event
# (live); Claude sends it only on SessionStart. Empty for events/agents that
# don't carry it — HookWatcher keeps the last non-empty value, so a one-shot
# SessionStart model sticks. (Gemini nests it under llm_request on BeforeModel
# which we don't subscribe to, so it stays empty here — see feature-matrix.)
MODEL=$(extract model)
# tool_name only present on PreToolUse / PostToolUse payloads. We need it to
# know which PreToolUse events spawn a subagent (tool_name = "Task" on older
# Claude Code, "Agent" on current) vs every other tool — only those bump the
# subagent in-flight counter that keeps the row at 'working' across main-agent
# Stop. See hook-watcher.service.ts processEvent() for the match.
TOOL_NAME=$(extract tool_name)
CWD=$(extract cwd)
# transcript_path is the absolute path to Claude's own .jsonl transcript file.
# Authoritative — Claude knows where it writes; reconstructing it from cwd is
# unsafe because the file lives at the directory where \`claude\` was launched
# (project root), not the agent's current cwd if it has cd'd into a subdir.
# Used by tabby-plugin-mobile-bridge's TranscriptTailerService.
TRANSCRIPT_PATH=$(extract transcript_path)
TS=$(date +%s)

# Codex question tools: request_user_input_async (codex keeps working while the
# question waits in its TUI) and request_user_input (the tool call blocks on
# the answer). HookWatcher shows a badge for them, keyed on the event and tool
# name; here we only read how many questions there are and the first few
# question texts (hover text). Codex-only, these two tools only, so no other
# line pays for it. The payload is walked character by character in awk —
# the same approach as the background_tasks list below — from the FIRST
# "tool_input" key: in codex's payload every field before tool_input is a
# plain string (or a list of strings), and a copy inside a string is escaped
# (\\"tool_input\\") and cannot match. Inside it, only the "questions" array of
# the tool_input object itself counts, and per entry only its own "title"
# (async tool) or "question" (blocking tool) key. Escapes in a text are
# flattened (\\" becomes ', the others a space) and quotes/backslashes cannot
# survive, so the result is safe inside the JSON line. Each text is cut at 120
# bytes and then backed off to a whole UTF-8 character; at most 3 are kept, the
# count is capped at 99 (the walk stops there). Anything unexpected → count 0,
# no texts.
# Every byte tool here runs under LC_ALL=C: the texts are UTF-8 (often CJK) and
# a cut can leave a partial character, on which BSD tr in a UTF-8 locale fails
# ("Illegal byte sequence") and truncates the result. Only the first 64 KiB of
# the payload is walked — this runs inside codex's synchronous tool hooks, and
# a character walk in BSD awk slows down sharply on long input; the questions
# sit near the start of tool_input.
Q_COUNT=0
Q_TITLES='[]'
if [ "\$AGENT" = "codex" ] && { [ "\$EVENT" = "PreToolUse" ] || [ "\$EVENT" = "PostToolUse" ]; }; then
    case "\$TOOL_NAME" in
        request_user_input_async|request_user_input)
            _QKEY=title
            [ "\$TOOL_NAME" = "request_user_input" ] && _QKEY=question
            _Q=$(printf '%s' "\$PAYLOAD" | LC_ALL=C head -c 65536 | LC_ALL=C tr '\\n\\r\\t' '   ' \\
                | LC_ALL=C awk -v want="\$_QKEY" -v C80="$(printf '\\200')" -v CC0="$(printf '\\300')" -v CE0="$(printf '\\340')" -v CF0="$(printf '\\360')" '
                BEGIN { BS = sprintf("%c", 92); DQ = sprintf("%c", 34); SQ = sprintf("%c", 39) }
                # Drop a UTF-8 character the byte cut left incomplete. Bytes
                # compare unsigned under LC_ALL=C: 0x80-0xBF continue a
                # character, 0xC0+ lead one of 2 (C0), 3 (E0) or 4 (F0) bytes.
                function wholechars(t,   n, k, b, need) {
                    n = length(t); k = 0
                    while (k < n) { b = substr(t, n - k, 1); if (b >= C80 && b < CC0) k++; else break }
                    if (k >= n) return ""
                    b = substr(t, n - k, 1)
                    if (b < CC0) return substr(t, 1, n - k)
                    need = (b >= CF0) ? 4 : (b >= CE0) ? 3 : 2
                    if (k + 1 < need) return substr(t, 1, n - k - 1)
                    return t
                }
                {
                    s = $0; n = length(s)
                    p = index(s, DQ "tool_input" DQ)
                    if (!p) exit
                    lv = 0; instr = 0; tok = ""; havetok = 0; key = ""; keylv = -1; expectval = 0
                    qlv = 0; olv = 0; cnt = 0; nt = 0; title = ""; out = ""
                    for (i = p + 12; i <= n; i++) {
                        c = substr(s, i, 1)
                        if (instr) {
                            if (c == BS) {
                                i++; d = substr(s, i, 1)
                                if (d == "u") { i += 4; c = " " }
                                else if (d == DQ) c = SQ
                                else if (d == "/") c = "/"
                                else c = " "
                            } else if (c == DQ) {
                                instr = 0
                                if (expectval) {
                                    if (olv && keylv == olv && key == want && title == "") title = wholechars(tok)
                                    expectval = 0
                                } else havetok = 1
                                continue
                            }
                            if (length(tok) < 120) tok = tok c
                            continue
                        }
                        if (c == DQ) { instr = 1; tok = ""; continue }
                        if (c == " ") continue
                        if (lv == 0) { if (c == ":") continue; if (c != "{") exit; lv = 1; continue }
                        if (c == ":") { if (havetok) { key = tok; keylv = lv; expectval = 1 }; havetok = 0; continue }
                        if (c == ",") { expectval = 0; havetok = 0; continue }
                        if (c == "{" || c == "[") {
                            if (c == "[" && expectval && lv == 1 && keylv == 1 && key == "questions" && !qlv) qlv = lv + 1
                            else if (c == "{" && qlv && lv == qlv) { cnt++; olv = lv + 1; title = "" }
                            expectval = 0; havetok = 0; lv++
                            continue
                        }
                        if (c == "}" || c == "]") {
                            if (c == "}" && olv && lv == olv) {
                                if (nt < 3 && title != "") { out = out (nt ? "," : "") DQ title DQ; nt++ }
                                olv = 0
                                if (cnt >= 99 && nt >= 3) break
                            }
                            lv--; expectval = 0; havetok = 0
                            if ((qlv && lv < qlv) || lv <= 0) break
                            continue
                        }
                    }
                    if (cnt > 99) cnt = 99
                    printf "%d [%s]", cnt, out
                    exit
                }' 2>/dev/null | LC_ALL=C tr -d '\\000-\\037')
            _QC="\${_Q%% *}"
            _QT="\${_Q#* }"
            case "\$_QC" in
                ''|*[!0-9]*) : ;;
                *)
                    case "\$_QT" in
                        '['*']') Q_COUNT="\$_QC"; Q_TITLES="\$_QT" ;;
                    esac
                    ;;
            esac
            ;;
    esac
fi

# Where a codex hook runs: "daemon" = inside codex's shared background server
# (\`codex app-server …\`), whose GLANCETERM_TAB_ID is that of the tab — if any —
# that STARTED the server, not of the tab showing this session; "inproc" = inside
# the codex process itself (\`codex --no-daemon\`, \`codex exec\`, older codex),
# whose environment is the tab's own; "" = could not tell (no codex ancestor
# found within a few levels, or ps failed) or not codex. Codex runs a hook as
# \`$SHELL -lc <command>\`, so the codex process is our parent or grandparent.
# Decided by argv WORDS of that process: argv[0]'s basename must be codex, and
# its first non-option word (option values skipped) must be the subcommand
# app-server. Codex-only, so other agents pay for no ps call.
CODEX_HOST=""
if [ "\$AGENT" = "codex" ]; then
    _P="\$PPID"
    _I=0
    while [ "\$_I" -lt 4 ]; do
        case "\$_P" in ''|0|1|*[!0-9]*) break ;; esac
        _ROW=$(ps -o ppid= -o args= -p "\$_P" 2>/dev/null | head -1)
        [ -z "\$_ROW" ] && break
        _R=$(printf '%s\\n' "\$_ROW" | awk '{
            n = split($2, parts, "/"); b = tolower(parts[n])
            if (b != "codex" && b != "codex.exe") { print "next " $1; exit }
            sub_cmd = ""
            for (i = 3; i <= NF; i++) {
                w = $i
                if (w == "--") break
                if (w == "-c" || w == "--config" || w == "-m" || w == "--model" || w == "-p" || w == "--profile" || w == "-s" || w == "--sandbox" || w == "-a" || w == "--ask-for-approval" || w == "-C" || w == "--cd" || w == "-i" || w == "--image" || w == "--add-dir" || w == "--local-provider" || w == "--env" || w == "--remote" || w == "--remote-auth-token-env") { i++; continue }
                if (substr(w, 1, 1) == "-") continue
                sub_cmd = w; break
            }
            print (sub_cmd == "app-server" ? "daemon" : "inproc")
        }')
        case "\$_R" in
            daemon|inproc) CODEX_HOST="\$_R"; break ;;
            'next '*) _P="\${_R#next }" ;;
            *) break ;;
        esac
        _I=$((_I + 1))
    done
fi

# Subagent identity fields. Source of truth for the id-based pairing in
# hook-watcher.service.ts — see processEvent() and the AGENT_ID lifecycle
# notes there.
#
#   agent_id        present at TOP LEVEL on every hook event that fires inside
#                   a subagent's own turn (subagent's PreToolUse/PostToolUse,
#                   subagent's SubagentStop). Absent on the main agent's own
#                   events. We use it as the "which subagent is this for"
#                   key and as a passive liveness signal: any hook event with
#                   agent_id=X proves subagent X is still running, so we add
#                   X to the live set even without seeing an explicit spawn.
#   agent_type      present alongside agent_id ("general-purpose", "Explore",
#                   etc.). Mostly informational — kept so the sidebar can show
#                   "Reviewing… (Explore)" instead of just "working".
#   spawn_agent_id  extracted from PostToolUse(Agent)'s tool_response.agentId —
#                   that's where Claude returns the id of a freshly-launched
#                   subagent. Authoritative spawn signal: the moment we read
#                   it, that id is live. Note the camelCase: top-level
#                   subagent fields are snake_case (agent_id) and the nested
#                   tool_response from the Agent tool uses camelCase
#                   (agentId). \`extract\` matches on key literal so the two
#                   don't collide.
AGENT_ID=$(extract agent_id)
AGENT_TYPE=$(extract agent_type)
SPAWN_AGENT_ID=""
# The finished foreground agent's id goes in a field of its own, which changes
# no count: HookWatcher's drift detector reads it to recognise that agent's
# tool calls (all logged before this line) instead of calling it "never
# spawned".
FG_DONE_AGENT_ID=""
if [ "\$EVENT" = "PostToolUse" ] && [ "\$TOOL_NAME" = "Agent" ]; then
    # A FOREGROUND agent (web-fetch runs this way) blocks the main agent, so its
    # PostToolUse(Agent) arrives when it has already FINISHED, with status
    # "completed" — and Claude fires no SubagentStop for it (16 of 16 on a real
    # machine, 2026-12-14). Reporting it as a spawn would add an id nothing ever
    # removes: the row stays on "working" with an agent badge until the session
    # ends. Only an agent still running (status "async_launched") is a spawn.
    # Read inside the tool_response slice only — same scoping as SendMessage
    # below; quotes inside the prompt or report are escaped and cannot match.
    AGENT_STATUS=$(printf '%s' "\$PAYLOAD" | tr '\\n' ' ' \\
        | grep -o '"tool_response".*' \\
        | grep -o '"status"[[:space:]]*:[[:space:]]*"[^"]*"' \\
        | head -1)
    case "\$AGENT_STATUS" in
        *'"completed"') FG_DONE_AGENT_ID=$(extract agentId) ;;
        *) SPAWN_AGENT_ID=$(extract agentId) ;;
    esac
fi

# SendMessage resume signal. When the main agent SendMessages a backgrounded
# subagent whose previous task already finished, Claude "resumes it from
# transcript in the background" — the subagent runs again, but this goes
# through the SendMessage tool, NOT the Agent tool, so NO spawn_agent_id fires
# and the id would never enter HookWatcher's in-flight set. The row then drops
# to idle/"ready" while the subagent works (observed: one Agent-tool spawn but
# several SubagentStops as the same id is re-messaged over a session). Capture
# the target id (tool_input.to) as an authoritative spawn ONLY when the result
# confirms an actual resume. The alternative result "Message queued for
# delivery ... at its next tool round" means the agent was ALREADY active
# (already counted) — we must NOT add on it, so we gate on the resume phrase.
# The matching SubagentStop(agent_id=to) drains it via the normal stop path,
# so no TTL/eviction is needed (unlike the removed passive-liveness path).
#
# SECURITY-CRITICAL SCOPING: match the resume phrase ONLY inside the tool
# RESULT, never the whole payload. tool_input.message is main-agent free text;
# if the phrase there could trigger the add, any SendMessage whose message
# happens to contain that sentence (while the real result is "Message queued"
# or an error for a terminated target) would emit resumed_agent_id → an id in
# the in-flight set with NO decrement path (resume bypasses the tombstone, no
# TTL) = the orphan leak this whole design exists to prevent. So: flatten
# newlines (a pretty-printed tool_response would otherwise span lines), then
# keep only the slice from the real "tool_response" key onward. tool_input
# precedes it in payload order and is dropped; a message-embedded literal
# "tool_response" is backslash-escaped (\\"tool_response\\") and can't match the
# unescaped key pattern. Absent tool_response → empty slice → safe no-match.
#
# VERSION-FRAGILE: keys off Claude's English result phrase. If Anthropic
# rewords it, the resume simply stops being counted — a safe-fail back to the
# pre-fix under-count, never a leak or a stuck badge. \`to\` is [a-z]+ so it is
# safe to pass to \`extract\` (see the regex-interpolation caveat there); the
# real tool_input.to is the FIRST "to":"…" in the payload (message-embedded
# occurrences are backslash-escaped and don't match), which \`head -1\` takes.
#
# CURRENT Claude returns a structured result instead, and the phrase above
# appears in only a minority of resumes. Surveyed across every SendMessage
# result on a real machine:
#   117  "Resuming agent <id>"                                      resumedAgentId
#    58  "had no active task; resumed from transcript in the bg…"   resumedAgentId
#    15  "was stopped (completed); resumed it in the background…"   resumedAgentId
#     6  "was stopped (failed); resumed it in the background…"      resumedAgentId
#    41  "Message queued for delivery to <id> at its next round."   (absent)
# So \`resumedAgentId\` is present exactly when a resume happened and absent on
# the queued case — the same discriminator the phrase was standing in for, but
# structured rather than English prose. The phrase matched 58 of 196 resumes;
# the rest left the row reading "ready" while the subagent worked.
#
# It is also the RIGHT id. tool_input.to can be a NAME ("vidmate-research"),
# while the matching SubagentStop carries the hex agent_id — so adding \`to\` put
# an id in the set that no stop could ever drain. resumedAgentId is the hex id.
#
# Same security scoping as above: read ONLY inside the tool_response slice. An
# escaped occurrence inside a string (\\"resumedAgentId\\") cannot match
# the unescaped key pattern. Falls back to the phrase for older Claude.
RESUMED_AGENT_ID=""
SM_RESULT=""
if [ "\$EVENT" = "PostToolUse" ] && [ "\$TOOL_NAME" = "SendMessage" ]; then
    RESP=$(printf '%s' "\$PAYLOAD" | tr '\\n' ' ' | grep -o '"tool_response".*')
    RESUMED_AGENT_ID=$(printf '%s' "\$RESP" \\
        | grep -o '"resumedAgentId"[[:space:]]*:[[:space:]]*"[^"]*"' \\
        | head -1 \\
        | sed -n 's/.*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' \\
        | eval "\$SAN")
    if [ -z "\$RESUMED_AGENT_ID" ] && printf '%s' "\$RESP" | grep -q 'resumed from transcript in the background'; then
        RESUMED_AGENT_ID=$(extract to)
    fi
    # Drift signal. Classify every SendMessage result so a FUTURE format change
    # shows up as "unknown" in the log the day it ships, instead of surfacing
    # weeks later as rows that silently read "ready". HookWatcher logs it.
    if [ -n "\$RESUMED_AGENT_ID" ]; then
        SM_RESULT=resumed
    elif printf '%s' "\$RESP" | grep -q 'Message queued'; then
        SM_RESULT=queued
    elif printf '%s' "\$RESP" | grep -qE '"success"[[:space:]]*:[[:space:]]*false'; then
        SM_RESULT=error
    elif [ -n "\$RESP" ]; then
        SM_RESULT=unknown
    fi
fi

# Monitor task lifecycle. Claude's footer reads "N shell, M monitor": shell
# is bg-Bash count (already captured via BG above), monitor is the live
# Monitor-tool task count, decremented when TaskStop fires for that id.
# Hooks expose both events but with the id nested under tool_response /
# tool_input respectively; we extract both casings (camelCase for nested
# tool_response per the agentId precedent, snake_case for tool_input per
# the run_in_background precedent) and fall back to the other if the first
# casing returns empty — costs us one extra grep per Monitor / TaskStop
# event, buys us robustness against any future field-naming drift.
MONITOR_TASK_ID=""
# Monitor's own give-up deadline (tool_input.timeout_ms). HookWatcher
# stamps the live-monitor id with start+timeout so it self-evicts —
# Claude fires no hook when a monitor ends naturally, so without this
# bound a completed monitor would inflate the "M monitor" badge until the
# next session. Number-valued, so \`extract\` (string-only) can't read it;
# grep the digits directly. Prefer tool_response.timeoutMs (camelCase — the
# value the Monitor ACTUALLY uses, including its default like 3600000), and
# fall back to tool_input.timeout_ms (snake — only what the agent passed, and
# absent whenever the agent omits an explicit timeout). Scoped to
# PostToolUse(Monitor). A wrong default here mis-bounds the live-monitor TTL.
MONITOR_TIMEOUT_MS=0
if [ "\$EVENT" = "PostToolUse" ] && [ "\$TOOL_NAME" = "Monitor" ]; then
    MONITOR_TASK_ID=$(extract taskId)
    if [ -z "\$MONITOR_TASK_ID" ]; then
        MONITOR_TASK_ID=$(extract task_id)
    fi
    MONITOR_TIMEOUT_MS=$(printf '%s' "\$PAYLOAD" \\
        | grep -oE '"timeoutMs"[[:space:]]*:[[:space:]]*[0-9]+' \\
        | head -1 \\
        | grep -oE '[0-9]+$')
    if [ -z "\$MONITOR_TIMEOUT_MS" ]; then
        MONITOR_TIMEOUT_MS=$(printf '%s' "\$PAYLOAD" \\
            | grep -oE '"timeout_ms"[[:space:]]*:[[:space:]]*[0-9]+' \\
            | head -1 \\
            | grep -oE '[0-9]+$')
    fi
    [ -z "\$MONITOR_TIMEOUT_MS" ] && MONITOR_TIMEOUT_MS=0
fi
STOP_TASK_ID=""
# Both hooks of the call: an agent can start one more tool between the two, and
# that line lands after the first.
if [ "\$TOOL_NAME" = "TaskStop" ] && { [ "\$EVENT" = "PreToolUse" ] || [ "\$EVENT" = "PostToolUse" ]; }; then
    STOP_TASK_ID=$(extract task_id)
    if [ -z "\$STOP_TASK_ID" ]; then
        STOP_TASK_ID=$(extract taskId)
    fi
fi
# Claude can also end an agent itself, e.g. when the auto mode check keeps
# failing. No SubagentStop fires for that (0 of 6 killed agents, 2026-12-14); the
# only sign is the notice it hands the main agent as a prompt:
#   <task-notification>\\n<task-id>ID</task-id>...<status>killed</status>...
# The prompt must START with the notice, and only the part before <summary> is
# read, so quoting one in a message does nothing. Other statuses are left alone:
# those agents did fire their stop, and may be working again by now.
NOTICE_TASK_ID=""
NOTICE_STATUS=""
if [ "\$EVENT" = "UserPromptSubmit" ]; then
    NOTICE=$(printf '%s' "\$PAYLOAD" | tr '\\n' ' ' \\
        | grep -o '"prompt"[[:space:]]*:[[:space:]]*"<task-notification>.*' \\
        | sed 's/<summary>.*//')
    case "\$NOTICE" in
        *'<status>killed</status>'*)
            STOP_TASK_ID=$(printf '%s' "\$NOTICE" \\
                | grep -oE '<task-id>[A-Za-z0-9_-]+</task-id>' | head -1 \\
                | sed 's/<[^>]*>//g')
            ;;
    esac
    # The same notice is also how Claude reports that a background shell has
    # ended: <task-id> is the id PostToolUse(Bash) returned as backgroundTaskId
    # (see BG_TASK_ID below) and <status> is completed / failed / killed.
    # Captured for every status, under their own names, so that stop_task_id
    # keeps meaning "ended from outside" — a completed notice for an AGENT id
    # must not read as that agent being killed. Only the two envelope tags are
    # read; the summary, which is prose, is cut off above.
    # Only the FIRST <task-id> is kept. Every notice seen so far names one task;
    # should Claude ever batch several into one prompt, the rest are not closed
    # here and fall back to the next stop's list of running tasks or the TTL —
    # never to a wrong close. Same in the PowerShell handler.
    if [ -n "\$NOTICE" ]; then
        NOTICE_TASK_ID=$(printf '%s' "\$NOTICE" \\
            | grep -oE '<task-id>[A-Za-z0-9_-]+</task-id>' | head -1 \\
            | sed 's/<[^>]*>//g')
        NOTICE_STATUS=$(printf '%s' "\$NOTICE" \\
            | grep -oE '<status>[a-z_]+</status>' | head -1 \\
            | sed 's/<[^>]*>//g')
    fi
fi

# Background-shell indicator: set BG=1 when this is a PreToolUse for the
# Bash tool with tool_input.run_in_background == true. Used downstream by
# TabMonitor to definitively credit a new child PID as a backgrounded
# shell (bypassing the persistence-time heuristic, which is fallback-only
# for agents we don't have hook adapters for).
#
# Pure-sh JSON parsing is not worth the code weight here — Claude emits
# well-formed JSON, and the literal pattern is unique enough across the
# documented hook payload schema that a grep is reliable. If a future
# Claude version embeds the substring inside something other than the
# tool_input field we'd over-count, but the only known location for the
# key in Claude's hook payloads IS tool_input.
#
# Also set on the matching PostToolUse (tool_input is repeated there), so the
# line that carries bg_task_id below says whether the agent ASKED for a
# background shell (bg=1) or Claude moved a foreground one there (bg=0).
BG=0
if [ "\$TOOL_NAME" = "Bash" ] && { [ "\$EVENT" = "PreToolUse" ] || [ "\$EVENT" = "PostToolUse" ]; }; then
    # The shell's own pattern match first: an ordinary Bash call, which has
    # neither key, then starts no extra process here or in the block below.
    case "\$PAYLOAD" in *'"run_in_background"'*)
        if printf '%s' "\$PAYLOAD" | grep -qE '"run_in_background"[[:space:]]*:[[:space:]]*true'; then
            BG=1
        fi
        ;;
    esac
fi

# Background shell identity. Every Bash call that ends up in the background
# returns tool_response.backgroundTaskId — both when the agent asked for it
# (run_in_background) and when Claude moved a foreground command there itself
# because it outran its timeout (the result then also has timedOutAfterMs; a
# subagent's foreground calls are capped at 180 s). The second kind has no
# run_in_background, so before this field it was invisible here: a subagent
# could end its turn "waiting on its own background work" and the row read
# "ready". Verified on Claude Code 2.1.347 for the main agent and for a
# subagent, whose line also carries its agent_id.
#
# Same scoping as resumedAgentId: read ONLY inside the tool_response slice, so
# a tool_input key of that name is ignored, and a copy quoted in the command or
# its output is escaped and cannot match. The id itself is [A-Za-z0-9_-]+.
BG_TASK_ID=""
if [ "\$EVENT" = "PostToolUse" ] && [ "\$TOOL_NAME" = "Bash" ]; then
    case "\$PAYLOAD" in *'"backgroundTaskId"'*)
        BG_TASK_ID=$(printf '%s' "\$PAYLOAD" | tr '\\n' ' ' \\
            | grep -o '"tool_response".*' \\
            | grep -oE '"backgroundTaskId"[[:space:]]*:[[:space:]]*"[A-Za-z0-9_-]+"' \\
            | head -1 \\
            | sed -n 's/.*:[[:space:]]*"\\([^"]*\\)".*/\\1/p')
        ;;
    esac
fi

# What is still running in the background, as Claude itself lists it. Stop and
# SubagentStop carry a top-level array for the whole session:
#   "background_tasks":[{"id":"b61jwc6od","type":"shell","status":"running",…},
#                       {"id":"a07388ce…","type":"subagent","status":"running",…}]
# It is the only sign that a SUBAGENT's background shell has ended — Claude
# sends no notice for that to any hook; the shell's id is simply missing from
# the next list. HookWatcher closes the tasks it tracks that are not listed.
#
# TASKS_REPORTED=1 means "the whole list was read and LIVE_TASK_IDS is every
# running task on it" — possibly none. It stays 0 whenever that cannot be
# said, and HookWatcher then closes nothing on this line, because a partial
# list would close shells that are still running:
#   - the key is absent (older Claude);
#   - the array never closes — the payload was cut at the 1 MiB cap above,
#     which a long last_assistant_message can do;
#   - a running entry has no usable id or type;
#   - there are more than 40 running tasks (keeps the record small).
# An entry that is not running is skipped, so a list of only finished tasks
# reports "nothing running".
#
# The array is walked character by character in awk, tracking strings and
# nesting, so the order of an entry's keys does not matter and text inside a
# string (description, command — all agent-controlled) is never read as
# structure. The walk starts at the first top-level-looking key: a copy inside
# last_assistant_message is escaped (\\"background_tasks\\") and cannot match.
# An id listed here that is not a task HookWatcher tracks does nothing.
TASKS_REPORTED=0
LIVE_TASK_IDS=""
if [ "\$EVENT" = "Stop" ] || [ "\$EVENT" = "SubagentStop" ]; then
    case "\$PAYLOAD" in *'"background_tasks"'*)
        TASK_LIST=$(printf '%s' "\$PAYLOAD" | tr '\\n' ' ' \\
            | grep -o '"background_tasks"[[:space:]]*:[[:space:]]*\\[.*' \\
            | awk '{
                s = $0; n = length(s)
                depth = 0; instr = 0; done = 0; bad = 0; nid = 0; ids = ""
                want = ""; key = ""; tok = ""; id = ""; type = ""; status = ""
                for (i = index(s, "[") + 1; i <= n; i++) {
                    c = substr(s, i, 1)
                    if (instr) {
                        if (c == "\\\\") { tok = tok "\\\\"; i++; continue }
                        if (c != "\\"") { tok = tok c; continue }
                        instr = 0
                        if (depth == 1 && want == "key") { key = tok }
                        if (depth == 1 && want == "value") {
                            if (key == "id") { id = tok }
                            if (key == "type") { type = tok }
                            if (key == "status") { status = tok }
                            want = ""
                        }
                        continue
                    }
                    if (c == "\\"") { instr = 1; tok = ""; continue }
                    if (c == "{" || c == "[") {
                        depth++
                        if (depth == 1) { want = "key"; id = ""; type = ""; status = "" }
                        continue
                    }
                    if (c == "}" || c == "]") {
                        if (depth == 0) { done = 1; break }
                        depth--
                        if (depth == 0 && status == "running") {
                            if (id ~ /^[A-Za-z0-9_-]+$/ && type ~ /^[a-z_]+$/) {
                                nid++
                                ids = ids (ids == "" ? "" : ",") id
                            } else {
                                bad = 1
                            }
                        }
                        continue
                    }
                    if (depth == 1 && c == ":") { want = "value" }
                    if (depth == 1 && c == ",") { want = "key" }
                }
                if (done && !bad && nid <= 40) { printf "ok %s", ids }
            }')
        case "\$TASK_LIST" in
            'ok '*)
                TASKS_REPORTED=1
                LIVE_TASK_IDS="\${TASK_LIST#ok }"
                ;;
        esac
        ;;
    esac
fi

# User-interrupted tool calls surface on PostToolUse as
# tool_response.interrupted=true. Claude may not fire Stop after this path,
# so preserve the bit for HookWatcher instead of leaving the tab stuck working.
#
# Match is scoped two ways to avoid false positives where the literal
# string "interrupted":true appears elsewhere in the payload:
#   1. \`"tool_response"\` must appear in the payload at all — gates against
#      payloads that don't have a tool_response field surfacing the flag.
#   2. The \`"interrupted"\` token must be preceded by a legal JSON key
#      boundary ({, ',', or whitespace). A stdout / command echo of the
#      literal \`"interrupted":true\` would be JSON-escaped as
#      \\"interrupted\\":true, where the preceding char is a backslash —
#      that fails the \`[{,[:space:]]\` guard and is therefore ignored.
# Residual risk: a custom hook tool whose tool_input contains an
# "interrupted":true field at the legal-key position would still match.
# Documented; PowerShell handler does the JSON-typed equivalent.
INTERRUPTED=0
if [ "\$EVENT" = "PostToolUse" ]; then
    if printf '%s' "\$PAYLOAD" | grep -qE '"tool_response"[[:space:]]*:' \\
       && printf '%s' "\$PAYLOAD" | grep -qE '[{,[:space:]]"interrupted"[[:space:]]*:[[:space:]]*true'; then
        INTERRUPTED=1
    fi
fi

# Pre-resolve the auto-approve decision BEFORE writing the per-tab .log line.
# A PermissionRequest that we are about to grant instantly (auto-approve on)
# must NOT read as \`needs_permission\` in the sidebar: the tool runs the moment
# we emit the allow, but the next status-changing event (PostToolUse) only
# lands when the tool finishes — which for a long command is 1-2 min later. So
# we stamp the logged event with \`auto_approved:1\` and HookWatcher maps it to
# \`working\` instead of \`needs_permission\`.
#
# Read the flag ONCE here and reuse it in the grant branch below: reading it
# twice would let a flag toggle between the two reads desync the marker from
# the actual decision (e.g. stamp working but then NOT grant → row says working
# while the agent is really blocked on a local prompt). The guard mirrors the
# grant branch exactly — same agents, same AskUserQuestion exclusion — so we
# never stamp an event we wouldn't also auto-grant.
# The tab a permission prompt belongs to (auto-approve, relay, audit). Normally
# this tab. A codex hook run by the shared background server carries the id of
# whatever started that server — possibly a terminal outside GlanceTerm, or
# another tab — so it is granted / relayed ONLY for a session HookWatcher has
# bound structurally to an open tab: hooks/codex-bound/<session_id> holds
# "<tab id> <expiry epoch>", refreshed by the watcher while the binding lasts.
# The session id must be a plain [A-Za-z0-9_-] word before it is used in a
# path; the file's tab id must be UUID-shaped and its expiry in the future.
GRANT_TAB="\$TAB_ID"
if [ "\$CODEX_HOST" = "daemon" ]; then
    GRANT_TAB=""
    case "\$SESSION_ID" in
        ''|*[!A-Za-z0-9_-]*) : ;;
        *)
            _BOUND=$(head -c 128 "\$STATE_DIR/codex-bound/\$SESSION_ID" 2>/dev/null)
            _BTAB="\${_BOUND%% *}"
            _BEXP="\${_BOUND#* }"
            case "\$_BTAB" in
                *[!0-9a-fA-F-]*|'') : ;;
                *)
                    case "\$_BEXP" in
                        ''|*[!0-9]*) : ;;
                        *) [ "\$_BEXP" -ge "\$TS" ] && [ "\${#_BTAB}" -eq 36 ] && GRANT_TAB="\$_BTAB" ;;
                    esac
                    ;;
            esac
            ;;
    esac
fi

AUTO_APPROVED=0
if [ -n "\$GRANT_TAB" ] && { [ "\$AGENT" = "claude" ] || [ "\$AGENT" = "codex" ]; } && [ "\$EVENT" = "PermissionRequest" ] && [ "\$TOOL_NAME" != "AskUserQuestion" ]; then
    if [ "\$(head -c 1 "\${HOME}/.glanceterm/auto-approve.flag" 2>/dev/null)" = "1" ]; then
        AUTO_APPROVED=1
    fi
fi

# IMPORTANT — write the per-tab .log line HERE (before any PermissionRequest
# handling) so HookWatcher sees the event immediately, not 25 minutes later
# when relay polling resolves. Without this, a tab sitting in permission-
# relay limbo would show no "needs permission" state in the sidebar.
OUT="\$STATE_DIR/\$TAB_ID.log"
# Codex lines whose tab id cannot be trusted — hosted by the shared background
# server, or with no tab id at all — go to ONE shared log instead. HookWatcher
# reads it and routes each line by session id (see routeSharedCodexLine), and
# keeps it bounded by rotating it. Writing them to <TAB_ID>.log instead would
# file them under the tab that started the server, which may be closed.
if [ "\$AGENT" = "codex" ] && { [ "\$CODEX_HOST" = "daemon" ] || [ -z "\$TAB_ID" ]; }; then
    OUT="\$STATE_DIR/codex-daemon.log"
fi
# Append one newline-terminated JSON record. POSIX \`>>\` opens the file with
# O_APPEND, which guarantees the write goes to current EOF; for writes
# ≤ PIPE_BUF (4 KiB+ on macOS / Linux) the write is atomic with respect to
# other concurrent appenders. Our records are a few hundred bytes (the list of
# live task ids is capped at 40) — well under the limit — so two handler
# processes firing simultaneously cannot interleave bytes mid-record.
# Pid of the claude process that fired this event. Claude exports CLAUDE_PID
# into every hook's environment (the same env it gives its Bash tool). A NESTED
# claude — one the tab's own agent launched, e.g. \`claude -p\` from a Bash
# tool — inherits this tab's GLANCETERM_TAB_ID, so its events land in this
# tab's log; its pid is how HookWatcher tells them apart from the tab owner's.
# Digits only, else empty (older Claude, other agents) → today's behaviour.
CLAUDE_PID_FIELD=""
case "\${CLAUDE_PID:-}" in
    ''|*[!0-9]*) : ;;
    *) CLAUDE_PID_FIELD="\${CLAUDE_PID}" ;;
esac

printf '{"tab_id":"%s","agent":"%s","event":"%s","matcher":"%s","tool_name":"%s","session_id":"%s","cwd":"%s","transcript_path":"%s","ts":%s,"bg":%s,"interrupted":%s,"agent_id":"%s","agent_type":"%s","spawn_agent_id":"%s","resumed_agent_id":"%s","monitor_task_id":"%s","monitor_timeout_ms":%s,"stop_task_id":"%s","model":"%s","auto_approved":%s,"source":"%s","sm_result":"%s","claude_pid":"%s","bg_task_id":"%s","notice_task_id":"%s","notice_status":"%s","tasks_reported":%s,"live_task_ids":"%s","fg_done_agent_id":"%s","codex_host":"%s","q_count":%s,"q_titles":%s}\\n' \\
    "\$TAB_ID" "\$AGENT" "\$EVENT" "\$MATCHER" "\$TOOL_NAME" "\$SESSION_ID" "\$CWD" "\$TRANSCRIPT_PATH" "\$TS" "\$BG" "\$INTERRUPTED" "\$AGENT_ID" "\$AGENT_TYPE" "\$SPAWN_AGENT_ID" "\$RESUMED_AGENT_ID" "\$MONITOR_TASK_ID" "\$MONITOR_TIMEOUT_MS" "\$STOP_TASK_ID" "\$MODEL" "\$AUTO_APPROVED" "\$SOURCE" "\$SM_RESULT" "\$CLAUDE_PID_FIELD" "\$BG_TASK_ID" "\$NOTICE_TASK_ID" "\$NOTICE_STATUS" "\$TASKS_REPORTED" "\$LIVE_TASK_IDS" "\$FG_DONE_AGENT_ID" "\$CODEX_HOST" "\$Q_COUNT" "\$Q_TITLES" \\
    >> "\$OUT" 2>/dev/null

# Bound the shared codex log while nothing reads it (GlanceTerm closed): past
# the cap, rename it to .1 (replacing the previous one). Readers never rename;
# they follow the rename by inode (HookWatcher.ingestSharedCodex).
if [ "\$OUT" = "\$STATE_DIR/codex-daemon.log" ]; then
    _SZ=$(wc -c < "\$OUT" 2>/dev/null | tr -d ' ')
    case "\$_SZ" in
        ''|*[!0-9]*) : ;;
        *) [ "\$_SZ" -gt ${SHARED_CODEX_LOG_MAX_BYTES} ] && mv -f "\$OUT" "\$OUT.1" 2>/dev/null ;;
    esac
fi

# From here on (auto-approve grant, relay, audit) the prompt's tab is GRANT_TAB.
# None (no tab id, or a shared-server line of an unbound session): logged only;
# the agent shows its own approval prompt.
TAB_ID="\$GRANT_TAB"
[ -z "\$TAB_ID" ] && exit 0

# Auto-approve permission prompts (Claude + Codex). When the user has
# explicitly enabled the feature via the sidebar toggle, AutoApproveService
# writes "1" to ~/.glanceterm/auto-approve.flag; when disabled, "0". On a
# PermissionRequest, emit the allow-decision JSON. Both Claude and Codex read
# the hook's stdout for PermissionRequest and honor the SAME shape
# (hookSpecificOutput.decision.behavior = "allow") — Codex added this in
# PR #17563 (2026-04), verified against codex-rs source. For all other events /
# agents / when flag is 0, emit nothing — the agent's normal approval flow runs.
# (Note: the JSON we emit carries ONLY "behavior" — no updatedInput/
# updatedPermissions/interrupt, which Codex rejects fail-closed.) Each grant is
# appended to ~/.glanceterm/auto-approve.log (tab-separated: ts, tab_id,
# tool_name, cwd) so a user can review what was auto-approved after the fact.
# \`head -c 1\` deliberately reads only ONE byte: tolerates a trailing newline
# in the flag file (most editors add one) without an extra \`tr -d\`.
#
# Precedence (decided 2026-06-08): auto-approve short-circuits — if it
# fires, the relay branch never runs and the phone never sees this
# request. Two independent switches; users can have any combination.
#
# EXCLUDE AskUserQuestion: it is a multiple-choice question, not a yes/no
# permission — the tool's RESULT is whichever option the user picks. An
# auto "allow" (or a relayed allow/deny) runs it with NO selection, so the
# agent gets an empty answer and the turn either dies ("no answer") or
# silently proceeds on a wrong default. We emit nothing for it: the agent then
# shows its interactive A/B/C selector and the user actually chooses, and
# the sidebar row stays needs_permission ("needs you") until they do. It's a
# Claude tool name; harmless to also guard for Codex. Add any other
# selection-class tools to the guard below as they surface.
if { [ "\$AGENT" = "claude" ] || [ "\$AGENT" = "codex" ]; } && [ "\$EVENT" = "PermissionRequest" ] && [ "\$TOOL_NAME" != "AskUserQuestion" ]; then
    # AUTO_APPROVED was resolved above from a single read of auto-approve.flag
    # (reused here so the logged \`auto_approved\` marker and this grant decision
    # can never disagree). RELAY_FLAG is read fresh — it only matters on the
    # else branch, where a stale read is harmless.
    RELAY_FLAG=$(head -c 1 "\${HOME}/.glanceterm/permission-relay.flag" 2>/dev/null)
    if [ "\$AUTO_APPROVED" = "1" ]; then
        printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}\\n'
        printf '%s\\t%s\\t%s\\t%s\\n' "\$TS" "\$TAB_ID" "\$TOOL_NAME" "\$CWD" \\
            >> "\${HOME}/.glanceterm/auto-approve.log" 2>/dev/null
    elif [ "\$RELAY_FLAG" = "1" ]; then
        # Mint a 5-letter id from [a-km-z] — Anthropic's anti-l/I-confusion
        # alphabet, same as their official Channels plugin. The id flows
        # into the .req filename, the IM-side keyboard callback_data
        # (\`perm:allow:<id>\`), and the decision file.
        PERM_DIR="\${HOME}/.glanceterm/permissions"
        mkdir -p "\$PERM_DIR" 2>/dev/null
        PERM_ID=$(LC_ALL=C tr -dc 'a-km-z' < /dev/urandom 2>/dev/null | head -c 5)
        # Fallback if /dev/urandom is unreadable (sandbox / unusual fs);
        # awk \`rand()\` seeded with \$\$ + epoch nanos avoids the all-zero
        # collision that a constant fallback id would cause.
        if [ -z "\$PERM_ID" ]; then
            PERM_ID=$(awk -v s="\$\$\${TS}" 'BEGIN{srand(s);a="abcdefghijkmnopqrstuvwxyz";o="";for(i=0;i<5;i++)o=o substr(a,int(rand()*25)+1,1);print o}')
        fi
        REQ_FILE="\$PERM_DIR/\$PERM_ID.req"
        DEC_FILE="\$PERM_DIR/\$PERM_ID.decision"
        # Wrapper JSON: \`{"tab_id":"...","payload":<raw>}\`. tab_id is
        # outside payload so JS-side can route to the right tab without
        # heuristics (cwd / session_id matching is unreliable when the
        # user has several tabs in the same dir). PAYLOAD is itself a
        # JSON object so embedding it after \`"payload":\` yields a valid
        # outer JSON document.
        printf '{"tab_id":"%s","payload":%s}' "\$TAB_ID" "\$PAYLOAD" > "\$REQ_FILE" 2>/dev/null
        # Poll for the decision file. 15000 × 0.1 s = ~25 min ceiling —
        # safety net for a forgotten request. Claude's own local dialog
        # is NOT shown during this poll (we own the hook); on timeout
        # we exit with no output and Claude falls back to its built-in
        # approval prompt. (A local "cancel relay, ask me here" sidebar
        # escape-hatch is in scope for mobile-bridge-v2 Block 1.5 but
        # NOT implemented in v1 — see todo-mobile-bridge-v2.md.)
        # Each iteration is one stat syscall; negligible CPU.
        PERM_I=0
        while [ "\$PERM_I" -lt 15000 ]; do
            if [ -f "\$DEC_FILE" ]; then
                DEC=$(head -c 16 "\$DEC_FILE" 2>/dev/null | tr -d '\\n\\r ')
                rm -f "\$REQ_FILE" "\$DEC_FILE" 2>/dev/null
                if [ "\$DEC" = "allow" ] || [ "\$DEC" = "deny" ]; then
                    printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"%s"}}}\\n' "\$DEC"
                    printf '%s\\t%s\\t%s\\t%s\\trelay\\t%s\\n' "\$TS" "\$TAB_ID" "\$TOOL_NAME" "\$CWD" "\$DEC" \\
                        >> "\${HOME}/.glanceterm/permission-relay.log" 2>/dev/null
                else
                    # \"cancel\" or anything else: exit silent, Claude's local dialog handles it.
                    printf '%s\\t%s\\t%s\\t%s\\trelay\\tcancel\\n' "\$TS" "\$TAB_ID" "\$TOOL_NAME" "\$CWD" \\
                        >> "\${HOME}/.glanceterm/permission-relay.log" 2>/dev/null
                fi
                break
            fi
            sleep 0.1
            PERM_I=$((PERM_I + 1))
        done
        if [ "\$PERM_I" -ge 15000 ]; then
            rm -f "\$REQ_FILE" 2>/dev/null
            printf '%s\\t%s\\t%s\\t%s\\trelay\\ttimeout\\n' "\$TS" "\$TAB_ID" "\$TOOL_NAME" "\$CWD" \\
                >> "\${HOME}/.glanceterm/permission-relay.log" 2>/dev/null
        fi
    fi
fi

# Per-tab .log already written above; nothing else to do.
exit 0
`

/**
 * Embedded PowerShell hook handler — written to
 * `%USERPROFILE%\\.glanceterm\\handlers\\glanceterm-hook.ps1` on Windows.
 * Invoked via `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <path> <agent>`
 * which sidesteps the system-wide execution policy without modifying it.
 *
 * Same contract as HANDLER_SH; PowerShell handles the JSON parsing natively
 * via ConvertFrom-Json, which is more robust than the sh regex extraction.
 */
const HANDLER_PS1 = `# GlanceTerm hook handler (Windows / PowerShell) — see hook-runtime.service.ts.
# DO NOT EDIT BY HAND — regenerated on every GlanceTerm launch.
param([string]$Agent = "unknown", [string]$TabIdArg = "")
$ErrorActionPreference = "SilentlyContinue"

# Tab id: env var for Claude/Codex (inherited into the hook env); for Gemini
# (sanitized env) the installed hook command passes the id as a 2nd arg, which
# gemini expands from "$GLANCETERM_TAB_ID" against its own process env. Ignore
# an unexpanded placeholder (still contains '$') so we don't make a garbage log.
$tabId = $env:GLANCETERM_TAB_ID
if (-not $tabId) {
    if ($TabIdArg -and ($TabIdArg -notmatch '\\$')) { $tabId = $TabIdArg }
}
# No env var / arg = pre-injection session; can't attribute, so silently exit
# rather than writing to a shared "unknown.json" the watcher would have to
# disambiguate later.
# Consume stdin before exiting, or the agent's write fails with a broken pipe
# — see drain_stdin in HANDLER_SH.
# Codex is the exception — see HANDLER_SH: its line goes to the shared codex log.
if ($tabId -eq "unknown") { $tabId = "" }
if (-not $tabId -and $Agent -ne "codex") { [Console]::In.ReadToEnd() | Out-Null; exit 0 }

$stateDir = Join-Path $env:USERPROFILE ".glanceterm\\hooks"
New-Item -ItemType Directory -Path $stateDir -Force | Out-Null

# Read stdin and cap at 1 MiB so a runaway agent can't blow up memory.
$payload = [Console]::In.ReadToEnd()
if ($payload.Length -gt 1048576) { $payload = $payload.Substring(0, 1048576) }
# Empty-stdin default '{}' — see HANDLER_SH for the rationale (wrapper-
# JSON validity in the relay branch).
if ([string]::IsNullOrEmpty($payload)) { $payload = '{}' }

# Native JSON parse — much cleaner than the sh regex approach.
try { $json = $payload | ConvertFrom-Json } catch { exit 0 }

# Claude's matcher can be a string OR an object. We only persist the string
# form, since the only matcher our adapter currently looks at is the
# permission_prompt|elicitation_dialog one (always a string).
$matcher = ""
if ($json.matcher -and ($json.matcher -is [string])) { $matcher = [string]$json.matcher }

# tool_name only present on PreToolUse / PostToolUse — see the sh handler
# comment for the rationale (Task subagent in-flight counter).
$toolName = ""
if ($json.tool_name -and ($json.tool_name -is [string])) { $toolName = [string]$json.tool_name }

# Codex question tools — see the Q_COUNT block in HANDLER_SH. Count of
# tool_input.questions (capped at 99) and up to 3 question texts ("title" for
# request_user_input_async, "question" for request_user_input), control
# characters flattened, each cut to 120 characters (never inside a surrogate
# pair). ConvertTo-Json escapes them when the line is written.
$qCount = 0
$qTitles = @()
$hookEvent = [string]$json.hook_event_name
if ($Agent -eq "codex" -and ($hookEvent -eq "PreToolUse" -or $hookEvent -eq "PostToolUse") -and ($toolName -eq "request_user_input_async" -or $toolName -eq "request_user_input")) {
    try {
        $qKey = $(if ($toolName -eq "request_user_input") { "question" } else { "title" })
        if ($json.tool_input -and $json.tool_input.questions) {
            $qs = @($json.tool_input.questions | Where-Object { $_ -is [System.Management.Automation.PSCustomObject] })
            $qCount = [math]::Min(99, $qs.Count)
            foreach ($q in $qs) {
                if ($qTitles.Count -ge 3) { break }
                $t = $q.$qKey
                if ($t -is [string]) {
                    $t = ($t -replace '[\\x00-\\x1f]', ' ').Trim()
                    if ($t.Length -gt 120) {
                        $cut = $(if ([char]::IsHighSurrogate($t[119])) { 119 } else { 120 })
                        $t = $t.Substring(0, $cut)
                    }
                    if ($t) { $qTitles += $t }
                }
            }
        }
    } catch { $qCount = 0; $qTitles = @() }
}

# SessionStart \`source\` — see HANDLER_SH. Only \`compact\` matters downstream
# (a post-compaction SessionStart must NOT flip the row to idle). Scoped to
# SessionStart; empty everywhere else.
$source = ""
if ([string]$json.hook_event_name -eq "SessionStart" -and $json.source -and ($json.source -is [string])) {
    $source = [string]$json.source
}

# Subagent identity — see the HANDLER_SH equivalent block for the full
# contract. PowerShell can hit nested fields directly via ConvertFrom-Json,
# so the spawn-id extraction is just $json.tool_response.agentId — no
# regex fishing in the raw payload.
$agentId = ""
if ($json.agent_id -and ($json.agent_id -is [string])) { $agentId = [string]$json.agent_id }
$agentType = ""
if ($json.agent_type -and ($json.agent_type -is [string])) { $agentType = [string]$json.agent_type }
$spawnAgentId = ""
# The finished foreground agent's id, in a field of its own that changes no
# count — see HANDLER_SH.
$fgDoneAgentId = ""
if ([string]$json.hook_event_name -eq "PostToolUse" -and $toolName -eq "Agent") {
    # status "completed" = a foreground agent that already finished, and gets no
    # SubagentStop — see HANDLER_SH.
    if ($json.tool_response -and $json.tool_response.agentId) {
        if ([string]$json.tool_response.status -ne "completed") {
            $spawnAgentId = [string]$json.tool_response.agentId
        } else {
            $fgDoneAgentId = [string]$json.tool_response.agentId
        }
    }
}

# SendMessage resume signal — see HANDLER_SH for the full rationale. Capture
# tool_input.to as an authoritative spawn ONLY when the result confirms the
# subagent actually resumed in the background (vs "Message queued" when it was
# already active). SECURITY-CRITICAL: match the phrase against tool_response
# .message ONLY — NOT the raw payload / tool_input.message (main-agent free
# text that could otherwise spoof a resume → an undrainable orphan id; see
# HANDLER_SH). Native JSON parsing scopes this precisely.
# VERSION-FRAGILE English phrase; safe-fail to the pre-fix under-count.
# Current Claude: structured tool_response.resumedAgentId, present exactly when
# the agent was resumed (absent on "Message queued") — see HANDLER_SH for the
# survey. It is also the hex id SubagentStop carries, whereas tool_input.to can
# be a name. The phrase remains as a fallback for older Claude.
$resumedAgentId = ""
$smResult = ""
if ([string]$json.hook_event_name -eq "PostToolUse" -and $toolName -eq "SendMessage") {
    if ($json.tool_response -and $json.tool_response.resumedAgentId -and ($json.tool_response.resumedAgentId -is [string])) {
        $resumedAgentId = [string]$json.tool_response.resumedAgentId
    } elseif ($json.tool_response -and $json.tool_response.message -and ([string]$json.tool_response.message).Contains("resumed from transcript in the background") -and $json.tool_input -and $json.tool_input.to) {
        $resumedAgentId = [string]$json.tool_input.to
    }
    # Drift signal — see HANDLER_SH.
    if ($resumedAgentId) { $smResult = "resumed" }
    elseif ($json.tool_response -and $json.tool_response.message -and ([string]$json.tool_response.message).Contains("Message queued")) { $smResult = "queued" }
    elseif ($json.tool_response -and $json.tool_response.success -eq $false) { $smResult = "error" }
    elseif ($json.tool_response) { $smResult = "unknown" }
}

# Monitor task lifecycle — mirror of the HANDLER_SH block. PowerShell can
# traverse nested fields directly, so we hit tool_response.taskId /
# tool_input.task_id without regex. Same dual-casing fallback: try the
# casing that matches the per-section precedent first (camelCase under
# tool_response, snake_case under tool_input), fall back to the other.
$monitorTaskId = ""
# Monitor's give-up deadline (tool_input.timeout_ms) — see HANDLER_SH for
# why HookWatcher needs it to self-evict completed monitors. Number-valued;
# default 0 when absent so HookWatcher falls back to DEFAULT_MONITOR_TTL_MS.
$monitorTimeoutMs = 0
if ([string]$json.hook_event_name -eq "PostToolUse" -and $toolName -eq "Monitor") {
    if ($json.tool_response) {
        if ($json.tool_response.taskId) {
            $monitorTaskId = [string]$json.tool_response.taskId
        } elseif ($json.tool_response.task_id) {
            $monitorTaskId = [string]$json.tool_response.task_id
        }
    }
    # Authoritative timeout is tool_response.timeoutMs (the value the Monitor
    # ACTUALLY uses, incl. its default); tool_input.timeout_ms is absent when
    # the agent omits an explicit timeout. Prefer the former, fall back to it.
    # [long] + floor for parity with HANDLER_SH's digit-truncating grep: [int]
    # is Int32 and THROWS on > ~24.8 days of ms (aborting the handler → the
    # Monitor add is lost), and rounds floats where the SH path truncates.
    if ($json.tool_response -and $json.tool_response.timeoutMs) {
        $monitorTimeoutMs = [long][math]::Floor([double]$json.tool_response.timeoutMs)
    } elseif ($json.tool_input -and $json.tool_input.timeout_ms) {
        $monitorTimeoutMs = [long][math]::Floor([double]$json.tool_input.timeout_ms)
    }
}
$stopTaskId = ""
if ([string]$json.hook_event_name -in @("PreToolUse", "PostToolUse") -and $toolName -eq "TaskStop") {
    if ($json.tool_input) {
        if ($json.tool_input.task_id) {
            $stopTaskId = [string]$json.tool_input.task_id
        } elseif ($json.tool_input.taskId) {
            $stopTaskId = [string]$json.tool_input.taskId
        }
    }
}
# An agent Claude ended itself — see HANDLER_SH. The same notice also reports
# a background shell ending; its id and status are kept for every status under
# their own names (notice_task_id / notice_status) — see HANDLER_SH.
$noticeTaskId = ""
$noticeStatus = ""
if ([string]$json.hook_event_name -eq "UserPromptSubmit" -and $json.prompt -and ([string]$json.prompt).StartsWith("<task-notification>")) {
    $notice = ([string]$json.prompt -split "<summary>")[0]
    # First <task-id> only, as in HANDLER_SH.
    if ($notice -cmatch "<task-id>([A-Za-z0-9_-]+)</task-id>") { $noticeTaskId = $Matches[1] }
    if ($notice -cmatch "<status>([a-z_]+)</status>") { $noticeStatus = $Matches[1] }
    if ($notice -match "<status>killed</status>" -and $notice -match "<task-id>([A-Za-z0-9_-]+)</task-id>") {
        $stopTaskId = $Matches[1]
    }
}

# Background-shell indicator — see HANDLER_SH for the rationale. PowerShell
# has native JSON parsing so we can read tool_input.run_in_background
# directly rather than regex-matching the raw payload.
# Also set on the matching PostToolUse, so the line carrying bg_task_id says
# whether the agent asked for the background (1) or Claude moved it there (0).
$bg = 0
if ([string]$json.hook_event_name -in @("PreToolUse", "PostToolUse") -and $toolName -eq "Bash") {
    if ($json.tool_input -and $json.tool_input.run_in_background -eq $true) {
        $bg = 1
    }
}

# Background shell identity: tool_response.backgroundTaskId, present whenever a
# Bash call ended up in the background, asked for or not — see HANDLER_SH.
# Read from tool_response only.
$bgTaskId = ""
if ([string]$json.hook_event_name -eq "PostToolUse" -and $toolName -eq "Bash") {
    if ($json.tool_response -and ($json.tool_response.backgroundTaskId -is [string]) -and ($json.tool_response.backgroundTaskId -cmatch '^[A-Za-z0-9_-]+$')) {
        $bgTaskId = [string]$json.tool_response.backgroundTaskId
    }
}

# What is still running in the background, from the top-level background_tasks
# array on Stop / SubagentStop — see HANDLER_SH for the contract, which this
# follows case for case: entries that are not running are skipped, a running
# entry without a usable id or type makes the list unreadable, and more than 40
# running ids are not reported. All comparisons are case-sensitive, as in sh.
# (A payload cut at the 1 MiB cap never gets here: it fails to parse above.)
$tasksReported = 0
$liveTaskIds = ""
if ([string]$json.hook_event_name -cin @("Stop", "SubagentStop") -and ($json.background_tasks -is [array])) {
    $liveIds = @()
    $unreadable = $false
    foreach ($t in $json.background_tasks) {
        if (-not $t -or -not ($t.status -is [string]) -or ($t.status -cne "running")) { continue }
        if (($t.id -is [string]) -and ($t.id -cmatch '^[A-Za-z0-9_-]+$') -and ($t.type -is [string]) -and ($t.type -cmatch '^[a-z_]+$')) {
            $liveIds += [string]$t.id
        } else {
            $unreadable = $true
        }
    }
    if (-not $unreadable -and $liveIds.Count -le 40) {
        $tasksReported = 1
        $liveTaskIds = ($liveIds -join ",")
    }
}

# Pre-resolve auto-approve BEFORE building/writing the .log line — see
# HANDLER_SH for why an auto-approved PermissionRequest must be stamped
# auto_approved:1 so the sidebar shows \`working\`, not a stuck
# \`needs_permission\`, while the granted tool runs. Read the flag ONCE and reuse
# it in the grant branch below so a toggle between reads can't desync the marker
# from the actual decision.
# Where a codex hook runs — mirror of the CODEX_HOST block in HANDLER_SH:
# walk up from this process (codex runs hooks through a shell) to the first
# process whose argv[0] is codex, and read its first non-option argv word.
# "app-server" = codex's shared background server ("daemon"); anything else =
# the codex process itself ("inproc"); not found = "". Codex-only.
$codexHost = ""
if ($Agent -eq "codex") {
    try {
        $valueOpts = @("-c", "--config", "-m", "--model", "-p", "--profile", "-s", "--sandbox", "-a", "--ask-for-approval", "-C", "--cd", "-i", "--image", "--add-dir", "--local-provider", "--env", "--remote", "--remote-auth-token-env")
        # ONE process-table query, walked in memory (each CIM query costs
        # tens of ms; a per-level query would be up to five of them).
        $procs = @{}
        foreach ($row in @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine)) { $procs[[int]$row.ProcessId] = $row }
        $p = 0
        if ($procs.ContainsKey([int]$PID)) { $p = [int]$procs[[int]$PID].ParentProcessId }
        for ($i = 0; $i -lt 4 -and $p -gt 0 -and $procs.ContainsKey($p); $i++) {
            $proc = $procs[$p]
            $words = @([regex]::Matches([string]$proc.CommandLine, '"[^"]*"|\\S+') | ForEach-Object { $_.Value.Trim('"') })
            if ($words.Count -gt 0) {
                $base = (($words[0] -split '[\\\\/]')[-1]).ToLower()
                if ($base -eq "codex" -or $base -eq "codex.exe") {
                    $subCmd = ""
                    for ($j = 1; $j -lt $words.Count; $j++) {
                        $w = $words[$j]
                        if ($w -ceq "--") { break }
                        if ($valueOpts -ccontains $w) { $j++; continue }
                        if ($w.StartsWith("-")) { continue }
                        $subCmd = $w
                        break
                    }
                    $codexHost = $(if ($subCmd -ceq "app-server") { "daemon" } else { "inproc" })
                    break
                }
            }
            $p = [int]$proc.ParentProcessId
        }
    } catch { $codexHost = "" }
}

# Tab a permission prompt belongs to — mirror of GRANT_TAB in HANDLER_SH: this
# tab, except that a shared-server codex hook is granted / relayed only for a
# session HookWatcher bound to an open tab (hooks\\codex-bound\\<session_id> =
# "<tab id> <expiry epoch>"). Session id checked as a plain word first.
$grantTab = $tabId
if ($codexHost -eq "daemon") {
    $grantTab = ""
    $sid = [string]$json.session_id
    if ($sid -cmatch '^[A-Za-z0-9_-]{1,128}$') {
        try {
            $bound = ([System.IO.File]::ReadAllText((Join-Path $stateDir "codex-bound\\$sid"))).Trim()
            if ($bound -cmatch '^([0-9a-fA-F-]{36}) ([0-9]+)$') {
                if ([long]$Matches[2] -ge [long][double]::Parse((Get-Date -UFormat %s))) { $grantTab = $Matches[1] }
            }
        } catch {}
    }
}

$autoApproved = 0
if ($grantTab -and ($Agent -eq "claude" -or $Agent -eq "codex") -and [string]$json.hook_event_name -eq "PermissionRequest" -and $toolName -ne "AskUserQuestion") {
    try {
        if ((([System.IO.File]::ReadAllText((Join-Path $env:USERPROFILE ".glanceterm\\auto-approve.flag"))).Trim()) -eq "1") { $autoApproved = 1 }
    } catch {}
}

$out = [ordered]@{
    tab_id          = [string]$tabId
    agent           = [string]$Agent
    event           = [string]$json.hook_event_name
    matcher         = $matcher
    tool_name       = $toolName
    session_id      = [string]$json.session_id
    cwd             = [string]$json.cwd
    # See HANDLER_SH for why this field is authoritative and cwd-derived
    # paths are wrong.
    transcript_path = [string]$json.transcript_path
    ts              = [int][double]::Parse((Get-Date -UFormat %s))
    bg              = [int]$bg
    interrupted     = [int]$(if ($json.hook_event_name -eq "PostToolUse" -and $json.tool_response -and $json.tool_response.interrupted -eq $true) { 1 } else { 0 })
    agent_id        = $agentId
    agent_type      = $agentType
    spawn_agent_id  = $spawnAgentId
    resumed_agent_id = $resumedAgentId
    monitor_task_id = $monitorTaskId
    monitor_timeout_ms = [long]$monitorTimeoutMs
    stop_task_id    = $stopTaskId
    # Active model slug — Codex sends it on every event, Claude on SessionStart;
    # empty otherwise (HookWatcher keeps the last non-empty). See HANDLER_SH.
    model           = [string]$json.model
    # 1 when this PermissionRequest is being auto-approved (see above) — tells
    # HookWatcher to render \`working\` rather than a stuck \`needs_permission\`.
    auto_approved   = [int]$autoApproved
    # SessionStart source (\`compact\` etc.) — lets HookWatcher keep a
    # post-compaction SessionStart from flipping the row to idle. See above.
    source          = [string]$source
    sm_result       = [string]$smResult
    # Pid of the claude that fired this event — see HANDLER_SH. Digits only.
    claude_pid      = $(if ($env:CLAUDE_PID -match '^[0-9]+$') { [string]$env:CLAUDE_PID } else { "" })
    # Background shell lifecycle — see HANDLER_SH for each of these.
    bg_task_id      = $bgTaskId
    notice_task_id  = $noticeTaskId
    notice_status   = $noticeStatus
    tasks_reported  = [int]$tasksReported
    live_task_ids   = $liveTaskIds
    fg_done_agent_id = $fgDoneAgentId
    # "daemon" / "inproc" / "" — where this codex hook runs. See HANDLER_SH.
    codex_host      = $codexHost
    # Codex question tools only — see the $qCount block above.
    q_count         = [int]$qCount
    q_titles        = @($qTitles)
}

# IMPORTANT — write the per-tab .log line HERE (before any PermissionRequest
# handling) so HookWatcher sees the event immediately, not 25 minutes later
# when relay polling resolves. See HANDLER_SH for the rationale.
$outPath = Join-Path $stateDir "\$tabId.log"
# Shared codex log for lines whose tab id cannot be trusted — see HANDLER_SH.
if ($Agent -eq "codex" -and ($codexHost -eq "daemon" -or -not $tabId)) {
    $outPath = Join-Path $stateDir "codex-daemon.log"
}
$line = ($out | ConvertTo-Json -Compress) + "\`n"
[System.IO.File]::AppendAllText($outPath, $line, [System.Text.Encoding]::UTF8)

# Bound the shared codex log — see HANDLER_SH (readers follow by file id).
if ($outPath -like "*codex-daemon.log") {
    try {
        if ((Get-Item -LiteralPath $outPath).Length -gt ${SHARED_CODEX_LOG_MAX_BYTES}) { Move-Item -Force -LiteralPath $outPath -Destination ($outPath + ".1") }
    } catch {}
}

# From here on (grant, relay, audit) the prompt's tab is $grantTab; none =
# logged only, the agent shows its own approval prompt. See HANDLER_SH.
$tabId = $grantTab
if (-not $tabId) { exit 0 }

# Auto-approve permission prompts (Claude + Codex) — mirror of the POSIX
# block in HANDLER_SH. See hook-runtime.service.ts comments there for the
# full rationale (both agents honor the same decision JSON; Codex since
# PR #17563). When enabled, AutoApproveService writes "1" to
# %USERPROFILE%\\.glanceterm\\auto-approve.flag.
#
# EXCLUDE AskUserQuestion (see HANDLER_SH): it's a multiple-choice question,
# not a yes/no permission, so "allow" runs it with no selection and the agent
# gets an empty answer. Emit nothing — the agent shows its interactive selector
# and the row stays needs_permission until the user picks.
if (($Agent -eq "claude" -or $Agent -eq "codex") -and $out.event -eq "PermissionRequest" -and $out.tool_name -ne "AskUserQuestion") {
    # $autoApproved was resolved above from a single read of auto-approve.flag
    # (reused here so the logged auto_approved marker and this grant decision
    # can never disagree). $relayFlag is read fresh — it only matters on the
    # else branch, where a stale read is harmless.
    $relayFlagFile = Join-Path $env:USERPROFILE ".glanceterm\\permission-relay.flag"
    $relayFlag = ""
    try { $relayFlag = ([System.IO.File]::ReadAllText($relayFlagFile)).Trim() } catch {}
    if ($autoApproved -eq 1) {
        # Claude reads stdout for sync hooks. Hard-coded JSON (rather than
        # ConvertTo-Json on a hashtable) keeps the on-the-wire payload
        # byte-identical to the POSIX handler, which simplifies regression
        # comparison and avoids any future PowerShell key-ordering surprise.
        #
        # Use Write + explicit \`n (LF) rather than WriteLine — the latter
        # emits CRLF on Windows, and if Claude's stdout reader line-splits
        # on \\n and feeds the trailing \\r into its JSON parser it would
        # treat the decision as malformed. LF matches the POSIX handler.
        [Console]::Out.Write('{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}' + "\`n")
        $auditPath = Join-Path $env:USERPROFILE ".glanceterm\\auto-approve.log"
        $auditLine = ("{0}\`t{1}\`t{2}\`t{3}\`n" -f $out.ts, $tabId, $out.tool_name, $out.cwd)
        [System.IO.File]::AppendAllText($auditPath, $auditLine, [System.Text.Encoding]::UTF8)
    } elseif ($relayFlag -eq "1") {
        # Permission relay — see HANDLER_SH for the full rationale. Same
        # 5-letter id alphabet, same .req/.decision file contract, same
        # ~25 min poll ceiling, same fall-through-to-local-dialog on
        # timeout/cancel.
        $permDir = Join-Path $env:USERPROFILE ".glanceterm\\permissions"
        New-Item -ItemType Directory -Path $permDir -Force | Out-Null
        $alpha = "abcdefghijkmnopqrstuvwxyz"  # no l (Anthropic alphabet)
        # Explicit Guid-derived seed — \`New-Object System.Random\` with no seed
        # uses Environment.TickCount on PowerShell 5.1 (default Windows shell),
        # which means two handlers spawned in the same millisecond (concurrent
        # tabs / subagent fan-out) get IDENTICAL seeds → identical 5-letter
        # ids → second .req overwrites the first, losing one request and
        # routing its verdict to the wrong tab. NewGuid is cheap and per-call
        # unique; GetHashCode squeezes it to the Int32 the Random ctor wants.
        $rng = New-Object System.Random ([System.Guid]::NewGuid().GetHashCode())
        $permId = -join (1..5 | ForEach-Object { $alpha[$rng.Next(0, $alpha.Length)] })
        $reqFile = Join-Path $permDir "\$permId.req"
        $decFile = Join-Path $permDir "\$permId.decision"
        # Wrapper JSON \`{"tab_id":"...","payload":<raw>}\` — see HANDLER_SH
        # for the rationale (clean tab routing without cwd heuristics).
        $wrapper = '{"tab_id":"' + $tabId + '","payload":' + $payload + '}'
        [System.IO.File]::WriteAllText($reqFile, $wrapper, [System.Text.Encoding]::UTF8)
        $auditPath = Join-Path $env:USERPROFILE ".glanceterm\\permission-relay.log"
        $decided = $false
        for ($i = 0; $i -lt 15000; $i++) {
            if (Test-Path $decFile) {
                $dec = ""
                try { $dec = ([System.IO.File]::ReadAllText($decFile)).Trim() } catch {}
                Remove-Item -Force $reqFile, $decFile -ErrorAction SilentlyContinue
                if ($dec -eq "allow" -or $dec -eq "deny") {
                    [Console]::Out.Write('{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"' + $dec + '"}}}' + "\`n")
                    $line = ("{0}\`t{1}\`t{2}\`t{3}\`trelay\`t{4}\`n" -f $out.ts, $tabId, $out.tool_name, $out.cwd, $dec)
                } else {
                    $line = ("{0}\`t{1}\`t{2}\`t{3}\`trelay\`tcancel\`n" -f $out.ts, $tabId, $out.tool_name, $out.cwd)
                }
                [System.IO.File]::AppendAllText($auditPath, $line, [System.Text.Encoding]::UTF8)
                $decided = $true
                break
            }
            Start-Sleep -Milliseconds 100
        }
        if (-not $decided) {
            Remove-Item -Force $reqFile -ErrorAction SilentlyContinue
            $line = ("{0}\`t{1}\`t{2}\`t{3}\`trelay\`ttimeout\`n" -f $out.ts, $tabId, $out.tool_name, $out.cwd)
            [System.IO.File]::AppendAllText($auditPath, $line, [System.Text.Encoding]::UTF8)
        }
    }
}

# Per-tab .log already written above; nothing else to do.
exit 0
`

/**
 * Owns the on-disk hook runtime — the platform-appropriate handler script
 * and the per-tab state directory. Single source of truth for those
 * filesystem paths; the installer service and watcher service both ask
 * this service for them.
 */
@Injectable({ providedIn: 'root' })
export class HookRuntimeService {
    /** Root of all GlanceTerm filesystem state. Resolved from `$HOME`
     *  (POSIX) / `$USERPROFILE` (Windows) at construction, matching the
     *  embedded handler scripts which expand the same env vars. Using
     *  the env var directly — not `os.homedir()` — because the latter
     *  caches its result inside Node's userInfo() lookup and ignores
     *  runtime env changes, which would silently desync the TS-side
     *  root from the handler-side root in tests that redirect HOME
     *  into a tempdir. */
    readonly root = path.join(homeFromEnv(), '.glanceterm')
    /** Per-tab status files written by the handler script. */
    readonly stateDir = path.join(this.root, 'hooks')
    /** Permission-relay request/decision files. Pre-created in doEnsure()
     *  so the hook handler's first \`mkdir -p\` is a no-op; same dir is
     *  also fs.watched by tabby-plugin-mobile-bridge's PermissionRelayService. */
    readonly permissionsDir = path.join(this.root, 'permissions')
    /** Where the handler scripts live (we write BOTH so a user dragging the
     *  home folder between platforms keeps working). */
    readonly handlerDir = path.join(this.root, 'handlers')
    readonly shHandlerPath = path.join(this.handlerDir, 'glanceterm-hook.sh')
    readonly ps1HandlerPath = path.join(this.handlerDir, 'glanceterm-hook.ps1')

    private ready: Promise<void> | null = null

    /**
     * Absolute path to the handler appropriate for THIS platform. Adapters
     * compose the actual invocation string via `handlerInvocation(agentId)`,
     * which adds the right prefix (`powershell.exe -NoProfile …` on Windows)
     * and the agent id arg.
     */
    get handlerPath (): string {
        return process.platform === 'win32' ? this.ps1HandlerPath : this.shHandlerPath
    }

    /**
     * The exact `command` string the agent's settings file should record.
     * Encapsulates the platform-specific invocation prefix so adapters
     * don't each have to re-derive it.
     */
    handlerInvocation (agentId: string): string {
        if (process.platform === 'win32') {
            // -NoProfile dodges user profile load (faster startup); Bypass on
            // ExecutionPolicy is scoped to this single invocation and does not
            // change the system policy.
            return `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${winQuote(this.ps1HandlerPath)} ${agentId}`
        }
        return `${posixQuote(this.shHandlerPath)} ${agentId}`
    }

    /**
     * Ensures the state directory and handler scripts exist with current
     * content + executable mode. Idempotent. Re-writes the scripts every
     * launch so an upgraded GlanceTerm can ship a new handler without the
     * user manually clearing the old one.
     */
    ensureReady (): Promise<void> {
        if (!this.ready) this.ready = this.doEnsure()
        return this.ready
    }

    private async doEnsure (): Promise<void> {
        await fs.mkdir(this.stateDir, { recursive: true })
        await fs.mkdir(this.handlerDir, { recursive: true })
        await fs.mkdir(this.permissionsDir, { recursive: true })

        // Write BOTH scripts on every platform — cheap, and means the user
        // copying their home dir between machines keeps working.
        await safeAtomicWrite(this.shHandlerPath, HANDLER_SH, 0o755)
        await safeAtomicWrite(this.ps1HandlerPath, HANDLER_PS1, 0o644)

        // chmod is a no-op on Windows but cheap and needed on POSIX in case
        // mode= on writeFile didn't take (some FUSE/NFS mounts).
        if (process.platform !== 'win32') {
            try { await fs.chmod(this.shHandlerPath, 0o755) } catch { /* swallow */ }
        }
    }
}

/**
 * Read the user's home from the environment, falling back to
 * `os.homedir()` only when neither HOME nor USERPROFILE is set. The
 * fallback matters for daemon-launched cases where Node's startup didn't
 * inherit the user shell's env; everywhere else, the env value is
 * authoritative and matches what the embedded handler scripts read.
 */
function homeFromEnv (): string {
    return process.env.HOME ?? process.env.USERPROFILE ?? os.homedir()
}

/**
 * Atomic write with two safety nets:
 *
 *   1. If the target's current content already equals the new content, skip
 *      the rename — needed on Windows where overwriting an executable that
 *      powershell.exe is currently running fails with ERROR_SHARING_VIOLATION
 *      (issue M5). For an idempotent re-run on launch this is the common case.
 *
 *   2. Temp filename uses crypto.randomUUID() rather than just PID — two
 *      Tabby instances starting concurrently have different PIDs but could
 *      still race; UUID + same-content short-circuit makes the operation
 *      genuinely safe under parallel launches (related: issue C2/M7 for the
 *      settings.json mutator, which adds a lockfile on top of this).
 */
async function safeAtomicWrite (target: string, content: string, mode: number): Promise<void> {
    // Same-content short-circuit: read the existing file, compare hashes,
    // skip the rename entirely if they match. Hash because content can be
    // ~1.5 KiB and equality on Buffer is cheap regardless, but hash also
    // makes the intent obvious.
    try {
        const existing = await fs.readFile(target, 'utf8')
        if (hash(existing) === hash(content)) return
    } catch (e: any) {
        if (e?.code !== 'ENOENT') {
            // unreadable but exists — fall through to write attempt
        }
    }

    const tmp = `${target}.tmp.${crypto.randomUUID()}`
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode })
    try {
        await fs.rename(tmp, target)
    } catch (e: any) {
        // Windows ReplaceFileW raises EBUSY / EPERM when the target file is
        // open (e.g. powershell.exe is mid-execution of the script). Since
        // we already verified the on-disk content doesn't match what we'd
        // write, give up gracefully: the running handler is "good enough"
        // until the next launch when nothing's executing.
        if (process.platform === 'win32' && (e?.code === 'EBUSY' || e?.code === 'EPERM')) {
            try { await fs.unlink(tmp) } catch { /* */ }
            return
        }
        // Clean up the temp file on any other failure too.
        try { await fs.unlink(tmp) } catch { /* */ }
        throw e
    }
}

function hash (s: string): string {
    return crypto.createHash('sha256').update(s).digest('hex')
}

/** Single-quote for POSIX shells; escape embedded single quotes. */
function posixQuote (p: string): string {
    return `'${p.replace(/'/g, `'\\''`)}'`
}

/** Double-quote for cmd.exe; escape embedded double quotes. */
function winQuote (p: string): string {
    return `"${p.replace(/"/g, '\\"')}"`
}
