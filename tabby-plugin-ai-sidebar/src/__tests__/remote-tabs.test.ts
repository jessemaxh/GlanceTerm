import { describe, expect, it } from 'vitest'

import { ptyIdOf, toRemoteTabs, TabStateLike } from '../remote-access/remote-tabs'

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
