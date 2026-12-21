import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextWindowTitle, stripTitleSpinner, TouchBarSender, TouchBarSnapshot, touchBarLabel, touchBarTabIndex, WindowProgress, WindowProgressBar } from '../windowChrome'

describe('touchBarLabel', () => {
    it('drops a leading Braille spinner so frames do not change the label', () => {
        const frames = ['⠋', '⠙', '⠹', '⠸'].map(f => touchBarLabel(`${f} Working`))
        expect(new Set(frames).size).toBe(1)
        expect(frames[0]).toBe('Working')
    })

    it('drops the star frames of Claude Code\'s spinner', () => {
        for (const f of ['·', '✢', '✳', '✶', '✻', '✽']) {
            expect(touchBarLabel(`${f} Fix the bug`)).toBe('Fix the bug')
        }
    })

    it('keeps symbols that lead a title on purpose', () => {
        for (const t of ['✅ tests', '❌ failed', '✔ done', '✓ ok', '✗ no', '✨ new', '❯ zsh', '➜ repo', '❤ x', '▶ run']) {
            expect(stripTitleSpinner(t)).toBe(t)
        }
    })

    it('keeps spinner characters that are not leading', () => {
        expect(touchBarLabel('a ⠋ b')).toBe('a ⠋ b')
    })

    it('keeps a title that is only spinner characters', () => {
        expect(touchBarLabel('⠋')).toBe('⠋')
    })

    it('shortens long titles as before', () => {
        expect(touchBarLabel('abcdefghijklmnopqrstuvwxyz')).toBe('abcdefghijklmno...')
    })

    it('handles a missing title', () => {
        expect(touchBarLabel(undefined)).toBe('')
    })
})

describe('WindowProgress', () => {
    it('shows nothing without progress', () => {
        const p = new WindowProgress<string>()
        expect(p.value('a', ['a', 'b'])).toBe(-1)
    })

    it('prefers the active tab', () => {
        const p = new WindowProgress<string>()
        p.set('a', 20)
        p.set('b', 70)
        expect(p.value('b', ['a', 'b'])).toBeCloseTo(0.7)
        expect(p.value('a', ['a', 'b'])).toBeCloseTo(0.2)
    })

    it('falls back to the first tab with progress', () => {
        const p = new WindowProgress<string>()
        p.set('b', 50)
        expect(p.value('a', ['a', 'b'])).toBeCloseTo(0.5)
    })

    it('one tab clearing does not clear another tab', () => {
        const p = new WindowProgress<string>()
        p.set('a', 40)
        p.set('b', null)
        expect(p.value('b', ['a', 'b'])).toBeCloseTo(0.4)
        p.set('a', null)
        expect(p.value('b', ['a', 'b'])).toBe(-1)
    })

    it('forgets a closed tab', () => {
        const p = new WindowProgress<string>()
        p.set('a', 40)
        p.remove('a')
        expect(p.value(null, ['a'])).toBe(-1)
    })

    it('clamps to 0–1', () => {
        const p = new WindowProgress<string>()
        p.set('a', 140)
        expect(p.value('a', ['a'])).toBe(1)
    })
})

describe('stripTitleSpinner', () => {
    it('makes every frame of a Codex title the same', () => {
        const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
        const titles = frames.map(f => stripTitleSpinner(`${f} Working | fix-bug | glanceterm`))
        expect(new Set(titles)).toEqual(new Set(['Working | fix-bug | glanceterm']))
    })

    it('drops a recording dot together with the spinner', () => {
        expect(stripTitleSpinner('● ⠙ Working')).toBe('Working')
    })

    it('leaves ordinary titles alone', () => {
        expect(stripTitleSpinner('~/work/glanceterm')).toBe('~/work/glanceterm')
        expect(stripTitleSpinner('vim — README.md')).toBe('vim — README.md')
        expect(stripTitleSpinner('')).toBe('')
    })
})

describe('stripTitleSpinner in a split tab', () => {
    it('drops a spinner that leads any pane title', () => {
        expect(stripTitleSpinner('zsh | ⠙ Working | glanceterm')).toBe('zsh | Working | glanceterm')
        expect(touchBarLabel('zsh | ⠙ x')).toBe('zsh | x')
    })
})

describe('nextWindowTitle', () => {
    it('sends a changed title and drops a repeat', () => {
        expect(nextWindowTitle('vim', null)).toBe('vim')
        expect(nextWindowTitle('vim', 'vim')).toBeNull()
    })

    it('treats spinner frames as a repeat', () => {
        const first = nextWindowTitle('⠋ Working | fix | repo', null)
        expect(first).toBe('Working | fix | repo')
        expect(nextWindowTitle('⠙ Working | fix | repo', first)).toBeNull()
    })

    it('falls back to the app name', () => {
        expect(nextWindowTitle(undefined, null)).toBe('GlanceTerm')
        expect(nextWindowTitle('', 'GlanceTerm')).toBeNull()
    })
})

describe('touchBarTabIndex', () => {
    it('accepts only an index of a current tab', () => {
        expect(touchBarTabIndex(0, 2)).toBe(0)
        expect(touchBarTabIndex(1, 2)).toBe(1)
        expect(touchBarTabIndex(2, 2)).toBeNull()
        expect(touchBarTabIndex(-1, 2)).toBeNull()
        expect(touchBarTabIndex(0.5, 2)).toBeNull()
        expect(touchBarTabIndex('1', 2)).toBeNull()
        expect(touchBarTabIndex(0, 0)).toBeNull()
    })
})

describe('TouchBarSender', () => {
    let sent: { state: TouchBarSnapshot, urgent: boolean }[] = []
    let sender = new TouchBarSender(() => undefined)
    const snap = (labels: string[], selectedIndex = 0): TouchBarSnapshot =>
        ({ segments: labels.map(label => ({ label, hasActivity: false })), selectedIndex })

    beforeEach(() => {
        vi.useFakeTimers()
        sent = []
        sender = new TouchBarSender((state, urgent) => sent.push({ state, urgent }), 1000)
    })
    afterEach(() => vi.useRealTimers())

    it('drops identical states before rate limiting, so they never delay a real change', () => {
        sender.push(snap(['Working', 'zsh']))
        vi.advanceTimersByTime(1500)
        // Spinner frames that strip to the same label: nothing sent, no window opened.
        for (let i = 0; i < 10; i++) { sender.push(snap(['Working', 'zsh'])) }
        sender.push(snap(['Done', 'zsh']))
        expect(sent.map(s => s.state.segments[0].label)).toEqual(['Working', 'Done'])
    })

    it('rate-limits label-only changes, ending on the latest', () => {
        sender.push(snap(['a', 'zsh']))
        sender.push(snap(['b', 'zsh']))
        sender.push(snap(['c', 'zsh']))
        expect(sent).toHaveLength(1)
        vi.advanceTimersByTime(1000)
        expect(sent.map(s => s.state.segments[0].label)).toEqual(['a', 'c'])
        expect(sent[1].urgent).toBe(false)
    })

    it('sends a new tab or a selection change at once, marked urgent', () => {
        sender.push(snap(['a', 'zsh']))
        sender.push(snap(['b', 'zsh']))
        sender.push(snap(['b', 'zsh', 'new']))
        sender.push(snap(['b', 'zsh', 'new'], 2))
        expect(sent.map(s => [s.state.segments.length, s.state.selectedIndex, s.urgent])).toEqual([
            [2, 0, true], [3, 0, true], [3, 2, true],
        ])
        vi.advanceTimersByTime(5000)
        expect(sent).toHaveLength(3)
    })

    it('sends at once when the caller says the layout changed (tabs moved)', () => {
        sender.push(snap(['a', 'b']))
        sender.push(snap(['b', 'a']), true)
        expect(sent).toHaveLength(2)
        expect(sent[1].urgent).toBe(true)
    })
})

describe('WindowProgressBar', () => {
    it('follows the active tab when it changes and sends only changes', () => {
        const sentValues: number[] = []
        let activeTab = 'a'
        const bar = new WindowProgressBar<string>(() => ({ activeTab, tabs: ['a', 'b'] }), v => sentValues.push(v))
        bar.tabProgress('a', 20)
        bar.tabProgress('b', 80)
        bar.tabProgress('b', 80)
        activeTab = 'b'
        bar.refresh()
        bar.refresh()
        bar.tabClosed('b')
        expect(sentValues).toEqual([0.2, 0.8, 0.2])
    })
})
