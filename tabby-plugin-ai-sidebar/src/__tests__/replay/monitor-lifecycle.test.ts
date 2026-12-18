import { describe, it, expect } from 'vitest'

import { ReplayHarness, TraceEvent } from './harness'

/**
 * Mirror Claude's footer pair "N shell, M monitor" on our sidebar.
 *
 * The shell half is handled by TabMonitor's process-tree poll (with
 * hook-confirmed PreToolUse(Bash, run_in_background:true) anchors via
 * `pendingBgArrivals`). The monitor half lives entirely in
 * HookWatcher's `liveMonitorTaskIds` set — Monitor tasks are internal
 * Claude state with no process-tree footprint, so the hook IS the
 * signal.
 *
 * Lifecycle this suite pins:
 *
 *   PostToolUse(Monitor) w/ monitor_task_id  → add to live set
 *   PreToolUse(TaskStop) w/ stop_task_id     → remove from live set
 *   SessionStart / SessionEnd                → drop the whole set
 *
 * Plus the robustness shape borrowed from the SubagentStop reducer:
 *
 *   - TaskStop with a stop_task_id we never saw is dropped on the
 *     floor (TaskStop also targets bg shells; those id-domains overlap
 *     conceptually but never collide because shell ids live elsewhere).
 *   - Re-adding the same monitor_task_id is idempotent (a fixture replay
 *     that sees the same line twice shouldn't double-count).
 */
const TAB = '11111111-2222-3333-4444-555555555555'
const TAB2 = '66666666-7777-8888-9999-aaaaaaaaaaaa'

function monitorStarted (taskId: string, tabId = TAB, ts = 1_000, timeoutMs?: number): TraceEvent {
    return {
        tab_id: tabId, agent: 'claude', event: 'PostToolUse', tool_name: 'Monitor',
        ts, monitor_task_id: taskId,
        ...timeoutMs !== undefined ? { monitor_timeout_ms: timeoutMs } : {},
    }
}
function monitorStopped (taskId: string, tabId = TAB, ts = 2_000): TraceEvent {
    return {
        tab_id: tabId, agent: 'claude', event: 'PreToolUse', tool_name: 'TaskStop',
        ts, stop_task_id: taskId,
    }
}
function sessionStart (tabId = TAB, ts = 500): TraceEvent {
    return { tab_id: tabId, agent: 'claude', event: 'SessionStart', ts }
}
function sessionEnd (tabId = TAB, ts = 9_000): TraceEvent {
    return { tab_id: tabId, agent: 'claude', event: 'SessionEnd', ts }
}

describe('Monitor lifecycle', () => {
    it('adds a started monitor to the live set', () => {
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1'))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
    })

    it('tracks multiple concurrent monitors', () => {
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1'))
        h.process(monitorStarted('mon-2'))
        h.process(monitorStarted('mon-3'))
        expect(h.getMonitorInFlight(TAB)).toBe(3)
    })

    it('removes a specific monitor when its TaskStop fires', () => {
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1'))
        h.process(monitorStarted('mon-2'))
        h.process(monitorStopped('mon-1'))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
    })

    it('drains to zero when all TaskStops arrive', () => {
        const h = new ReplayHarness()
        h.process(monitorStarted('a'))
        h.process(monitorStarted('b'))
        h.process(monitorStopped('a'))
        h.process(monitorStopped('b'))
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it('silently drops TaskStop for an unknown id', () => {
        // The TaskStop tool stops backgrounded Bash shells too; their ids
        // live in a different domain. We must NOT decrement on a stop for
        // an id we never saw — otherwise the count drifts below zero (or,
        // with Set semantics, an unrelated stop deletes nothing but used
        // to log a "removed nonexistent" warning).
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1'))
        h.process(monitorStopped('this-is-a-bash-shell-id'))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
    })

    it('is idempotent for repeat PostToolUse(Monitor) with the same id', () => {
        // A cold-load that re-reads the same fixture line, or a 30s
        // rescan that re-processes an already-seen event, must not bump
        // the count. The append-only tailOffset normally prevents this
        // from reaching processEvent at all — pinning the set-add
        // semantics so a future code path that bypasses tailOffset
        // (e.g. an explicit "re-evaluate this event") stays safe.
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1'))
        h.process(monitorStarted('mon-1'))
        h.process(monitorStarted('mon-1'))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
    })

    it('resets the whole set on SessionStart', () => {
        // Crash recovery: Claude died mid-monitor, no TaskStop fired,
        // the next SessionStart for the same tab must wipe the lingering
        // ids so the next session's badge starts at 0.
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1'))
        h.process(monitorStarted('mon-2'))
        h.process(sessionStart(TAB, 5_000))
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it('resets the whole set on SessionEnd', () => {
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1'))
        h.process(sessionEnd())
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it('keeps per-tab tracking independent', () => {
        // Two tabs running Claude. A monitor stopping in tab A must not
        // touch tab B's count, even when they happen to share an id —
        // the lookup is keyed by tab_id BEFORE the set membership check.
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1', TAB))
        h.process(monitorStarted('mon-1', TAB2))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
        expect(h.getMonitorInFlight(TAB2)).toBe(1)

        h.process(monitorStopped('mon-1', TAB))
        expect(h.getMonitorInFlight(TAB)).toBe(0)
        expect(h.getMonitorInFlight(TAB2)).toBe(1)
    })

    it('ignores PostToolUse(Monitor) with no monitor_task_id', () => {
        // An older log line written before the handler-side extraction
        // shipped would have monitor_task_id absent / empty. We must
        // skip rather than add an empty-string entry — empty-string
        // would later "match" a real-id TaskStop's `if (set?.delete(id))`
        // check and decrement nothing, but it would also block the
        // matching real ADD via the idempotence guard.
        const h = new ReplayHarness()
        h.process({
            tab_id: TAB, agent: 'claude', event: 'PostToolUse', tool_name: 'Monitor',
            ts: 1000,
            // monitor_task_id omitted
        })
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it('does not bump on non-Monitor PostToolUse, even with a monitor_task_id', () => {
        // Defensive — the handler only sets monitor_task_id when it
        // saw PostToolUse(Monitor). But a malformed log line that
        // claimed PostToolUse(Bash) with the id field set must NOT
        // count: the `tool_name === 'Monitor'` gate in processEvent
        // is the safety boundary.
        const h = new ReplayHarness()
        h.process({
            tab_id: TAB, agent: 'claude', event: 'PostToolUse', tool_name: 'Bash',
            ts: 1000, monitor_task_id: 'mon-1',
        })
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it('reports zero for tabs we have never seen', () => {
        const h = new ReplayHarness()
        expect(h.getMonitorInFlight('unknown-tab')).toBe(0)
    })

    it('self-evicts a monitor past its timeout_ms deadline (no TaskStop hook)', () => {
        // The core bug: Claude fires NO hook when a monitor ends naturally
        // (condition met / timeout), so without a deadline the id sits in
        // the live set forever and the badge over-counts. ts is in seconds
        // → eventAt = 1000 * 1000 = 1_000_000 ms; timeout 120_000 ms +
        // 5_000 grace → deadline 1_125_000 ms.
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1', TAB, 1_000, 120_000))
        h.setNow(1_124_999)            // one ms before the deadline
        expect(h.getMonitorInFlight(TAB)).toBe(1)
        h.setNow(1_125_001)            // one ms after
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it('falls back to the default cap when timeout_ms is absent', () => {
        // Older Claude builds / pre-feature log lines have no timeout_ms.
        // deadline = eventAt(1_000_000) + DEFAULT(30min=1_800_000) + grace.
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1'))   // no timeout_ms
        h.setNow(1_500_000)                  // within the default window
        expect(h.getMonitorInFlight(TAB)).toBe(1)
        h.setNow(2_805_001)                  // past 1_000_000 + 1_800_000 + 5_000
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it('TaskStop removes a monitor before its deadline is reached', () => {
        // Explicit stop must win immediately — the TTL is only the backstop
        // for monitors that end WITHOUT a TaskStop.
        const h = new ReplayHarness()
        h.process(monitorStarted('mon-1', TAB, 1_000, 1_800_000))
        h.process(monitorStopped('mon-1', TAB, 1_001))
        h.setNow(1_400_000)   // well before the deadline
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it('converges to Claude\'s footer: 4 started, 3 expired early → badge shows 1', () => {
        // The exact reported drift: pipely showed 4 monitor ids accumulated
        // in the badge while Claude's footer read "1 monitor". Three short
        // monitors ended (timeout elapsed, no TaskStop); one long monitor
        // is still live. The badge must read 1, matching the footer.
        const h = new ReplayHarness()
        h.process(monitorStarted('bo4gjl160', TAB, 1_000, 120_000))   // deadline 1_125_000
        h.process(monitorStarted('bndmoo3gk', TAB, 1_100, 120_000))   // deadline 1_225_000
        h.process(monitorStarted('blnc3ieu0', TAB, 1_200, 120_000))   // deadline 1_325_000
        h.process(monitorStarted('b79mj47ec', TAB, 1_300, 1_800_000)) // deadline 3_105_000
        // Without the TTL this would read 4 forever. Advance past the three
        // short deadlines but before the long one.
        h.setNow(1_400_000)
        expect(h.getMonitorInFlight(TAB)).toBe(1)
    })

    it('handles the reported scenario: 1 shell + 1 monitor live concurrently', () => {
        // The exact case the user reported: Claude's footer shows
        // "1 shell, 1 monitor". The shell count is the TabMonitor
        // process-tree path; the monitor count is the one this suite
        // covers. End-to-end:
        //
        //   PreToolUse(Bash, bg=1)         → queues a pending bg arrival
        //                                     (TabMonitor consumes it on
        //                                     the next process-tree poll
        //                                     — verified elsewhere).
        //   PostToolUse(Monitor) w/ id     → live monitor set = {id}.
        //
        // We assert on the live-monitor count directly; the shell
        // count's process-tree path lives outside HookWatcher.
        const h = new ReplayHarness()
        h.process({
            tab_id: TAB, agent: 'claude', event: 'PreToolUse', tool_name: 'Bash',
            ts: 1000, bg: 1,
        })
        h.process(monitorStarted('bxk0l0j7y'))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
    })
})

/**
 * A monitor that ends on its own. Claude fires no hook for that; the two signs
 * are its task notice (main agent's monitors) and its id going missing from a
 * stop's list of running tasks (the only one for a subagent's monitor). The
 * badge used to keep a subagent's finished monitor 12–30 min, until timeout.
 */
describe('Monitor that completed on its own', () => {
    const SUB = 'a5555555555555555'
    const T = 1_790_000_000
    const ev = (e: Partial<TraceEvent>): TraceEvent => ({ tab_id: TAB, agent: 'claude', event: 'PostToolUse', ts: T, ...e } as TraceEvent)
    const started = (id: string, ts: number, owner = '') => ev({ tool_name: 'Monitor', monitor_task_id: id, monitor_timeout_ms: 3_600_000, agent_id: owner, ts })
    const stop = (ts: number, running: string[], agent = '') => ev({ event: agent ? 'SubagentStop' : 'Stop', agent_id: agent, ts, tasks_reported: 1, live_task_ids: running.join(',') })

    it('ends on its notice with any ending status, not on an event notice', () => {
        for (const status of ['completed', 'failed', 'killed']) {
            const h = new ReplayHarness()
            h.process(started('bmon00001', T))
            h.process(ev({ event: 'UserPromptSubmit', notice_task_id: 'bmon00001', notice_status: '', ts: T + 30 }))
            h.process(ev({ event: 'UserPromptSubmit', notice_task_id: 'bmon00001', notice_status: 'running', ts: T + 31 }))
            expect(h.getMonitorInFlight(TAB)).toBe(1)
            h.process(ev({ event: 'UserPromptSubmit', notice_task_id: 'bmon00001', notice_status: status, ts: T + 60 }))
            expect(h.getMonitorInFlight(TAB), status).toBe(0)
        }
    })

    it('is not ended by a notice for another task', () => {
        const h = new ReplayHarness()
        h.process(started('bmon00001', T))
        h.process(ev({ event: 'UserPromptSubmit', notice_task_id: 'bother001', notice_status: 'completed', ts: T + 60 }))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
    })

    it('ends, once lists are known to carry monitors, when its owner\'s stop no longer lists it', () => {
        const h = new ReplayHarness()
        h.process(ev({ tool_name: 'Agent', spawn_agent_id: SUB, ts: T }))
        h.process(started('bmon00001', T + 10, SUB))
        h.process(stop(T + 20, [SUB, 'bmon00001'], SUB))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
        // Its event woke the subagent, which ended the monitor's run and stopped.
        h.process(stop(T + 300, [SUB], SUB))
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it('ends on any later list that no longer has it, but not on one from the same few seconds', () => {
        const h = new ReplayHarness()
        h.process(ev({ tool_name: 'Agent', spawn_agent_id: SUB, ts: T }))
        h.process(started('bmon00001', T + 10, SUB))
        h.process(started('bmon00002', T + 10))
        h.process(stop(T + 12, [SUB, 'bmon00001'], SUB))
        // From the subagent, 2 s after the main agent's bmon00002 started: that
        // list may have been built before it existed.
        expect(h.getMonitorInFlight(TAB)).toBe(2)
        h.process(stop(T + 100, []))
        expect(h.getMonitorInFlight(TAB)).toBe(0)
    })

    it('is left to its timeout while no list has ever shown a monitor (unverified that Claude lists them)', () => {
        const h = new ReplayHarness()
        h.process(ev({ tool_name: 'Agent', spawn_agent_id: SUB, ts: T }))
        h.process(started('bmon00001', T + 10, SUB))
        h.process(stop(T + 300, [SUB], SUB))
        h.process(stop(T + 400, []))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
    })

    it('learns that lists carry monitors per tab, and forgets it with the session', () => {
        const h = new ReplayHarness()
        const TAB_B = '77777777-7777-4777-8777-777777777777'
        h.process(started('bmon00001', T))
        h.process(stop(T + 5, ['bmon00001']))
        // Another tab has not seen a monitor listed yet.
        h.process({ ...started('bmonB0001', T), tab_id: TAB_B })
        h.process({ ...stop(T + 300, []), tab_id: TAB_B })
        expect(h.getMonitorInFlight(TAB_B)).toBe(1)
        // A new session on the first tab starts from scratch too.
        h.process(ev({ event: 'SessionStart', source: 'startup', ts: T + 400 }))
        h.process(started('bmon00002', T + 410))
        h.process(stop(T + 500, []))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
    })

    it('is not ended by a stop that carried no readable list', () => {
        const h = new ReplayHarness()
        h.process(started('bmon00001', T))
        h.process(stop(T + 5, ['bmon00001']))
        h.process(ev({ event: 'Stop', ts: T + 300, tasks_reported: 0, live_task_ids: '' }))
        expect(h.getMonitorInFlight(TAB)).toBe(1)
    })
})
