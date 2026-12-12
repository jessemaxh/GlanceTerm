import { describe, expect, it } from 'vitest'
import { Subject } from 'rxjs'

import { applyGridCap, collectSeeds, findTabByPty, isUserInput, LocalInputWatcher, PerKeyThrottle, ptyIdOf, runningProcesses, toRemoteTabs, TabStateLike, waitForPty } from '../remote-access/remote-tabs'

function state (over: Partial<TabStateLike> = {}): TabStateLike {
    return {
        outerTab: {},
        innerTab: { session: { getID: () => 'pty-1' } },
        title: 't',
        aiTool: 'claude',
        model: 'opus',
        status: 'working',
        subagentCount: 2,
        tokensIn: 100,
        tokensOut: 5,
        cwd: '/repo',
        ...over,
    }
}

describe('toRemoteTabs', () => {
    it('maps sidebar state to remote rows with the pty id and order', () => {
        const a = state()
        const b = state({ innerTab: {}, aiTool: null, status: 'no_ai', title: 'ssh' })
        const rows = toRemoteTabs([a, b], () => false, a.outerTab)
        expect(rows).toEqual([
            { ptyId: 'pty-1', title: 't', agent: 'claude', model: 'opus', status: 'working', subagents: 2, tokensIn: 100, tokensOut: 5, cwd: '/repo', index: 0, active: true },
            { ptyId: null, title: 'ssh', agent: null, model: 'opus', status: 'no_ai', subagents: 2, tokensIn: 100, tokensOut: 5, cwd: '/repo', index: 1, active: false },
        ])
    })

    it('idle + unread is shown as done, like the sidebar', () => {
        const s = state({ status: 'idle' })
        expect(toRemoteTabs([s], () => true, null)[0].status).toBe('done')
        expect(toRemoteTabs([s], () => false, null)[0].status).toBe('idle')
        expect(toRemoteTabs([state({ status: 'needs_permission' })], () => true, null)[0].status).toBe('needs_permission')
    })
})

describe('ptyIdOf', () => {
    it('reads the session pty id defensively', () => {
        expect(ptyIdOf({ session: { getID: () => 'x' } })).toBe('x')
        expect(ptyIdOf({ session: { getID: () => null } })).toBeNull()
        expect(ptyIdOf({ session: {} })).toBeNull()
        expect(ptyIdOf({})).toBeNull()
        expect(ptyIdOf(null)).toBeNull()
        expect(ptyIdOf({ session: { getID: () => { throw new Error('x') } } })).toBeNull()
    })
})

describe('applyGridCap (M3)', () => {
    it('caps the frontend of the tab owning that PTY, and clears with null', () => {
        const calls: unknown[] = []
        const mine = { session: { getID: () => 'p1' }, frontend: { setGridCap: (c: unknown) => calls.push(c) } }
        const other = { session: { getID: () => 'p2' }, frontend: { setGridCap: () => calls.push('WRONG') } }
        const ssh = { frontend: { setGridCap: () => calls.push('WRONG') } }
        expect(applyGridCap([mine, other, ssh], 'p1', { cols: 80, rows: 24 })).toBe(1)
        expect(applyGridCap([mine, other, ssh], 'p1', null)).toBe(1)
        expect(calls).toEqual([{ cols: 80, rows: 24 }, null])
    })

    it('tolerates frontends without the method or that throw', () => {
        const noMethod = { session: { getID: () => 'p1' }, frontend: {} }
        const throws = { session: { getID: () => 'p1' }, frontend: { setGridCap: () => { throw new Error('detached') } } }
        expect(applyGridCap([noMethod, throws], 'p1', null)).toBe(0)
    })
})

describe('collectSeeds (M4/M5)', () => {
    it('serializes every local tab with a frontend', async () => {
        const a = { session: { getID: () => 'p1' }, frontend: { serializeForRemote: () => 'screen-1' } }
        const b = { session: { getID: () => 'p2' }, frontend: { serializeForRemote: () => { throw new Error('x') } } }
        const ssh = { frontend: { serializeForRemote: () => 'nope' } }
        const c = { session: { getID: () => 'p3' }, frontend: { serializeForRemote: () => Promise.resolve('screen-3') } }
        const d = { session: { getID: () => 'p4' }, frontend: { serializeForRemote: () => Promise.reject(new Error('gone')) } }
        expect(await collectSeeds([a, b, ssh, c, d])).toEqual([{ ptyId: 'p1', data: 'screen-1' }, { ptyId: 'p3', data: 'screen-3' }])
    })

    it('asks every frontend synchronously (one consistent cut across tabs)', () => {
        const asked: string[] = []
        const tab = (id: string) => ({ session: { getID: () => id }, frontend: { serializeForRemote: () => { asked.push(id); return new Promise<string>(() => undefined) } } })
        const all = collectSeeds([tab('p1'), tab('p2')], undefined, 10)
        expect(asked).toEqual(['p1', 'p2'])
        // Frontends that never answer are skipped after the timeout.
        return expect(all).resolves.toEqual([])
    })
})

describe('local input activity (decision 4 revision)', () => {
    it('isUserInput: keys, mouse and paste count; terminal replies do not', () => {
        for (const d of ['a', '\r', '\x1b[A', '\x1b[1;5D', '\x1b[15~', '\x03', '\x1b[<0;10;5M', '\x1b[M !!', Buffer.from('ls\r')]) {
            expect(isUserInput(d as any)).toBe(true)
        }
        expect(isUserInput(null)).toBe(true) // paste
        for (const d of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[12;40R', '\x1b[0n', '\x1b[?2004;2$y', '\x1b[I', '\x1b[O', '\x1b]11;rgb:0000/0000/0000\x07', '\x1bP1$r0m\x1b\\', '\x1b[8;24;80t', '']) {
            expect(isUserInput(d)).toBe(false)
        }
        expect(isUserInput(undefined)).toBe(false)
    })

    it('PerKeyThrottle: leading edge per key, then one per interval', () => {
        let t = 0
        const th = new PerKeyThrottle(1000, () => t)
        expect(th.pass('a')).toBe(true)
        expect(th.pass('b')).toBe(true)
        t = 999
        expect(th.pass('a')).toBe(false)
        t = 1000
        expect(th.pass('a')).toBe(true)
    })

    it('LocalInputWatcher reports user input per PTY; programmatic writes and replies never count', () => {
        const reports: string[] = []
        let t = 0
        const w = new LocalInputWatcher(id => reports.push(id), new PerKeyThrottle(1000, () => t))
        const sent: string[] = []
        const mk = (id: string) => {
            const localInput$ = new Subject<string | null>()
            return {
                session: { getID: () => id },
                localInput$,
                // What auto-resume / seeds use — must not count.
                sendInput: (d: string) => { sent.push(d) },
            }
        }
        const a = mk('pty-a')
        const b = mk('pty-b')
        w.update([a, b])
        a.sendInput('claude --resume x\r')
        b.sendInput('anything')
        expect(reports).toEqual([])
        a.localInput$.next('\x1b[12;40R') // CPR reply from the terminal
        expect(reports).toEqual([])
        a.localInput$.next('h')
        a.localInput$.next('i')            // throttled
        b.localInput$.next(null)           // paste
        expect(reports).toEqual(['pty-a', 'pty-b'])
        t = 1500
        a.localInput$.next('!')
        expect(reports).toEqual(['pty-a', 'pty-b', 'pty-a'])
        // Closed tabs are unsubscribed; dispose stops everything.
        w.update([b])
        t = 5000
        a.localInput$.next('x')
        expect(reports).toHaveLength(3)
        w.dispose()
        b.localInput$.next('y')
        expect(reports).toHaveLength(3)
        expect(sent).toHaveLength(2)
    })
})

describe('remote new / close tab helpers (renderer)', () => {
    it('findTabByPty finds only the tab owning that PTY', () => {
        const a = { session: { getID: () => 'p1' } }
        const ssh = { session: {} }
        expect(findTabByPty([ssh, a], 'p1')).toBe(a)
        expect(findTabByPty([ssh, a], 'p2')).toBeNull()
    })

    it('waitForPty resolves once the new session has a PTY, or null on timeout', async () => {
        let id: string | null = null
        const tab = { session: { getID: () => id } }
        setTimeout(() => { id = 'p-new' }, 30)
        expect(await waitForPty(tab, 1000, 10)).toBe('p-new')
        expect(await waitForPty({ session: {} }, 50, 10)).toBeNull()
    })

    it('runningProcesses lists foreground children, empty when none or unknown', async () => {
        expect(await runningProcesses({ session: { getChildProcesses: async () => [{ command: 'vim' }, { command: 'node' }] } })).toEqual(['vim', 'node'])
        expect(await runningProcesses({ session: { getChildProcesses: async () => [] } })).toEqual([])
        expect(await runningProcesses({ session: { getChildProcesses: async () => { throw new Error('x') } } })).toEqual([])
        expect(await runningProcesses({})).toEqual([])
    })
})
