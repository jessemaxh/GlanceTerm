import { describe, expect, it } from 'vitest'

import { descendsFrom, isDetachedOwnSession, isNestedClaudeEvent, parseClaudePid } from '../hook-watcher.service'
import { TabStatus } from '../tab-monitor'
import { ReplayHarness, TraceEvent } from './replay/harness'

/**
 * A claude launched BY a tab's own agent (a subagent running `claude -p` from
 * its Bash tool) inherits the tab's GLANCETERM_TAB_ID, so its hook events land
 * in that tab's log. Before this fix they rewrote the tab: on a real tab, five
 * times in two days, the nested `SessionStart(startup)` wiped a still-working
 * subagent from the count, the nested `SessionEnd` turned the row into "shell"
 * while the tab's claude was alive, and the nested session id / transcript /
 * model replaced the tab's own.
 *
 * The replay below is that incident, from the real log: owner session 4b5b2598
 * (claude pid 12443) with a background aiartgen-flutter agent working, and a
 * reviewer `claude -p` (session 8ea43521) started by that agent.
 */

const TAB = 'a6429df5-8cb3-4323-81f6-40b433fd1e79'
const OWNER = 12443
const NESTED = 51234
const MAIN_SESSION = '4b5b2598-fcd0-4dfa-98a0-07b51f855689'
const NESTED_SESSION = '8ea43521-22c6-4c21-9f8f-9d44bb980c53'
const MAIN_TX = `/Users/u/.claude/projects/-Users-u-work-aiartgen/${MAIN_SESSION}.jsonl`
const NESTED_TX = `/Users/u/.claude/projects/-Users-u-work-aiartgen-AIArtFlutter/${NESTED_SESSION}.jsonl`
const FLUTTER = 'a5e1045c27de4bded'

const ev = (e: Partial<TraceEvent> & { claude_pid?: string }): TraceEvent => ({
    tab_id: TAB, agent: 'claude', event: 'PostToolUse', ts: 0, ...e,
} as TraceEvent)
const main = (e: Partial<TraceEvent>) => ev({ session_id: MAIN_SESSION, transcript_path: MAIN_TX, claude_pid: String(OWNER), ...e } as Partial<TraceEvent>)
const nested = (e: Partial<TraceEvent>) => ev({ session_id: NESTED_SESSION, transcript_path: NESTED_TX, claude_pid: String(NESTED), cwd: '/Users/u/work/aiartgen/AIArtFlutter', ...e } as Partial<TraceEvent>)

/** Owner session running, a background subagent spawned and working, main
 *  agent idle waiting for it — the state just before the nested claude starts. */
function ownerWithBackgroundAgent (opts: { ownerAlive?: boolean, setOwner?: boolean } = {}) {
    const h = new ReplayHarness()
    h.watcher.isPidAlive = () => opts.ownerAlive ?? true
    if (opts.setOwner ?? true) {
        h.watcher.setTabOwnerPid(TAB, OWNER)
    }
    h.process(main({ event: 'SessionStart', source: 'resume', ts: 1000 } as Partial<TraceEvent>))
    h.process(main({ event: 'UserPromptSubmit', ts: 1010 }))
    h.process(main({ event: 'PostToolUse', tool_name: 'Agent', spawn_agent_id: FLUTTER, ts: 1020 }))
    h.process(main({ event: 'Stop', ts: 1030 }))
    h.process(ev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: FLUTTER, claude_pid: String(OWNER), ts: 1040 } as Partial<TraceEvent>))
    return h
}

describe('events from a nested claude', () => {
    it('reproduces the incident without the fix: count wiped, row reads "shell"', () => {
        // Same sequence with no owner known — today's behaviour.
        const h = ownerWithBackgroundAgent({ setOwner: false })
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(nested({ event: 'SessionStart', source: 'startup', ts: 1100 } as Partial<TraceEvent>))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        h.process(nested({ event: 'SessionEnd', ts: 1500 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.NoAi)
    })

    it('keeps the background agent counted through a nested SessionStart', () => {
        const h = ownerWithBackgroundAgent()
        h.process(nested({ event: 'SessionStart', source: 'startup', ts: 1100 } as Partial<TraceEvent>))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('does not turn the row into "shell" on a nested SessionEnd', () => {
        const h = ownerWithBackgroundAgent()
        const before = h.getStatus(TAB)?.status
        h.process(nested({ event: 'SessionStart', source: 'startup', ts: 1100 } as Partial<TraceEvent>))
        h.process(nested({ event: 'UserPromptSubmit', ts: 1101 }))
        h.process(nested({ event: 'PreToolUse', tool_name: 'Bash', ts: 1102 }))
        h.process(nested({ event: 'SessionEnd', ts: 1500 }))
        expect(h.getStatus(TAB)?.status).not.toBe(TabStatus.NoAi)
        expect(h.getStatus(TAB)?.status).toBe(before)
    })

    it("keeps the tab's own session id, transcript and model", () => {
        // The session id feeds auto-resume and the transcript feeds the token
        // chip: both pointed at the finished reviewer before this fix.
        const h = ownerWithBackgroundAgent()
        h.process(main({ event: 'SessionStart', source: 'compact', model: 'claude-opus-5-5', ts: 1050 } as Partial<TraceEvent>))
        h.process(nested({ event: 'SessionStart', source: 'startup', model: 'claude-sonnet-5', ts: 1100 } as Partial<TraceEvent>))
        h.process(nested({ event: 'PostToolUse', tool_name: 'Bash', ts: 1200 }))
        const s = h.getStatus(TAB)
        expect(s?.sessionId).toBe(MAIN_SESSION)
        expect(s?.transcriptPath).toBe(MAIN_TX)
        expect(s?.model).toBe('claude-opus-5-5')
    })

    it("still follows the tab's own claude afterwards", () => {
        const h = ownerWithBackgroundAgent()
        h.process(nested({ event: 'SessionEnd', ts: 1500 }))
        h.process(main({ event: 'UserPromptSubmit', ts: 1600 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        h.process(ev({ event: 'SubagentStop', agent_id: FLUTTER, claude_pid: String(OWNER), ts: 1700 } as Partial<TraceEvent>))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })
})

describe('falls back to the old behaviour when unsure', () => {
    it('without a claude_pid (older Claude)', () => {
        const h = ownerWithBackgroundAgent()
        h.process(ev({ event: 'SessionStart', source: 'startup', session_id: NESTED_SESSION, ts: 1100 } as Partial<TraceEvent>))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('when the owner has exited — a new claude started in the tab', () => {
        // TabMonitor has not polled yet, so the owner is still the old pid,
        // but that process is gone: the new claude's events must apply.
        const h = ownerWithBackgroundAgent({ ownerAlive: false })
        h.process(nested({ event: 'SessionStart', source: 'startup', ts: 1100 } as Partial<TraceEvent>))
        expect(h.getStatus(TAB)?.sessionId).toBe(NESTED_SESSION)
    })

    it('for agents other than claude', () => {
        const h = new ReplayHarness()
        h.watcher.isPidAlive = () => true
        h.watcher.setTabOwnerPid(TAB, OWNER)
        h.process(ev({ agent: 'codex', event: 'SessionStart', session_id: 'c1', claude_pid: String(NESTED), ts: 1000 } as Partial<TraceEvent>))
        expect(h.getStatus(TAB)?.sessionId).toBe('c1')
    })
})

/**
 * Claude Code background sessions (2026-11-30, real tab): opening the agents
 * view handed the tab's running session 0af32be7 to a daemon-hosted
 * `claude bg-spare` (pid 10063, parent `claude bg-pty-host` 10058, whose parent
 * became launchd). The tab's claude 43456 stayed alive as a viewer, so every
 * hook from 10063 was dropped as "nested" and the row froze for hours. The same
 * daemon also started a spare for an unrelated session (161aed8a, pid 10483)
 * carrying the same tab id.
 */
describe('a background session running the tab\'s own conversation', () => {
    const BG_OWNER = 43456
    const SPARE = 10063
    const HOST = 10058
    const OTHER_SPARE = 10483
    const SESSION = '0af32be7-0ba8-46b0-8e5b-7e5a3e9c6ef6'
    const OTHER_SESSION = '161aed8a-0000-4000-8000-000000000000'
    const SHELL = 43100
    const GLANCETERM = 43078
    const tree = new Map<number, number>([
        [BG_OWNER, SHELL], [SHELL, GLANCETERM], [GLANCETERM, 1],
        [SPARE, HOST], [HOST, 1], [OTHER_SPARE, 10086], [10086, 1],
    ])
    const own = (e: Partial<TraceEvent>) => ev({ session_id: SESSION, claude_pid: String(BG_OWNER), ...e } as Partial<TraceEvent>)
    const spare = (e: Partial<TraceEvent>) => ev({ session_id: SESSION, claude_pid: String(SPARE), ...e } as Partial<TraceEvent>)

    function tabBeforeHandoff (parents: Map<number, number> = tree) {
        const h = new ReplayHarness()
        h.watcher.isPidAlive = () => true
        h.watcher.setTabOwnerPid(TAB, BG_OWNER)
        h.watcher.setProcessParents(parents)
        h.process(own({ event: 'UserPromptSubmit', ts: 1000 }))
        h.process(own({ event: 'Stop', ts: 1010 }))
        return h
    }

    it('follows the session after the handoff (froze before the fix)', () => {
        const h = tabBeforeHandoff()
        h.process(spare({ event: 'UserPromptSubmit', ts: 2000 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        h.process(spare({ event: 'Stop', ts: 2010 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('keeps following it after /clear changes the session id', () => {
        const h = tabBeforeHandoff()
        h.process(spare({ event: 'UserPromptSubmit', ts: 2000 }))
        h.process(spare({ event: 'SessionStart', source: 'clear', session_id: 'new-after-clear', ts: 2100 } as Partial<TraceEvent>))
        h.process(spare({ event: 'UserPromptSubmit', session_id: 'new-after-clear', ts: 2110 } as Partial<TraceEvent>))
        expect(h.getStatus(TAB)?.sessionId).toBe('new-after-clear')
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
    })

    it('ignores a spare running a different session under the same tab id', () => {
        const h = tabBeforeHandoff()
        h.process(ev({ event: 'SessionStart', source: 'startup', session_id: OTHER_SESSION, claude_pid: String(OTHER_SPARE), ts: 2000 } as Partial<TraceEvent>))
        h.process(ev({ event: 'UserPromptSubmit', session_id: OTHER_SESSION, claude_pid: String(OTHER_SPARE), ts: 2010 } as Partial<TraceEvent>))
        expect(h.getStatus(TAB)?.sessionId).toBe(SESSION)
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('still ignores a nested claude resuming the same session under the owner', () => {
        const nestedTree = new Map(tree).set(NESTED, 777).set(777, BG_OWNER)
        const h = tabBeforeHandoff(nestedTree)
        h.process(ev({ event: 'SessionEnd', session_id: SESSION, claude_pid: String(NESTED), ts: 2000 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('still ignores it while the process tree cannot place the pid', () => {
        const h = tabBeforeHandoff(new Map())
        h.process(spare({ event: 'UserPromptSubmit', ts: 2000 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('stops following the background pid once a new claude owns the tab', () => {
        const h = tabBeforeHandoff()
        h.process(spare({ event: 'UserPromptSubmit', ts: 2000 }))
        h.watcher.setTabOwnerPid(TAB, 55555)
        h.watcher.setProcessParents(new Map(tree).set(55555, SHELL))
        h.process(spare({ event: 'SessionStart', source: 'clear', session_id: 'x', ts: 2100 } as Partial<TraceEvent>))
        expect(h.getStatus(TAB)?.sessionId).toBe(SESSION)
    })
})

describe('descendsFrom / isDetachedOwnSession', () => {
    const t = new Map<number, number>([[5, 4], [4, 3], [3, 1], [9, 1]])
    const parentOf = (pid: number) => t.get(pid)
    it('walks the tree, null when it cannot tell', () => {
        expect(descendsFrom(5, 3, parentOf)).toBe(true)
        expect(descendsFrom(9, 3, parentOf)).toBe(false)
        expect(descendsFrom(42, 3, parentOf)).toBeNull()
        expect(descendsFrom(5, 3, () => undefined)).toBeNull()
    })
    it('needs the same session AND a pid outside the owner', () => {
        expect(isDetachedOwnSession(9, 3, 's', 's', parentOf)).toBe(true)
        expect(isDetachedOwnSession(9, 3, 's', 'other', parentOf)).toBe(false)
        expect(isDetachedOwnSession(9, 3, undefined, undefined, parentOf)).toBe(false)
        expect(isDetachedOwnSession(5, 3, 's', 's', parentOf)).toBe(false)
        expect(isDetachedOwnSession(42, 3, 's', 's', parentOf)).toBe(false)
    })
})

describe('isNestedClaudeEvent', () => {
    const alive = () => true
    const dead = () => false
    it('is nested only when a different pid fires while the owner lives', () => {
        expect(isNestedClaudeEvent(NESTED, OWNER, alive)).toBe(true)
        expect(isNestedClaudeEvent(OWNER, OWNER, alive)).toBe(false)
        expect(isNestedClaudeEvent(NESTED, OWNER, dead)).toBe(false)
        expect(isNestedClaudeEvent(null, OWNER, alive)).toBe(false)
        expect(isNestedClaudeEvent(NESTED, undefined, alive)).toBe(false)
    })
})

describe('parseClaudePid', () => {
    it('accepts positive integers only', () => {
        expect(parseClaudePid('12443')).toBe(12443)
        expect(parseClaudePid('')).toBeNull()
        expect(parseClaudePid('0')).toBeNull()
        expect(parseClaudePid('12a')).toBeNull()
        expect(parseClaudePid(undefined)).toBeNull()
        expect(parseClaudePid(12443)).toBeNull()
    })
})
