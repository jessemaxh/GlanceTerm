import { Injectable, OnDestroy } from '@angular/core'
import { BehaviorSubject, Observable } from 'rxjs'
import * as fs from 'fs/promises'
import * as fsSync from 'fs'
import * as path from 'path'

import type { AiTool, TabStatus as TabStatusType } from './tab-monitor'
import { TabStatus } from './tab-monitor'
import { HookAdapter } from './hook-adapters/adapter'
import { HookAdapterRegistry } from './hook-adapters/registry'
import { HookRuntimeService } from './hook-runtime.service'
import { debugLog } from './debug-log.service'
import { DriftDetector } from './drift-detector'
import { CODEX_BOUND_DIR, CODEX_SESSION_FILE_RE, SHARED_CODEX_LOG, SHARED_CODEX_LOG_MAX_BYTES } from './codex-routing'

/**
 * One on-disk status file written by the handler script, after JSON decode.
 * Field shape is contractual with hook-runtime.service.ts's embedded sh.
 */
export interface HookStatusFile {
    tab_id: string
    agent: string
    event: string
    matcher?: string
    /** Set only on PreToolUse / PostToolUse payloads — used by the
     *  subagent in-flight counter to detect `Task` tool invocations
     *  (which spawn background subagents). Other events leave this
     *  field empty. */
    tool_name?: string
    session_id?: string
    cwd?: string
    /** Absolute path to Claude's `<sessionId>.jsonl` transcript file —
     *  written by the handler verbatim from the raw Claude payload's
     *  `transcript_path`. Authoritative: the file lives at the directory
     *  where `claude` was launched (project root), NOT under a slug
     *  derived from the agent's current cwd if it has cd'd into a subdir.
     *  Consumed by tabby-plugin-mobile-bridge's TranscriptTailerService.
     *  Older log lines (pre-feature) lack the field. */
    transcript_path?: string
    ts: number
    /** Set to 1 by the handler when this is PreToolUse(Bash) AND
     *  tool_input.run_in_background == true — i.e. Claude is about to
     *  spawn a backgrounded shell. TabMonitor uses this as the
     *  authoritative anchor for "the next new child PID under aiPid is a
     *  bg job". Older log lines (pre-feature) lack the field; the
     *  watcher treats absent/0 as "not a bg invocation". */
    bg?: 0 | 1
    /** Set to 1 when PostToolUse payload's tool_response.interrupted is true.
     *  Claude uses this for user-interrupted Bash calls; those turns can end
     *  without a Stop hook, so this is the authoritative "no longer working"
     *  signal for that path. */
    interrupted?: 0 | 1
    /** Set by the handler on PostToolUse(Monitor) to the task id Claude
     *  returned in tool_response — the lifecycle key for the Monitor tool.
     *  Adding this id to the live-monitor set is how we mirror Claude's
     *  footer "M monitor" count: each id stays in the set until the
     *  matching PreToolUse(TaskStop) (`stop_task_id`) arrives or a
     *  SessionStart/End boundary resets it. Empty on every other event.
     *  Older log lines (pre-feature) lack the field. */
    monitor_task_id?: string
    /** Set by the handler on PostToolUse(Monitor) to the started Monitor's
     *  `tool_input.timeout_ms` — the monitor's own give-up deadline. We
     *  use it to auto-evict the task id at `eventAt + timeout_ms` because
     *  Claude fires NO hook when a monitor ends naturally (condition met
     *  or timeout); without this bound a completed monitor's id would sit
     *  in the live set until the next SessionStart/End. A monitor never
     *  runs past its timeout, so this is a safe upper bound on liveness.
     *  Absent on older log lines / older Claude builds → falls back to
     *  {@link DEFAULT_MONITOR_TTL_MS}. */
    monitor_timeout_ms?: number
    /** Set by the handler on Pre/PostToolUse(TaskStop) to the task id Claude
     *  passed in tool_input — the decrement signal for the live-monitor
     *  set. We process the stop BEFORE the monitor add in `processEvent`
     *  is irrelevant — same-second events arrive in file order and
     *  TaskStop will only ever fire for an already-added id. Also set on
     *  UserPromptSubmit when the prompt is Claude's notice that it killed
     *  an agent. Empty on every other event. Older log lines (pre-feature) lack the field. */
    stop_task_id?: string
    /** Top-level `agent_id` from the raw Claude hook payload. Present on
     *  every hook event fired inside a subagent's own turn — the subagent's
     *  own PreToolUse / PostToolUse / SubagentStop. Absent on the main
     *  agent's own events. Drives id-based subagent pairing in
     *  `processEvent`: SubagentStop with this id matching a tracked live
     *  agent → real completion (pop). Mismatch → phantom (ignore).
     *  Older log lines (pre-feature) lack the field. */
    agent_id?: string
    /** Companion to `agent_id` — the subagent's declared agent_type
     *  ("general-purpose", "Explore", ...). Informational; the sidebar
     *  can show it inline as "Reviewing (Explore)" instead of a generic
     *  "working". Pairing logic doesn't depend on it. */
    agent_type?: string
    /** Authoritative spawn signal — extracted by the handler from
     *  `PostToolUse(Agent).tool_response.agentId`, the field Claude
     *  uses to return the id of a freshly-launched subagent (both
     *  background and foreground). Once we read this id we know the
     *  subagent is live until a SubagentStop with matching `agent_id`
     *  arrives. Empty on every other event. */
    spawn_agent_id?: string
    /** Second authoritative spawn source, complementing {@link spawn_agent_id}.
     *  Set by the handler on `PostToolUse(SendMessage)` to `tool_input.to`
     *  (the messaged subagent's id) ONLY when the tool result confirms the
     *  agent "resumed from transcript in the background" — i.e. a dormant
     *  background subagent was woken by a message and is running again. This
     *  path fires NO `spawn_agent_id` (SendMessage isn't the Agent tool), so
     *  without it the resumed subagent's work is invisible and the row drops
     *  to idle while it runs. Treated like a spawn but WITHOUT the tombstone
     *  guard (a resume is a distinct, explicit signal, not the ~2s-late
     *  PostToolUse(Agent) echo the tombstone defends against). Drains via the
     *  same `SubagentStop(agent_id=to)` the resumed agent fires on completion.
     *  Empty on every other event / on the "Message queued" result (agent was
     *  already active → already counted). Older log lines lack the field. */
    resumed_agent_id?: string
    /** Active model slug (e.g. `gpt-5.5`, `claude-opus-4-8`). Codex emits it
     *  on every hook event; Claude only on SessionStart; empty otherwise. The
     *  watcher keeps the last NON-EMPTY value per tab (see processEvent), so a
     *  one-shot SessionStart model persists across later model-less events. */
    model?: string
    /** Set to 1 by the handler on a PermissionRequest it is auto-approving
     *  (auto-approve toggle on, Claude/Codex, non-AskUserQuestion). The grant
     *  is instant, so this request never blocks the user — `processEvent` maps
     *  it to `working` (the tool starts running immediately) instead of
     *  `needs_permission`, which would otherwise sit stuck for the tool's whole
     *  runtime until PostToolUse. Absent/0 on every genuinely user-gated
     *  request (relay-to-phone, local y/n dialog, AskUserQuestion) and on older
     *  log lines, so those still surface as `needs_permission`. */
    auto_approved?: 0 | 1
    /** SessionStart `source` (Claude): `startup` | `resume` | `clear` |
     *  `compact`. Only `compact` is acted on: a post-compaction SessionStart is
     *  a mid-turn continuation (the agent keeps working immediately, firing no
     *  tool events for the duration of the compaction + follow-up thinking), so
     *  processEvent treats it as a status no-op rather than letting the adapter
     *  map it to idle — otherwise the row reads "ready" while the agent is still
     *  working. Empty on non-SessionStart events and non-Claude agents. */
    source?: string
    /** How the handler classified a SendMessage result: resumed | queued |
     *  error | unknown. Empty on every other event. `unknown` means the result
     *  matched no known shape — fed to DriftDetector as an early warning that
     *  Claude changed the format. */
    sm_result?: string
    /** Pid of the claude process that fired this event (`$CLAUDE_PID`, which
     *  Claude exports to every hook). Empty for older Claude and other agents.
     *  Used to recognise events from a NESTED claude — see isNestedClaudeEvent. */
    claude_pid?: string
    /** Set by the handler on PostToolUse(Bash) to `tool_response.backgroundTaskId`
     *  — the id of the background shell this call left running. Present both
     *  when the agent asked for it (`bg: 1` on the same line) and when Claude
     *  moved a foreground command there after its timeout (`bg: 0`). A
     *  subagent's line also carries its `agent_id`, which is how the shell is
     *  tied to the agent that is waiting for it. See `bgTasks`. Empty on every
     *  other event; older log lines lack the field. */
    bg_task_id?: string
    /** `<task-id>` and `<status>` of the task notification Claude delivers as a
     *  prompt (UserPromptSubmit), for every status. Unlike {@link stop_task_id},
     *  which is only set for `killed`, these also report a background shell
     *  that simply finished. Empty on every other event / older log lines. */
    notice_task_id?: string
    notice_status?: string
    /** 1 when this Stop / SubagentStop carried Claude's own list of what is
     *  still running in the background and {@link live_task_ids} is all of it.
     *  0 / absent when there was no list (older Claude, older log lines) or the
     *  handler could not read it fully — then nothing may be concluded from a
     *  missing id. */
    tasks_reported?: 0 | 1
    /** Comma-separated ids of the session's running background tasks (shells,
     *  subagents, …) at this Stop / SubagentStop. Only meaningful with
     *  `tasks_reported: 1`; empty then means nothing is running. */
    live_task_ids?: string
    /** Set by the handler on PostToolUse(Agent) when the agent ran in the
     *  FOREGROUND and has already finished (tool_response.status "completed"):
     *  its agentId. Kept apart from {@link spawn_agent_id}, which deliberately
     *  stays empty for it (#156) — this changes no count. Only DriftDetector
     *  reads it, to recognise that agent's tool calls, which all came before
     *  this line, as a foreground agent's rather than "never spawned". */
    fg_done_agent_id?: string
    /** Codex only: where the hook ran. `daemon` = inside codex's shared
     *  background server (`codex app-server`), whose `tab_id` is that of the
     *  tab — if any — that started the server, so it says nothing about which
     *  tab shows this session; `inproc` = inside the tab's own codex process
     *  (`--no-daemon`, `codex exec`, older codex), whose `tab_id` is
     *  trustworthy; empty = unknown / not codex. Daemon lines and codex lines
     *  without a tab id are written to {@link SHARED_CODEX_LOG}. */
    codex_host?: string
    /** Codex only, on Pre/PostToolUse of `request_user_input_async` /
     *  `request_user_input`: how many entries `tool_input.questions` has
     *  (capped at 99). 0 on every other line; absent on older lines. */
    q_count?: number
    /** Companion to {@link q_count}: the first few question texts
     *  (`title` for the async tool, `question` for the sync one), each cut to
     *  a short length by the handler. Hover text only — never matched on. */
    q_titles?: string[]
}

/** Codex's non-blocking question tool: it returns at once and codex keeps
 *  working while the question waits in the TUI until answered (by a message,
 *  i.e. a UserPromptSubmit) or the turn ends (the TUI then drops it). */
export const CODEX_ASYNC_QUESTION_TOOL = 'request_user_input_async'
/** Codex's blocking question tool: the tool call itself waits for the answer,
 *  so between its PreToolUse and the next event the agent is held on the user. */
export const CODEX_SYNC_QUESTION_TOOL = 'request_user_input'
/** Most question texts kept per tab for the badge's hover text. */
const QUESTION_TITLES_MAX = 5
/** Longest question text kept (characters) — the handler already cuts. */
const QUESTION_TITLE_MAX_CHARS = 160

/** Questions an agent asked that are waiting on the user. */
export interface QuestionGroup {
    count: number
    titles: string[]
}

/** What the sidebar shows for a tab's codex questions. `pending`: asked during
 *  the current turn and not answered yet (the agent may keep working).
 *  `unanswered`: the turn ended with them still open — codex has dropped them
 *  from its UI — until the user's next prompt. */
export interface QuestionBadge {
    state: 'pending' | 'unanswered'
    count: number
    titles: string[]
    /** A blocking `request_user_input` is among them: codex is held on the
     *  answer (the row is then needs_permission), not working on. */
    blocking: boolean
}

interface CodexQuestionState {
    sessionId: string
    /** Async questions asked in the current turn. */
    pending: QuestionGroup | null
    /** A blocking `request_user_input` call in flight. */
    blocking: QuestionGroup | null
    /** Async questions still open when the last turn ended. */
    unanswered: QuestionGroup | null
}

/** Read a line's question count/texts. `count` is at least 1: the line is a
 *  call of a question tool, whose schema requires one question or more (an
 *  older handler line carries no count at all). Pure for unit testing. */
export function questionGroupOf (parsed: { q_count?: unknown, q_titles?: unknown }): QuestionGroup {
    const raw = typeof parsed.q_count === 'number' && Number.isFinite(parsed.q_count) ? Math.floor(parsed.q_count) : 0
    const titles: string[] = []
    const list = Array.isArray(parsed.q_titles) ? parsed.q_titles : typeof parsed.q_titles === 'string' ? [parsed.q_titles] : []
    for (const t of list) {
        if (typeof t !== 'string') continue
        // The POSIX handler cuts by bytes, which can split a multi-byte
        // character; the decoder turns the stub into U+FFFD.
        const clean = t.replace(/\uFFFD+$/, '').replace(/\s+/g, ' ').trim().slice(0, QUESTION_TITLE_MAX_CHARS)
        if (clean) titles.push(clean)
        if (titles.length >= QUESTION_TITLES_MAX) break
    }
    return { count: Math.min(99, Math.max(1, raw, titles.length)), titles }
}

function mergeQuestionGroups (a: QuestionGroup | null, b: QuestionGroup | null): QuestionGroup | null {
    if (!a) return b
    if (!b) return a
    return { count: Math.min(99, a.count + b.count), titles: [...a.titles, ...b.titles].slice(0, QUESTION_TITLES_MAX) }
}

/** What TabMonitor's process scan says about an open codex tab. */
export interface CodexTabInfo {
    /** Session id named by the TUI argv (`codex resume <id>`). */
    sessionId: string | null
    /** The TUI argv has `--no-daemon`: its hooks run in-process with the tab's env. */
    inProcess: boolean
    /** Pid of the tab's codex process (as detected), or null. */
    pid: number | null
    /** 29-char thread-id prefix shown in the tab's terminal title (codex's
     *  opt-in `thread-id` title item; follows `/new` / `/resume`). Absent or
     *  null when the title has none. */
    titleThreadPrefix?: string | null
}

/** Per-tab snapshot the rest of the plugin consumes. */
export interface HookSnapshot {
    tabId: string
    tool: AiTool
    status: TabStatusType
    /** ms-since-epoch of the underlying event — useful for "X seconds ago". */
    eventAt: number
    sessionId: string | null
    cwd: string | null
    /** Absolute path to Claude's `<sessionId>.jsonl` transcript file, or
     *  null when no event has surfaced it yet (pre-feature log lines, or
     *  agents that don't emit a transcript_path field). Prefer this over
     *  reconstructing from cwd — see HookStatusFile.transcript_path. */
    transcriptPath: string | null
    /** Active model slug for this tab, or null until an event surfaces one.
     *  Sticky: holds the last non-empty model seen (so Claude's one-shot
     *  SessionStart value survives later model-less events). */
    model: string | null
}

/**
 * UUID v4 shape — matches what crypto.randomUUID() produces (and what
 * tabby-local/session.ts injects as GLANCETERM_TAB_ID). Used to reject
 * `unknown.log` and other malformed names from contaminating the map
 * (issue M3 in the v0.2 review).
 */
const TAB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export { SHARED_CODEX_LOG, SHARED_CODEX_LOG_MAX_BYTES }

/**
 * Whether a codex tab's TUI displays session `sid`, by structural evidence:
 * its terminal title shows the session's thread-id prefix (opt-in title
 * item; it follows `/new` and `/resume`), or — when the title shows no
 * thread id — its argv is `codex resume <sid>`. A title showing a DIFFERENT
 * thread overrides the argv: the TUI has moved on from the session it was
 * started with.
 */
export function codexTabShowsSession (info: CodexTabInfo, sid: string): boolean {
    if (!sid) return false
    const prefix = info.titleThreadPrefix
    if (prefix) return sid.startsWith(prefix)
    return info.sessionId === sid
}
/** A shared codex line that no tab can take yet (its session is not bound) is
 *  held this long, in case a binding appears — e.g. the process scan that sees
 *  `codex resume <id>` runs a moment after the session's first hooks. Then it
 *  is dropped: no guessing. */
export const HELD_CODEX_LINE_MS = 10 * 60_000
export const HELD_CODEX_LINES_PER_SESSION = 200
export const HELD_CODEX_SESSIONS_MAX = 32
/** Most sessions remembered as hosted in-process by a tab. */
const INPROC_CODEX_SESSIONS_MAX = 64
/** Full session ids of recent shared codex lines, kept so a title-bound tab
 *  (which shows only a 29-char prefix) can be mapped to the session's
 *  codex-bound grant file. */
const KNOWN_CODEX_SESSIONS_MAX = 64
/** On a watcher's first read of the shared codex log, only this many bytes
 *  from its end are read (the file can hold up to 2 × the handler's cap). */
export const SHARED_CODEX_COLD_TAIL_BYTES = 256 * 1024
/** A `codex-bound/<session>` grant file is valid this long after it was
 *  (re)written; the watcher refreshes it while the binding lasts. Bounds the
 *  life of a file left behind by a crash. */
export const CODEX_BOUND_TTL_S = 180
const CODEX_BOUND_REFRESH_S = 60

/** Periodic safety rescan — covers fs.watch reliability holes on NFS/SMB
 *  homes and other edge cases where rename-into-dir events get dropped
 *  (issue M2). 30s is comfortably below "user will notice" but rare enough
 *  not to spin disk. */
const RESCAN_MS = 30_000

/** How often live tabs' logs are checked for new bytes. macOS fs.watch can lag
 *  by up to 30 s when fseventsd is busy; one stat per open tab is cheap. */
const LIVE_POLL_MS = 1_000

/** How long a drift notice stays in the sidebar footer if nobody dismisses it. */
const DRIFT_NOTICE_TTL_MS = 24 * 60 * 60_000

/** How long a pending bg-shell arrival (PreToolUse(Bash,
 *  run_in_background:true) without a matching new child PID yet) is
 *  allowed to sit in the queue before being discarded. Generous because
 *  the gap between hook fire and process visibility is normally
 *  sub-second, and over-aging would cause us to under-count; the only
 *  failure mode of TOO LARGE a TTL is "if Claude crashed mid-launch,
 *  the next legitimate bg shell would be falsely credited to the dead
 *  arrival." A real user wouldn't notice. */
const BG_ARRIVAL_TTL_MS = 10_000

/**
 * How long a stopped subagent id sits in the per-tab tombstone before
 * being evicted. The tombstone exists because Claude Code 2026-06 fires
 * `PostToolUse(Agent)` (which carries `spawn_agent_id`) AFTER the matching
 * `SubagentStop`, by ~2 seconds. Without the tombstone, the late spawn
 * event re-adds an id that just got removed and no further `SubagentStop`
 * will ever land — the row pins to `working · 1 agent` for the rest of
 * the session.
 *
 * 60 s comfortably covers the observed 2 s stop→spawn gap with margin for
 * a slow PostToolUse(Agent) write, while being short enough that the
 * (vanishingly unlikely) case of a brand-new subagent being assigned a
 * collided random id within the window isn't permanently suppressed.
 * agent_ids look like 16-hex hashes, so the collision risk inside 60 s
 * is negligible.
 */
const SUBAGENT_TOMBSTONE_TTL_MS = 60_000

/**
 * How long a passively-tracked `Workflow` agent may go silent before it stops
 * counting as live. Purely defensive: measured across all four captured workflow
 * runs (72 agents), EVERY in-flight id eventually produced a `SubagentStop` —
 * the workflow-tab orphan rate is 0/72. (The 13-15% orphan rate that motivated
 * removing the old global passive-add is a property of ordinary subagents, a
 * population containment #1 excludes.) So this exists only so a lost stop can
 * never pin a row forever, not because workflow agents are expected to leak.
 *
 * 15 min, deliberately NOT the ~10 min that the p99.9 inter-event gap (289 s)
 * would suggest: single tool calls of 601 s were observed (two `Bash` calls in
 * the corpus), because Claude Code's default Bash timeout is 600 000 ms — so a
 * 600 s threshold sits exactly on a designed-in cluster and would expire agents
 * ~1 s before their tool returns. Inside workflow runs the worst same-agent gap
 * is only 265 s, so 15 min carries ~3x margin over anything observed there.
 */
const WORKFLOW_AGENT_STALE_MS = 900_000

/** A self-woken subagent (see `wokenAgents`) with no event for this long stops
 *  being counted. The backstop for one that wakes, works and never stops again:
 *  without it the tab would read "working" for good. Its next event, if any,
 *  counts it again. Same horizon as workflow agents. */
const WOKEN_AGENT_STALE_MS = 900_000

/**
 * How long a background shell stays tracked when nothing says it is still
 * running (see `bgTasks`). Counted from the last sign of life: the moment it
 * went to the background, or the last Stop / SubagentStop whose list of
 * running tasks still had it. Every real ending arrives earlier: the
 * completion notice, a TaskStop, or the next stop that no longer lists it.
 *
 * NOT applied while the subagent that owns the shell has not finished (see
 * `finishedAgents`): an agent waiting on a long job can stay silent for far
 * longer than this. A 4-day log replay (2026-12-18) found every wrongly "ready"
 * stretch of a waiting subagent starting 600–630 s after its shell started —
 * this TTL, then counted from the start and never extended. 43 shells a
 * subagent asked for ran past 10 min; none outlived its owner's hand-back.
 * Only BG_ASKED_HOLD_MAX_MS / BG_AUTO_HOLD_MAX_MS bound those.
 *
 * Two horizons, because the two kinds of shell fail in different directions:
 *
 *   - One that Claude moved to the background itself is a command the agent
 *     was WAITING for. Where the session has background time limits Claude
 *     stops it about 10 minutes later ("stopped after reaching its background
 *     time limit", a `killed` notice — probed on Claude Code 2.1.351 in a
 *     headless session, fixture real-agent-lifecycle-payloads.json autoLimit).
 *     That limit is not universal: interactive sessions in the replay ran such
 *     shells for up to 67 min. 30 min — the horizon of a Monitor with no known
 *     timeout — is a safety net once nothing refreshes it.
 *   - One the agent ASKED to run in the background may be a job it will wait
 *     for, or a dev server / `tail -f` it simply leaves behind, and nothing in
 *     the hooks tells the two apart. Once its owner has handed back (or for the
 *     main agent, which never holds the row) 10 min bounds how long such a
 *     leftover stays tracked.
 */
const BG_TASK_TTL_MS = 30 * 60_000
const BG_ASKED_TASK_TTL_MS = 10 * 60_000

/**
 * How long one background shell may hold its owning subagent at "working",
 * counted from the moment it went to the background and never extended. It
 * caps the HOLD only: a shell that Claude's lists keep showing as running stays
 * tracked (and on the shell badge) past it, and drops out by the TTL once the
 * lists stop showing it.
 *
 * Why a cap at all: Claude itself calls an agent that stopped with a process of
 * its own still running "waiting on its own background work" — it may resume
 * when that process ends — and nothing in the hooks tells a job it waits for
 * from a dev server it left behind. A subagent is also left off the lists of
 * running tasks while it waits (probed 2026-12-18), so those lists cannot say
 * it finished either. This is the bound for that case.
 *
 * BG_ASKED_HOLD_MAX_MS: in the 4-day replay the longest shell a subagent
 * asked for and waited on ran 88 min; 3 h is twice that.
 * BG_AUTO_HOLD_MAX_MS: a shell Claude moved to the background is stopped by
 * Claude after ~10 min where the session has background time limits (see
 * BG_TASK_TTL_MS), but interactive sessions in the replay ran them for up to
 * 67 min; 2 h is about twice that.
 */
const BG_ASKED_HOLD_MAX_MS = 3 * 60 * 60_000
const BG_AUTO_HOLD_MAX_MS = 2 * 60 * 60_000

/** Cap on remembered expired shells per tab (see `expiredBgTasks`). */
const MAX_EXPIRED_BG_TASKS = 200

/**
 * Another agent's stop is not allowed to close a shell that went to the
 * background this recently. Claude's hooks run asynchronously: a line's `ts`
 * and its place in the log are when its handler RAN, while the list of running
 * tasks on a stop was built when the stop FIRED. Under load the two drift
 * apart, so a list built before a shell existed can be logged after the line
 * that opens it. Only a list logged clearly later is proof. The owner's own
 * stop needs no margin — it fires after its own tool call, whatever order the
 * two lines land in (see `lastTaskList` for the other order) — and is what
 * closes the shell if this skips it.
 */
const BG_TASK_SETTLE_MS = 10_000

/** Cap on remembered stopped subagents per tab. */
const MAX_STOPPED_AGENTS = 1_000

/**
 * When the main agent compacts, live agents silent for longer than this are
 * dropped: their stop was lost. Compaction used to clear every agent, which hid
 * running ones but also cleaned up these. On a real machine (2026-12-14) the 31
 * agents still running had acted within 154 s of the compaction, and the 4 that
 * never came back had been silent for at least 33 min.
 */
const COMPACT_SILENT_AGENT_MS = 900_000

/**
 * How long a running workflow may see NO event from any of its agents before we
 * call the run finished. Only consulted when nothing is currently in flight —
 * a live agent keeps the run alive on its own (see `isWorkflowRunning`).
 *
 * This replaces an earlier "live count hit 0 ⇒ finished" rule, which was wrong:
 * workflows run in WAVES and the live set is genuinely empty between them
 * (measured troughs across five real runs: 78 s, 63 s, 20 s, 8 s). 3 min clears
 * the worst of those by ~2.3x.
 *
 * The cost is symmetric and deliberate: for up to this long AFTER a run really
 * ends, the row stays `working` and the "ready" notification is withheld. Every
 * increase buys trough tolerance and pays for it in notification latency, so
 * this is kept as tight as the measured troughs allow.
 *
 * KNOWN LIMITATION — a workflow can go silent for far longer than any window we
 * could justify here. One captured 65-minute run had a 2274 s (38 min) stretch
 * with ZERO agent events, because the agents working through it were of the kind
 * that emit only a terminal `SubagentStop` and nothing in flight (4 of 72
 * observed agents). The hook stream carries no signal at all during such a
 * stretch, so the chip WILL drop out and the row will read idle until the next
 * agent event. Widening the window to cover it would mean an equally long
 * phantom chip and notification delay after every run — a worse trade. This is
 * a limit of the event source, not something a constant can fix.
 */
const WORKFLOW_QUIET_MS = 180_000

/**
 * Launch-to-first-agent allowance, used only before any agent has reported.
 * Observed first-agent delays: 10 s / 7 s / 8 s / 6 s across the four runs.
 */
const WORKFLOW_ARM_GRACE_MS = 120_000

/**
 * Fallback live-window for a Monitor task whose start event carried no
 * `monitor_timeout_ms` (older Claude builds, or a future Monitor schema
 * that renames the field). A Monitor never runs past its own timeout, so
 * `start + timeout` is a hard upper bound on liveness; when we don't know
 * the timeout we assume this generous cap rather than pinning the badge
 * forever. Chosen long enough not to prematurely drop a genuinely
 * long-running monitor, short enough to bound the over-count to one
 * window instead of a whole multi-hour session.
 */
const DEFAULT_MONITOR_TTL_MS = 30 * 60_000

/**
 * Slack added to a Monitor's `timeout_ms` before we evict its id. The
 * monitor gives up AT `start + timeout_ms`; Claude then needs a beat to
 * surface the result, and our handler's `date +%s` start stamp is
 * whole-second-quantised. The grace ensures we never evict a monitor the
 * footer still counts as live — eviction only ever trails the real end,
 * never leads it.
 */
const MONITOR_TTL_GRACE_MS = 5_000

/**
 * Startup-sweep retention window for `~/.glanceterm/hooks/<tab_uuid>.log`
 * append-only logs. Files whose mtime is older than this are unlinked
 * before the watcher cold-loads.
 *
 * Without sweeping, every Tabby session creates a new UUID-named log file
 * that lives forever — the handler appends, never deletes, and the
 * watcher only drops in-memory state on ENOENT (which requires the file
 * to be gone). Cold-load and the 30s rescan both walk the entire dir, so
 * cold-load time grows linearly with cumulative-sessions-ever. 7 days is
 * long enough to recover state for any session a user might want to
 * "wake up after a weekend" but short enough that the dir doesn't
 * accumulate into the hundreds for a daily user.
 *
 * Sweep is best-effort. A failure (permission, race with another
 * process) is swallowed — cold-load still works on the remaining files,
 * and the next launch retries. */
const HOOK_LOG_RETENTION_MS = 7 * 24 * 60 * 60_000

/**
 * Tagged union for the per-tab subagent-id set reducer.
 *
 * Crosses the boundary between hook-event parsing (which knows about
 * `PostToolUse(Agent)`, `SubagentStop`, etc.) and the set reducer (which
 * only cares about add / remove / reset). Decoupled this way so the
 * reducer stays a pure function and can be exhaustively unit-tested
 * without a hook event JSON harness.
 */
export type SubagentEvent =
    | { kind: 'spawn'; agentId: string }
    | { kind: 'resume'; agentId: string }
    | { kind: 'stop'; agentId: string }
    | { kind: 'reset' }

/**
 * Pure-function reduction over the per-tab live-subagent set.
 *
 * Returns the next set state. Caller owns persistence; we never mutate
 * the input. Extracted from `HookWatcherService.processEvent` so the
 * pairing semantics can be unit-tested without standing up the DI graph.
 *
 * Semantics:
 *   - `spawn` / `resume`: add `agentId` to the set. Idempotent — re-adding
 *     an id already present is a no-op (returns the same reference). Both
 *     kinds add identically here; they differ only in the caller's tombstone
 *     policy (`spawn` is tombstone-guarded against the ~2s-late
 *     PostToolUse(Agent) echo, `resume` is not — see processEvent). The
 *     processEvent caller emits `spawn` ONLY for the authoritative spawn
 *     signal (PostToolUse(Agent/Task).spawn_agent_id) and `resume` ONLY for
 *     the SendMessage-wake signal (PostToolUse(SendMessage).resumed_agent_id);
 *     a bare top-level agent_id no longer creates an id here — see processEvent
 *     for why that "passive liveness" path leaked orphan subagents.
 *   - `stop`: remove `agentId` from the set. No-op (identity-preserving)
 *     if the id wasn't tracked — that's how we drop "phantom" SubagentStop
 *     events Claude Code fires for subagents we never observed spawning
 *     (orphan ids from internal CC lifecycle, or pre-startup spawns whose
 *     PostToolUse(Agent) sits in a stale log line).
 *   - `reset`: clear the set (used on SessionStart / SessionEnd to drop
 *     stale ids from prior sessions).
 *
 * Identity-preserving on no-op: returns the same Set reference when the
 * event doesn't change state, so callers can cheaply detect "no change"
 * via reference equality.
 */
/**
 * Did this event come from a claude OTHER than the one that owns the tab?
 *
 * Every tab's shell exports GLANCETERM_TAB_ID, and anything started from that
 * shell inherits it — including a claude that the tab's own agent launches,
 * e.g. a subagent running `claude -p "review this diff"` from its Bash tool.
 * That nested claude's hooks then write into THIS tab's log. Observed on a real
 * tab five times in two days: its `SessionStart(startup)` reset the tab's live
 * subagent count (dropping an agent that was still working), its `SessionEnd`
 * turned the row into "shell" while the tab's claude was alive, and its
 * session id, transcript and model replaced the tab's own — so the token chip
 * showed the reviewer's tokens, and auto-resume would have reopened the
 * finished reviewer instead of the real conversation.
 *
 * The owner is the claude TabMonitor finds running in the tab's shell. Keyed on
 * pid rather than session id because a pid survives /clear, compaction and
 * resume, all of which legitimately change the session id. Not decided by
 * walking the process tree inside the hook: hooks run detached and async, so by
 * the time a nested `claude -p`'s SessionEnd hook runs, that claude has often
 * exited and the tree no longer leads anywhere.
 *
 * Conservative by design — anything uncertain counts as NOT nested, which is
 * exactly today's behaviour: no pid on the event (older Claude), no owner known
 * yet (first poll hasn't run), or an owner that has exited (a new claude was
 * started in the tab and TabMonitor hasn't caught up).
 */
export function isNestedClaudeEvent (
    eventPid: number | null,
    ownerPid: number | undefined,
    isAlive: (pid: number) => boolean,
): boolean {
    if (!eventPid || !ownerPid || eventPid === ownerPid) {
        return false
    }
    return isAlive(ownerPid)
}

/**
 * Claude Code background sessions. Opening the agents view (`←` on an empty
 * prompt) can hand the tab's running session to a daemon-hosted process whose
 * title is `claude bg-spare`; the claude in the tab stays alive as a viewer and
 * every hook now comes from the spare. Observed 2026-11-30: the tab froze for
 * hours because isNestedClaudeEvent dropped all of them.
 *
 * Recognised by the process title only — not by "outside the owner's process
 * tree": the daemon can itself be a child of the tab's claude (so a real spare
 * IS a descendant), and a nested `claude --resume … &` whose shell exited is
 * reparented to launchd (so a real nested claude is NOT). Matches the first
 * two argv words, never the rest, so a prompt containing the text can't.
 */
export function isClaudeBackgroundSessionProcess (args: string | null): boolean {
    if (!args) {
        return false
    }
    const words = args.trim().split(/\s+/)
    return words.length >= 2 && /(^|\/)claude$/.test(words[0]) && words[1] === 'bg-spare'
}

/** Most bytes read from the end of a transcript when looking for a
 *  `continued-in` record. The record is appended to the tab's transcript a few
 *  seconds before the forked session's first hook, and the viewer claude
 *  writes little after it, so it sits right at the end. Transcripts reach
 *  hundreds of MB — never read more than this. */
export const CONTINUED_IN_TAIL_BYTES = 256 * 1024

/** How long after a failed `continued-in` lookup the same (tab, session) may
 *  be looked up again. The forked session's first events can race the record,
 *  so a miss is retried — but not on every event of a foreign session. */
export const CONTINUED_IN_RETRY_MS = 3000

/** Events dropped as nested while their session might still turn out to be a
 *  fork of the tab's conversation (its first events can arrive before the
 *  `continued-in` record) are held this long, at most this many per session,
 *  and replayed if the session is adopted. */
export const PENDING_FORK_EVENT_MS = 30_000
export const PENDING_FORK_EVENT_MAX = 50
/** Most candidate sessions held per tab (a spare, a nested `claude -p`, …). */
const PENDING_FORK_SESSIONS_MAX = 4
/** Most claude pids remembered per tab in `seenPidSession`. */
const SEEN_PIDS_PER_TAB_MAX = 16

/**
 * Session ids the conversation `fromSessionId` was continued in, according to
 * the `continued-in` records at the end of its transcript.
 *
 * Claude Code 2.1.347 moves a conversation into its background daemon (esc,
 * then the agents view) by FORKING it: a new process runs
 * `--session-id <new> --fork-session --resume <transcript>`, and Claude appends
 * one line to the old transcript —
 * `{"type":"continued-in","sessionId":<old>,"continuedInSessionId":<new>}`.
 * Observed 2026-12-17: the tab's claude stayed alive as a viewer and every
 * event of the forked session was dropped as nested, freezing the row for 13 h.
 *
 * Decided from parsed JSON fields only. Reads at most `maxBytes` from the end
 * of the file; the first, possibly cut, line of that window is skipped.
 * Unreadable or missing file → empty.
 */
export function readContinuedInSessions (
    transcriptPath: string,
    fromSessionId: string,
    maxBytes = CONTINUED_IN_TAIL_BYTES,
): string[] {
    let fd: number | null = null
    try {
        fd = fsSync.openSync(transcriptPath, 'r')
        const size = fsSync.fstatSync(fd).size
        const start = Math.max(0, size - maxBytes)
        const len = size - start
        if (len <= 0) {
            return []
        }
        const buf = Buffer.alloc(len)
        let read = 0
        while (read < len) {
            const n = fsSync.readSync(fd, buf, read, len - read, start + read)
            if (n <= 0) {
                break
            }
            read += n
        }
        const lines = buf.subarray(0, read).toString('utf8').split('\n')
        if (start > 0) {
            lines.shift()
        }
        const out: string[] = []
        for (const line of lines) {
            // Cheap skip before parsing; the decision itself is on the parsed fields.
            if (!line.includes('continuedInSessionId')) {
                continue
            }
            let rec: unknown = null
            try {
                rec = JSON.parse(line)
            } catch {
                continue
            }
            if (!rec || typeof rec !== 'object') {
                continue
            }
            const r = rec as Record<string, unknown>
            if (r.type === 'continued-in' && r.sessionId === fromSessionId &&
                typeof r.continuedInSessionId === 'string' && r.continuedInSessionId) {
                out.push(r.continuedInSessionId)
            }
        }
        return out
    } catch {
        return []
    } finally {
        if (fd !== null) {
            try {
                fsSync.closeSync(fd)
            } catch { /* ignore */ }
        }
    }
}

/** Command line of a live process, or null (exited, or no `ps` — Windows). */
export function processArgsSync (pid: number): string | null {
    if (process.platform === 'win32') {
        return null
    }
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { execFileSync } = require('child_process') as typeof import('child_process')
        const out = execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8', timeout: 300 })
        return out.trim() || null
    } catch {
        return null
    }
}

/** Parse the handler's `claude_pid` field: a positive integer, else null. */
export function parseClaudePid (raw: unknown): number | null {
    if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
        return null
    }
    const n = Number(raw)
    return n > 0 ? n : null
}

/** `kill(pid, 0)` probes without signalling. EPERM still means it exists. */
export function pidIsAlive (pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (e: any) {
        return e?.code === 'EPERM'
    }
}

export function reduceSubagentSet (
    set: ReadonlySet<string>,
    ev: SubagentEvent,
): ReadonlySet<string> {
    if (ev.kind === 'reset') return set.size === 0 ? set : new Set()
    if (ev.kind === 'spawn' || ev.kind === 'resume') {
        if (set.has(ev.agentId)) return set
        const next = new Set(set)
        next.add(ev.agentId)
        return next
    }
    // ev.kind === 'stop'
    if (!set.has(ev.agentId)) return set
    const next = new Set(set)
    next.delete(ev.agentId)
    return next
}

/**
 * The task this event says was stopped from outside, '' for any other event: a
 * TaskStop call, or Claude's notice that it killed an agent (which arrives as a
 * prompt). It may be an agent, a monitor or a shell. Claude fires no
 * SubagentStop for an agent that ends this way, so this is the only sign.
 */
export function killedAgentId (ev: { event: string, tool_name?: string, stop_task_id?: string }): string {
    return ev.event === 'UserPromptSubmit' || ev.tool_name === 'TaskStop' ? ev.stop_task_id ?? '' : ''
}

/** One background shell an agent left running — see `bgTasks`. */
interface BgTask {
    /** `agent_id` of the subagent that started it, '' for the main agent. */
    owner: string
    /** Claude moved it to the background (true) rather than the agent asking
     *  for that. TabMonitor's process scan only counts the second kind. */
    auto: boolean
    openedAt: number
    /** Last sign it was still running: `openedAt`, or the last stop whose list
     *  of running tasks had it. The TTL counts from here. */
    seenAt: number
}

/** One live Monitor task — see `liveMonitorTaskIds`. */
interface LiveMonitor {
    /** Its own give-up time plus grace: never counted past this. */
    deadline: number
    /** `agent_id` of the subagent that started it, '' for the main agent. */
    owner: string
    openedAt: number
}

/** The ids on a Stop / SubagentStop's list of running background tasks, or
 *  null when the event carried no usable list. Pure for unit testing. */
export function reportedLiveTaskIds (ev: { tasks_reported?: number, live_task_ids?: string }): Set<string> | null {
    if (ev.tasks_reported !== 1) {
        return null
    }
    return new Set((ev.live_task_ids ?? '').split(',').filter(Boolean))
}

/**
 * Did this event end the tab's session, taking its agents, monitors and
 * shells with it? Compaction fires a SessionStart too, but the session — and
 * everything it runs in the background — carries on. An `agent_id` means a
 * subagent compacted its own context, which is no boundary for the tab either.
 * Pure for unit testing.
 */
export function endsSession (ev: { event: string, source?: string, agent_id?: string }): boolean {
    if (ev.agent_id) {
        return false
    }
    return ev.event === 'SessionEnd' || ev.event === 'SessionStart' && ev.source !== 'compact'
}

/**
 * Resolve the per-tab "active model" slug for the snapshot, stickily.
 *
 * Claude emits `model` ONLY on its one-shot SessionStart, and a
 * `source: resume` SessionStart carries an EMPTY model (verified: resume→'',
 * startup/compact→slug). So we keep the last non-empty slug across the flood of
 * model-less PreToolUse/PostToolUse/Stop events. The ONLY case we deliberately
 * drop the sticky is a genuinely fresh `startup` with no model — a tab reused
 * by a brand-new session must not inherit the prior agent's slug. (A real
 * `startup` always re-sends its own model, so that drop is just a stale-slug
 * guard.) resume / compact / clear are continuations and keep the sticky —
 * treating their model-less SessionStart as a reset is what made the model chip
 * vanish after a resume / auto-resume / compaction. Pure for unit testing.
 */
export function stickyModel (
    event: string | undefined,
    source: string | undefined,
    incoming: string | null | undefined,
    prev: string | null | undefined,
): string | null {
    if (incoming) return incoming
    if (event === 'SessionStart' && source === 'startup') return null
    return prev ?? null
}

/**
 * Watches `~/.glanceterm/hooks/` and exposes the latest status per tab id.
 *
 * IPC format: handler scripts APPEND one NDJSON record per event to a per-tab
 * log file `<TAB_ID>.log`. The watcher tails each log by remembering the byte
 * offset of the last fully-processed line. This replaces the earlier
 * single-file overwrite scheme, which lost any event in a sub-fs.watch-window
 * burst (PreToolUse → PermissionRequest for permission-gated tools, or
 * PreToolUse → PostToolUse for sub-100ms tools like Read). With append-only
 * + offset tracking, every fired event is observed exactly once.
 *
 * Architecture notes:
 *   - fs.watch is best-effort: drops events on NFS/SMB, sometimes on Linux
 *     for `mv`-into-dir. We compensate with a periodic 30s rescan AND with
 *     a "start-watch-before-cold-load" ordering — events that arrive during
 *     the brief cold-load window get coalesced with the cold-load result by
 *     offset-tracking (anything beyond `tailOffset` is processed exactly once
 *     regardless of which path saw the bytes first).
 *   - File size shrinking below the recorded offset means the log was
 *     truncated externally (rotation, manual cleanup) — reset offset to 0
 *     and re-process from the new beginning. This is the ONLY safe response
 *     to truncation that doesn't silently drop newly-appended events.
 *   - Tab IDs that aren't UUIDs (e.g. `unknown.log` from a pre-injection
 *     Claude session) are dropped at ingest time.
 *   - Stale lines from prior process lifetimes (eventAt < startupTs) update
 *     the displayed snapshot but do NOT mutate the subagent counter. That
 *     gate's the same as before; the only thing that changed is the on-disk
 *     format the lines come from.
 */
@Injectable({ providedIn: 'root' })
export class HookWatcherService implements OnDestroy {
    /** Latest snapshot per GLANCETERM_TAB_ID. */
    private readonly map = new Map<string, HookSnapshot>()
    private readonly subject = new BehaviorSubject<Map<string, HookSnapshot>>(this.map)
    readonly snapshots$: Observable<Map<string, HookSnapshot>> = this.subject.asObservable()

    /**
     * Per-tab set of currently-live subagent agent_ids. Set size = how
     * many subagents we believe are running. TabMonitor consults this
     * count to override raw `idle` to `working` while > 0, which fixes
     * the "main agent's Stop fired but a backgrounded subagent is still
     * chewing tokens" case where the row would otherwise read as ready.
     *
     * Why id-based instead of the older timestamp-window heuristic:
     *
     *   Claude Code 2026-06 fires SubagentStop LIBERALLY. Observed
     *   traces include phantom SubagentStops for subagents we never
     *   spawned (orphan agent_ids from internal CC lifecycle, possibly
     *   Skill internals or session-housekeeping subagents), AND ACK-
     *   pattern SubagentStops fired 1-5s after every main Stop
     *   regardless of whether a real subagent was running. The previous
     *   heuristic — "drop SubagentStop if its age relative to the oldest
     *   queued spawn is outside [30s, 4min]" — was a guess that fell
     *   apart when the ACK arrived just outside the window: a 35s gap
     *   from spawn to ACK passed the band check and decremented a real
     *   spawn that was still 2 minutes from finishing. The row dropped
     *   to "ready" while the background reviewer kept working.
     *
     *   The raw payload, however, IS deterministic. The handler now
     *   extracts:
     *     `agent_id`        — present on every hook event fired inside
     *                         a subagent's own turn (its tool calls,
     *                         its SubagentStop). Absent on main-agent
     *                         events.
     *     `spawn_agent_id`  — from PostToolUse(Agent).tool_response.agentId,
     *                         the id Claude returns for a freshly-launched
     *                         subagent.
     *
     *   That gives us a real identity to track instead of a timestamp
     *   to bracket. SubagentStop with `agent_id` in our set → real
     *   completion, remove it. SubagentStop with `agent_id` NOT in our
     *   set → phantom, ignore.
     *
     * Passive-liveness add: ANY hook event with a non-empty top-level
     * `agent_id` adds that id to the set, idempotently. Handles the
     * case where we missed the spawn signal (stale-log cold-load, or
     * a future CC version that doesn't surface tool_response.agentId).
     * The subagent's first tool call gives us its id; SubagentStop
     * pairs against the same id.
     *
     * Reset when the session ends (not on compaction, see
     * {@link endsSession}) so stale ids from a prior
     * Claude session (crashed before Stop) don't pin the row to working
     * forever.
     */
    private readonly liveAgentIds = new Map<string, Set<string>>()

    /** tab -> live agent id -> time of its last event. Only read at compaction,
     *  see COMPACT_SILENT_AGENT_MS. */
    private readonly liveAgentSeen = new Map<string, Map<string, number>>()

    /**
     * Per-tab tombstone for recently-stopped subagent ids. Inner Map is
     * `agentId → stop timestamp (ms since epoch)`.
     *
     * Purpose: rejects late `spawn` events for an id that already had its
     * `SubagentStop`. See SUBAGENT_TOMBSTONE_TTL_MS for the underlying
     * Claude Code event-ordering quirk this works around.
     *
     * Lifecycle:
     *   - Populated whenever the reducer applies a `stop` (either branch:
     *     the SubagentStop event itself, OR — defence in depth — a future
     *     code path that decides to evict an orphaned id).
     *   - Consulted before applying `spawn`: if the id is tombstoned AND
     *     within TTL, the spawn is dropped on the floor, not passed to
     *     the reducer. This is the load-bearing guard.
     *   - Cleared per-tab when the session ends ({@link endsSession}), alongside
     *     `liveAgentIds` and the other session-scoped trackers.
     *   - Lazy GC of aged-out entries happens inside `processEvent` —
     *     keeps the map bounded across long sessions without a dedicated
     *     sweep timer.
     *
     * Why per-tab keying: every tab is a separate Claude session with
     * independent id space. Shared keying would (very rarely) suppress a
     * real spawn in tab B because tab A had a stop in the same TTL window.
     */
    private readonly subagentTombstones = new Map<string, Map<string, number>>()

    /**
     * Per-tab tracker for harness `Workflow`-tool agents.
     *
     * Why this exists separately from {@link liveAgentIds}: workflow agents
     * NEVER announce themselves. Across all four captured runs (72 agents),
     * `spawn_agent_id` was emitted ZERO times, and none of those ids appears as
     * a spawn anywhere in the corpus. They surface only as (a) in-flight
     * Pre/PostToolUse events carrying a top-level `agent_id` and (b) one
     * terminal `SubagentStop`. The authoritative-spawn-only rule that keeps
     * `liveAgentIds` exact is therefore structurally blind to them: a real
     * 41-agent / 29-minute run read idle the whole time.
     *
     * (Caveat kept honest: 4 of those 72 agents emitted ONLY a stop and no
     * in-flight event, so passive tracking under-counts by ~6%. That is a
     * missing agent in the chip, never a stuck one.)
     *
     * We ADD PASSIVELY — an in-flight `agent_id` is direct evidence the agent
     * is alive — under three containments, because a global passive-add is what
     * leaked when this was last attempted:
     *   1. ONLY while a workflow is armed on this tab, so non-workflow tabs keep
     *      the exact, authoritative-spawn-only behaviour untouched.
     *   2. ONLY for ids not already tracked in `liveAgentIds`, so an ordinary
     *      Task/Agent subagent spawned during a workflow is not double-counted
     *      (it would otherwise render as both `workflow 1` and `1 agent`).
     *   3. Tombstone-guarded — 26% of workflow agents (19 of 72) emit a trailing
     *      `PostToolUse(StructuredOutput)` AFTER their `SubagentStop`, one of
     *      them a second EARLIER than the stop, which would otherwise resurrect
     *      a finished agent permanently.
     * Plus a staleness backstop on read (WORKFLOW_AGENT_STALE_MS).
     *
     * NOTHING here is deleted from a read path: liveness is DERIVED from
     * timestamps, so a mid-run wave trough (or any misjudgement) is always
     * recoverable by the next agent event. Entries are dropped only on session
     * boundaries, `clearSideChannel`, and tab teardown.
     */
    /** Logs `[drift]` lines when Claude's hook output stops matching what this
     *  service relies on. See drift-detector.ts. */
    private readonly drift = new DriftDetector()

    /** Per-tab pid of the claude that owns the tab, as found by TabMonitor's
     *  process scan. Events from any other claude are ignored — see
     *  isNestedClaudeEvent. */
    private readonly tabOwnerPid = new Map<string, number>()
    /** (tab, pid) pairs already reported as nested, so the log says it once. */
    private readonly nestedReported = new Set<string>()
    /** Liveness probe; a field so tests can substitute it. */
    isPidAlive: (pid: number) => boolean = pidIsAlive
    /** Command-line probe; a field so tests can substitute it. */
    processArgs: (pid: number) => string | null = processArgsSync
    /** Per-tab session id last set by the tab's OWN claude (owner pid, or the
     *  adopted background session). Events from unverified pids never move
     *  it, so a foreign spare can't plant its session here. */
    private readonly ownerSession = new Map<string, string>()
    /** Per-tab pid of the background session running the tab's own
     *  conversation (see isClaudeBackgroundSessionProcess). */
    private readonly adoptedPid = new Map<string, number>()
    /** pids already probed and found not to be a background session, so a
     *  nested claude costs one `ps`, not one per event. Bounded. */
    private readonly notBackgroundPids = new Set<number>()
    /** Per-tab transcript of the anchor session (`ownerSession`), as the
     *  tab's own claude reported it. Where a fork into a background session
     *  leaves its `continued-in` record. */
    private readonly ownerTranscript = new Map<string, string>()
    /** `continued-in` lookup probe; a field so tests can substitute it. */
    readContinuedIn: (transcriptPath: string, fromSessionId: string) => string[] = readContinuedInSessions
    /** `${tab}:${session}` -> time of the last lookup that found no record
     *  linking that session to the tab's conversation. Throttles retries to
     *  one per CONTINUED_IN_RETRY_MS. Bounded. */
    private readonly continuedInMissAt = new Map<string, number>()
    /** Tabs whose anchor session was reached through a `continued-in` record,
     *  i.e. it runs in a background process, not in the tab's claude. While
     *  set, a NEW pid resuming exactly that session after the adopted one
     *  died (the daemon respawning its worker) is adopted too. Cleared when
     *  the tab's own claude reports a session again, or the owner changes. */
    private readonly anchorFromContinuedIn = new Set<string>()
    /** Last owner pid TabMonitor reported per tab, kept through a null so a
     *  real replacement after a gap still resets the adoption. */
    private readonly lastOwnerPid = new Map<string, number>()
    /** Per tab: claude pid -> the session and transcript its latest event
     *  carried, from every claude event including cold-loaded ones. Lets the
     *  anchor be rebuilt when the owner becomes known after a window reload,
     *  since a viewer claude sends no more hooks. Bounded per tab. */
    private readonly seenPidSession = new Map<string, Map<number, { session: string, transcript?: string }>>()
    /** Per tab: session -> events dropped as nested that a later
     *  `continued-in` adoption should replay. Bounded and expiring. */
    private readonly pendingForkEvents = new Map<string, Map<string, { parsed: HookStatusFile, adapter: HookAdapter, at: number }[]>>()

    /** Notable drift findings since the user last dismissed them, newest last.
     *  Read by the sidebar to show a notice; bounded so it can't grow. */
    private driftNotices: { at: number, kind: string, message: string }[] = []

    private readonly workflowAgents = new Map<string, Map<string, number>>()

    /**
     * Per-tab subagents that came back to work after their SubagentStop with no
     * resume signal: agent id -> last event time (ms).
     *
     * Claude re-wakes a subagent when a background task it started finishes —
     * a Monitor firing, a background Bash completing — and fires no hook for
     * the wake. The agent just starts emitting tool events again. The exact
     * count in `liveAgentIds` cannot see that, so the row read "ready" while the
     * agent worked; on one tab it happened more than ten times in a morning.
     *
     * Kept apart from `liveAgentIds` so the authoritative count stays exact,
     * and contained the same way as workflow agents:
     *   1. Only agents this tab spawned or resumed and then saw stop — an
     *      unknown agent_id is never counted (the orphan-id leak).
     *   2. Within 60 s of the stop only when it starts a real tool, so the
     *      handback many agents log right after their stop does not revive them.
     *   3. Never on a tab with a workflow running; those agents are tracked
     *      separately.
     * Removed by the agent's next stop, a spawn or resume of the same id, a
     * session boundary or a reset, and stops counting after
     * WOKEN_AGENT_STALE_MS of silence.
     */
    private readonly wokenAgents = new Map<string, Map<string, number>>()
    /** Per-tab subagents that left the count via a stop: agent id -> stop time.
     *  Only these can count as self-woken. */
    private readonly stoppedAgents = new Map<string, Map<string, number>>()

    /**
     * Per-tab background shells that are still running, by Claude's own task id
     * (`tool_response.backgroundTaskId`).
     *
     * Two things are read from it, and neither changes the exact counts kept
     * elsewhere:
     *
     *   1. A subagent that has stopped but still owns a shell here is counted
     *      as in flight ({@link getSubagentInFlight}). Claude ends such an
     *      agent's turn "waiting on its own background work" and wakes it when
     *      the shell finishes; until then there is no event at all, and the row
     *      used to read "ready" in the middle of the work. Limited the same way
     *      as `wokenAgents`: only agents this tab saw running and then stop.
     *      The agent is not put back in `liveAgentIds` — the hold is derived
     *      from this map on every read, so it ends by itself when the last of
     *      its shells is closed, and an agent that wakes moves to `wokenAgents`
     *      without being counted twice.
     *   2. Shells that Claude moved to the background on its own add to the
     *      "N shell" badge ({@link getAutoBgShellInFlight}). TabMonitor counts
     *      background shells from the process tree, anchored on the `bg: 1`
     *      PreToolUse; these never had one, so it skips them as ordinary
     *      foreground commands. Shells the agent asked for stay with the
     *      process scan, which sees the exact moment they exit.
     *
     * A shell the MAIN agent owns never holds the row at "working": that is how
     * background shells and monitors have always behaved (badge only).
     *
     * Opened by PostToolUse(Bash) with `bg_task_id`. Closed by, in order of how
     * exact they are:
     *   - the completion notice for that id (`notice_task_id`) — Claude sends it
     *     only for the main agent's own shells;
     *   - a TaskStop for that id, or anything that ends the owning agent from
     *     outside (`killedAgentId`);
     *   - a Stop / SubagentStop whose list of running tasks no longer has the
     *     id (`tasks_reported`). The only sign for a subagent's shell: Claude
     *     wakes the agent when it finishes, and the agent's next stop carries
     *     the list;
     *   - without such a list (older Claude): the owning agent waking and
     *     stopping again closes what it had open at its previous stop;
     *   - BG_TASK_TTL_MS / BG_ASKED_TASK_TTL_MS from its last sign of life, but
     *     only once its owner has finished (`finishedAgents`), is past its hold
     *     cap (BG_ASKED_HOLD_MAX_MS / BG_AUTO_HOLD_MAX_MS, which also ends the
     *     hold), or for the main agent — so nothing here can keep a row
     *     "working" for good;
     *   - the session ending, a reset, the tab closing.
     * Kept across compaction, which stops nothing that runs in the background.
     */
    private readonly bgTasks = new Map<string, Map<string, BgTask>>()

    /**
     * Per tab, subagents that handed their result back (PostToolUse /
     * PreToolUse(SubagentHandback) with their agent_id) or whose notice said
     * `failed`: agent id -> time. Such an agent waits on nothing any more, so it
     * no longer holds the row and its shells fall back to the TTL. A spawn or a
     * SendMessage resume of the same id takes it out again.
     *
     * The hand-back, not the agent's own task notice: in the same replay 134 of
     * 149 "completed" notices for an agent id were followed by more work from
     * that agent with no resume — a background agent gets one at EVERY turn
     * that ends waiting on its own work. Of 1753 hand-backs, 3 were.
     */
    private readonly finishedAgents = new Map<string, Map<string, number>>()

    /**
     * Per tab, shells dropped by the TTL (never by an explicit end), with when,
     * so that a later stop that still lists them as running can put them back.
     * Bounded by MAX_EXPIRED_BG_TASKS.
     */
    private readonly expiredBgTasks = new Map<string, Map<string, BgTask & { droppedAt: number }>>()

    /**
     * Per tab, when each subagent was last seen starting work again: a spawn,
     * a SendMessage resume, a new background shell, or its own stop still
     * listing a task of its own (Claude then calls it "waiting on its own
     * background work"). A hand-back logged with an EARLIER timestamp is a late
     * line from before that and does not mark the agent finished — hook lines
     * land out of order under load (see BG_TASK_SETTLE_MS).
     */
    private readonly agentWorkedAt = new Map<string, Map<string, number>>()

    /**
     * Per tab, the last list of running tasks each agent's own stop carried
     * ('' = the main agent): when it was logged and what was on it.
     *
     * For one ordering only. Hooks are asynchronous, so the line for a Bash
     * call can land AFTER the stop that ended the same turn. That stop's list
     * was built after the call, so it already says whether the shell was still
     * running — but it has been processed, and no later event would close the
     * shell. A shell opened within BG_TASK_SETTLE_MS of its owner's last list
     * is therefore checked against it, and not opened if it is not there.
     */
    private readonly lastTaskList = new Map<string, Map<string, { at: number, ids: Set<string> }>>()

    /** Per-tab timestamp (ms) of the `PostToolUse(Workflow)` that armed the tab.
     *  Not restamped by a later launch while one is already running, so the
     *  elapsed timer cannot jump backwards. */
    private readonly workflowStartedAt = new Map<string, number>()

    /** Per-tab timestamp (ms) of the most recent event from ANY workflow agent
     *  (in-flight or terminal). The end-of-run signal is silence measured from
     *  here — see WORKFLOW_QUIET_MS — never an instantaneous count of 0, which
     *  waves make meaningless. */
    private readonly workflowLastAgentAt = new Map<string, number>()

    /**
     * Per-tab FIFO queue of timestamps for PreToolUse(Bash,
     * run_in_background:true) events that haven't yet been matched to a
     * concrete child PID by TabMonitor's process-tree poll. Each entry
     * means "we observed Claude *intend* to background a shell at time T;
     * the next new child of aiPid that appears in the poll should be
     * credited to this entry."
     *
     * Why a queue, not a count: order matters when several bg shells fire
     * in quick succession — TabMonitor claims them FIFO to keep the
     * intent → pid association at least roughly correct under load.
     *
     * Entries age out after BG_ARRIVAL_TTL_MS. The TTL covers the case
     * where the bash invocation was aborted before the shell actually
     * spawned (Claude crashed, user killed the tab, hook fired but tool
     * call never executed), so the queue doesn't grow without bound and
     * a stale arrival doesn't get falsely matched to a much-later child.
     */
    private readonly pendingBgArrivals = new Map<string, number[]>()

    /**
     * Per-tab map of currently-live Monitor task id → eviction deadline
     * (ms-since-epoch). Mirrors Claude's footer "M monitor" count: a
     * Monitor tool call adds its task id on PostToolUse(Monitor); the
     * matching PreToolUse(TaskStop) removes it; SessionStart/SessionEnd
     * resets the whole map.
     *
     * Why a map of id→deadline, not a bare Set or counter:
     *
     *   - id keys (not a counter): Claude can interleave many Monitor
     *     invocations and only stop some by id. A bare counter would let
     *     a TaskStop for an unknown id decrement the count, drifting from
     *     the footer. Keyed semantics — add only if absent, delete by
     *     exact match — make every transition idempotent and silently
     *     drop TaskStops for ids we never saw (the same robustness shape
     *     the liveAgentIds reducer uses for phantom SubagentStops).
     *
     *   - deadline values (not a Set): Claude fires NO hook when a
     *     monitor ends naturally — condition met ("stream ended") or
     *     timeout. Only an explicit TaskStop decrements. So a completed
     *     monitor's id would otherwise sit here until the next
     *     SessionStart/End, over-counting the badge (the bug this map
     *     fixes). Each id is stamped with `start + timeout_ms + grace`;
     *     {@link getMonitorInFlight} lazily evicts ids past their
     *     deadline. TaskStop still removes early on explicit stop.
     *
     *     Safety of the bound — a non-persistent monitor ends at first
     *     match OR timeout_ms, whichever is first, so its lifetime is
     *     ≤ timeout_ms and eviction trails the real end, never leads it.
     *     Verified against a real Claude trace (2026-06-10): four monitors
     *     with timeouts 120s / 1800s ran 118.4s / 241s / 244s / 291s — all
     *     inside their timeout, the 120s one with only 1.6s to spare (the
     *     grace covers that margin comfortably). CAVEAT: persistent
     *     monitors (`persistent: true`) keep streaming past first match;
     *     none appear in observed traces, and whether timeout_ms still
     *     bounds their total lifetime is unverified. If a persistent
     *     monitor outlives timeout_ms it would under-count until the next
     *     session — revisit with a real persistent trace if that surfaces.
     */
    private readonly liveMonitorTaskIds = new Map<string, Map<string, LiveMonitor>>()

    /**
     * Two more ends for a live Monitor, both read from ids only:
     *
     *   - Claude's task notice for the monitor's id with an ending status
     *     (completed / failed / killed …). Seen in real transcripts for
     *     monitors the main agent started; a subagent's monitor reports to the
     *     subagent, which fires no prompt hook, so it needs the second sign.
     *   - a Stop / SubagentStop list of running tasks that no longer has the
     *     id, with the same owner / settle rules as shells. Claude Code 2.1.351
     *     lists a running Monitor there as `{type: "monitor", status:
     *     "running"}` (probed 2026-12-18, replay/fixtures/real-agent-lifecycle-
     *     payloads.json). Still only used per tab once a list there has been
     *     seen to contain a tracked monitor id, so an older Claude that lists
     *     shells but not monitors cannot end every monitor at its next stop.
     *     Reset with the session.
     */
    private readonly monitorsSeenInTaskLists = new Set<string>()

    /**
     * Per-tab byte offset of the next unread byte in `<TAB_ID>.log`. Append-only
     * format means every event sits at a unique offset — once we've processed
     * bytes [0, tailOffset) of a file, those events are done and never need to
     * be re-evaluated, no matter how many fs.watch fires / 30s rescans /
     * cold-load re-entries hit the same file.
     *
     * This replaces the `(ts, event)`-keyed dedup map the old single-file
     * scheme used. Offset dedup is strictly stronger: it disambiguates
     * same-second same-event writes (e.g. two SubagentStops within one
     * wall-clock second — the v0.2 KNOWN LIMITATION the subagent counter
     * doc-comment used to call out — by their byte position, so the counter
     * decrements both as it should).
     *
     * Truncation handling: if a stat shows `size < tailOffset`, the file was
     * rotated / cleared externally and we MUST reset offset to 0; otherwise
     * we'd skip everything written after the truncation. Detected per ingest
     * via a size check before the read.
     */
    private readonly tailOffset = new Map<string, number>()

    /**
     * Last live-tab UUID set TabMonitor handed us via {@link retainOnly}.
     * {@link coldLoad}'s periodic rescan uses it to SKIP re-reading logs for
     * CLOSED tabs: the on-disk handler never unlinks a closed tab's log, and
     * retainOnly drops that tab's `map`/`tailOffset` every tick — so without
     * this gate the 30 s rescan re-ingests every closed-tab log from offset 0
     * (full read + parse + Buffer.alloc) only to have retainOnly drop it again,
     * an IO/CPU/GC thrash that grows with on-disk log volume (the long-runtime
     * slowdown). `null` until the first tick, so the INITIAL cold load still
     * reads everything to discover state. Never set to an empty set (the
     * caller skips zero-tab scans), so it can't skip every tab.
     */
    private lastKnownLiveTabIds: ReadonlySet<string> | null = null

    /** Open tabs whose agent (by process scan) is codex → what their TUI argv
     *  says (see {@link CodexTabInfo}). Set by TabMonitor each tick via
     *  {@link setCodexTabs}; `null` until the first tick. */
    private codexTabs: ReadonlyMap<string, CodexTabInfo> | null = null
    /** session id → tab whose IN-PROCESS codex wrote a line for it (that line's
     *  tab id is the tab's own environment, so the binding is structural), and
     *  that codex's pid once known. Dropped when the tab's codex pid changes or
     *  the tab no longer runs codex. Insertion-ordered, oldest evicted past
     *  INPROC_CODEX_SESSIONS_MAX. */
    private readonly inprocCodexSession = new Map<string, { tabId: string, pid: number | null }>()
    /** Shared codex lines no tab could take yet, by session id (bounded; see
     *  HELD_CODEX_LINE_MS). */
    private readonly heldCodexLines = new Map<string, HookStatusFile[]>()
    /** Session ids seen on shared codex lines this run (insertion-ordered by
     *  last sighting, bounded by KNOWN_CODEX_SESSIONS_MAX). */
    private readonly knownCodexSessions = new Set<string>()
    /** Bytes of {@link SHARED_CODEX_LOG} already read, and the inode they were
     *  read from (the handler renames the file to `.1` past its cap). */
    private sharedCodexOffset = 0
    private sharedCodexIno: number | null = null
    /** False until this watcher's first read of the shared log, which reads
     *  only its last SHARED_CODEX_COLD_TAIL_BYTES. */
    private sharedCodexRead = false
    /** codex-bound grant files THIS watcher wrote: session → tab, expiry (s).
     *  Each window has its own watcher, so a watcher only removes its own. */
    private readonly codexBoundWritten = new Map<string, { tabId: string, exp: number }>()
    private codexBoundSync: Promise<void> = Promise.resolve()
    private codexBoundSweptAt = 0

    /** Per-file in-flight guard for {@link ingest}: filePath → "a concurrent
     *  call arrived while this one ran, so re-run once after". Serializes
     *  ingests of one file so two passes can't snapshot the same tailOffset and
     *  double-process the same lines. */
    private readonly ingestInFlight = new Map<string, boolean>()

    /** Per-tab time (ms) of the last bare ESC the user pressed. Events from
     *  before it that arrive after it must not set the row back to working. */
    private readonly lastEscAt = new Map<string, number>()

    /** Per-tab codex questions waiting on the user — see
     *  {@link trackCodexQuestions}. Main-agent lines only. Rebuilt from the
     *  per-tab log on a cold load like the status itself. */
    private readonly codexQuestions = new Map<string, CodexQuestionState>()

    /**
     * Stamp of when this HookWatcher instance was constructed. Used to
     * distinguish "fresh" events written during this run from "stale" events
     * left in the state dir by prior runs / closed tabs. Counter mutations
     * are gated on `eventAt >= startupTs`, so cold-loading a stale file whose
     * last-write was PreToolUse(Task) does NOT pollute the counter for a
     * tab_id the matching SubagentStop will never come back for.
     *
     * UNIT-CORRECTNESS NOTE: Claude's handler timestamp is `date +%s` (whole
     * seconds), which we multiply by 1000 in ingest to derive `eventAt` in
     * ms. That means `eventAt` is always a multiple of 1000. If we naively
     * kept `Date.now()` with its sub-second precision, every event firing
     * inside the same wall-clock second as launch would have
     * `eventAt = floor(launchMs / 1000) * 1000 < Date.now()` and get
     * mis-classified as stale (lost the increment / decrement). Flooring
     * startupTs to the same second-granularity it'll be compared against
     * makes `eventAt >= startupTs` correct in that boundary second.
     */
    private readonly startupTs = Math.floor(Date.now() / 1000) * 1000

    private watcher: fsSync.FSWatcher | null = null
    private rescanTimer: NodeJS.Timeout | null = null
    private pollTimer: NodeJS.Timeout | null = null
    private pollRunning = false
    private destroyed = false
    /** Debounce: a Claude turn fires several events in quick succession;
     *  coalesce into one observable emission so the sidebar repaints once. */
    private flushScheduled = false

    constructor (
        private registry: HookAdapterRegistry,
        private runtime: HookRuntimeService,
    ) {
        void this.start()
    }

    ngOnDestroy (): void {
        this.destroyed = true
        this.removeOwnCodexBoundFiles()
        this.watcher?.close()
        this.watcher = null
        if (this.rescanTimer) {
            clearInterval(this.rescanTimer)
            this.rescanTimer = null
        }
        if (this.pollTimer) {
            clearInterval(this.pollTimer)
            this.pollTimer = null
        }
    }

    /** Sync lookup used by the sidebar render path. */
    getStatus (tabId: string): HookSnapshot | null {
        return this.map.get(tabId) ?? null
    }

    /**
     * Synthetic Working→Idle override. The agent CLIs (claude, codex, …)
     * intercept ESC at raw-stdin level and abort in-flight LLM/tool work
     * without firing any hook event during the LLM-thinking window, so
     * without this path the row would stay stuck on `working` until the
     * next user prompt. EscInterruptService is the caller.
     *
     * No-op when:
     *   - No snapshot yet (we'd be fabricating a tool we don't know).
     *   - Already Idle (nothing to do).
     *
     * NeedsPermission IS flipped to Idle. A confirmed bare ESC there is the
     * user cancelling the permission prompt, which returns the agent to the
     * input prompt (idle) WITHOUT firing any clearing hook — so previously the
     * row stayed stuck on `needs_permission` forever. (The earlier "refuse, it
     * would hide a real prompt" stance assumed a follow-up PreToolUse always
     * re-establishes status; on a cancel-to-idle there is none.) If the agent
     * actually continued instead of going idle, its next real hook
     * (PreToolUse / Stop / a fresh PermissionRequest) re-establishes the true
     * status, so a wrong Idle self-corrects.
     *
     * `reason` goes to the debug log.
     */
    forceIdle (tabId: string, reason: string): boolean {
        const current = this.map.get(tabId)
        if (!current) return false
        if (current.status === TabStatus.Idle) return false
        this.map.set(tabId, { ...current, status: TabStatus.Idle, eventAt: Date.now() })
        debugLog.log('info', 'watcher', `${tabId.slice(0, 8)} forced ${current.status} → idle (${reason})`)
        this.emit()
        return true
    }

    /**
     * The user pressed a bare ESC in this tab. Besides forcing the row idle,
     * remember when: the event that started the interrupted turn may still be
     * undelivered, and would otherwise set the row to working for good.
     */
    noteEsc (tabId: string, reason: string, at = Date.now()): void {
        this.lastEscAt.set(tabId, at)
        // Codex questions are deliberately left alone: ESC in codex's question
        // pane only collapses it (the question stays open), and ESC on a
        // blocking question often just closes a confirmation. Nothing in the
        // log says the turn was interrupted — see trackCodexQuestions.
        this.forceIdle(tabId, reason)
    }

    /**
     * Codex questions waiting on the user, for the row's badge — or null.
     * Status is untouched by the async kind: codex keeps working while it
     * waits, so the badge is the only sign. See {@link trackCodexQuestions}.
     */
    getQuestionBadge (tabId: string): QuestionBadge | null {
        const st = this.codexQuestions.get(tabId)
        if (!st) return null
        const open = mergeQuestionGroups(st.blocking, st.pending)
        if (open) return { state: 'pending', count: open.count, titles: [...open.titles], blocking: !!st.blocking }
        if (st.unanswered) return { state: 'unanswered', count: st.unanswered.count, titles: [...st.unanswered.titles], blocking: false }
        return null
    }

    /** The turn ended (Stop): open async questions become `unanswered`, a
     *  blocking call is over. Returns true if anything changed. */
    private endCodexQuestionTurn (tabId: string): boolean {
        const st = this.codexQuestions.get(tabId)
        if (!st || (!st.pending && !st.blocking)) return false
        st.unanswered = mergeQuestionGroups(st.unanswered, st.pending)
        st.pending = null
        st.blocking = null
        if (!st.unanswered) this.codexQuestions.delete(tabId)
        return true
    }

    /**
     * Fold one codex main-agent line into the tab's question state. Keyed on
     * structured fields only — the event name and the tool name; the question
     * count/texts the handler read from `tool_input.questions` are display
     * data, never matched on.
     *
     *   PostToolUse(request_user_input_async) → pending += its questions. The
     *     PostToolUse, not the PreToolUse: codex validates the questions in the
     *     tool itself (after PreToolUse) and fires PostToolUse only on success,
     *     i.e. only once the questions are actually on screen. Both land in
     *     the same second in real logs.
     *   PreToolUse(request_user_input)        → blocking (status is set to
     *     needs_permission in processEvent). Any later line of the session
     *     ends it: codex runs that tool exclusively, so the next event comes
     *     after it returned — PostToolUse on success, or nothing at all when it
     *     failed (no PostToolUse on failure), then the next tool or Stop.
     *   UserPromptSubmit                      → everything cleared. The answer
     *     to an async question is sent as a user message, which runs this hook
     *     both mid-turn (steered input) and at the prompt.
     *   Stop                                  → pending → unanswered.
     *   SessionStart (not compaction), or UserPromptSubmit of another session
     *                                         → everything cleared.
     *
     * Lines of another session that are neither are ignored: codex's other
     * threads (sub-sessions) send hooks under their own session id, and with
     * no agent_id. Subagent lines (`agent_id`) are ignored too: codex does not
     * give subagents the async tool, and its handler rejects the blocking one
     * for them.
     *
     * ESC changes nothing here (see noteEsc). But a question line written
     * before an ESC the user has already pressed and delivered only after it
     * sets nothing — the same late-line rule as the status (cancelledByEsc).
     *
     * Not exact: a turn that fails fires no Stop, so its open questions stay
     * `pending` until the next prompt; a turn interrupted by ESC likewise
     * (codex has an Interrupt hook, but subscribing it would put a new
     * untrusted hook — a review prompt — in front of every user). A Stop
     * hook that blocks the stop makes codex continue the turn, yet the
     * questions already read `unanswered`.
     */
    private trackCodexQuestions (parsed: HookStatusFile, adapter: HookAdapter): boolean {
        if (adapter.id !== 'codex' || parsed.agent_id) return false
        const tabId = parsed.tab_id
        let changed = false
        let st = this.codexQuestions.get(tabId)
        const sid = parsed.session_id || ''
        const ev = parsed.event
        const tool = parsed.tool_name || ''
        if (st && sid && st.sessionId && sid !== st.sessionId) {
            if (ev !== 'SessionStart' && ev !== 'UserPromptSubmit') return false
            this.codexQuestions.delete(tabId)
            st = undefined
            changed = true
        }
        const escAt = this.lastEscAt.get(tabId)
        const beforeEsc = escAt !== undefined && (parsed.ts || 0) * 1000 < Math.floor(escAt / 1000) * 1000
        if (ev === 'UserPromptSubmit' || (ev === 'SessionStart' && parsed.source !== 'compact')) {
            return this.codexQuestions.delete(tabId) || changed
        }
        if (ev === 'Stop') {
            return this.endCodexQuestionTurn(tabId) || changed
        }
        if (ev === 'PreToolUse' && tool === CODEX_SYNC_QUESTION_TOOL && !beforeEsc) {
            st = st ?? { sessionId: sid, pending: null, blocking: null, unanswered: null }
            st.sessionId = st.sessionId || sid
            st.blocking = questionGroupOf(parsed)
            this.codexQuestions.set(tabId, st)
            return true
        }
        if (st?.blocking) {
            st.blocking = null
            changed = true
        }
        if (ev === 'PostToolUse' && tool === CODEX_ASYNC_QUESTION_TOOL && !beforeEsc) {
            st = st ?? { sessionId: sid, pending: null, blocking: null, unanswered: null }
            st.sessionId = st.sessionId || sid
            st.pending = mergeQuestionGroups(st.pending, questionGroupOf(parsed))
            this.codexQuestions.set(tabId, st)
            return true
        }
        if (st && !st.pending && !st.blocking && !st.unanswered) this.codexQuestions.delete(tabId)
        return changed
    }

    /**
     * Was this status already cancelled by an ESC the user pressed after it?
     * Hook timestamps are whole seconds. For `working`, the ESC's own second
     * counts as before it: wrongly idle is corrected by the next event, wrongly
     * working never is. For `needs_permission` it counts as after it, so a real
     * prompt is never hidden.
     */
    private cancelledByEsc (tabId: string, status: TabStatusType, eventAt: number): boolean {
        const escAt = this.lastEscAt.get(tabId)
        if (escAt === undefined) {
            return false
        }
        const escSecond = Math.floor(escAt / 1000) * 1000
        return status === TabStatus.Working && eventAt <= escSecond
            || status === TabStatus.NeedsPermission && eventAt < escSecond
    }

    /** Sync lookup — how many subagents the main agent has spawned without a
     *  SubagentStop for them yet. TabMonitor uses this to keep the row
     *  green even after the main agent fires Stop. */
    getSubagentInFlight (tabId: string): number {
        // Woken first: it drops agents gone silent, which the hold below may
        // then pick up again.
        const woken = this.getWokenInFlight(tabId)
        return (this.liveAgentIds.get(tabId)?.size ?? 0) + woken + this.getHeldAgentCount(tabId)
    }

    /** Background shells of this tab that Claude moved to the background by
     *  itself. TabMonitor adds them to the shell badge — see `bgTasks`. */
    getAutoBgShellInFlight (tabId: string): number {
        let n = 0
        for (const task of this.openBgTasks(tabId)?.values() ?? []) {
            if (task.auto) {
                n++
            }
        }
        return n
    }

    /**
     * The tab's tracked background shells, without the ones dropped by the TTL —
     * see `bgTasks`. A shell whose owner may still be waiting on it is exempt
     * from the TTL until the owner's hold cap; past that, only lists that keep
     * showing it running keep it (the shell badge must not lose a shell Claude
     * still reports as running).
     */
    private openBgTasks (tabId: string): Map<string, BgTask> | undefined {
        const tasks = this.bgTasks.get(tabId)
        if (!tasks) {
            return undefined
        }
        const now = this.now()
        const short = tabId.slice(0, 8)
        for (const [id, task] of tasks) {
            if (!this.pastHoldCap(task, now) && this.ownerStillWorking(tabId, task.owner)) {
                continue
            }
            const ttl = task.auto ? BG_TASK_TTL_MS : BG_ASKED_TASK_TTL_MS
            if (now - task.seenAt > ttl) {
                tasks.delete(id)
                this.rememberExpired(tabId, id, task, now)
                debugLog.log('debug', 'bgtask', `${short} -bgtask ${id} (no sign of it for ${Math.round(ttl / 60_000)} min)`)
            }
        }
        if (tasks.size === 0) {
            this.bgTasks.delete(tabId)
            return undefined
        }
        return tasks
    }

    /** Has this shell been holding its owner for longer than it may? */
    private pastHoldCap (task: BgTask, now: number): boolean {
        return now - task.openedAt > (task.auto ? BG_AUTO_HOLD_MAX_MS : BG_ASKED_HOLD_MAX_MS)
    }

    /**
     * Has the subagent that owns a shell not finished yet, so that it may still
     * be waiting on it? Only for a subagent this tab saw running (live, woken or
     * stopped) — never the main agent, which does not hold the row, and never an
     * id this tab knows nothing about. Finished = `finishedAgents`.
     */
    private ownerStillWorking (tabId: string, owner: string): boolean {
        if (!owner || this.finishedAgents.get(tabId)?.has(owner)) {
            return false
        }
        return !!this.liveAgentIds.get(tabId)?.has(owner)
            || !!this.stoppedAgents.get(tabId)?.has(owner)
            || !!this.wokenAgents.get(tabId)?.has(owner)
    }

    private rememberExpired (tabId: string, id: string, task: BgTask, droppedAt: number): void {
        let expired = this.expiredBgTasks.get(tabId)
        if (!expired) {
            expired = new Map()
            this.expiredBgTasks.set(tabId, expired)
        }
        expired.delete(id)
        expired.set(id, { ...task, droppedAt })
        if (expired.size > MAX_EXPIRED_BG_TASKS) {
            expired.delete(expired.keys().next().value)
        }
    }

    /** Does this subagent own a tracked background shell or monitor? Used to
     *  tell a subagent woken by its own background work from drift. */
    ownsBackgroundWork (tabId: string, agentId: string): boolean {
        if (!agentId) {
            return false
        }
        for (const task of this.openBgTasks(tabId)?.values() ?? []) {
            if (task.owner === agentId) {
                return true
            }
        }
        const now = this.now()
        for (const m of this.liveMonitorTaskIds.get(tabId)?.values() ?? []) {
            if (m.owner === agentId && m.deadline > now) {
                return true
            }
        }
        return false
    }

    /** Stopped subagents still waiting on a background shell of their own —
     *  see `bgTasks`. An agent that has handed back waits on nothing. */
    private getHeldAgentCount (tabId: string): number {
        const tasks = this.openBgTasks(tabId)
        if (!tasks) {
            return 0
        }
        const live = this.liveAgentIds.get(tabId)
        const woken = this.wokenAgents.get(tabId)
        const stopped = this.stoppedAgents.get(tabId)
        const finished = this.finishedAgents.get(tabId)
        const now = this.now()
        const held = new Set<string>()
        for (const task of tasks.values()) {
            const owner = task.owner
            if (
                owner && stopped?.has(owner) && !live?.has(owner) && !woken?.has(owner) && !finished?.has(owner)
                && !this.pastHoldCap(task, now)
            ) {
                held.add(owner)
            }
        }
        return held.size
    }

    /**
     * Fold one live event into `bgTasks`. Must run BEFORE `trackWokenAgent`:
     * it reads the agent's previous stop time and whether it is counted as
     * woken, both of which that call overwrites. `wasLive` is as there.
     * Returns true if a shell was opened or closed.
     */
    private trackBgTasks (parsed: HookStatusFile, eventAt: number, wasLive: boolean): boolean {
        const tabId = parsed.tab_id
        const short = tabId.slice(0, 8)
        if (endsSession(parsed)) {
            this.lastTaskList.delete(tabId)
            this.finishedAgents.delete(tabId)
            this.agentWorkedAt.delete(tabId)
            this.expiredBgTasks.delete(tabId)
            this.monitorsSeenInTaskLists.delete(tabId)
            return this.bgTasks.delete(tabId)
        }
        let tasks = this.bgTasks.get(tabId)
        let changed = false
        const close = (id: string, why: string): void => {
            if (tasks?.delete(id)) {
                changed = true
                debugLog.log('debug', 'bgtask', `${short} -bgtask ${id} (${why}) → ${tasks.size}`)
            }
        }

        // Whether each owner has finished — see `finishedAgents`. Changes what
        // the hold counts, so it is a change for the row.
        if (this.trackFinishedAgent(parsed, eventAt)) {
            changed = true
        }

        if (parsed.event === 'PostToolUse' && parsed.tool_name === 'Bash' && parsed.bg_task_id) {
            const owner = parsed.agent_id ?? ''
            // This line may have landed after the stop that ended its turn —
            // see `lastTaskList`.
            const last = this.lastTaskList.get(tabId)?.get(owner)
            const endedAlready = !!last && Math.abs(eventAt - last.at) <= BG_TASK_SETTLE_MS && !last.ids.has(parsed.bg_task_id)
            if (endedAlready) {
                debugLog.log('debug', 'bgtask', `${short} skip bgtask ${parsed.bg_task_id} (not on its owner's stop just before)`)
            }
            tasks ??= new Map()
            if (!endedAlready && !tasks.has(parsed.bg_task_id)) {
                tasks.set(parsed.bg_task_id, { owner, auto: parsed.bg !== 1, openedAt: eventAt, seenAt: eventAt })
                this.bgTasks.set(tabId, tasks)
                this.expiredBgTasks.get(tabId)?.delete(parsed.bg_task_id)
                changed = true
                debugLog.log('debug', 'bgtask', `${short} +bgtask ${parsed.bg_task_id} (${owner ? `agent ${owner.slice(0, 8)}` : 'main'}, ${parsed.bg === 1 ? 'asked for' : 'moved by Claude'}) → ${tasks.size}`)
            }
        }
        const isStop = parsed.event === 'Stop' || parsed.event === 'SubagentStop' || parsed.event === 'StopFailure'
        const listed = isStop ? reportedLiveTaskIds(parsed) : null
        const stopper = parsed.agent_id ?? ''
        if (listed) {
            let lists = this.lastTaskList.get(tabId)
            if (!lists) {
                lists = new Map()
                this.lastTaskList.set(tabId, lists)
            }
            lists.delete(stopper)
            lists.set(stopper, { at: eventAt, ids: listed })
            if (lists.size > MAX_STOPPED_AGENTS) {
                lists.delete(lists.keys().next().value)
            }
            const expired = this.expiredBgTasks.get(tabId)
            // A subagent whose own stop still lists a task of its own is
            // "waiting on its own background work", in Claude's words, whatever
            // it handed back before: Claude wakes it when that work ends (seen
            // in a probe: hand-back, then a stop listing its shell, then woken
            // and working again 40 s later). Not finished.
            if (parsed.event === 'SubagentStop' && stopper) {
                const ownsListed = [...listed].some(id => tasks?.get(id)?.owner === stopper || expired?.get(id)?.owner === stopper)
                if (ownsListed && this.noteAgentWorked(tabId, stopper, eventAt)) {
                    changed = true
                }
            }
            // Claude still lists it as running: that is a sign of life, from
            // any agent's list. And a shell the TTL already dropped comes back
            // when a list still has it: its owner's own stop at once, anyone
            // else's once it is clearly later than the drop (BG_TASK_SETTLE_MS).
            // Never past its hold cap, never for an owner that has finished.
            for (const id of listed) {
                const open = tasks?.get(id)
                if (open) {
                    open.seenAt = Math.max(open.seenAt, eventAt)
                    continue
                }
                const old = expired?.get(id)
                if (
                    old
                    && (old.owner === stopper || eventAt - old.droppedAt >= BG_TASK_SETTLE_MS)
                    && !this.finishedAgents.get(tabId)?.has(old.owner)
                    && !this.pastHoldCap(old, eventAt)
                ) {
                    expired!.delete(id)
                    tasks ??= new Map()
                    const { droppedAt: _dropped, ...task } = old
                    tasks.set(id, { ...task, seenAt: eventAt })
                    this.bgTasks.set(tabId, tasks)
                    changed = true
                    debugLog.log('debug', 'bgtask', `${short} +bgtask ${id} (a stop still lists it) → ${tasks.size}`)
                }
            }
        }
        if (!tasks) {
            return changed
        }

        // Ended from outside: the shell itself, or the agent that owns it.
        const killed = killedAgentId(parsed)
        if (killed) {
            close(killed, 'stopped')
            for (const [id, task] of tasks) {
                if (task.owner === killed) {
                    close(id, 'its agent was stopped')
                }
            }
        }
        // Claude's notice that the shell ended. An agent's own notice has the
        // agent's id, which is no key here, so it closes nothing.
        if (parsed.event === 'UserPromptSubmit' && parsed.notice_task_id && parsed.notice_status && parsed.notice_status !== 'running') {
            close(parsed.notice_task_id, parsed.notice_status)
        }

        if (listed) {
            for (const [id, task] of tasks) {
                if (!listed.has(id) && (task.owner === stopper || eventAt - task.openedAt >= BG_TASK_SETTLE_MS)) {
                    close(id, 'no longer listed as running')
                }
            }
        } else if (isStop && parsed.agent_id && parsed.event !== 'Stop') {
            // No list on this stop (older Claude). An agent that stopped, came
            // back to work and now stops again was woken by what it had been
            // waiting for.
            const agentId = parsed.agent_id
            const prevStop = this.stoppedAgents.get(tabId)?.get(agentId)
            const cameBack = wasLive || !!this.wokenAgents.get(tabId)?.has(agentId)
            if (cameBack && prevStop !== undefined) {
                for (const [id, task] of tasks) {
                    if (task.owner === agentId && task.openedAt <= prevStop) {
                        close(id, 'its agent woke and stopped again')
                    }
                }
            }
        }
        if (tasks.size === 0) {
            this.bgTasks.delete(tabId)
        }
        return changed
    }

    /**
     * Remove live monitors this event says have ended: a TaskStop or killed
     * notice for the id (`killed`), Claude's task notice for the id with any
     * ending status, or — once monitors are known to be on Claude's lists — a
     * stop whose list no longer has the id. See `monitorsSeenInTaskLists`.
     * Returns true if the count changed.
     */
    private trackMonitorEnds (parsed: HookStatusFile, eventAt: number, killed: string): boolean {
        const tabId = parsed.tab_id
        const live = this.liveMonitorTaskIds.get(tabId)
        if (!live) {
            return false
        }
        const short = tabId.slice(0, 8)
        let changed = false
        const end = (id: string, why: string): void => {
            if (live.delete(id)) {
                changed = true
                debugLog.log('debug', 'monitor', `${short} -monitor ${id} (${why}) → ${live.size}`)
            }
        }
        // TaskStop also targets backgrounded Bash shells (same tool, different
        // task-id domain). Ids that are not a live monitor match nothing.
        if (killed) {
            end(killed, 'stopped')
        }
        if (parsed.event === 'UserPromptSubmit' && parsed.notice_task_id && parsed.notice_status && parsed.notice_status !== 'running') {
            end(parsed.notice_task_id, parsed.notice_status)
        }
        const isStop = parsed.event === 'Stop' || parsed.event === 'SubagentStop' || parsed.event === 'StopFailure'
        const listed = isStop ? reportedLiveTaskIds(parsed) : null
        if (listed) {
            for (const id of live.keys()) {
                if (listed.has(id)) {
                    this.monitorsSeenInTaskLists.add(tabId)
                }
            }
            if (this.monitorsSeenInTaskLists.has(tabId)) {
                // Same rules as for shells: the owner's own list is proof at
                // once, anyone else's only once it is clearly later than the
                // start (hooks run asynchronously — see BG_TASK_SETTLE_MS).
                const stopper = parsed.agent_id ?? ''
                for (const [id, m] of live) {
                    if (!listed.has(id) && (m.owner === stopper || eventAt - m.openedAt >= BG_TASK_SETTLE_MS)) {
                        end(id, 'no longer listed as running')
                    }
                }
            }
        }
        if (live.size === 0) {
            this.liveMonitorTaskIds.delete(tabId)
        }
        return changed
    }

    /**
     * Fold one event into `finishedAgents`. Returns true if the set changed.
     * Finished: the agent's SubagentHandback, or Claude's notice that it
     * `failed` — unless the agent was seen starting work again at a later
     * timestamp (`agentWorkedAt`). Not finished any more: a spawn or resume of
     * the id, or the agent putting a new shell in the background. (Its own stop
     * still listing a task of its own does the same — see trackBgTasks.)
     */
    private trackFinishedAgent (parsed: HookStatusFile, eventAt: number): boolean {
        const tabId = parsed.tab_id
        let changed = false
        for (const id of [parsed.spawn_agent_id, parsed.resumed_agent_id, parsed.bg_task_id ? parsed.agent_id : '']) {
            if (id && this.noteAgentWorked(tabId, id, eventAt)) {
                changed = true
            }
        }
        let done = ''
        if ((parsed.event === 'PreToolUse' || parsed.event === 'PostToolUse') && parsed.tool_name === 'SubagentHandback' && parsed.agent_id) {
            done = parsed.agent_id
        } else if (
            parsed.event === 'UserPromptSubmit' && parsed.notice_status === 'failed' && parsed.notice_task_id
            && (this.stoppedAgents.get(tabId)?.has(parsed.notice_task_id) || this.liveAgentIds.get(tabId)?.has(parsed.notice_task_id))
        ) {
            done = parsed.notice_task_id
        }
        if (!done) {
            return changed
        }
        const worked = this.agentWorkedAt.get(tabId)?.get(done)
        if (worked !== undefined && worked > eventAt) {
            debugLog.log('debug', 'bgtask', `${tabId.slice(0, 8)} ignore late hand-back of ${done.slice(0, 8)}`)
            return changed
        }
        let finished = this.finishedAgents.get(tabId)
        if (finished?.has(done)) {
            return changed
        }
        if (!finished) {
            finished = new Map()
            this.finishedAgents.set(tabId, finished)
        }
        finished.set(done, eventAt)
        if (finished.size > MAX_STOPPED_AGENTS) {
            finished.delete(finished.keys().next().value)
        }
        debugLog.log('debug', 'bgtask', `${tabId.slice(0, 8)} finished ${done.slice(0, 8)}`)
        return true
    }

    /** The agent started work again at `at`: not finished, and a hand-back
     *  stamped before `at` is stale. Returns true if it had been finished. */
    private noteAgentWorked (tabId: string, agentId: string, at: number): boolean {
        let worked = this.agentWorkedAt.get(tabId)
        if (!worked) {
            worked = new Map()
            this.agentWorkedAt.set(tabId, worked)
        }
        worked.delete(agentId)
        worked.set(agentId, Math.max(at, worked.get(agentId) ?? at))
        if (worked.size > MAX_STOPPED_AGENTS) {
            worked.delete(worked.keys().next().value)
        }
        const finished = this.finishedAgents.get(tabId)
        if (!finished?.delete(agentId)) {
            return false
        }
        if (finished.size === 0) {
            this.finishedAgents.delete(tabId)
        }
        return true
    }

    /** Self-woken subagents still counted — see `wokenAgents`. */
    private getWokenInFlight (tabId: string): number {
        const agents = this.wokenAgents.get(tabId)
        if (!agents) {
            return 0
        }
        const now = this.now()
        for (const [id, seen] of agents) {
            if (now - seen > WOKEN_AGENT_STALE_MS) {
                agents.delete(id)
            }
        }
        if (agents.size === 0) {
            this.wokenAgents.delete(tabId)
        }
        return agents.size
    }

    /**
     * Fold one live event into `wokenAgents`. Called after the live set has
     * absorbed the event; `wasLive` says whether the event's agent was in the
     * live set BEFORE it, which a stop has just undone. Returns true if the
     * count changed.
     */
    private trackWokenAgent (parsed: HookStatusFile, eventAt: number, wasLive: boolean): boolean {
        const tabId = parsed.tab_id
        const short = tabId.slice(0, 8)
        if (endsSession(parsed)) {
            this.stoppedAgents.delete(tabId)
            return this.wokenAgents.delete(tabId)
        }
        const woken = this.wokenAgents.get(tabId)
        let changed = false
        // A spawn or resume puts the id in the live set; drop it here so it is
        // not counted twice.
        for (const id of [parsed.spawn_agent_id, parsed.resumed_agent_id]) {
            if (id) {
                this.stoppedAgents.get(tabId)?.delete(id)
                if (woken?.delete(id)) {
                    changed = true
                }
            }
        }
        // Stopped from outside: gone, see `killedAgentId`. Noted as stopped, so it
        // is counted again should it turn out to be alive.
        const killed = killedAgentId(parsed)
        if (killed && woken?.delete(killed)) {
            this.noteStopped(tabId, killed, eventAt)
            changed = true
        }
        const agentId = parsed.agent_id
        if (!agentId) {
            return changed
        }
        if (parsed.event === 'SubagentStop' || parsed.event === 'StopFailure') {
            const wasWoken = !!woken?.delete(agentId)
            if (wasWoken) {
                debugLog.log('debug', 'subagent', `${short} -stop woken ${agentId.slice(0, 8)}`)
                changed = true
            }
            if (wasLive || wasWoken) {
                this.noteStopped(tabId, agentId, eventAt)
            }
            return changed
        }
        if (parsed.event !== 'PreToolUse' && parsed.event !== 'PostToolUse') {
            return changed
        }
        if (woken?.has(agentId)) {
            woken.set(agentId, eventAt)
            return changed
        }
        const stopTs = this.stoppedAgents.get(tabId)?.get(agentId)
        // Right after a stop, only the start of a real tool call is proof of a
        // wake-up: the handback that ends an agent's turn is often logged just
        // after its stop. In the hook logs of a real machine (2026-12-14) all
        // ~1200 events trailing a final stop were SubagentHandback, and every
        // agent that started another tool within 60 s went on to a later stop.
        const startsWork = parsed.event === 'PreToolUse' && parsed.tool_name !== 'SubagentHandback'
        if (
            stopTs === undefined
            || eventAt - stopTs <= SUBAGENT_TOMBSTONE_TTL_MS && !startsWork
            || !!this.liveAgentIds.get(tabId)?.has(agentId)
            || this.isWorkflowRunning(tabId)
            || parsed.agent_type === 'workflow-subagent'
        ) {
            return changed
        }
        const agents = woken ?? new Map<string, number>()
        agents.set(agentId, eventAt)
        this.wokenAgents.set(tabId, agents)
        debugLog.log('debug', 'subagent', `${short} +wake ${agentId.slice(0, 8)} (${Math.round((eventAt - stopTs) / 1000)}s after its stop)`)
        return true
    }

    private noteStopped (tabId: string, agentId: string, at: number): void {
        let stopped = this.stoppedAgents.get(tabId)
        if (!stopped) {
            stopped = new Map()
            this.stoppedAgents.set(tabId, stopped)
        }
        stopped.delete(agentId)
        stopped.set(agentId, at)
        if (stopped.size > MAX_STOPPED_AGENTS) {
            stopped.delete(stopped.keys().next().value)
        }
    }

    /**
     * Remember when each live agent last did something, and at the main agent's
     * compaction drop the ones that went silent long ago. A dropped agent is
     * noted as stopped, so if it was alive after all its next tool call counts
     * it again (`wokenAgents`). Call after the live set has absorbed the event.
     * Returns true if the count changed.
     */
    private trackLiveAgentActivity (parsed: HookStatusFile, eventAt: number): boolean {
        const tabId = parsed.tab_id
        const live = this.liveAgentIds.get(tabId)
        if (!live) {
            this.liveAgentSeen.delete(tabId)
            return false
        }
        const seen = this.liveAgentSeen.get(tabId) ?? new Map<string, number>()
        this.liveAgentSeen.set(tabId, seen)
        for (const id of [parsed.agent_id, parsed.spawn_agent_id, parsed.resumed_agent_id]) {
            if (id && live.has(id)) {
                seen.set(id, eventAt)
            }
        }
        for (const id of seen.keys()) {
            if (!live.has(id)) {
                seen.delete(id)
            }
        }
        if (parsed.event !== 'SessionStart' || parsed.source !== 'compact' || parsed.agent_id) {
            return false
        }
        let changed = false
        for (const id of [...live]) {
            const at = seen.get(id) ?? 0
            if (eventAt - at <= COMPACT_SILENT_AGENT_MS) {
                continue
            }
            live.delete(id)
            seen.delete(id)
            this.noteStopped(tabId, id, at)
            changed = true
            debugLog.log('debug', 'subagent', `${tabId.slice(0, 8)} -silent ${id.slice(0, 8)} at compaction → ${live.size}`)
        }
        if (live.size === 0) {
            this.liveAgentIds.delete(tabId)
            this.liveAgentSeen.delete(tabId)
        }
        return changed
    }

    /**
     * Fold one event into the per-tab `Workflow` tracker. Returns true if the
     * tab's workflow state changed in a way the UI would notice.
     *
     * Ordering guarantee for the tombstone: `processEvent` calls this BEFORE it
     * seeds the tombstone for the same event, and lines are processed
     * sequentially — so a trailing tool event on the NEXT line, after a stop,
     * sees the tombstone and cannot resurrect the agent. (Within one event the
     * stop and add branches are mutually exclusive, so the guarantee comes from
     * cross-line ordering, not from branch order inside this method.)
     */
    private trackWorkflowAgent (parsed: HookStatusFile, eventAt: number): boolean {
        const tabId = parsed.tab_id
        const at = eventAt || this.now()
        // Launch. `PostToolUse` is the one that means "running" (both Pre and
        // Post fire at launch — the tool returns a background task id at once).
        //
        // Gated on `isWorkflowRunning`, NOT on "has this tab ever armed": a tab
        // keeps its workflow entry after a run ends (nothing is deleted from a
        // read path), so a `has()` test would swallow every later launch and
        // report the FIRST run's clock forever — measured at +39h and +40h of
        // bogus elapsed on a real tab with three runs. A launch that arrives
        // while a run is genuinely live is a nested/duplicate call and must not
        // restamp; anything else starts a new run and resets its agents.
        if (parsed.event === 'PostToolUse' && parsed.tool_name === 'Workflow') {
            if (this.isWorkflowRunning(tabId)) {
                return false
            }
            this.workflowStartedAt.set(tabId, at)
            this.workflowAgents.set(tabId, new Map())
            this.workflowLastAgentAt.delete(tabId)
            return true
        }
        // Containment #1 — passive-add is live ONLY for the duration of a run.
        // Keyed on `isWorkflowRunning`, not "ever armed": with the latter, every
        // stray `agent_id` for the rest of the session kept re-arming a finished
        // run — measured as 5h16m of phantom chip and 4h25m of an idle row
        // forced to `working` on one real tab. Once a run is over, only a new
        // `PostToolUse(Workflow)` starts tracking again.
        if (!this.isWorkflowRunning(tabId)) {
            return false
        }
        const agentId = parsed.agent_id
        if (!agentId) {
            return false
        }
        const agents = this.workflowAgents.get(tabId) ?? new Map<string, number>()

        if (parsed.event === 'SubagentStop' || parsed.event === 'StopFailure') {
            // Refresh the liveness clock ONLY once the id is confirmed to be one
            // of this workflow's agents. Claude fires phantom `SubagentStop`s for
            // ids we never tracked, by the hundred; refreshing first let any of
            // them resurrect a finished run for another quiet window.
            if (!agents.delete(agentId)) {
                return false
            }
            this.workflowLastAgentAt.set(tabId, at)
            this.workflowAgents.set(tabId, agents)
            return true
        }
        if (parsed.event !== 'PreToolUse' && parsed.event !== 'PostToolUse') {
            return false
        }
        // Containment #2 — an ordinary Task/Agent subagent is already tracked
        // exactly via its spawn signal; passively adding it here would render it
        // twice and let it outlive its own SubagentStop in this map.
        if (this.liveAgentIds.get(tabId)?.has(agentId)) {
            return false
        }
        // Containment #3 — never re-add an id we just saw stop.
        const stopTs = this.subagentTombstones.get(tabId)?.get(agentId)
        if (stopTs !== undefined && at - stopTs <= SUBAGENT_TOMBSTONE_TTL_MS) {
            return false
        }
        this.workflowLastAgentAt.set(tabId, at)
        const known = agents.has(agentId)
        agents.set(agentId, at)
        this.workflowAgents.set(tabId, agents)
        // Refreshing last-seen on a known id is not user-visible; only a
        // genuinely new agent moves the count.
        return !known
    }

    /** True while the tab's workflow should be treated as running. PURE — it
     *  derives the answer from timestamps and never mutates, so a wave trough
     *  (observed up to 78 s) or any other misjudgement is always recoverable by
     *  the next agent event. */
    /** True if this tab holds workflow state worth clearing. A tab whose run
     *  ended keeps an inert entry (nothing is deleted from a read path), and
     *  counting that as "clearable" made the right-click reset report "Agent
     *  status reset" on tabs where nothing was stuck. */
    private hasClearableWorkflowState (tabId: string): boolean {
        return this.isWorkflowRunning(tabId) || (this.workflowAgents.get(tabId)?.size ?? 0) > 0
    }

    private isWorkflowRunning (tabId: string): boolean {
        const startedAt = this.workflowStartedAt.get(tabId)
        if (startedAt === undefined) {
            return false
        }
        // An agent that was seen and has not stopped is live, whatever the
        // clock says. This is what carries a straggler sitting inside one long
        // tool call: a 601 s `Bash` emits nothing between its Pre and Post, so
        // the silence clock alone would declare the run over mid-work.
        if (this.getWorkflowInFlight(tabId) > 0) {
            return true
        }
        const lastAgentAt = this.workflowLastAgentAt.get(tabId)
        if (lastAgentAt === undefined) {
            // Nothing has reported yet — only the launch allowance applies.
            return this.now() - startedAt <= WORKFLOW_ARM_GRACE_MS
        }
        return this.now() - lastAgentAt <= WORKFLOW_QUIET_MS
    }

    /** Live `Workflow`-tool agents for a tab. Stale entries are pruned lazily
     *  here (bounded upkeep on a hot-ish read), but the tab's armed state is
     *  never torn down from a read — see WORKFLOW_QUIET_MS. 0 both between waves
     *  and when nothing is running; pair it with {@link getWorkflowStartedAt} to
     *  tell those apart. */
    /** Record which claude owns a tab (null when the tab has no claude). Called
     *  by TabMonitor on every poll with the pid its process scan found. */
    setTabOwnerPid (tabId: string, pid: number | null): void {
        // Compared with the last NON-null owner: a transient null must not
        // wipe the adoption (the viewer claude sends no hooks to rebuild the
        // anchor), but a different claude after a null is still a replacement.
        const prev = this.lastOwnerPid.get(tabId)
        if (prev !== undefined && pid && pid > 0 && pid !== prev) {
            // A different claude now owns the tab: a background session
            // adopted for the previous one is no longer this tab's.
            this.adoptedPid.delete(tabId)
            this.ownerSession.delete(tabId)
            this.ownerTranscript.delete(tabId)
            this.anchorFromContinuedIn.delete(tabId)
            this.pendingForkEvents.delete(tabId)
        }
        if (pid && pid > 0) {
            this.tabOwnerPid.set(tabId, pid)
            this.lastOwnerPid.set(tabId, pid)
            if (!this.ownerSession.has(tabId)) {
                // Owner just learned (window reload, or a new claude): rebuild
                // the anchor from what that pid last reported, if anything.
                const seen = this.seenPidSession.get(tabId)?.get(pid)
                if (seen) {
                    this.ownerSession.set(tabId, seen.session)
                    if (seen.transcript) {
                        this.ownerTranscript.set(tabId, seen.transcript)
                    }
                }
            }
        } else {
            this.tabOwnerPid.delete(tabId)
        }
    }

    private rememberPidSession (tabId: string, pid: number, session: string, transcript: string | undefined): void {
        let perTab = this.seenPidSession.get(tabId)
        if (!perTab) {
            perTab = new Map()
            this.seenPidSession.set(tabId, perTab)
        }
        perTab.delete(pid)
        perTab.set(pid, { session, transcript: transcript === '' ? undefined : transcript })
        if (perTab.size > SEEN_PIDS_PER_TAB_MAX) {
            perTab.delete(perTab.keys().next().value)
        }
    }

    /** Hold an event dropped as nested in case its session is adopted later
     *  through a `continued-in` record that hasn't been written yet. Only
     *  sessions that could still qualify are held: a different session than
     *  the anchor, an anchor transcript to look in, and not the adopted pid
     *  (whose off-anchor events are a deliberate refusal). */
    private holdPendingForkEvent (parsed: HookStatusFile, adapter: HookAdapter, claudePid: number | null): void {
        const tabId = parsed.tab_id
        const session = parsed.session_id
        const anchor = this.ownerSession.get(tabId)
        if (!session || !anchor || session === anchor || !this.ownerTranscript.has(tabId) ||
            claudePid === null || this.adoptedPid.get(tabId) === claudePid) {
            return
        }
        const now = this.now()
        let perTab = this.pendingForkEvents.get(tabId)
        if (!perTab) {
            perTab = new Map()
            this.pendingForkEvents.set(tabId, perTab)
        }
        let list = perTab.get(session) ?? []
        list = list.filter(e => now - e.at <= PENDING_FORK_EVENT_MS)
        list.push({ parsed, adapter, at: now })
        if (list.length > PENDING_FORK_EVENT_MAX) {
            list.splice(0, list.length - PENDING_FORK_EVENT_MAX)
        }
        perTab.delete(session)
        perTab.set(session, list)
        if (perTab.size > PENDING_FORK_SESSIONS_MAX) {
            perTab.delete(perTab.keys().next().value)
        }
    }

    private replayHeldForkEvents (tabId: string, session: string, pid: number): boolean {
        let changed = false
        for (const held of this.takePendingForkEvents(tabId, session, pid)) {
            try {
                if (this.processEvent(held.parsed, held.adapter)) {
                    changed = true
                }
            } catch (err) {
                // eslint-disable-next-line no-console
                console.error('[glanceterm] replaying held fork event failed', err)
            }
        }
        return changed
    }

    /** Held events of a just-adopted session from that pid, oldest first,
     *  still fresh. Removes the session's held events. */
    private takePendingForkEvents (tabId: string, session: string, pid: number): { parsed: HookStatusFile, adapter: HookAdapter }[] {
        const perTab = this.pendingForkEvents.get(tabId)
        const list = perTab?.get(session)
        if (!perTab || !list) {
            return []
        }
        perTab.delete(session)
        if (!perTab.size) {
            this.pendingForkEvents.delete(tabId)
        }
        const now = this.now()
        return list.filter(e => now - e.at <= PENDING_FORK_EVENT_MS && parseClaudePid(e.parsed.claude_pid) === pid)
    }

    /** True when a non-owner claude's event is the tab's own conversation
     *  running as a Claude Code background session. Needs all of: the process
     *  is a `claude bg-spare`, and its session is the one the tab's own claude
     *  last reported (a spare carrying this tab's id for ANOTHER session is
     *  refused). Once adopted, the pid is followed while it lives; it may move
     *  to a new session only through SessionStart from /clear or compaction —
     *  never startup/resume, which would mean the process now runs some other
     *  conversation. */
    private followsBackgroundSession (parsed: HookStatusFile, claudePid: number, ownerPid: number): boolean {
        const tabId = parsed.tab_id
        const anchor = this.ownerSession.get(tabId)
        if (this.adoptedPid.get(tabId) === claudePid) {
            if (!this.isPidAlive(claudePid)) {
                this.adoptedPid.delete(tabId)
                return false
            }
            const switchesByClear = parsed.event === 'SessionStart' && (parsed.source === 'clear' || parsed.source === 'compact')
            return parsed.session_id === anchor || switchesByClear
        }
        if (anchor && parsed.session_id && parsed.session_id !== anchor) {
            return this.followsContinuedSession(parsed, claudePid, ownerPid, anchor)
        }
        if (anchor && parsed.session_id === anchor && this.anchorFromContinuedIn.has(tabId)) {
            // The anchor is a forked session that only ever ran in a background
            // process. A new pid on exactly that session, once the adopted one
            // is gone, is the daemon running it again — not a bg-spare, so the
            // ps check below would refuse it for good.
            const adopted = this.adoptedPid.get(tabId)
            if (adopted !== undefined && this.isPidAlive(adopted)) {
                return false
            }
            this.adoptedPid.set(tabId, claudePid)
            debugLog.log('info', 'nested', `${tabId.slice(0, 8)} following background session ${anchor.slice(0, 8)} again in claude pid ${claudePid} (tab owner ${ownerPid})`)
            return true
        }
        if (!anchor || parsed.session_id !== anchor || this.notBackgroundPids.has(claudePid)) {
            return false
        }
        const args = this.processArgs(claudePid)
        if (!isClaudeBackgroundSessionProcess(args)) {
            // Cache only a real answer. A failed probe (timeout under load,
            // process gone, no ps) is retried on the next event, so one bad
            // moment can't lock a genuine spare out for good.
            if (args !== null) {
                if (this.notBackgroundPids.size > 1000) {
                    this.notBackgroundPids.clear()
                }
                this.notBackgroundPids.add(claudePid)
            }
            return false
        }
        this.adoptedPid.set(tabId, claudePid)
        debugLog.log('info', 'nested', `${tabId.slice(0, 8)} following background session ${anchor.slice(0, 8)} in claude pid ${claudePid} (tab owner ${ownerPid})`)
        return true
    }

    /** True when a non-owner claude's event belongs to a session the tab's
     *  conversation was FORKED into (see readContinuedInSessions): the anchor
     *  session's transcript ends with a `continued-in` record naming exactly
     *  this event's session. Needs no `ps`, so it also works on Windows. On a
     *  match the pid is adopted and the anchor moves to the new session, so
     *  its follow-up events and a later fork of the fork are followed too.
     *  The transcript is read at most once per CONTINUED_IN_RETRY_MS per
     *  (tab, session) while there is no match; never after adoption.
     *  Known gap: the daemon's workers carry the GLANCETERM_TAB_ID of the tab
     *  that started the daemon, so a fork made from ANOTHER tab into an
     *  already-running daemon may report to the wrong tab's log and is then
     *  not followed (its record is in the other tab's transcript). */
    private followsContinuedSession (parsed: HookStatusFile, claudePid: number, ownerPid: number, anchor: string): boolean {
        const tabId = parsed.tab_id
        const sessionId = parsed.session_id!
        const transcript = this.ownerTranscript.get(tabId)
        if (!transcript) {
            return false
        }
        const key = `${tabId}:${sessionId}`
        const now = this.now()
        const missAt = this.continuedInMissAt.get(key)
        if (missAt !== undefined && now - missAt < CONTINUED_IN_RETRY_MS && now >= missAt) {
            return false
        }
        if (!this.readContinuedIn(transcript, anchor).includes(sessionId)) {
            if (this.continuedInMissAt.size > 1000) {
                this.continuedInMissAt.clear()
            }
            this.continuedInMissAt.set(key, now)
            return false
        }
        this.continuedInMissAt.delete(key)
        this.adoptedPid.set(tabId, claudePid)
        this.anchorFromContinuedIn.add(tabId)
        this.ownerSession.set(tabId, sessionId)
        if (parsed.transcript_path) {
            this.ownerTranscript.set(tabId, parsed.transcript_path)
        } else {
            this.ownerTranscript.delete(tabId)
        }
        debugLog.log('info', 'nested', `${tabId.slice(0, 8)} following background session ${sessionId.slice(0, 8)} continued from ${anchor.slice(0, 8)} in claude pid ${claudePid} (tab owner ${ownerPid})`)
        return true
    }

    /** Notable `[drift]` findings the user has not dismissed yet — evidence
     *  that Claude's hook output changed and agent status may be inaccurate.
     *  Same array reference until it changes, so it is cheap to bind.
     *  A notice expires a day after its event: left undismissed it would
     *  otherwise stay lit for the whole app run. */
    getDriftNotices (now = Date.now()): readonly { at: number, kind: string, message: string }[] {
        if (this.driftNotices.length && this.driftNotices[0].at < now - DRIFT_NOTICE_TTL_MS) {
            this.driftNotices = this.driftNotices.filter(n => n.at >= now - DRIFT_NOTICE_TTL_MS)
        }
        return this.driftNotices
    }

    dismissDriftNotices (): void {
        this.driftNotices = []
    }

    getWorkflowInFlight (tabId: string): number {
        const agents = this.workflowAgents.get(tabId)
        if (!agents) {
            return 0
        }
        const now = this.now()
        for (const [id, seen] of agents) {
            if (now - seen > WORKFLOW_AGENT_STALE_MS) {
                agents.delete(id)
            }
        }
        return agents.size
    }

    /** When the tab's running workflow was launched (ms since epoch), or null if
     *  no workflow is running. Null once the run has been silent for
     *  WORKFLOW_QUIET_MS, so a finished run stops showing an ever-growing
     *  elapsed time — but the underlying state is KEPT, so a late wave revives
     *  the chip instead of being blocked forever. */
    getWorkflowStartedAt (tabId: string): number | null {
        if (!this.isWorkflowRunning(tabId)) {
            return null
        }
        return this.workflowStartedAt.get(tabId) ?? null
    }

    /** Sync lookup — how many Monitor tasks are currently live. Drives the
     *  sidebar's "M monitor" badge, paired with the bg-shell count to
     *  mirror Claude's footer. Lazily evicts ids whose deadline has passed
     *  (a monitor that ended naturally without a TaskStop hook), so the
     *  badge converges to Claude's footer within one TabMonitor poll of
     *  the monitor's timeout — no dedicated sweep timer needed since this
     *  is read every poll. */
    getMonitorInFlight (tabId: string): number {
        const live = this.liveMonitorTaskIds.get(tabId)
        if (!live) return 0
        const now = this.now()
        for (const [taskId, m] of live) {
            if (m.deadline <= now) live.delete(taskId)
        }
        if (live.size === 0) {
            this.liveMonitorTaskIds.delete(tabId)
            return 0
        }
        return live.size
    }

    /** Wall-clock seam — overridden by the replay harness so monitor-TTL
     *  eviction is testable against fixture timestamps instead of real
     *  time. Production reads the real clock. */
    protected now (): number {
        return Date.now()
    }

    /**
     * Caller (TabMonitor) reports "I just observed N new children appear
     * under aiPid this poll tick; how many of them should I credit to
     * hook-signaled bg arrivals?". Returns the count claimed (≤ N), and
     * removes that many entries from the FIFO. Expired arrivals
     * (>BG_ARRIVAL_TTL_MS old) are evicted from the queue head before
     * claiming, so a long-stale arrival can't be matched to a new child.
     *
     * Returning 0 means: "all N new children are unattributed; fall back
     * to the persistence-time heuristic if you want to count them."
     */
    claimBgArrivals (tabId: string, maxToClaim: number): number {
        if (maxToClaim <= 0) return 0
        const arr = this.pendingBgArrivals.get(tabId)
        if (!arr || arr.length === 0) return 0
        const now = Date.now()
        while (arr.length > 0 && now - arr[0] > BG_ARRIVAL_TTL_MS) arr.shift()
        const claimable = Math.min(arr.length, maxToClaim)
        arr.splice(0, claimable)
        if (arr.length === 0) this.pendingBgArrivals.delete(tabId)
        return claimable
    }

    /**
     * Read-only peek at the (TTL-pruned) timestamps of pending bg arrivals for
     * a tab, in FIFO order (head = oldest). Used by TabMonitor's
     * race-recovery path so it can pair an arrival to a `firstSeen` PID only
     * when the PID's seenAt postdates the arrival — preventing an unrelated
     * long-pre-existing PID from being falsely credited to a freshly-queued
     * arrival. The returned array is a defensive copy; mutating it has no
     * effect on the queue (use `claimBgArrivals` to actually pop entries).
     *
     * Side effect: same TTL eviction that `claimBgArrivals` does on its head,
     * so a long-stale arrival doesn't linger in the snapshot. This keeps the
     * caller's "did I see any arrivals?" check honest without requiring a
     * separate poke method.
     */
    peekBgArrivals (tabId: string): number[] {
        const arr = this.pendingBgArrivals.get(tabId)
        if (!arr || arr.length === 0) return []
        const now = Date.now()
        while (arr.length > 0 && now - arr[0] > BG_ARRIVAL_TTL_MS) arr.shift()
        if (arr.length === 0) {
            this.pendingBgArrivals.delete(tabId)
            return []
        }
        return arr.slice()
    }

    private async start (): Promise<void> {
        await this.runtime.ensureReady()

        // Sweep stale logs BEFORE we attach the watcher or cold-load. Doing
        // it first means cold-load doesn't ingest events from sessions we're
        // about to delete (avoiding briefly populating subagentInFlight /
        // tailOffset for a tab_id whose file will vanish a moment later),
        // and the watcher won't fire spurious change events on the unlinks
        // (the watcher attaches AFTER this sweep). Best-effort: if it fails,
        // proceed anyway — see HOOK_LOG_RETENTION_MS doc for the trade-offs.
        await this.sweepStaleLogs()

        // ORDER MATTERS (issue M2): start the watcher BEFORE the cold-load,
        // so events landing during the cold-load window aren't lost. The
        // ts-aware merge in ingest() handles the race: newer events
        // overwrite older cold-loaded ones; older events lose.
        try {
            this.watcher = fsSync.watch(this.runtime.stateDir, { persistent: false }, (_event, filename) => {
                if (!filename || !filename.endsWith('.log')) return
                if (filename === SHARED_CODEX_LOG) {
                    // Routed by session; needs the live tab set, so not before
                    // the first TabMonitor tick (retainOnly then polls it).
                    if (this.lastKnownLiveTabIds) this.scheduleFlush(path.join(this.runtime.stateDir, filename))
                    return
                }
                if (this.isKnownNotLive(filename.replace(/\.log$/, ''))) {
                    return
                }
                this.scheduleFlush(path.join(this.runtime.stateDir, filename))
            })
        } catch (e: any) {
            // eslint-disable-next-line no-console
            console.error('[glanceterm] cannot watch hook state dir:', e?.message ?? e)
        }

        await this.coldLoad()

        // Periodic safety rescan — fs.watch silently drops events on NFS
        // and some FUSE mounts. Re-enumerate the dir every 30s as a backstop.
        if (this.destroyed) {
            return
        }
        this.rescanTimer = setInterval(() => { void this.coldLoad() }, RESCAN_MS)
        this.pollTimer = setInterval(() => { void this.pollLiveLogs() }, LIVE_POLL_MS)
    }

    /**
     * True once TabMonitor has reported the open tabs and this id isn't one of
     * them. Such a log must not be read: retainOnly drops its offset every tick,
     * so each append would replay the whole file (observed: 52 MB, 15 times in
     * ten minutes). Nothing is lost for a tab that is just opening, or an id
     * that comes back: it has no offset, so once it is live pollLiveLogs reads
     * its log from the start.
     */
    private isKnownNotLive (tabId: string): boolean {
        return !!this.lastKnownLiveTabIds && !this.lastKnownLiveTabIds.has(tabId)
    }

    /** Ingest the log of every live tab whose size moved past what we've read. */
    private async pollLiveLogs (): Promise<void> {
        if (this.pollRunning || !this.lastKnownLiveTabIds) {
            return
        }
        this.pollRunning = true
        try {
            for (const tabId of this.lastKnownLiveTabIds) {
                const filePath = path.join(this.runtime.stateDir, `${tabId}.log`)
                try {
                    const { size } = await fs.stat(filePath)
                    if (size !== (this.tailOffset.get(tabId) ?? 0)) {
                        await this.ingest(filePath)
                    }
                } catch { /* no log yet (plain shell) or a racy read — next poll retries */ }
            }
            const shared = path.join(this.runtime.stateDir, SHARED_CODEX_LOG)
            try {
                const st = await fs.stat(shared)
                if (st.size !== this.sharedCodexOffset || st.ino !== this.sharedCodexIno) {
                    await this.ingest(shared)
                }
            } catch {
                if (this.sharedCodexIno !== null) await this.ingest(shared)
            }
        } finally {
            this.pollRunning = false
        }
    }

    /**
     * Unlink `~/.glanceterm/hooks/<tab_uuid>.log` files whose mtime is
     * older than HOOK_LOG_RETENTION_MS. Called once at start. mtime gets
     * touched on every handler append, so a still-active session never
     * matches the predicate — only abandoned tabs from prior runs do.
     *
     * Best-effort: any per-file error (race with another process, fs
     * permission) is swallowed so a single problem file doesn't block
     * the rest of the sweep. A dir-level error (missing dir, permission)
     * is also swallowed because the watcher's fs.watch will report it
     * separately with better context.
     */
    private async sweepStaleLogs (): Promise<void> {
        let entries: string[] = []
        try {
            entries = await fs.readdir(this.runtime.stateDir)
        } catch { return }

        const now = Date.now()
        let removed = 0
        for (const e of entries) {
            if (!e.endsWith('.log')) continue
            const filePath = path.join(this.runtime.stateDir, e)
            try {
                const st = await fs.stat(filePath)
                if (now - st.mtimeMs > HOOK_LOG_RETENTION_MS) {
                    await fs.unlink(filePath)
                    removed++
                }
            } catch { /* race / perm — leave for next launch's sweep */ }
        }
        if (removed > 0) {
            // eslint-disable-next-line no-console
            console.log(`[glanceterm] hook-watcher: swept ${removed} stale .log file(s) (>${Math.floor(HOOK_LOG_RETENTION_MS / 86_400_000)}d old)`)
        }
    }

    private async coldLoad (): Promise<void> {
        let entries: string[] = []
        try {
            entries = await fs.readdir(this.runtime.stateDir)
        } catch { /* no state dir yet — first run */ }

        let anyChanged = false
        for (const e of entries) {
            if (!e.endsWith('.log')) continue
            // The shared codex log is routed by session id against the live
            // tab set: skipped until TabMonitor's first tick has reported it
            // (retainOnly then polls it, from offset 0).
            if (e === SHARED_CODEX_LOG && !this.lastKnownLiveTabIds) continue
            // Skip periodic re-reads of CLOSED tabs. Once TabMonitor has told us
            // the live set, a log whose tab is gone must not be re-ingested:
            // retainOnly drops its map/offset every tick, so re-reading it from
            // offset 0 here just to have it re-dropped is pure 30 s thrash that
            // scales with on-disk log volume. The initial cold load (live set
            // still unknown) reads everything to discover state.
            if (e !== SHARED_CODEX_LOG && this.isKnownNotLive(e.replace(/\.log$/, ''))) {
                continue
            }
            const before = this.map.size + (this.lastTsOf(e) ?? 0)
            try {
                await this.ingest(path.join(this.runtime.stateDir, e), { skipEmit: true })
            } catch (err) {
                // One unreadable/throwing log must not abort the rescan for every
                // file after it — that would stall ALL tabs' updates. Skip it;
                // the next rescan retries.
                // eslint-disable-next-line no-console
                console.error('[glanceterm] coldLoad ingest failed for', e, err)
                continue
            }
            const after = this.map.size + (this.lastTsOf(e) ?? 0)
            if (after !== before) anyChanged = true
        }
        if (anyChanged) this.emit()
    }

    private lastTsOf (filename: string): number | null {
        const tabId = filename.replace(/\.log$/, '')
        return this.map.get(tabId)?.eventAt ?? null
    }

    private scheduleFlush (filePath: string): void {
        // Read immediately but coalesce the OBSERVABLE emission so a flurry
        // of events during one Claude turn becomes a single sidebar repaint.
        void this.ingest(filePath).then(() => this.scheduleEmit())
    }

    /**
     * Single debounced-emit primitive. Sets `flushScheduled` and arms a
     * 60 ms timer that fires `emit()` once per window — any number of
     * `scheduleEmit()` calls inside the window collapse to one repaint.
     *
     * Use this from EVERY ingest path that wants to surface a state change
     * (snapshot, counter, dedup, …). Calling `this.emit()`
     * directly from inside `ingest()` would double-fire on the fs.watch
     * path: ingest's inner emit + scheduleFlush's `.then(() => emit)`
     * trailing emit. For a 30-tool turn that's the difference between 30
     * tab-monitor ticks and 60+ (each tick scans process trees and reads
     * env blocks — non-trivial work).
     *
     * Only `coldLoad()` keeps a direct `this.emit()` call, because it
     * batches its own end-of-pass emit after processing all files.
     */
    private scheduleEmit (): void {
        if (this.flushScheduled) return
        this.flushScheduled = true
        setTimeout(() => {
            this.flushScheduled = false
            this.emit()
        }, 60)
    }

    /**
     * Tail one per-tab log file: read [tailOffset, fileSize), split into
     * complete NDJSON lines, process each. A trailing partial line (no `\n`
     * yet) is left untouched — tailOffset advances only past complete lines,
     * so the next ingest picks the partial line up once its `\n` arrives.
     *
     * Truncation: `fileSize < tailOffset` means the log was rotated / cleared
     * externally; reset offset to 0 and re-process from the new beginning.
     *
     * Missing file (ENOENT): the handler tore down the per-tab log on
     * SessionEnd, or the user cleared `~/.glanceterm/hooks/`. Drop all
     * per-tab maps so a future tab reusing the same UUID doesn't inherit
     * stale counters.
     */
    private async ingest (filePath: string, opts: { skipEmit?: boolean } = {}): Promise<void> {
        // Coalesce concurrent ingests of the SAME file. fs.watch fires
        // `void this.ingest(...)` per event without awaiting, so two passes can
        // snapshot the same tailOffset before either writes it back and process
        // the same lines twice (the one non-idempotent effect is a double
        // pendingBgArrivals push → transient bg over-count). Run at most one
        // pass per file; fold concurrent calls into a single re-run afterwards
        // (which always emits, so no update is dropped).
        if (this.ingestInFlight.has(filePath)) {
            this.ingestInFlight.set(filePath, true)
            return
        }
        this.ingestInFlight.set(filePath, false)
        try {
            await this.ingestImpl(filePath, opts)
        } finally {
            const rerun = this.ingestInFlight.get(filePath)
            this.ingestInFlight.delete(filePath)
            if (rerun) void this.ingest(filePath)
        }
    }

    private async ingestImpl (filePath: string, opts: { skipEmit?: boolean } = {}): Promise<void> {
        if (path.basename(filePath) === SHARED_CODEX_LOG) {
            await this.ingestSharedCodex(filePath, opts)
            return
        }
        const baseName = path.basename(filePath, '.log')

        // Reject malformed/sentinel tab IDs at the file-name layer so we
        // never even open something like `unknown.log` (issue M3). The
        // handler short-circuits before writing too — this is defense in
        // depth for orphaned files / manual creation.
        if (!TAB_ID_RE.test(baseName)) return

        let stat: fsSync.Stats
        try {
            stat = await fs.stat(filePath)
        } catch {
            // File gone — drop every per-tab map keyed off the base name so
            // we don't leak state across UUID reuse.
            const dropped = this.dropTabState(baseName)
            if (dropped && !opts.skipEmit) this.scheduleEmit()
            return
        }

        const recorded = this.tailOffset.get(baseName) ?? 0
        const readFrom = stat.size < recorded ? 0 : recorded
        if (stat.size === readFrom) return // nothing new

        let buf: Buffer
        try {
            const fd = await fs.open(filePath, 'r')
            try {
                buf = Buffer.alloc(stat.size - readFrom)
                await fd.read(buf, 0, buf.length, readFrom)
            } finally {
                await fd.close()
            }
        } catch {
            return // racy read; next fs.watch fire (or 30s rescan) will retry.
        }

        const text = buf.toString('utf8')
        const lastNewline = text.lastIndexOf('\n')
        if (lastNewline < 0) {
            // No complete line in the new bytes — write is mid-flight. Leave
            // offset where it was; next ingest will see the full line.
            return
        }
        this.tailOffset.set(baseName, readFrom + lastNewline + 1)

        let anyChanged = false
        for (const line of text.slice(0, lastNewline).split('\n')) {
            if (!line) continue
            let parsed: HookStatusFile
            try {
                parsed = JSON.parse(line)
            } catch {
                continue // skip a malformed line; rest of the file is fine
            }
            // Cross-check the embedded tab_id matches the file we read from
            // (a hand-written record claiming a different UUID would otherwise
            // be attributed to the wrong tab).
            if (!parsed.tab_id || parsed.tab_id !== baseName || !TAB_ID_RE.test(parsed.tab_id)) continue
            const adapter = this.registry.forTool(parsed.agent as AiTool)
            if (!adapter) continue
            // A codex hook that ran inside the tab's own codex process carries
            // the tab's own environment: its session belongs to this tab.
            if (parsed.agent === 'codex' && parsed.codex_host === 'inproc' && parsed.session_id) {
                this.bindInprocCodexSession(parsed.session_id, parsed.tab_id)
            }
            try {
                if (this.processEvent(parsed, adapter)) anyChanged = true
            } catch (err) {
                // A malformed/edge event must not abort the rest of this file's
                // lines (or, via coldLoad's loop, every later file). Skip it.
                // eslint-disable-next-line no-console
                console.error('[glanceterm] processEvent failed', err)
            }
        }

        if (anyChanged && !opts.skipEmit) this.scheduleEmit()
    }

    /**
     * TabMonitor's per-tick report of the open tabs whose agent is codex, keyed
     * by tab id: the session id the TUI's argv names (`codex resume <id>`, else
     * null — a fork runs a new session, see codexArgvSessionId), whether that
     * argv has `--no-daemon` (its sessions are then hosted in the tab's own
     * process, never by the shared server) and the codex pid. Used to route
     * {@link SHARED_CODEX_LOG} lines and to keep the codex-bound grant files.
     */
    setCodexTabs (tabs: ReadonlyMap<string, CodexTabInfo>): void {
        this.codexTabs = tabs
        for (const [sid, b] of [...this.inprocCodexSession]) {
            const info = tabs.get(b.tabId)
            if (!info || (b.pid !== null && info.pid !== b.pid)) {
                this.inprocCodexSession.delete(sid)
            } else if (b.pid === null) {
                b.pid = info.pid
            }
        }
        if (this.flushHeldCodexLines()) this.scheduleEmit()
        this.syncCodexBoundFiles()
    }

    /** Whether `sessionId`'s hook lines came from the in-process codex
     *  (`codex_host` inproc) now running in `tabId` — bound by tab and pid,
     *  dropped when that tab's codex pid changes or codex leaves it. */
    isCodexSessionInProcess (tabId: string, sessionId: string | null): boolean {
        return !!sessionId && this.inprocCodexSession.get(sessionId)?.tabId === tabId
    }

    private bindInprocCodexSession (sessionId: string, tabId: string): void {
        const pid = this.codexTabs?.get(tabId)?.pid ?? null
        const cur = this.inprocCodexSession.get(sessionId)
        if (cur && cur.tabId === tabId && (cur.pid === pid || pid === null)) return
        this.inprocCodexSession.delete(sessionId)
        this.inprocCodexSession.set(sessionId, { tabId, pid })
        while (this.inprocCodexSession.size > INPROC_CODEX_SESSIONS_MAX) {
            this.inprocCodexSession.delete(this.inprocCodexSession.keys().next().value!)
        }
        this.syncCodexBoundFiles()
    }

    /**
     * Which open tab(s) a shared codex line belongs to — structural evidence
     * only. There is NO fallback to the line's own tab_id, cwd, timing or "the
     * only codex tab": the shared server's tab_id is whichever tab (or outside
     * terminal) started it, so another tab's plain `codex` would land there.
     *
     *   1. Open tabs whose codex TUI argv is `codex resume <this id>` and that
     *      do not run it with `--no-daemon` (an in-process codex's own lines
     *      never come through the shared log) — unless the tab's terminal
     *      title shows ANOTHER thread id (the TUI has moved on, `/new`).
     *   3. Open tabs (not `--no-daemon`) whose terminal title shows this
     *      session's thread id (codex's opt-in `thread-id` title item: the
     *      first 29 chars of the id, exact prefix match). Joined with rule 1:
     *      both say "this TUI displays this session". Several tabs showing the
     *      same thread all get the line, as with rule 1 — each really shows
     *      that thread (two TUIs attached to it), and a 29-char prefix of
     *      two different sessions colliding is not a practical concern
     *      (the random part alone is ~46 bits).
     *   2. Else the tab whose in-process codex (same pid as now) wrote a line
     *      for this session.
     *
     * Empty = no tab can take it now (it is held for a while, then dropped).
     */
    private codexTargetsFor (parsed: HookStatusFile): string[] {
        const live = this.lastKnownLiveTabIds
        const codexTabs = this.codexTabs
        const sid = parsed.session_id || ''
        if (!live || !codexTabs || !sid) return []
        const bound: string[] = []
        for (const [tabId, info] of codexTabs) {
            if (info.inProcess || !live.has(tabId)) continue
            if (codexTabShowsSession(info, sid)) bound.push(tabId)
        }
        if (bound.length) return bound
        const inproc = this.inprocCodexSession.get(sid)
        if (inproc && live.has(inproc.tabId)) {
            const info = codexTabs.get(inproc.tabId)
            if (info && (inproc.pid === null || info.pid === inproc.pid)) return [inproc.tabId]
        }
        return []
    }

    /** Deliver one shared codex line to `tabId`. A line older than what the
     *  tab already shows (a held line replayed late) is skipped. */
    private deliverSharedCodexLine (parsed: HookStatusFile, tabId: string, adapter: HookAdapter): boolean {
        const prev = this.map.get(tabId)
        if (prev && (parsed.ts || 0) * 1000 < prev.eventAt) return false
        return this.processEvent({ ...parsed, tab_id: tabId }, adapter)
    }

    /** Route one shared codex line, or hold it. Returns true if a tab changed.
     *  A line written before this watcher started is never delivered: it is a
     *  previous run's (the tabs it belonged to have been restored since, and an
     *  auto-resumed codex's own state comes from its own new hooks). */
    private routeSharedCodexLine (parsed: HookStatusFile): boolean {
        if (parsed.agent !== 'codex') return false
        if ((parsed.ts || 0) * 1000 < this.startupTs) return false
        const adapter = this.registry.forTool('codex')
        if (!adapter) return false
        this.noteCodexSession(parsed.session_id || '')
        const targets = this.codexTargetsFor(parsed)
        if (!targets.length) {
            this.holdCodexLine(parsed)
            return false
        }
        let changed = false
        for (const tabId of targets) {
            if (this.deliverSharedCodexLine(parsed, tabId, adapter)) changed = true
        }
        return changed
    }

    private holdCodexLine (parsed: HookStatusFile): void {
        const key = parsed.session_id || ''
        if (!key || Date.now() - (parsed.ts || 0) * 1000 > HELD_CODEX_LINE_MS) return
        const list = this.heldCodexLines.get(key) ?? []
        list.push(parsed)
        if (list.length > HELD_CODEX_LINES_PER_SESSION) list.splice(0, list.length - HELD_CODEX_LINES_PER_SESSION)
        this.heldCodexLines.delete(key)
        this.heldCodexLines.set(key, list)
        while (this.heldCodexLines.size > HELD_CODEX_SESSIONS_MAX) {
            this.heldCodexLines.delete(this.heldCodexLines.keys().next().value!)
        }
    }

    /** Re-route held shared codex lines (a binding may have appeared); drop
     *  expired ones. Returns true if a tab changed. */
    private flushHeldCodexLines (): boolean {
        if (!this.heldCodexLines.size) return false
        const adapter = this.registry.forTool('codex')
        const now = Date.now()
        let changed = false
        for (const [key, lines] of [...this.heldCodexLines]) {
            const keep: HookStatusFile[] = []
            for (const parsed of lines) {
                if (now - (parsed.ts || 0) * 1000 > HELD_CODEX_LINE_MS) continue
                const targets = adapter ? this.codexTargetsFor(parsed) : []
                if (!targets.length) {
                    keep.push(parsed)
                    continue
                }
                for (const tabId of targets) {
                    if (this.deliverSharedCodexLine(parsed, tabId, adapter!)) changed = true
                }
            }
            if (keep.length) this.heldCodexLines.set(key, keep)
            else this.heldCodexLines.delete(key)
        }
        return changed
    }

    /** Remember a shared line's full session id (see knownCodexSessions).
     *  A newly seen id that a tab's title already shows gets its grant file
     *  right away. */
    private noteCodexSession (sid: string): void {
        if (!sid || !CODEX_SESSION_FILE_RE.test(sid)) return
        const isNew = !this.knownCodexSessions.has(sid)
        this.knownCodexSessions.delete(sid)
        this.knownCodexSessions.add(sid)
        while (this.knownCodexSessions.size > KNOWN_CODEX_SESSIONS_MAX) {
            this.knownCodexSessions.delete(this.knownCodexSessions.values().next().value!)
        }
        if (isNew && this.codexTabs) {
            for (const info of this.codexTabs.values()) {
                if (info.titleThreadPrefix && sid.startsWith(info.titleThreadPrefix)) {
                    this.syncCodexBoundFiles()
                    break
                }
            }
        }
    }

    /** Sessions bound to an open tab by rule 1, 3 or 2 of codexTargetsFor.
     *  A title binding (rule 3) knows only a prefix, so it covers the full
     *  session ids seen on shared lines this run. */
    private boundCodexSessions (): Map<string, string> {
        const out = new Map<string, string>()
        const live = this.lastKnownLiveTabIds
        const codexTabs = this.codexTabs
        if (!live || !codexTabs) return out
        for (const [tabId, info] of codexTabs) {
            if (info.sessionId && !info.inProcess && live.has(tabId) && !out.has(info.sessionId)
                && codexTabShowsSession(info, info.sessionId)) out.set(info.sessionId, tabId)
        }
        for (const [tabId, info] of codexTabs) {
            const prefix = info.titleThreadPrefix
            if (!prefix || info.inProcess || !live.has(tabId)) continue
            for (const sid of this.knownCodexSessions) {
                if (!out.has(sid) && sid.startsWith(prefix)) out.set(sid, tabId)
            }
        }
        for (const [sid, b] of this.inprocCodexSession) {
            const info = codexTabs.get(b.tabId)
            if (!out.has(sid) && live.has(b.tabId) && info && (b.pid === null || info.pid === b.pid)) out.set(sid, b.tabId)
        }
        return out
    }

    /**
     * Keep `hooks/codex-bound/<session>` = "<tab id> <expiry>" for every bound
     * session, so the handler may auto-approve / relay a shared-server
     * PermissionRequest of that session for that tab (and for no other
     * session). Written atomically (tmp + rename), refreshed before expiry,
     * removed when the binding ends. Only this watcher's own files are
     * removed (one watcher per window); expired leftovers of any watcher are
     * swept every few minutes. Serialized; best-effort.
     */
    private syncCodexBoundFiles (): void {
        if (!this.codexTabs) return   // TabMonitor has not reported yet
        const want = new Map<string, string>()
        for (const [sid, tabId] of this.boundCodexSessions()) {
            if (CODEX_SESSION_FILE_RE.test(sid) && TAB_ID_RE.test(tabId)) want.set(sid, tabId)
        }
        const dir = path.join(this.runtime.stateDir, CODEX_BOUND_DIR)
        const now = Math.floor(Date.now() / 1000)
        const writes: [string, string][] = []
        const removes: string[] = []
        for (const [sid, tabId] of want) {
            const cur = this.codexBoundWritten.get(sid)
            if (!cur || cur.tabId !== tabId || cur.exp - now < CODEX_BOUND_TTL_S - CODEX_BOUND_REFRESH_S) {
                const exp = now + CODEX_BOUND_TTL_S
                this.codexBoundWritten.set(sid, { tabId, exp })
                writes.push([sid, `${tabId} ${exp}`])
            }
        }
        for (const sid of [...this.codexBoundWritten.keys()]) {
            if (!want.has(sid)) {
                this.codexBoundWritten.delete(sid)
                removes.push(sid)
            }
        }
        const sweep = Date.now() - this.codexBoundSweptAt > 5 * 60_000
        if (sweep) this.codexBoundSweptAt = Date.now()
        if (!writes.length && !removes.length && !sweep) return
        this.codexBoundSync = this.codexBoundSync.then(async () => {
            try {
                await fs.mkdir(dir, { recursive: true, mode: 0o700 })
            } catch { return }
            for (const [sid, content] of writes) {
                const tmp = path.join(dir, `.${sid}.${process.pid}.tmp`)
                try {
                    await fs.writeFile(tmp, content, { mode: 0o600 })
                    await fs.rename(tmp, path.join(dir, sid))
                } catch {
                    try { await fs.unlink(tmp) } catch { /* */ }
                }
            }
            for (const sid of removes) {
                try { await fs.unlink(path.join(dir, sid)) } catch { /* gone */ }
            }
            if (sweep) {
                let names: string[] = []
                try { names = await fs.readdir(dir) } catch { /* */ }
                for (const name of names) {
                    if (!CODEX_SESSION_FILE_RE.test(name) || this.codexBoundWritten.has(name)) continue
                    try {
                        const exp = Number((await fs.readFile(path.join(dir, name), 'utf8')).split(' ')[1])
                        if (!(exp >= Math.floor(Date.now() / 1000))) await fs.unlink(path.join(dir, name))
                    } catch { /* */ }
                }
            }
        })
    }

    /** Remove this watcher's codex-bound files (window closing / app exit). */
    private removeOwnCodexBoundFiles (): void {
        const dir = path.join(this.runtime.stateDir, CODEX_BOUND_DIR)
        for (const sid of this.codexBoundWritten.keys()) {
            try { fsSync.unlinkSync(path.join(dir, sid)) } catch { /* */ }
        }
        this.codexBoundWritten.clear()
    }

    /** Complete NDJSON lines of `filePath` from byte `from`, and the offset
     *  just past them. Null when the file is missing or unreadable. */
    private async readCompleteLines (filePath: string, from: number): Promise<{ lines: string[], size: number, next: number } | null> {
        let size: number
        try {
            size = (await fs.stat(filePath)).size
        } catch {
            return null
        }
        const start = size < from ? 0 : from
        if (size === start) return { lines: [], size, next: start }
        let buf: Buffer
        try {
            const fd = await fs.open(filePath, 'r')
            try {
                buf = Buffer.alloc(size - start)
                await fd.read(buf, 0, buf.length, start)
            } finally {
                await fd.close()
            }
        } catch {
            return null
        }
        const text = buf.toString('utf8')
        const lastNewline = text.lastIndexOf('\n')
        if (lastNewline < 0) return { lines: [], size, next: start }
        return { lines: text.slice(0, lastNewline).split('\n'), size, next: start + lastNewline + 1 }
    }

    /**
     * Read new lines of {@link SHARED_CODEX_LOG} and route each one. The hook
     * handler renames the file to `.1` past its size cap; this reader never
     * renames (several windows each read it). It follows the file by inode:
     * when the inode changes, the rest of the old file is read from `.1` (if
     * that is still the old inode) before the new file is read from 0. The
     * first read of a watcher's life reads only the last
     * SHARED_CODEX_COLD_TAIL_BYTES (a partial first line fails to parse and is
     * skipped).
     */
    private async ingestSharedCodex (filePath: string, opts: { skipEmit?: boolean }): Promise<void> {
        if (!this.lastKnownLiveTabIds) return
        let changed = false
        const routeAll = (lines: string[]): void => {
            for (const line of lines) {
                if (!line) continue
                let parsed: HookStatusFile
                try {
                    parsed = JSON.parse(line)
                } catch {
                    continue
                }
                try {
                    if (this.routeSharedCodexLine(parsed)) changed = true
                } catch (err) {
                    // eslint-disable-next-line no-console
                    console.error('[glanceterm] shared codex line failed', err)
                }
            }
        }
        let st: fsSync.Stats | null = null
        try { st = await fs.stat(filePath) } catch { /* not there (yet) */ }
        const rotated = this.sharedCodexIno !== null && (!st || (st.ino !== 0 && st.ino !== this.sharedCodexIno) || st.size < this.sharedCodexOffset)
        if (rotated) {
            try {
                const old = await fs.stat(`${filePath}.1`)
                if (old.ino !== 0 && old.ino === this.sharedCodexIno) {
                    const rest = await this.readCompleteLines(`${filePath}.1`, this.sharedCodexOffset)
                    if (rest) routeAll(rest.lines)
                }
            } catch { /* no .1 — nothing to finish */ }
            this.sharedCodexIno = null
            this.sharedCodexOffset = 0
        }
        if (st) {
            if (this.sharedCodexIno === null) {
                this.sharedCodexIno = st.ino
                if (!this.sharedCodexRead && st.size > SHARED_CODEX_COLD_TAIL_BYTES) {
                    this.sharedCodexOffset = st.size - SHARED_CODEX_COLD_TAIL_BYTES
                }
            }
            this.sharedCodexRead = true
            const read = await this.readCompleteLines(filePath, this.sharedCodexOffset)
            if (read) {
                this.sharedCodexOffset = read.next
                routeAll(read.lines)
            }
        }
        if (changed && !opts.skipEmit) this.scheduleEmit()
    }

    /** Drop every per-tab map keyed by tab_id. Returns true if any held state. */
    private dropTabState (tabId: string): boolean {
        const snapshotDropped = this.map.delete(tabId)
        const liveDropped = this.liveAgentIds.delete(tabId)
        this.liveAgentSeen.delete(tabId)
        const offsetDropped = this.tailOffset.delete(tabId)
        const bgDropped = this.pendingBgArrivals.delete(tabId)
        const monDropped = this.liveMonitorTaskIds.delete(tabId)
        // Tombstones are session-scoped (already reset on SessionStart/End)
        // but a tab can die WITHOUT firing SessionEnd (Tabby kill, process
        // crash). Without this we'd leak one inner Map per dead UUID across
        // the lifetime of the GlanceTerm process — small per entry but
        // unbounded in count. Mirror the same delete shape the other
        // per-tab side-trackers above use.
        const tombDropped = this.subagentTombstones.delete(tabId)
        // Not part of the "changed" result: ownership is bookkeeping, not UI.
        this.tabOwnerPid.delete(tabId)
        this.adoptedPid.delete(tabId)
        this.ownerSession.delete(tabId)
        this.ownerTranscript.delete(tabId)
        this.anchorFromContinuedIn.delete(tabId)
        this.lastOwnerPid.delete(tabId)
        this.seenPidSession.delete(tabId)
        this.pendingForkEvents.delete(tabId)
        const wfDropped = this.workflowAgents.delete(tabId)
        const wfStartDropped = this.workflowStartedAt.delete(tabId)
        this.workflowLastAgentAt.delete(tabId)
        const wokenDropped = this.wokenAgents.delete(tabId)
        this.stoppedAgents.delete(tabId)
        const bgTasksDropped = this.bgTasks.delete(tabId)
        this.lastTaskList.delete(tabId)
        this.finishedAgents.delete(tabId)
        this.agentWorkedAt.delete(tabId)
        this.expiredBgTasks.delete(tabId)
        this.monitorsSeenInTaskLists.delete(tabId)
        this.drift.forgetTab(tabId)
        this.lastEscAt.delete(tabId)
        const questionsDropped = this.codexQuestions.delete(tabId)
        return questionsDropped || snapshotDropped || liveDropped || offsetDropped || bgDropped || monDropped || tombDropped
            || wfDropped || wfStartDropped || wokenDropped || bgTasksDropped
    }

    /**
     * GC entry point for TabMonitor's poll loop: drop ALL per-tab state for any
     * tracked UUID that no longer belongs to an open terminal tab.
     *
     * Why this exists: the on-disk handler only ever APPENDS to `<tab_id>.log`
     * — it never unlinks it — so the ENOENT path in {@link tail} that calls
     * {@link dropTabState} never fires for a closed tab. Without an external
     * sweep, every tab UUID ever seen leaks one `map` + `tailOffset`
     * (+ side-channel) entry for the whole process lifetime, and {@link emit}
     * copies the growing `map` on every flush. TabMonitor owns the tab↔UUID
     * mapping, so it hands us the live UUIDs each tick and we evict the rest.
     *
     * Conservative by construction: TabMonitor contributes BOTH a tab's
     * `sess.glancetermTabId` and any cached env UUID, so a tab whose log is
     * keyed by either survives. A transient under-count of live tabs only
     * costs a re-read of that tab's log on its next append (the log is
     * internally consistent — spawns balance stops, resets included — so the
     * reconstructed state is correct). Callers MUST skip this on a zero-tab
     * scan (app shutdown / transient empty collect) so we never nuke
     * everything; this method does not second-guess an empty set.
     */
    retainOnly (liveTabIds: Set<string>): void {
        // Remember the live set so coldLoad's periodic rescan can skip closed
        // tabs (see lastKnownLiveTabIds). The caller skips zero-tab scans, so
        // this is never an empty set.
        const prevLive = this.lastKnownLiveTabIds
        this.lastKnownLiveTabIds = liveTabIds
        // A tab that just became live may already have written events we skipped.
        if (this.pollTimer && [...liveTabIds].some(id => !prevLive?.has(id))) {
            void this.pollLiveLogs()
        }
        // Prune stale bg-arrival queue heads every tick — not only when
        // claim/peek happens. An arrival whose child process never appeared
        // would otherwise linger past its window and be mis-credited to a later
        // unrelated child (transient `· N shell` over-count). Same age window
        // the claim/peek paths already enforce; nothing time-based about state.
        const bgNow = Date.now()
        for (const [tabId, arr] of this.pendingBgArrivals) {
            while (arr.length > 0 && bgNow - arr[0] > BG_ARRIVAL_TTL_MS) arr.shift()
            if (arr.length === 0) this.pendingBgArrivals.delete(tabId)
        }
        const keys = new Set<string>()
        for (const k of this.map.keys()) keys.add(k)
        for (const k of this.tailOffset.keys()) keys.add(k)
        for (const k of this.liveAgentIds.keys()) keys.add(k)
        for (const k of this.liveMonitorTaskIds.keys()) keys.add(k)
        for (const k of this.pendingBgArrivals.keys()) keys.add(k)
        for (const k of this.subagentTombstones.keys()) keys.add(k)
        for (const k of this.bgTasks.keys()) {
            keys.add(k)
        }
        for (const k of this.lastEscAt.keys()) keys.add(k)
        for (const k of this.codexQuestions.keys()) keys.add(k)
        for (const k of keys) {
            if (!liveTabIds.has(k)) this.dropTabState(k)
        }
        // Held shared codex lines may now have an open bound tab; grant files
        // follow the live set too.
        if (this.flushHeldCodexLines()) this.scheduleEmit()
        this.syncCodexBoundFiles()
        // No emit(): dropped entries belong to tabs TabMonitor no longer
        // renders, and direct reads (getStatus / getSubagentInFlight) hit the
        // live maps we just pruned. Emitting here would only bounce an extra
        // tick for state nobody queries.
    }

    /**
     * Clear only the session-scoped side-channel counters (live subagents,
     * live monitors, pending bg arrivals, tombstones) for one tab, leaving its
     * snapshot + tail offset intact.
     *
     * Called by TabMonitor when a tab goes `no_ai` — the agent process died
     * mid-flight without a SessionEnd. The lazy evictors
     * ({@link getMonitorInFlight}) only self-evict when queried with a resolved
     * tabId, but a `no_ai` tab resolves none, so a crash that left a subagent
     * or monitor "live" would otherwise sit in memory until the tab closes
     * (then {@link retainOnly} reaps it) or a new SessionStart resets it. This
     * closes the open-but-dead window. The snapshot is deliberately kept:
     * process-tree detection already drives the row to `no_ai`, and a revival
     * re-reads from the retained offset rather than re-scanning the whole log.
     */
    clearSideChannel (tabId: string): boolean {
        // The drift detector's per-tab memory too (stops, held findings): a
        // dead agent's state must not explain away a new one's.
        this.drift.forgetTab(tabId)
        // Codex exited (the tab went no_ai): its questions went with it.
        const questionsCleared = this.codexQuestions.delete(tabId)
        // Cheap guard so the per-tick call from every plain (never-AI) shell
        // tab is a set of has-checks, not four Map.delete misses.
        if (
            !this.liveAgentIds.has(tabId)
            && !this.liveMonitorTaskIds.has(tabId)
            && !this.pendingBgArrivals.has(tabId)
            && !this.subagentTombstones.has(tabId)
            && !this.hasClearableWorkflowState(tabId)
            && !this.wokenAgents.has(tabId)
            && !this.stoppedAgents.has(tabId)
            && !this.bgTasks.has(tabId)
        ) return questionsCleared
        this.liveAgentIds.delete(tabId)
        this.liveAgentSeen.delete(tabId)
        this.liveMonitorTaskIds.delete(tabId)
        this.pendingBgArrivals.delete(tabId)
        this.subagentTombstones.delete(tabId)
        this.workflowAgents.delete(tabId)
        this.workflowStartedAt.delete(tabId)
        this.workflowLastAgentAt.delete(tabId)
        this.wokenAgents.delete(tabId)
        this.stoppedAgents.delete(tabId)
        this.bgTasks.delete(tabId)
        this.lastTaskList.delete(tabId)
        this.finishedAgents.delete(tabId)
        this.agentWorkedAt.delete(tabId)
        this.expiredBgTasks.delete(tabId)
        this.monitorsSeenInTaskLists.delete(tabId)
        return true
    }

    /**
     * Process one parsed event line. Returns true if any per-tab state
     * (snapshot or side-tracker) changed. Side-effect mutations are gated on
     * `eventAt >= startupTs` so stale lines from prior process lifetimes
     * (cold-loaded from existing logs) update the displayed snapshot but do
     * NOT mutate the subagent counter — same rationale as the pre-append-only
     * design.
     */
    private processEvent (parsed: HookStatusFile, adapter: HookAdapter): boolean {
        const eventAt = (parsed.ts || 0) * 1000
        let changed = false

        // An event from a nested claude (one this tab's own agent launched) must
        // not touch this tab at all — not its status, subagent count, session id,
        // transcript or model. Its tool activity needs no help to show: the
        // parent's own Bash call that launched it already holds the row at
        // working. Permission prompts are unaffected — auto-approve is decided
        // in the handler, before this point.
        const claudePid = parseClaudePid(parsed.claude_pid)
        const ownerPid = this.tabOwnerPid.get(parsed.tab_id)
        if (adapter.id === 'claude' && claudePid !== null && parsed.session_id) {
            this.rememberPidSession(parsed.tab_id, claudePid, parsed.session_id, parsed.transcript_path)
        }
        if (adapter.id === 'claude' && isNestedClaudeEvent(claudePid, ownerPid, this.isPidAlive)) {
            const adoptedBefore = this.adoptedPid.get(parsed.tab_id)
            const anchorBefore = this.ownerSession.get(parsed.tab_id)
            if (this.followsBackgroundSession(parsed, claudePid!, ownerPid!)) {
                // Just adopted through a continued-in record: first replay the
                // session's events that were dropped while the record was not
                // written yet, in order, through this same path.
                if (adoptedBefore !== claudePid && anchorBefore !== parsed.session_id && parsed.session_id &&
                    this.ownerSession.get(parsed.tab_id) === parsed.session_id) {
                    changed = this.replayHeldForkEvents(parsed.tab_id, parsed.session_id, claudePid!)
                }
            } else {
                this.holdPendingForkEvent(parsed, adapter, claudePid)
                const key = `${parsed.tab_id}:${claudePid}`
                if (!this.nestedReported.has(key)) {
                    if (this.nestedReported.size > 1000) {
                        this.nestedReported.clear()
                    }
                    this.nestedReported.add(key)
                    debugLog.log('debug', 'nested', `${parsed.tab_id.slice(0, 8)} ignoring events from nested claude pid ${claudePid} (tab owner ${ownerPid}, session ${(parsed.session_id ?? '').slice(0, 8)})`)
                }
                return false
            }
        }

        // Remember which session the tab's OWN claude is on — the anchor
        // followsBackgroundSession checks. Unverified pids never move it.
        if (adapter.id === 'claude' && claudePid !== null && parsed.session_id &&
            (claudePid === ownerPid || claudePid === this.adoptedPid.get(parsed.tab_id))) {
            if (this.ownerSession.get(parsed.tab_id) !== parsed.session_id) {
                // A new session: its transcript is the one to read, never the old one's.
                this.ownerTranscript.delete(parsed.tab_id)
            }
            if (claudePid === ownerPid) {
                // The tab's own claude speaks again: the anchor is its session.
                this.anchorFromContinuedIn.delete(parsed.tab_id)
            }
            this.ownerSession.set(parsed.tab_id, parsed.session_id)
            if (parsed.transcript_path) {
                this.ownerTranscript.set(parsed.tab_id, parsed.transcript_path)
            }
        }

        // The subagent / monitor / bg-arrival side-channel below keys off fields
        // that ONLY Claude's documented hook payload defines (`agent_id`,
        // `spawn_agent_id`, `tool_name: Agent/Monitor/TaskStop/Bash`, `bg`).
        // Codex/Gemini/opencode don't emit them today, but running this block
        // for them is one field-name collision away from a phantom
        // "working · N agents" pin with NO decrement path — Codex subscribes to
        // neither StopFailure nor SessionEnd, so it could never recover. Gate
        // the whole block on the Claude adapter, the only agent whose contract
        // includes these fields. (opencode's plugin is structurally safe; this
        // makes codex/gemini safe by construction, not by payload luck.) When
        // another agent's subagent contract is verified e2e, promote this to a
        // per-adapter capability flag rather than a hard-coded id.
        if (eventAt >= this.startupTs && adapter.id === 'claude') {
            // Id-based live-subagent tracking. Hook events map to set ops,
            // all reduced through the pure `reduceSubagentSet`:
            //   PostToolUse(Agent/Task) w/ spawn_agent_id  → spawn (authoritative)
            //   SubagentStop / StopFailure w/ agent_id     → stop
            //   SessionStart / SessionEnd                  → reset (not on
            //                                                compaction, see endsSession)
            //
            // ADD is authoritative-only. The ONLY thing that puts an id in the
            // set is the subagent-spawn signal on PostToolUse(Agent/Task). Claude
            // Code reliably fires a matching SubagentStop (or StopFailure) for
            // every such spawn, so the set drains to 0 by construction — no
            // time-based eviction, no reconciliation pass.
            //
            // We do NOT add on a bare top-level agent_id (the old "passive
            // liveness" path) — see the STOP block below for why that leaked.
            //
            // SubagentStop with an agent_id we don't recognize is dropped on the
            // floor — that's how we ignore the phantom SubagentStops Claude Code
            // fires for subagents we never observed spawning.
            //
            // Harness `Workflow`-tool agents are NOT counted here — they have
            // their own tracker (`workflowAgents` / the sidebar's workflow chip),
            // because they emit no `spawn_agent_id` at all and so cannot be
            // added by the authoritative path below. Keeping them out of this
            // set is deliberate: it stays exact, spawn-signalled, and needs no
            // time-based cleanup. See docs/feature-matrix.md for the measured
            // behaviour and the chip's known drop-out limitation.
            //
            // (An older note here claimed workflow agents emit no in-flight
            // events either, and concluded passive-add could never help. That
            // was re-measured on 2026-08-02 across five runs and is no longer
            // true — every agent that stops also emits in-flight events — which
            // is what the separate tracker is built on.)
            //
            // tool_name: Claude renamed the subagent-spawning tool from `Task`
            // to `Agent`; we accept both. The spawn signal is spawn_agent_id,
            // not the tool_name (which only gates which event we read it on).
            const events: SubagentEvent[] = []
            if (
                parsed.event === 'PostToolUse'
                && (parsed.tool_name === 'Agent' || parsed.tool_name === 'Task')
                && parsed.spawn_agent_id
            ) {
                events.push({ kind: 'spawn', agentId: parsed.spawn_agent_id })
            }
            // RESUME: the main agent SendMessaged a dormant background subagent
            // and Claude woke it "from transcript in the background". The handler
            // set resumed_agent_id = tool_input.to ONLY on that confirmed-resume
            // result (not on "Message queued", which means already-active). It is
            // a second authoritative add source alongside spawn_agent_id, but it
            // BYPASSES the tombstone (applied below) — a resume is a distinct
            // explicit signal, not the late PostToolUse(Agent) echo. It drains
            // via the same SubagentStop(agent_id=to) the resumed agent fires.
            if (
                parsed.event === 'PostToolUse'
                && parsed.tool_name === 'SendMessage'
                && parsed.resumed_agent_id
            ) {
                events.push({ kind: 'resume', agentId: parsed.resumed_agent_id })
            }
            // STOP: a subagent's turn ends with EITHER `SubagentStop` (normal) or
            // `StopFailure` (abnormal — interrupt / stream timeout / error), both
            // carrying the subagent's agent_id. A stop for an id we never spawned
            // is a harmless no-op in the reducer.
            //
            // We deliberately do NOT treat a bare top-level agent_id on a
            // non-terminal event (PreToolUse/PostToolUse from inside a subagent's
            // turn) as a spawn. That "passive liveness" add used to create ids
            // here, but Claude Code emits agent_ids on tool calls that never get
            // a matching SubagentStop (orphan/transient ids — in the trace,
            // af57c354… fired a single PreToolUse(Bash) and nothing else). Such
            // an id entered liveAgentIds via the passive path and could NEVER
            // leave, so getSubagentInFlight stayed ≥1 and TabMonitor's
            // idle→working override pinned the tab to "working · N agents" while
            // the main agent sat idle at the prompt. Passive-add was pure
            // downside: a no-op for real spawns (already tracked via
            // spawn_agent_id) and a permanent leak for orphans. Authoritative-
            // spawn-only keeps the count exact, with no time-based cleanup.
            if (
                parsed.agent_id
                && (parsed.event === 'SubagentStop' || parsed.event === 'StopFailure')
            ) {
                events.push({ kind: 'stop', agentId: parsed.agent_id })
            }
            const killed = killedAgentId(parsed)
            if (killed && this.liveAgentIds.get(parsed.tab_id)?.has(killed)) {
                events.push({ kind: 'stop', agentId: killed })
                this.noteStopped(parsed.tab_id, killed, eventAt)
            }
            // WORKFLOW agents — tracked in their own map, passively, because
            // they never emit a spawn signal. See `workflowAgents` for the
            // rationale and the three containments. Deliberately kept OUT of the
            // `events`/reducer path above so the exact, authoritative
            // `liveAgentIds` accounting stays untouched on non-workflow tabs.
            if (this.trackWorkflowAgent(parsed, eventAt)) {
                changed = true
            }
            if (endsSession(parsed)) {
                events.push({ kind: 'reset' })
            }
            const wasLive = !!parsed.agent_id && !!this.liveAgentIds.get(parsed.tab_id)?.has(parsed.agent_id)
            if (events.length > 0) {
                const prev = this.liveAgentIds.get(parsed.tab_id) ?? new Set<string>()
                let next: ReadonlySet<string> = prev
                // Tombstone-aware application. `stop` events seed the
                // tombstone; `spawn` events are dropped if the id is
                // tombstoned within TTL (load-bearing guard against the
                // ~2s SubagentStop → PostToolUse(Agent) ordering quirk in
                // Claude Code 2026-06 — see SUBAGENT_TOMBSTONE_TTL_MS).
                // `reset` clears the per-tab tombstone alongside the live
                // set, since SessionStart/End drops all prior state.
                const tomb = this.subagentTombstones.get(parsed.tab_id)
                const short = parsed.tab_id.slice(0, 8)
                for (const ev of events) {
                    if (ev.kind === 'reset') {
                        this.subagentTombstones.delete(parsed.tab_id)
                        const before = next
                        next = reduceSubagentSet(next, ev)
                        if (next !== before) debugLog.log('debug', 'subagent', `${short} reset → ${next.size}`)
                        continue
                    }
                    if (ev.kind === 'stop') {
                        const t = tomb ?? new Map<string, number>()
                        t.set(ev.agentId, eventAt)
                        // Lazy GC: opportunistically drop aged-out entries
                        // so the map doesn't grow unbounded across long
                        // sessions. Bounded effort per stop (~O(entries)).
                        for (const [id, ts] of t) {
                            if (eventAt - ts > SUBAGENT_TOMBSTONE_TTL_MS) t.delete(id)
                        }
                        this.subagentTombstones.set(parsed.tab_id, t)
                        const before = next
                        next = reduceSubagentSet(next, ev)
                        // Log only stops that actually decremented. A stop for an
                        // id we never tracked is a phantom (Claude fires
                        // SubagentStop liberally — a heavy workflow run emits
                        // hundreds), and debugLog is a synchronous appendFileSync
                        // on this hook hot path, so we deliberately do NOT log
                        // phantoms. A resume that silently failed to add still
                        // surfaces: its absent `+resume` line + the on-disk
                        // `resumed_agent_id:""` are enough to diagnose.
                        if (next !== before) debugLog.log('debug', 'subagent', `${short} -stop ${ev.agentId.slice(0, 8)} → ${next.size}`)
                        continue
                    }
                    if (ev.kind === 'resume') {
                        // Authoritative wake of a dormant background subagent via
                        // SendMessage. Deliberately NOT tombstone-guarded: unlike
                        // the ~2s-late PostToolUse(Agent) echo the tombstone
                        // defends against, a resume is a distinct explicit signal
                        // and can legitimately land within TTL of the agent's
                        // previous SubagentStop (user reads the output and
                        // immediately re-messages). Routing it through the spawn
                        // tombstone would silently drop those quick re-messages.
                        //
                        // Safe because SendMessage fires its PostToolUse EXACTLY
                        // ONCE, synchronously at send — it has no late-duplicate
                        // echo like the Agent tool. If a future Claude ever fired
                        // a duplicate AFTER the resumed agent's SubagentStop, that
                        // late add would re-leak the id (no tombstone to catch
                        // it); revisit with a tombstone check if that surfaces.
                        const before = next
                        next = reduceSubagentSet(next, ev)
                        if (next !== before) debugLog.log('debug', 'subagent', `${short} +resume ${ev.agentId.slice(0, 8)} → ${next.size}`)
                        continue
                    }
                    // ev.kind === 'spawn'
                    const stopTs = tomb?.get(ev.agentId)
                    if (stopTs !== undefined && eventAt - stopTs <= SUBAGENT_TOMBSTONE_TTL_MS) {
                        // Late spawn after stop — drop on the floor. Don't
                        // hand to reducer. This is the actual bug fix.
                        //
                        // Edge: a same-line `[stop, spawn]` pair for the
                        // SAME id (`eventAt - stopTs === 0`) also gets
                        // suppressed here. Intentional — Claude doesn't
                        // reuse an id within a single hook line today, so
                        // the realistic case this represents IS the
                        // 2s-late `PostToolUse(Agent)` carrying its
                        // already-stopped subagent's id. If a future
                        // Claude version genuinely fires stop+respawn in
                        // the same line, this guard will need a strict
                        // `< TTL` check OR an explicit allowlist.
                        debugLog.log('debug', 'subagent', `${short} drop-tombstoned-spawn ${ev.agentId.slice(0, 8)} (late echo)`)
                        continue
                    }
                    const before = next
                    next = reduceSubagentSet(next, ev)
                    if (next !== before) debugLog.log('debug', 'subagent', `${short} +spawn ${ev.agentId.slice(0, 8)} → ${next.size}`)
                }
                if (next !== prev) {
                    if (next.size === 0) this.liveAgentIds.delete(parsed.tab_id)
                    else this.liveAgentIds.set(parsed.tab_id, next as Set<string>)
                    changed = true
                }
            }
            if (this.trackBgTasks(parsed, eventAt, wasLive)) {
                changed = true
            }
            if (this.trackWokenAgent(parsed, eventAt, wasLive)) {
                changed = true
            }
            if (this.trackLiveAgentActivity(parsed, eventAt)) {
                changed = true
            }
            // Early warning for hook-format changes. Runs after the live set has
            // absorbed this event, so `tracked` reflects any spawn/resume on the
            // same line. Live events only — this whole branch is gated on
            // startupTs, so the cold load at launch never replays old drift.
            for (const f of this.drift.observe({
                tabId: parsed.tab_id,
                event: parsed.event,
                toolName: parsed.tool_name ?? '',
                agentId: parsed.agent_id ?? '',
                agentType: parsed.agent_type ?? '',
                smResult: parsed.sm_result ?? '',
                resumedAgentId: parsed.resumed_agent_id ?? '',
                spawnAgentId: parsed.spawn_agent_id ?? '',
                fgDoneAgentId: parsed.fg_done_agent_id ?? '',
                source: parsed.source ?? '',
                at: eventAt,
            }, {
                // Judged against the exact count only. Counting a self-woken
                // agent would otherwise also cover for a broken resume signal
                // and silence the warning that the format changed.
                tracked: !!parsed.agent_id && !!this.liveAgentIds.get(parsed.tab_id)?.has(parsed.agent_id),
                workflowRunning: this.isWorkflowRunning(parsed.tab_id),
                // A subagent with a shell or monitor of its own running is woken
                // by Claude when that ends, with no hook to say so — that is not
                // drift. Matched by agent id.
                ownsBackgroundWork: !!parsed.agent_id && this.ownsBackgroundWork(parsed.tab_id, parsed.agent_id),
            })) {
                debugLog.log('warn', 'drift', `${f.kind}: ${f.message}`)
                if (f.notable) {
                    this.driftNotices = [...this.driftNotices, { at: eventAt, kind: f.kind, message: f.message }].slice(-20)
                    changed = true
                }
            }
            // Not on compaction: the shells, monitors and workflow it launched
            // keep running (see endsSession). A monitor still expires on its own
            // deadline, and a pending shell after BG_ARRIVAL_TTL_MS.
            if (endsSession(parsed)) {
                // Same boundary reset for the bg-arrival queue — a stale
                // arrival left over from a prior session would otherwise
                // get falsely matched to the next new child of the freshly
                // launched agent.
                if (this.pendingBgArrivals.delete(parsed.tab_id)) changed = true
                // Workflow tracking is session-scoped: a workflow cannot outlive
                // the session that launched it, and its passively-added ids would
                // otherwise carry into the next session as a phantom chip.
                if (this.workflowAgents.delete(parsed.tab_id)) {
                    changed = true
                }
                if (this.workflowStartedAt.delete(parsed.tab_id)) {
                    changed = true
                }
                this.workflowLastAgentAt.delete(parsed.tab_id)
                // And for the live-monitor set: a Claude crash that left
                // monitors "live" with no matching TaskStop would otherwise
                // carry the count into the next session as a phantom badge.
                if (this.liveMonitorTaskIds.delete(parsed.tab_id)) changed = true
                // Tombstones are session-scoped too — keeping them across a
                // SessionStart would suppress a brand-new spawn that
                // legitimately reused an id from a crashed prior session.
                // Belt-and-braces with the per-event reset inside the
                // reducer loop above: this catches the case where reset is
                // the only event in the line (e.g. a bare SessionStart with
                // no agent_id) and the reducer loop's reset branch already
                // ran but we want the delete to be idempotent.
                this.subagentTombstones.delete(parsed.tab_id)
            }

            // Background-shell arrival anchor: enqueue a pending arrival when
            // Claude is about to spawn a backgrounded Bash. Only PreToolUse
            // with tool_name=Bash AND the handler-extracted bg=1 flag
            // qualifies; TabMonitor pops these as it observes new children
            // appear under aiPid. Doesn't touch `changed` — the subscriber
            // only repaints on TabMonitor's poll cycle anyway.
            if (parsed.event === 'PreToolUse' && parsed.tool_name === 'Bash' && parsed.bg === 1) {
                const arr = this.pendingBgArrivals.get(parsed.tab_id) ?? []
                arr.push(eventAt)
                this.pendingBgArrivals.set(parsed.tab_id, arr)
            }

            // Monitor task lifecycle. PostToolUse(Monitor) carries the id of
            // the freshly-started Monitor in monitor_task_id; PreToolUse(TaskStop)
            // carries the id of the task being stopped in stop_task_id.
            // Mutations bump `changed` so the sidebar repaints immediately
            // (the bg-Bash path above relies on TabMonitor's process-tree
            // poll for its visible update — Monitor has no process-tree
            // signal, so the hook IS the signal).
            //
            // SessionStart / SessionEnd reset is handled by the
            // boundary-reset block below — kept together with the other
            // session-scoped trackers so the boundary semantics stay in
            // one place.
            if (parsed.event === 'PostToolUse' && parsed.tool_name === 'Monitor' && parsed.monitor_task_id) {
                const live = this.liveMonitorTaskIds.get(parsed.tab_id) ?? new Map<string, LiveMonitor>()
                if (!live.has(parsed.monitor_task_id)) {
                    // Stamp the id with its give-up deadline so it self-evicts
                    // even though Claude fires no end-of-monitor hook. A
                    // non-positive / absent timeout falls back to the cap.
                    const timeout = parsed.monitor_timeout_ms && parsed.monitor_timeout_ms > 0
                        ? parsed.monitor_timeout_ms
                        : DEFAULT_MONITOR_TTL_MS
                    live.set(parsed.monitor_task_id, {
                        deadline: eventAt + timeout + MONITOR_TTL_GRACE_MS,
                        owner: parsed.agent_id ?? '',
                        openedAt: eventAt,
                    })
                    this.liveMonitorTaskIds.set(parsed.tab_id, live)
                    changed = true
                }
            }
            if (this.trackMonitorEnds(parsed, eventAt, killed)) {
                changed = true
            }
        }

        // A post-compaction SessionStart (`source: compact`) is a mid-turn
        // continuation, not a fresh idle session: auto-compact fires while the
        // agent is actively working, and the compaction + follow-up thinking
        // emits NO tool events for a long stretch (observed: 60-100 s). Letting
        // the adapter map it to idle leaves the row stuck on "ready" that whole
        // time while the agent is plainly still working. Treat it as a status
        // no-op — keep whatever the row already showed (working through the
        // compact) until the next real event. The counter/model side-channel
        // above still ran, matching the pre-fix SessionStart behavior; only the
        // displayed status is held. `startup`/`clear`/`resume` are genuine
        // waiting-for-input states and keep mapping to idle. Claude-only — other
        // agents never set `source`, so this never matches for them.
        // NOTE: a post-compaction SessionStart (`source: compact`) is NO LONGER
        // early-returned here. It must still refresh the model/session/transcript
        // (compact carries the authoritative current model), so its status-hold
        // is applied just before the map.set below instead — see there.

        // A tool event carrying an `agent_id` is from a SUBAGENT, not the main
        // agent — it must NOT drive the tab's MAIN status. Claude emits no
        // agent_id on the main agent's own events (verified: main Pre/PostToolUse
        // and Stop have agent_id absent), so an agent_id is an unambiguous
        // "this came from a subagent" marker. Without this guard, a backgrounded
        // subagent's Pre/PostToolUse (→ working) clobbers the main agent's
        // needs_permission while it waits at an AskUserQuestion: observed live —
        // main agent hit PermissionRequest(AskUserQuestion) → needs_permission,
        // then its backgrounded reviewer subagent's Bash/Read events flipped the
        // row back to "working" and it sat there until the user answered. The
        // subagent's liveness is already reflected by the subagent set (the
        // "· N agents" badge + the idle→working override), so dropping its
        // status mapping here loses nothing. The side-channels above (spawn/stop
        // set tracking, which key off agent_id) already ran, so we still return
        // `changed` to surface any set mutation.
        // Codex questions (badge state). Before the subagent guard below only
        // because it does its own agent_id check; not gated on startupTs, so a
        // cold load of the tab's log rebuilds it exactly like the status.
        if (this.trackCodexQuestions(parsed, adapter)) {
            changed = true
        }

        if (parsed.agent_id) {
            return changed
        }

        let status = adapter.mapEventToStatus(parsed.event, parsed.matcher)
        if (parsed.event === 'PostToolUse' && parsed.interrupted === 1) {
            status = TabStatus.Idle
        }
        // Codex's blocking question tool: from its PreToolUse until codex's
        // next event the agent waits on the user's answer — the same "needs
        // you" as a permission prompt. Structured tool-name match only. It is
        // no permission request (codex fires no PermissionRequest for it), so
        // auto-approve and the relay never see it. Any later event of the
        // session maps normally and ends it (the tool runs exclusively).
        if (adapter.id === 'codex' && parsed.event === 'PreToolUse' && parsed.tool_name === CODEX_SYNC_QUESTION_TOOL) {
            status = TabStatus.NeedsPermission
        }
        // Auto-approved PermissionRequest → working, not needs_permission.
        // The handler grants the permission instantly (auto-approve toggle on),
        // so the user is never blocked: the tool runs immediately and the row
        // should read `working` until the matching PostToolUse. Without this,
        // a long-running auto-approved tool (e.g. a 2-min build) would leave the
        // row stuck on `needs_permission` ("needs you") for its entire runtime,
        // because PermissionRequest is the last status-changing event until
        // PostToolUse lands. Event-name literal keeps this agent-agnostic across
        // claude/codex (both emit `PermissionRequest`) while never matching
        // opencode's distinct `permission.asked`. Only the auto-approve path
        // sets the flag — relay / local-dialog / AskUserQuestion stay
        // needs_permission. See HookStatusFile.auto_approved.
        if (parsed.event === 'PermissionRequest' && parsed.auto_approved === 1) {
            status = TabStatus.Working
        }
        if (!status) return changed

        const prev = this.map.get(parsed.tab_id)
        // Post-compaction SessionStart is a mid-turn continuation, not a fresh
        // idle: HOLD the displayed status (don't flip the row to "ready") but
        // still fall through to the map.set so model/session/transcript refresh.
        // Auto-compact fires while the agent is actively working and emits no
        // tool events for 60-100 s, so mapping it to idle read as "ready" mid-
        // turn; and a mid-session `/model` switch surfaces its new slug on the
        // compact SessionStart, which we'd otherwise drop. `startup`/`clear`/
        // `resume` are genuine waiting states and keep their idle mapping.
        if (parsed.event === 'SessionStart' && parsed.source === 'compact') {
            status = prev?.status ?? status
        }
        // Late delivery: this event is from before the user's ESC. Take its
        // session fields, not its status.
        const cancelled = this.cancelledByEsc(parsed.tab_id, status, eventAt)
        if (cancelled) {
            status = TabStatus.Idle
        }
        // Model input gate: the tab's model reflects the MAIN agent only. Claude
        // stamps `model` ONLY on its SessionStart; a `model` on any OTHER Claude
        // event is a SUBAGENT's — the Agent/Task tool's Pre/PostToolUse carries
        // the subagent's slug (e.g. `sonnet`) with an EMPTY agent_id, so the
        // agent_id guard above doesn't catch it. Letting it through pinned the
        // chip to the subagent's model for the rest of the session (stickyModel
        // only resets on a fresh `startup`, which a long compact/resume session
        // never sees — observed live: a June `sonnet` subagent stuck an Opus tab
        // reading "sonnet" for two weeks). Codex legitimately stamps its model on
        // every event (documented contract) so it stays unrestricted; Gemini /
        // opencode carry no model on these events anyway.
        const incomingModel = adapter.id === 'claude' && parsed.event !== 'SessionStart'
            ? undefined
            : parsed.model
        this.map.set(parsed.tab_id, {
            tabId: parsed.tab_id,
            tool: adapter.id,
            status,
            eventAt: cancelled ? Math.max(eventAt, this.lastEscAt.get(parsed.tab_id)!) : eventAt,
            // Sticky like `model` below: keep the last non-empty session id so a
            // model-less / id-less mid-session event (e.g. some codex hooks) does
            // not blank it and overwrite a stashed `--resume <id>` — EXCEPT on a
            // fresh SessionStart, which begins a NEW session and must NOT inherit
            // the prior session's id (resuming the wrong session is worse than the
            // model case).
            sessionId: parsed.session_id || (parsed.event === 'SessionStart' ? null : prev?.sessionId ?? null),
            cwd: parsed.cwd || null,
            transcriptPath: parsed.transcript_path || null,
            // Sticky: keep the last non-empty model so Claude's one-shot
            // SessionStart slug survives later model-less events. Claude emits
            // `model` ONLY on SessionStart, and a `source: resume` SessionStart
            // carries an EMPTY model (verified: resume→'', startup/compact→slug).
            // So a model-less SessionStart must NOT be treated as "drop the
            // slug" — doing so wiped the model on every resume / auto-resume,
            // which is why the chip vanished after a session resumed or
            // compacted. Reset to null ONLY on a genuinely fresh `startup`
            // (which always re-sends its own model anyway, so this branch just
            // clears a stale slug from a tab reused by a brand-new session).
            // resume / compact / clear keep the sticky. See {@link stickyModel}.
            model: stickyModel(parsed.event, parsed.source, incomingModel, prev?.model),
        })
        // Unified debug log: one concise line per status-changing event, plus a
        // renderer-side mirror of auto-approve grants (the handler also writes
        // the security audit trail to ~/.glanceterm/auto-approve.log). Best-
        // effort — debugLog never throws.
        debugLog.log('debug', 'watcher', `${parsed.tab_id.slice(0, 8)} ${parsed.agent} ${parsed.event}${parsed.tool_name ? `(${parsed.tool_name})` : ''} → ${status}${cancelled ? ' (delivered after ESC)' : ''}`)
        if (parsed.auto_approved === 1) {
            debugLog.log('info', 'auto-approve', `${parsed.tab_id.slice(0, 8)} granted ${parsed.tool_name || '?'} in ${parsed.cwd || '?'}`)
        }

        return true
    }

    private emit (): void {
        // Pass a new Map reference so downstream pure-equality checks fire.
        this.subject.next(new Map(this.map))
    }
}
