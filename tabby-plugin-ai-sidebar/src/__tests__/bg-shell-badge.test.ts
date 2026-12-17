import { afterEach, describe, expect, it } from 'vitest'
import { ChildProcess, spawn } from 'child_process'

import { hookAnchoredShellCount, TabMonitor } from '../tab-monitor'

/**
 * The "N shell" badge on a tab whose hooks say which Bash calls run in the
 * background. Shells the agent asked for are counted from the process tree;
 * shells Claude moved to the background by itself are tracked by task id in
 * HookWatcher and added here — without counting one process twice.
 */

describe('hookAnchoredShellCount', () => {
    it('adds an auto-moved shell to the ones the process scan confirmed', () => {
        expect(hookAnchoredShellCount(1, 1, 1)).toBe(2)
        expect(hookAnchoredShellCount(0, 2, 1)).toBe(1)
        expect(hookAnchoredShellCount(2, 0, 0)).toBe(2)
    })

    it('never counts foreground children on their own', () => {
        expect(hookAnchoredShellCount(0, 3, 0)).toBe(0)
    })

    it('does not count an auto-moved shell whose process is already among the confirmed', () => {
        // A subagent's foreground child was matched to another call's bg hook,
        // then moved to the background: it is confirmed, and no unclaimed child
        // is left to be it.
        expect(hookAnchoredShellCount(1, 0, 1)).toBe(1)
    })

    it('drops an auto-moved shell once its process is gone, before its id is closed', () => {
        expect(hookAnchoredShellCount(0, 0, 2)).toBe(0)
        expect(hookAnchoredShellCount(0, 1, 2)).toBe(1)
    })
})

describe('TabMonitor.updateBackgroundJobCount, hook-authoritative tab', () => {
    const TAB = '55555555-5555-4555-8555-555555555555'
    let parent: ChildProcess | null = null

    afterEach(() => {
        if (parent?.pid) {
            try {
                process.kill(-parent.pid, 'SIGKILL')
            } catch { /* already gone */ }
        }
        parent = null
    })

    /** A stand-in for the agent: one process with `n` long-lived children. */
    async function agentWithChildren (n: number): Promise<number> {
        const script = `${Array.from({ length: n }, () => 'sleep 60 &').join(' ')} echo up; wait`
        parent = spawn('sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
        await new Promise<void>(resolve => parent!.stdout!.once('data', () => resolve()))
        return parent.pid!
    }

    function monitor (hooks: Record<string, unknown>) {
        const self = {
            bgChildrenFirstSeen: new WeakMap(),
            bgConfirmedPids: new WeakMap(),
            hooks,
            registry: { forTool: () => ({ signalsBgJobs: () => true, spawnsNativeHelper: () => false }) },
        }
        const inner = {}
        const count = (aiPid: number): Promise<number> =>
            (TabMonitor.prototype as any).updateBackgroundJobCount.call(self, inner, aiPid, TAB, 'claude')
        return { count }
    }

    it.skipIf(process.platform === 'win32')('counts confirmed shells plus auto-moved ones, capped by the children left unclaimed', async () => {
        const aiPid = await agentWithChildren(2)
        let pendingArrivals = 1 // one `bg: 1` hook waiting for its pid
        let autoMoved = 0
        const { count } = monitor({
            getStatus: () => ({}),
            claimBgArrivals: (_tab: string, max: number) => {
                const claimed = Math.min(pendingArrivals, max)
                pendingArrivals -= claimed
                return claimed
            },
            peekBgArrivals: () => [],
            getAutoBgShellInFlight: () => autoMoved,
        })

        // Two children: one claimed by the bg hook, one a foreground command.
        expect(await count(aiPid)).toBe(1)
        // Claude moves the foreground one to the background.
        autoMoved = 1
        expect(await count(aiPid)).toBe(2)
        // More ids than unclaimed children (an id not closed yet): no over-count.
        autoMoved = 3
        expect(await count(aiPid)).toBe(2)
    })

    it.skipIf(process.platform === 'win32')('shows nothing for an auto-moved id with no child process behind it', async () => {
        const aiPid = await agentWithChildren(0)
        const { count } = monitor({
            getStatus: () => ({}),
            claimBgArrivals: () => 0,
            peekBgArrivals: () => [],
            getAutoBgShellInFlight: () => 1,
        })
        expect(await count(aiPid)).toBe(0)
    })
})
