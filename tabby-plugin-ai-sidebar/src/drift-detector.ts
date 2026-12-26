/**
 * Early warning for changes in Claude Code's hook output.
 *
 * Everything the sidebar knows about subagents comes from undocumented fields
 * in Claude's hook payloads, and those change without notice. When one does,
 * nothing breaks loudly — rows just read "ready" while agents work, and the
 * change is found weeks later from a screenshot. Twice so far:
 *   - SendMessage stopped returning the English phrase the handler keyed on.
 *     196 resumes in two weeks; 58 were recognised. Found from a screenshot.
 *   - A new built-in tool, SubagentHandback, appeared on 2026-09-24 and was
 *     not noticed at all until a log survey turned it up.
 *
 * This does not try to fix anything. It writes a `[drift]` line to debug.log
 * the first time it sees evidence of such a change, so the change is visible
 * the day it ships and can be handled deliberately:
 *
 *   untracked   A subagent is doing work but is not in the live count. This
 *               is the SYMPTOM, so it fires whatever field changed. Classified
 *               by what preceded it, which points at the likely cause.
 *   new-tool    A built-in tool name never seen before. New tools are how new
 *               agent mechanics arrive.
 *   sendmessage A SendMessage result the handler could not classify as either
 *               a resume or a queued message.
 *
 * Each distinct finding is logged once per app run, so a recurring problem
 * shows up as one line, not a flood. Only fed LIVE events — HookWatcher calls
 * it from inside its `eventAt >= startupTs` branch, so cold-loading old logs at
 * launch never replays historical drift.
 */

/** Built-in Claude Code tool names known at the time of writing. A name outside
 *  this list is reported once as `new-tool`; add it here once it is understood.
 *  MCP tools (`mcp__*`) are excluded — they come from the user's own config. */
export const KNOWN_CLAUDE_TOOLS: ReadonlySet<string> = new Set([
    'Agent', 'Task', 'Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep',
    'NotebookEdit', 'NotebookRead', 'WebFetch', 'WebSearch', 'TodoWrite',
    'TodoRead', 'ExitPlanMode', 'EnterPlanMode', 'AskUserQuestion', 'Skill',
    'SlashCommand', 'ToolSearch', 'SendMessage', 'Workflow', 'Monitor',
    'TaskStop', 'TaskOutput', 'KillShell', 'BashOutput', 'ListAgents',
    'SubagentHandback', 'ScheduleWakeup', 'PushNotification', 'ReadNotifications',
    'SendUserFile', 'EnterWorktree', 'ExitWorktree', 'CronCreate', 'CronDelete',
    'CronList', 'RemoteTrigger', 'Artifact', 'LSP', 'Yield',
])

/** Activity this soon after an agent's SubagentStop is a known trailing event,
 *  not a resumption (26% of agents emit one). Matches the subagent tombstone. */
const TRAILING_EVENT_MS = 60_000

/** A SendMessage this recently before the activity makes "resumed but not
 *  counted" the likely explanation. Real resumes start within ~20 s. */
const RESUME_WINDOW_MS = 60_000

/** Cap on remembered findings, so a pathological session can't grow memory. */
const MAX_KEYS = 5_000

/**
 * A FOREGROUND agent (web-fetch runs this way) does all its work before the
 * main agent's PostToolUse(Agent) names it, so its first tool call always looks
 * "never spawned" — 12 of 24 such findings in a real debug.log were web-fetch.
 * A never-spawned finding is therefore held until the main agent's turn ends
 * (its Stop: a foreground agent cannot outlive the call that waits for it),
 * plus this margin for hook lines landing out of order, and dropped if the
 * agent's id turns up in the meantime as finished in the foreground, spawned
 * or resumed.
 */
const NEVER_SPAWNED_SETTLE_MS = 10_000

/** Cap on remembered finished foreground agents per tab. */
const MAX_FG_DONE = 500

export interface DriftEvent {
    tabId: string
    event: string
    toolName: string
    agentId: string
    agentType: string
    smResult: string
    /** The agent a SendMessage resumed, when the handler could tell. */
    resumedAgentId: string
    /** The agent a PostToolUse(Agent) launched in the background. Optional so
     *  older callers stay valid. */
    spawnAgentId?: string
    /** The agent a PostToolUse(Agent) reports as finished in the foreground
     *  (handler field `fg_done_agent_id`). */
    fgDoneAgentId?: string
    source: string
    /** ms since epoch */
    at: number
}

export interface DriftContext {
    /** The agent id is in the authoritative live-subagent set. */
    tracked: boolean
    /** The tab has a harness Workflow running; its agents are tracked apart. */
    workflowRunning: boolean
    /** The agent owns a background shell or monitor that is still tracked —
     *  Claude wakes it when that ends, with no hook to say so. */
    ownsBackgroundWork?: boolean
}

export type DriftKind = 'untracked' | 'new-tool' | 'sendmessage'

export interface DriftFinding {
    kind: DriftKind
    message: string
    /** True when this points at a CHANGE in Claude's output rather than a
     *  known, long-standing miscount. Only these are surfaced in the UI —
     *  `active-after-stop` and `never-spawned` occur a few times a day from
     *  issues that predate this detector, and showing them would keep the
     *  notice lit permanently until nobody looked at it. They stay in the log. */
    notable: boolean
}

export class DriftDetector {
    private readonly reported = new Set<string>()
    /** tab -> agent id -> last SubagentStop time */
    private readonly stoppedAt = new Map<string, Map<string, number>>()
    /** tab -> time of the main agent's last SendMessage that may have resumed
     *  an agent without saying which: an unrecognised result, or a resume the
     *  handler matched by phrase but found no id for. */
    private readonly lastUnattributedResumeAt = new Map<string, number>()
    /** tab -> agent id -> time a SendMessage last resumed it by id */
    private readonly resumedAt = new Map<string, Map<string, number>>()
    /** tab -> agents a PostToolUse(Agent) said finished in the foreground */
    private readonly fgDone = new Map<string, Set<string>>()
    /** tab -> agent id -> a held never-spawned finding (see
     *  NEVER_SPAWNED_SETTLE_MS). `due` is set once the main agent stopped. */
    private readonly pendingNeverSpawned = new Map<string, Map<string, { key: string, message: string, due: number | null }>>()

    /** Drop everything remembered for a tab — called when the tab closes or
     *  its agent died without a SessionEnd. Reported keys stay: they only
     *  dedupe log lines, and are bounded by MAX_KEYS. */
    forgetTab (tabId: string): void {
        this.stoppedAt.delete(tabId)
        this.lastUnattributedResumeAt.delete(tabId)
        this.resumedAt.delete(tabId)
        this.fgDone.delete(tabId)
        this.pendingNeverSpawned.delete(tabId)
    }

    /** Feed one live event. Returns the findings it produced, already deduped,
     *  so the caller only has to log them. */
    observe (ev: DriftEvent, ctx: DriftContext): DriftFinding[] {
        const out: DriftFinding[] = []
        const tab8 = ev.tabId.slice(0, 8)

        if (ev.event === 'SessionEnd' || (ev.event === 'SessionStart' && ev.source !== 'compact')) {
            this.stoppedAt.delete(ev.tabId)
            this.lastUnattributedResumeAt.delete(ev.tabId)
            this.resumedAt.delete(ev.tabId)
            this.fgDone.delete(ev.tabId)
            this.pendingNeverSpawned.delete(ev.tabId)
        }

        this.settleNeverSpawned(out, ev)
        if (ev.agentId && ctx.tracked) {
            this.pendingNeverSpawned.get(ev.tabId)?.delete(ev.agentId)
        }

        if (ev.toolName && !ev.toolName.startsWith('mcp__') && !KNOWN_CLAUDE_TOOLS.has(ev.toolName)) {
            this.report(out, `tool:${ev.toolName}`, 'new-tool',
                `new tool "${ev.toolName}" (used by ${ev.agentId ? 'a subagent' : 'the main agent'}, tab ${tab8}) — not in KNOWN_CLAUDE_TOOLS; check whether it changes how agents start, stop or hand back`)
        }

        if (ev.toolName === 'SendMessage' && ev.event === 'PostToolUse' && !ev.agentId) {
            // Only a SendMessage that could have woken THIS agent unnoticed
            // counts as evidence of a format change. A queued message or an
            // error wakes nobody, and a resume that names its agent is already
            // counted for that agent — blaming it for another agent's wake-up
            // was a false "hook output changed" (2026-10-29, 2026-11-05).
            if (ev.smResult === 'resumed' && ev.resumedAgentId) {
                let m = this.resumedAt.get(ev.tabId)
                if (!m) {
                    m = new Map()
                    this.resumedAt.set(ev.tabId, m)
                }
                m.set(ev.resumedAgentId, ev.at)
            } else if (ev.smResult === 'resumed' || ev.smResult === 'unknown') {
                this.lastUnattributedResumeAt.set(ev.tabId, ev.at)
            }
            if (ev.smResult === 'unknown') {
                this.report(out, 'sm:unknown', 'sendmessage',
                    `SendMessage result was neither a resume nor a queued message (tab ${tab8}) — the result format may have changed; check the handler's resume detection`)
            }
        }

        if (ev.agentId && (ev.event === 'SubagentStop' || ev.event === 'StopFailure')) {
            let m = this.stoppedAt.get(ev.tabId)
            if (!m) {
                m = new Map()
                this.stoppedAt.set(ev.tabId, m)
            }
            m.set(ev.agentId, ev.at)
            return out
        }

        if (
            ev.agentId
            && (ev.event === 'PreToolUse' || ev.event === 'PostToolUse')
            && !ctx.tracked
            && !ctx.workflowRunning
            && ev.agentType !== 'workflow-subagent'
        ) {
            const stop = this.stoppedAt.get(ev.tabId)?.get(ev.agentId)
            if (stop !== undefined && ev.at - stop <= TRAILING_EVENT_MS) {
                return out
            }
            // A finished foreground agent's late line (its hand-back often
            // lands after the main agent's PostToolUse(Agent)).
            if (this.fgDone.get(ev.tabId)?.has(ev.agentId)) {
                return out
            }
            const resumedSince = (at: number | undefined) => at !== undefined && stop !== undefined && at >= stop && ev.at - at <= RESUME_WINDOW_MS
            let cause = 'active-after-stop: working again after its SubagentStop with no resume'
            if (stop === undefined) {
                cause = 'never-spawned: no spawn or resume signal was seen for it'
            } else if (resumedSince(this.lastUnattributedResumeAt.get(ev.tabId)) || resumedSince(this.resumedAt.get(ev.tabId)?.get(ev.agentId))) {
                cause = 'resumed-uncounted: re-woken by SendMessage but not re-counted — the resume signal may have changed'
            }
            // Woken by its own background shell or monitor ending — Claude
            // fires no hook for that, so it is expected, not drift.
            if (stop !== undefined && cause.startsWith('active-after-stop') && ctx.ownsBackgroundWork) {
                return out
            }
            const id8 = ev.agentId.slice(0, 8)
            const key = `untracked:${ev.tabId}:${ev.agentId}:${stop ?? 'none'}`
            const message = `untracked subagent ${id8}${ev.agentType ? ` (${ev.agentType})` : ''} on tab ${tab8} — ${cause}`
            if (stop === undefined) {
                // Held: it may be a foreground agent — see NEVER_SPAWNED_SETTLE_MS.
                if (!this.reported.has(key)) {
                    let m = this.pendingNeverSpawned.get(ev.tabId)
                    if (!m) {
                        m = new Map()
                        this.pendingNeverSpawned.set(ev.tabId, m)
                    }
                    if (!m.has(ev.agentId) && m.size < MAX_FG_DONE) {
                        m.set(ev.agentId, { key, message, due: null })
                    }
                }
                return out
            }
            this.report(out, key, 'untracked', message, cause.startsWith('resumed-uncounted'))
        }
        return out
    }

    /**
     * Resolve held never-spawned findings: drop the ones this event names as a
     * finished foreground agent, a spawn or a resume; arm them all on the main
     * agent's Stop; report the armed ones whose margin has passed.
     */
    private settleNeverSpawned (out: DriftFinding[], ev: DriftEvent): void {
        if (ev.fgDoneAgentId) {
            let s = this.fgDone.get(ev.tabId)
            if (!s) {
                s = new Set()
                this.fgDone.set(ev.tabId, s)
            }
            s.add(ev.fgDoneAgentId)
            if (s.size > MAX_FG_DONE) {
                s.delete(s.values().next().value as string)
            }
        }
        const pending = this.pendingNeverSpawned.get(ev.tabId)
        if (!pending) {
            return
        }
        for (const id of [ev.fgDoneAgentId, ev.spawnAgentId, ev.resumedAgentId]) {
            if (id) {
                pending.delete(id)
            }
        }
        const mainStop = !ev.agentId && (ev.event === 'Stop' || ev.event === 'StopFailure')
        for (const [id, p] of pending) {
            if (p.due === null) {
                if (mainStop) {
                    p.due = ev.at + NEVER_SPAWNED_SETTLE_MS
                }
                continue
            }
            if (ev.at >= p.due) {
                pending.delete(id)
                this.report(out, p.key, 'untracked', p.message, false)
            }
        }
        if (pending.size === 0) {
            this.pendingNeverSpawned.delete(ev.tabId)
        }
    }

    private report (out: DriftFinding[], key: string, kind: DriftKind, message: string, notable = true): void {
        if (this.reported.has(key)) {
            return
        }
        if (this.reported.size >= MAX_KEYS) {
            this.reported.clear()
        }
        this.reported.add(key)
        out.push({ kind, message, notable })
    }
}
