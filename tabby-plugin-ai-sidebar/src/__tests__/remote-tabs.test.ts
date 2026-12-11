import { describe, expect, it } from 'vitest'

import { applyGridCap, collectSeeds, ptyIdOf, toRemoteTabs, TabStateLike } from '../remote-access/remote-tabs'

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
    it('serializes every local tab with a frontend', () => {
        const a = { session: { getID: () => 'p1' }, frontend: { serializeForRemote: () => 'screen-1' } }
        const b = { session: { getID: () => 'p2' }, frontend: { serializeForRemote: () => { throw new Error('x') } } }
        const ssh = { frontend: { serializeForRemote: () => 'nope' } }
        expect(collectSeeds([a, b, ssh])).toEqual([{ ptyId: 'p1', data: 'screen-1' }])
    })
})
