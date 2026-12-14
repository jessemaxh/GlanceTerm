import { describe, expect, it } from 'vitest'

import { endsSession } from '../hook-watcher.service'
import { ReplayHarness, TraceEvent } from './replay/harness'

/**
 * Compaction fires a SessionStart (source "compact") in the middle of a
 * session. Its background agents and monitors keep running, so they must stay
 * counted. Real case, 2026-12-14: agent ab5f3e44 was resumed at 19:50:40,
 * compacted its OWN context at 19:52:08 and worked on past 20:12, while the
 * tab showed nothing running.
 */

const TAB = '3601204f-0000-4000-8000-000000000000'
const AGENT = 'ab5f3e4400000000a'
const OTHER = 'af32cb8900000000a'
const T0 = 1_790_000_000 // seconds

const ev = (e: Partial<TraceEvent> & { source?: string }): TraceEvent => ({ tab_id: TAB, agent: 'claude', event: 'PostToolUse', ts: T0, ...e } as TraceEvent)
const spawn = (id: string, ts: number) => ev({ tool_name: 'Agent', spawn_agent_id: id, ts })
const tool = (id: string, ts: number) => ev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: id, ts })
const stop = (id: string, ts: number) => ev({ event: 'SubagentStop', agent_id: id, ts })
const compact = (ts: number, agent_id = '') => ev({ event: 'SessionStart', source: 'compact', agent_id, ts })

describe('compaction keeps what is still running', () => {
    it('keeps a resumed agent when it compacts its own context, until it stops', () => {
        const h = new ReplayHarness()
        h.process(ev({ tool_name: 'SendMessage', resumed_agent_id: AGENT, ts: T0 }))
        h.process(compact(T0 + 88, AGENT))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(tool(AGENT, T0 + 96))
        h.process(stop(AGENT, T0 + 1300))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('keeps running agents when the main agent compacts', () => {
        const h = new ReplayHarness()
        h.process(spawn(AGENT, T0))
        h.process(spawn(OTHER, T0 + 1))
        h.process(tool(AGENT, T0 + 1000))
        h.process(tool(OTHER, T0 + 1100))
        h.process(compact(T0 + 1154))
        expect(h.getSubagentInFlight(TAB)).toBe(2)
        h.process(stop(AGENT, T0 + 1200))
        h.process(stop(OTHER, T0 + 1300))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('drops only the agent that went silent long before the main agent compacts', () => {
        const h = new ReplayHarness()
        h.process(spawn(AGENT, T0))
        h.process(spawn(OTHER, T0 + 1))
        h.process(tool(OTHER, T0 + 1900))
        h.process(compact(T0 + 1980))
        expect([...h.liveAgentIdsFor(TAB)]).toEqual([OTHER])
    })

    it.each([[880, 1], [920, 0]])('an agent silent for %is at compaction is counted as %i', (silent, count) => {
        const h = new ReplayHarness()
        h.process(spawn(AGENT, T0))
        h.process(compact(T0 + silent))
        expect(h.getSubagentInFlight(TAB)).toBe(count)
    })

    it('a resume counts as activity', () => {
        const h = new ReplayHarness()
        h.process(spawn(AGENT, T0))
        h.process(ev({ tool_name: 'SendMessage', resumed_agent_id: AGENT, ts: T0 + 1900 }))
        h.process(compact(T0 + 1980))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('keeps a running workflow and a shell that is about to appear', () => {
        const h = new ReplayHarness()
        h.process(ev({ tool_name: 'Workflow', ts: T0 }))
        h.setNow((T0 + 5) * 1000)
        h.process(ev({ event: 'PreToolUse', tool_name: 'Bash', bg: 1, ts: T0 + 4 }))
        h.process(compact(T0 + 5))
        expect(h.getWorkflowStartedAt(TAB)).toBe(T0 * 1000)
        expect((h.watcher as any).pendingBgArrivals.get(TAB)).toHaveLength(1)
    })

    it('counts a dropped agent again if it turns out to be alive', () => {
        const h = new ReplayHarness()
        h.process(spawn(AGENT, T0))
        h.process(compact(T0 + 1980))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        h.process(tool(AGENT, T0 + 2000))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(stop(AGENT, T0 + 2100))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('does not drop silent agents when a subagent compacts', () => {
        const h = new ReplayHarness()
        h.process(spawn(AGENT, T0))
        h.process(spawn(OTHER, T0 + 1))
        h.process(compact(T0 + 1980, OTHER))
        expect(h.getSubagentInFlight(TAB)).toBe(2)
    })

    it('keeps a self-woken agent counted', () => {
        const h = new ReplayHarness()
        h.process(spawn(AGENT, T0))
        h.process(stop(AGENT, T0 + 100))
        h.process(tool(AGENT, T0 + 300))
        h.process(compact(T0 + 310))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('keeps a monitor, which still expires on its own deadline', () => {
        const h = new ReplayHarness()
        h.process(ev({ tool_name: 'Monitor', monitor_task_id: 'm1', monitor_timeout_ms: 600_000, ts: T0 }))
        h.process(compact(T0 + 60))
        h.setNow((T0 + 61) * 1000)
        expect(h.getMonitorInFlight(TAB)).toBe(1)
        h.setNow((T0 + 700) * 1000)
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it.each(['startup', 'resume', 'clear'])('still clears everything on a SessionStart from %s', source => {
        const h = new ReplayHarness()
        h.process(spawn(AGENT, T0))
        h.process(ev({ tool_name: 'Monitor', monitor_task_id: 'm1', ts: T0 }))
        h.process(ev({ event: 'SessionStart', source, ts: T0 + 10 }))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })
})

describe('endsSession', () => {
    it.each([
        [{ event: 'SessionEnd' }, true],
        [{ event: 'SessionStart', source: 'startup' }, true],
        [{ event: 'SessionStart', source: 'compact' }, false],
        [{ event: 'SessionStart', source: 'compact', agent_id: AGENT }, false],
        [{ event: 'SessionStart', source: 'startup', agent_id: AGENT }, false],
        [{ event: 'Stop' }, false],
    ])('%j → %s', (e, expected) => {
        expect(endsSession(e)).toBe(expected)
    })
})
