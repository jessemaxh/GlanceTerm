import { afterEach, describe, expect, it, vi } from 'vitest'

import { debugLog } from '../debug-log.service'
import { DriftContext, DriftDetector, DriftEvent, DriftFinding, KNOWN_CLAUDE_TOOLS } from '../drift-detector'
import { ReplayHarness, TraceEvent } from './replay/harness'

const TAB = 'tab-drift-0000'
const S = 1000

const ev = (e: Partial<DriftEvent>): DriftEvent => ({
    tabId: TAB, event: 'PreToolUse', toolName: 'Bash', agentId: '', agentType: '',
    smResult: '', resumedAgentId: '', source: '', at: 0, ...e,
})
const live: DriftContext = { tracked: false, workflowRunning: false }
const kinds = (d: DriftDetector, e: DriftEvent, ctx = live) => d.observe(e, ctx).map(f => f.kind)
const text = (d: DriftDetector, e: DriftEvent, ctx = live) => d.observe(e, ctx).map(f => f.message).join(' | ')
/** The main agent's Stop, then one more event past the settle margin: what a
 *  held never-spawned finding needs before it is reported. */
const endTurn = (d: DriftDetector, at: number): DriftFinding[] => [
    ...d.observe(ev({ event: 'Stop', toolName: '', at }), live),
    ...d.observe(ev({ event: 'UserPromptSubmit', toolName: '', at: at + 11 * S }), live),
]

describe('DriftDetector — untracked subagent activity', () => {
    it('reports a re-woken agent that was not re-counted (the 2026-10 SendMessage change)', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'ad445c223fd587a4a', toolName: '', at: 1000 * S }), live)
        d.observe(ev({ event: 'PostToolUse', toolName: 'SendMessage', at: 1600 * S, smResult: 'resumed' }), live)
        expect(text(d, ev({ agentId: 'ad445c223fd587a4a', agentType: 'aiartgen-flutter', at: 1620 * S }))).toContain('resumed-uncounted')
    })

    it('reports activity after a stop with no resume as active-after-stop', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'a1', toolName: '', at: 1000 * S }), live)
        expect(text(d, ev({ agentId: 'a1', at: 1300 * S }))).toContain('active-after-stop')
    })

    it('reports an agent that never had a spawn signal, once the main agent\'s turn has ended', () => {
        const d = new DriftDetector()
        // Held: a foreground agent's tool calls all come before anything names it.
        expect(kinds(d, ev({ agentId: 'a2', at: 1000 * S }))).toEqual([])
        expect(kinds(d, ev({ event: 'Stop', toolName: '', at: 1100 * S }))).toEqual([])
        // Not before the margin for out-of-order lines has passed.
        expect(kinds(d, ev({ event: 'UserPromptSubmit', toolName: '', at: 1105 * S }))).toEqual([])
        expect(text(d, ev({ event: 'UserPromptSubmit', toolName: '', at: 1111 * S }))).toContain('never-spawned')
    })

    it('stays silent for a tracked agent', () => {
        const d = new DriftDetector()
        expect(kinds(d, ev({ agentId: 'a3', at: 1 }), { tracked: true, workflowRunning: false })).toEqual([])
    })

    it('ignores a trailing event within 60 s of the stop', () => {
        // 26% of real agents emit one more tool event right after their stop.
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'a4', toolName: '', at: 1000 * S }), live)
        expect(kinds(d, ev({ agentId: 'a4', at: 1059 * S }))).toEqual([])
    })

    it('ignores workflow agents, which are tracked separately', () => {
        const d = new DriftDetector()
        expect(kinds(d, ev({ agentId: 'w1', at: 1 }), { tracked: false, workflowRunning: true })).toEqual([])
        expect(kinds(d, ev({ agentId: 'w2', agentType: 'workflow-subagent', at: 1 }))).toEqual([])
    })

    it('reports the same agent once per stop, not on every event', () => {
        const d = new DriftDetector()
        d.observe(ev({ agentId: 'a5', at: 1 * S }), live)
        d.observe(ev({ agentId: 'a5', at: 2 * S }), live)
        expect(endTurn(d, 3 * S).map(f => f.kind)).toEqual(['untracked'])
        expect(kinds(d, ev({ agentId: 'a5', at: 4 * S }))).toEqual([])
        expect(endTurn(d, 5 * S)).toEqual([])
        // A fresh stop is a fresh episode and may be reported again.
        d.observe(ev({ event: 'SubagentStop', agentId: 'a5', toolName: '', at: 10 * S }), live)
        expect(kinds(d, ev({ agentId: 'a5', at: 200 * S }))).toEqual(['untracked'])
    })

    it('does not blame a SendMessage sent before the stop', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'PostToolUse', toolName: 'SendMessage', at: 990 * S, smResult: 'queued' }), live)
        d.observe(ev({ event: 'SubagentStop', agentId: 'a6', toolName: '', at: 1000 * S }), live)
        expect(text(d, ev({ agentId: 'a6', at: 1061 * S }))).toContain('active-after-stop')
    })

    // The two false "hook output changed" notices of 2026-10-29 and 2026-11-05:
    // the agent woke on its own, and a SendMessage in the window was for
    // someone else or woke nobody. Neither points at a format change.
    it('does not blame a resume that named a different agent', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'ab5f4898', toolName: '', at: 1000 * S }), live)
        d.observe(ev({ event: 'PostToolUse', toolName: 'SendMessage', smResult: 'resumed', resumedAgentId: 'a8bd5bca', at: 1500 * S }), live)
        const f = d.observe(ev({ agentId: 'ab5f4898', at: 1520 * S }), live)
        expect(f.map(x => x.message).join()).toContain('active-after-stop')
        expect(f.map(x => x.notable)).toEqual([false])
    })

    it('does not blame a queued message', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'ae85e729', toolName: '', at: 1000 * S }), live)
        d.observe(ev({ event: 'PostToolUse', toolName: 'SendMessage', smResult: 'queued', at: 1070 * S }), live)
        expect(text(d, ev({ agentId: 'ae85e729', at: 1098 * S }))).toContain('active-after-stop')
    })

    it('still reports a resume that named this agent but was not counted', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'a9', toolName: '', at: 1000 * S }), live)
        d.observe(ev({ event: 'PostToolUse', toolName: 'SendMessage', smResult: 'resumed', resumedAgentId: 'a9', at: 1500 * S }), live)
        expect(text(d, ev({ agentId: 'a9', at: 1520 * S }))).toContain('resumed-uncounted')
    })

    it('forgets stops at a fresh session but not at compaction', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'a7', toolName: '', at: 1000 * S }), live)
        d.observe(ev({ event: 'SessionStart', toolName: '', source: 'compact', at: 1100 * S }), live)
        expect(text(d, ev({ agentId: 'a7', at: 1200 * S }))).toContain('active-after-stop')

        const e = new DriftDetector()
        e.observe(ev({ event: 'SubagentStop', agentId: 'a8', toolName: '', at: 1000 * S }), live)
        e.observe(ev({ event: 'SessionStart', toolName: '', source: 'startup', at: 1100 * S }), live)
        e.observe(ev({ agentId: 'a8', at: 1200 * S }), live)
        expect(endTurn(e, 1300 * S).map(f => f.message).join()).toContain('never-spawned')
    })
})

describe('DriftDetector — new tools', () => {
    it('reports a built-in tool it has never seen, once', () => {
        const d = new DriftDetector()
        expect(text(d, ev({ toolName: 'SomeNewTool', at: 1 }))).toContain('SomeNewTool')
        expect(kinds(d, ev({ toolName: 'SomeNewTool', at: 2 }))).toEqual([])
    })

    it('stays silent for known tools and MCP tools', () => {
        const d = new DriftDetector()
        expect(kinds(d, ev({ toolName: 'Bash', at: 1 }))).toEqual([])
        expect(kinds(d, ev({ toolName: 'mcp__github__create_issue', at: 1 }))).toEqual([])
    })

    it('knows every tool seen in real logs when this was written', () => {
        for (const t of ['Bash', 'Read', 'WebFetch', 'Write', 'Edit', 'WebSearch', 'Agent', 'SubagentHandback',
            'SendMessage', 'Monitor', 'ToolSearch', 'TaskStop', 'SendUserFile', 'ScheduleWakeup',
            'AskUserQuestion', 'Skill', 'PushNotification', 'ReadNotifications', 'Workflow', 'Yield']) {
            expect(KNOWN_CLAUDE_TOOLS.has(t)).toBe(true)
        }
    })
})

describe('DriftDetector — SendMessage result format', () => {
    it('reports an unrecognised SendMessage result', () => {
        const d = new DriftDetector()
        expect(kinds(d, ev({ event: 'PostToolUse', toolName: 'SendMessage', smResult: 'unknown', at: 1 }))).toEqual(['sendmessage'])
    })

    it('stays silent for resumed, queued and error results', () => {
        const d = new DriftDetector()
        for (const r of ['resumed', 'queued', 'error']) {
            expect(kinds(d, ev({ event: 'PostToolUse', toolName: 'SendMessage', smResult: r, at: 1 }))).toEqual([])
        }
    })
})

/**
 * The wiring. A detector that is never called detects nothing, and the last two
 * fixes both shipped logic whose call site no test reached. These drive the real
 * HookWatcher with the real event sequence from the 2026-10 bug and assert that
 * a `[drift]` line is written — and that it is not written once the resume is
 * signalled properly.
 */
describe('HookWatcher writes [drift] lines', () => {
    afterEach(() => { vi.restoreAllMocks() })

    const tev = (e: Partial<TraceEvent>): TraceEvent => ({ tab_id: TAB, agent: 'claude', event: 'PostToolUse', ts: 0, ...e } as TraceEvent)
    const run = (resumedId: string) => {
        const spy = vi.spyOn(debugLog, 'log')
        const h = new ReplayHarness()
        const id = 'ad445c223fd587a4a'
        h.process(tev({ event: 'PostToolUse', tool_name: 'Agent', spawn_agent_id: id, ts: 1000 }))
        h.process(tev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: id, ts: 1005 }))
        h.process(tev({ event: 'SubagentStop', agent_id: id, ts: 1100 }))
        h.process(tev({ event: 'PostToolUse', tool_name: 'SendMessage', resumed_agent_id: resumedId, sm_result: resumedId ? 'resumed' : 'unknown', ts: 1600 } as Partial<TraceEvent>))
        h.process(tev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: id, ts: 1620 }))
        return spy.mock.calls.filter(c => c[1] === 'drift').map(c => String(c[2]))
    }

    it('flags a re-woken agent the counter missed', () => {
        const lines = run('')
        expect(lines.some(l => l.includes('resumed-uncounted'))).toBe(true)
        expect(lines.some(l => l.startsWith('sendmessage'))).toBe(true)
    })

    it('is silent when the resume is counted', () => {
        expect(run('ad445c223fd587a4a')).toEqual([])
    })
})

/**
 * What reaches the UI. Only findings that point at a CHANGE in Claude's output
 * are surfaced; the known long-standing miscounts stay log-only, otherwise the
 * notice would be lit every day and stop meaning anything.
 */
describe('DriftDetector — which findings are notable', () => {
    const notable = (d: DriftDetector, e: DriftEvent) => d.observe(e, live).map(f => f.notable)

    it('surfaces resumed-uncounted, the signature of a resume-format change', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'n1', toolName: '', at: 1000 * S }), live)
        d.observe(ev({ event: 'PostToolUse', toolName: 'SendMessage', at: 1600 * S, smResult: 'resumed' }), live)
        expect(notable(d, ev({ agentId: 'n1', at: 1620 * S }))).toEqual([true])
    })

    it('keeps the known, long-standing miscounts out of the UI', () => {
        const d = new DriftDetector()
        d.observe(ev({ agentId: 'n2', at: 1 * S }), live)
        expect(endTurn(d, 2 * S).map(f => f.notable)).toEqual([false])                  // never-spawned
        d.observe(ev({ event: 'SubagentStop', agentId: 'n3', toolName: '', at: 10 * S }), live)
        expect(notable(d, ev({ agentId: 'n3', at: 300 * S }))).toEqual([false])         // active-after-stop
    })

    it('surfaces new tools and unrecognised SendMessage results', () => {
        const d = new DriftDetector()
        expect(notable(d, ev({ toolName: 'BrandNewTool', at: 1 }))).toEqual([true])
        expect(notable(d, ev({ event: 'PostToolUse', toolName: 'SendMessage', smResult: 'unknown', at: 2 }))).toEqual([true])
    })
})

describe('HookWatcher drift notices for the sidebar', () => {
    const tev = (e: Partial<TraceEvent>): TraceEvent => ({ tab_id: TAB, agent: 'claude', event: 'PostToolUse', ts: 0, ...e } as TraceEvent)

    it('collects a notable finding and clears it on dismiss', () => {
        const h = new ReplayHarness()
        const id = 'ad445c223fd587a4a'
        h.process(tev({ event: 'PostToolUse', tool_name: 'Agent', spawn_agent_id: id, ts: 1000 }))
        h.process(tev({ event: 'SubagentStop', agent_id: id, ts: 1100 }))
        h.process(tev({ event: 'PostToolUse', tool_name: 'SendMessage', sm_result: 'unknown', ts: 1600 } as Partial<TraceEvent>))
        h.process(tev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: id, ts: 1620 }))
        const now = 1700_000
        const notes = h.watcher.getDriftNotices(now)
        expect(notes.map(n => n.kind).sort()).toEqual(['sendmessage', 'untracked'])
        h.watcher.dismissDriftNotices()
        expect(h.watcher.getDriftNotices(now)).toEqual([])
    })

    it('shows nothing when the SendMessage resumed a different agent', () => {
        const h = new ReplayHarness()
        const id = 'ab5f4898aaaaaaaaa'
        h.process(tev({ event: 'PostToolUse', tool_name: 'Agent', spawn_agent_id: id, ts: 1000 }))
        h.process(tev({ event: 'SubagentStop', agent_id: id, ts: 1100 }))
        h.process(tev({ event: 'PostToolUse', tool_name: 'SendMessage', sm_result: 'resumed', resumed_agent_id: 'a8bd5bcaaaaaaaaaa', ts: 1600 } as Partial<TraceEvent>))
        h.process(tev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: id, ts: 1620 }))
        expect(h.watcher.getDriftNotices()).toEqual([])
    })

    it('expires a notice a day after its event', () => {
        const h = new ReplayHarness()
        h.process(tev({ event: 'PostToolUse', tool_name: 'SendMessage', sm_result: 'unknown', ts: 1600 } as Partial<TraceEvent>))
        const notes = h.watcher.getDriftNotices(1600_000 + 60_000)
        expect(notes).toHaveLength(1)
        expect(h.watcher.getDriftNotices(1600_000 + 60_000)).toBe(notes)
        expect(h.watcher.getDriftNotices(1600_000 + 25 * 3600_000)).toEqual([])
    })

    it('shows nothing for a known miscount alone', () => {
        const h = new ReplayHarness()
        h.process(tev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: 'neverspawned00001', ts: 1000 }))
        expect(h.watcher.getDriftNotices()).toEqual([])
    })
})

describe('DriftDetector — foreground agents (never-spawned)', () => {
    it('does not report a foreground agent the main agent\'s PostToolUse(Agent) names as finished', () => {
        const d = new DriftDetector()
        d.observe(ev({ agentId: 'afg01', agentType: 'web-fetch', toolName: 'WebFetch', at: 1000 * S }), live)
        d.observe(ev({ event: 'PostToolUse', agentId: 'afg01', agentType: 'web-fetch', toolName: 'WebFetch', at: 1002 * S }), live)
        expect(kinds(d, ev({ event: 'PostToolUse', toolName: 'Agent', fgDoneAgentId: 'afg01', at: 1012 * S }))).toEqual([])
        // Its hand-back can land after that line; still not drift.
        expect(kinds(d, ev({ event: 'PostToolUse', agentId: 'afg01', toolName: 'SubagentHandback', at: 1013 * S }))).toEqual([])
        expect(endTurn(d, 1020 * S)).toEqual([])
    })

    it('does not report one whose spawn or resume turns up before the turn ends', () => {
        const d = new DriftDetector()
        d.observe(ev({ agentId: 'abg01', at: 1000 * S }), live)
        d.observe(ev({ agentId: 'abg02', at: 1000 * S }), live)
        d.observe(ev({ event: 'PostToolUse', toolName: 'Agent', spawnAgentId: 'abg01', at: 1001 * S }), live)
        d.observe(ev({ event: 'PostToolUse', toolName: 'SendMessage', smResult: 'resumed', resumedAgentId: 'abg02', at: 1001 * S }), live)
        expect(endTurn(d, 1010 * S)).toEqual([])
    })

    it('does not report one that turns out to be tracked', () => {
        const d = new DriftDetector()
        d.observe(ev({ agentId: 'atr01', at: 1000 * S }), live)
        d.observe(ev({ agentId: 'atr01', at: 1001 * S }), { tracked: true, workflowRunning: false })
        expect(endTurn(d, 1010 * S)).toEqual([])
    })

    it('still reports an unrelated untracked agent in the same turn', () => {
        const d = new DriftDetector()
        d.observe(ev({ agentId: 'afg01', at: 1000 * S }), live)
        d.observe(ev({ agentId: 'alost1', at: 1000 * S }), live)
        d.observe(ev({ event: 'PostToolUse', toolName: 'Agent', fgDoneAgentId: 'afg01', at: 1012 * S }), live)
        const msgs = endTurn(d, 1020 * S).map(f => f.message)
        expect(msgs).toHaveLength(1)
        expect(msgs[0]).toContain('alost1')
    })

    it('a subagent\'s own stop does not end the main agent\'s turn', () => {
        const d = new DriftDetector()
        d.observe(ev({ agentId: 'afg02', at: 1000 * S }), live)
        d.observe(ev({ event: 'Stop', agentId: 'other', toolName: '', at: 1001 * S }), live)
        expect(kinds(d, ev({ event: 'UserPromptSubmit', toolName: '', at: 1100 * S }))).toEqual([])
        expect(kinds(d, ev({ event: 'PostToolUse', toolName: 'Agent', fgDoneAgentId: 'afg02', at: 1101 * S }))).toEqual([])
        expect(endTurn(d, 1110 * S)).toEqual([])
    })
})

describe('DriftDetector — an agent woken by its own background work', () => {
    it('is not reported as active-after-stop while it owns a shell or monitor', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'aw1', toolName: '', at: 1000 * S }), live)
        expect(kinds(d, ev({ agentId: 'aw1', at: 1600 * S }), { tracked: false, workflowRunning: false, ownsBackgroundWork: true })).toEqual([])
    })

    it('still is when it owns nothing', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'aw2', toolName: '', at: 1000 * S }), live)
        expect(text(d, ev({ agentId: 'aw2', at: 1600 * S }), { tracked: false, workflowRunning: false, ownsBackgroundWork: false })).toContain('active-after-stop')
    })

    it('does not hide a resume that was not counted', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'aw3', toolName: '', at: 1000 * S }), live)
        d.observe(ev({ event: 'PostToolUse', toolName: 'SendMessage', smResult: 'resumed', resumedAgentId: 'aw3', at: 1500 * S }), live)
        expect(text(d, ev({ agentId: 'aw3', at: 1520 * S }), { tracked: false, workflowRunning: false, ownsBackgroundWork: true })).toContain('resumed-uncounted')
    })
})

describe('HookWatcher feeds ownership and foreground ids to the detector', () => {
    afterEach(() => { vi.restoreAllMocks() })
    const tev = (e: Partial<TraceEvent>): TraceEvent => ({ tab_id: TAB, agent: 'claude', event: 'PostToolUse', ts: 0, ...e } as TraceEvent)
    const driftLines = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.filter(c => c[1] === 'drift').map(c => String(c[2]))

    it('stays silent for a subagent woken by its own background shell', () => {
        const spy = vi.spyOn(debugLog, 'log')
        const h = new ReplayHarness()
        const id = 'a3f70e94e57c01fdc'
        h.process(tev({ tool_name: 'Agent', spawn_agent_id: id, ts: 1000 }))
        h.process(tev({ tool_name: 'Bash', agent_id: id, bg: 1, bg_task_id: 'btsd7sf04', ts: 1010 } as Partial<TraceEvent>))
        h.process(tev({ event: 'SubagentStop', agent_id: id, ts: 1020, tasks_reported: 1, live_task_ids: `${id},btsd7sf04` } as Partial<TraceEvent>))
        h.process(tev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: id, ts: 1700 }))
        expect(driftLines(spy)).toEqual([])
    })

    it('stays silent for a subagent woken by its own monitor', () => {
        const spy = vi.spyOn(debugLog, 'log')
        const h = new ReplayHarness()
        const id = 'a1111111111111111'
        h.process(tev({ tool_name: 'Agent', spawn_agent_id: id, ts: 1000 }))
        h.process(tev({ tool_name: 'Monitor', agent_id: id, monitor_task_id: 'bmon00001', monitor_timeout_ms: 3_600_000, ts: 1010 }))
        h.process(tev({ event: 'SubagentStop', agent_id: id, ts: 1020 }))
        h.process(tev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: id, ts: 1700 }))
        expect(driftLines(spy)).toEqual([])
    })

    it('still flags a subagent that wakes owning nothing', () => {
        const spy = vi.spyOn(debugLog, 'log')
        const h = new ReplayHarness()
        const id = 'a2222222222222222'
        h.process(tev({ tool_name: 'Agent', spawn_agent_id: id, ts: 1000 }))
        h.process(tev({ event: 'SubagentStop', agent_id: id, ts: 1020 }))
        h.process(tev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: id, ts: 1700 }))
        expect(driftLines(spy).some(l => l.includes('active-after-stop'))).toBe(true)
    })

    it('stays silent for a finished foreground web-fetch agent, real handler order', () => {
        const spy = vi.spyOn(debugLog, 'log')
        const h = new ReplayHarness()
        const id = 'a4f44db9aaaaaaaaa'
        h.process(tev({ event: 'PreToolUse', tool_name: 'Agent', ts: 1000 }))
        h.process(tev({ event: 'PreToolUse', tool_name: 'WebFetch', agent_id: id, agent_type: 'web-fetch', ts: 1001 }))
        h.process(tev({ event: 'PostToolUse', tool_name: 'WebFetch', agent_id: id, agent_type: 'web-fetch', ts: 1003 }))
        h.process(tev({ event: 'PreToolUse', tool_name: 'SubagentHandback', agent_id: id, agent_type: 'web-fetch', ts: 1012 }))
        h.process(tev({ event: 'PostToolUse', tool_name: 'Agent', fg_done_agent_id: id, ts: 1013 } as Partial<TraceEvent>))
        h.process(tev({ event: 'PostToolUse', tool_name: 'SubagentHandback', agent_id: id, agent_type: 'web-fetch', ts: 1013 }))
        h.process(tev({ event: 'Stop', ts: 1030 }))
        h.process(tev({ event: 'UserPromptSubmit', ts: 1100 }))
        expect(driftLines(spy)).toEqual([])
        // And #156's count is untouched: nothing was added for it.
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('still flags never-spawned when no line ever names the agent', () => {
        const spy = vi.spyOn(debugLog, 'log')
        const h = new ReplayHarness()
        h.process(tev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: 'alost000000000000', ts: 1000 }))
        h.process(tev({ event: 'Stop', ts: 1030 }))
        h.process(tev({ event: 'UserPromptSubmit', ts: 1100 }))
        expect(driftLines(spy).some(l => l.includes('never-spawned'))).toBe(true)
    })
})

describe('DriftDetector.forgetTab', () => {
    it('drops a tab\'s stops, held findings and foreground ids', () => {
        const d = new DriftDetector()
        d.observe(ev({ event: 'SubagentStop', agentId: 'af1', toolName: '', at: 1000 * S }), live)
        d.observe(ev({ agentId: 'apend1', at: 1001 * S }), live)
        d.observe(ev({ event: 'PostToolUse', toolName: 'Agent', fgDoneAgentId: 'afg9', at: 1002 * S }), live)
        d.forgetTab(TAB)
        // The held never-spawned finding is gone…
        expect(endTurn(d, 1010 * S)).toEqual([])
        // …the stop is forgotten, so this reads never-spawned (held), not active-after-stop…
        expect(kinds(d, ev({ agentId: 'af1', at: 1200 * S }))).toEqual([])
        // …and the foreground id no longer explains its agent away.
        d.observe(ev({ agentId: 'afg9', at: 1300 * S }), live)
        expect(endTurn(d, 1400 * S).map(f => f.message).join()).toContain('afg9')
    })

    it('is called when HookWatcher clears a tab', () => {
        const h = new ReplayHarness()
        const spy = vi.spyOn((h.watcher as any).drift, 'forgetTab')
        h.watcher.clearSideChannel(TAB)
        h.watcher.retainOnly(new Set(['some-other-tab']))
        expect(spy).toHaveBeenCalledWith(TAB)
        vi.restoreAllMocks()
    })
})
