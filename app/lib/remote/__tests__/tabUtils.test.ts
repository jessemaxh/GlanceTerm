import * as fs from 'fs'
import * as path from 'path'
import { describe, expect, it } from 'vitest'

const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'tab-utils.js'), 'utf8')
function load (): any {
    const root: any = {}
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function('self', src)(root)
    return root.GlanceTermTabs
}

describe('web client tab helpers', () => {
    const T = load()

    it('closeNeedsConfirm: agents and busy tabs ask first; an idle shell does not', () => {
        expect(T.closeNeedsConfirm({ agent: 'claude', status: 'idle' })).toBe(true)
        expect(T.closeNeedsConfirm({ agent: null, status: 'working' })).toBe(true)
        expect(T.closeNeedsConfirm({ agent: null, status: 'needs_permission' })).toBe(true)
        expect(T.closeNeedsConfirm({ agent: null, status: 'no_ai', subagents: 2 })).toBe(true)
        expect(T.closeNeedsConfirm({ agent: null, status: 'no_ai' })).toBe(false)
        expect(T.closeNeedsConfirm(null)).toBe(false)
    })

    it('cwdChoices: home first, distinct sorted cwds, default = viewed tab cwd', () => {
        const tabs = [
            { ptyId: 'a', cwd: '/w/b' },
            { ptyId: 'b', cwd: '/w/a' },
            { ptyId: 'c', cwd: '/w/b' },
            { ptyId: null, cwd: null },
        ]
        expect(T.cwdChoices(tabs, 'b')).toEqual({ options: [null, '/w/a', '/w/b'], defaultValue: '/w/a' })
        expect(T.cwdChoices(tabs, 'zzz').defaultValue).toBeNull()
        expect(T.cwdChoices([], null)).toEqual({ options: [null], defaultValue: null })
    })

    it('nextAfterClose: next tab, previous at the end, null when none left', () => {
        const list = [{ ptyId: 'a' }, { ptyId: null }, { ptyId: 'b' }, { ptyId: 'c' }]
        expect(T.nextAfterClose(list, 'a')).toBe('b')
        expect(T.nextAfterClose(list, 'b')).toBe('c')
        expect(T.nextAfterClose(list, 'c')).toBe('b')
        expect(T.nextAfterClose([{ ptyId: 'a' }], 'a')).toBeNull()
    })
})
