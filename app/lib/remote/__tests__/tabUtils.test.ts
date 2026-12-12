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

describe('web client font size helpers', () => {
    const T = load()

    it('fitFontSize: scale up at most 1.25× the chosen size, down freely to 6 px', () => {
        expect(T.fitFontSize(14, 3)).toBe(17.5)        // capped (was up to 42 px before)
        expect(T.fitFontSize(14, 1.1)).toBe(15)       // within the cap
        expect(T.fitFontSize(14, 1)).toBe(14)
        expect(T.fitFontSize(14, 0.5)).toBe(7)        // scaling down unchanged
        expect(T.fitFontSize(14, 0.1)).toBe(6)        // floor
        expect(T.fitFontSize(20, 10)).toBe(25)
        expect(T.fitFontSize(14, NaN)).toBe(14)
    })

    it('clampFontSize: integers within 9–24, default 14', () => {
        expect(T.clampFontSize(13)).toBe(13)
        expect(T.clampFontSize(8)).toBe(9)
        expect(T.clampFontSize(30)).toBe(24)
        expect(T.clampFontSize(12.6)).toBe(13)
        expect(T.clampFontSize('16')).toBe(16)
        expect(T.clampFontSize('x')).toBe(14)
        expect(T.clampFontSize(undefined)).toBe(14)
    })

    it('per-device persistence in localStorage (clamped, tolerant of storage errors)', () => {
        const store = new Map<string, string>()
        const storage = { getItem: (k: string) => store.has(k) ? store.get(k) : null, setItem: (k: string, v: string) => { store.set(k, v) } }
        expect(T.loadFontSize(storage)).toBe(14)
        expect(T.saveFontSize(storage, 11)).toBe(11)
        expect(store.get(T.FONT_KEY)).toBe('11')
        expect(T.loadFontSize(storage)).toBe(11)
        expect(T.saveFontSize(storage, 99)).toBe(24)
        store.set(T.FONT_KEY, 'garbage')
        expect(T.loadFontSize(storage)).toBe(14)
        const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
        expect(T.loadFontSize(broken)).toBe(14)
        expect(T.saveFontSize(broken, 12)).toBe(12)
    })
})
