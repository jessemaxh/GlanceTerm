import { describe, expect, it } from 'vitest'
import { stripTitleSpinner, touchBarLabel, WindowProgress } from '../windowChrome'

describe('touchBarLabel', () => {
    it('drops a leading Braille spinner so frames do not change the label', () => {
        const frames = ['⠋', '⠙', '⠹', '⠸'].map(f => touchBarLabel(`${f} Working`))
        expect(new Set(frames).size).toBe(1)
        expect(frames[0]).toBe('Working')
    })

    it('drops leading dingbat stars', () => {
        expect(touchBarLabel('✳ Fix the bug')).toBe('Fix the bug')
        expect(touchBarLabel('✶ Fix the bug')).toBe('Fix the bug')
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
