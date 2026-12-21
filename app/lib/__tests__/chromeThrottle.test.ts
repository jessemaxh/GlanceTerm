import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { ChromeThrottle } from '../chromeThrottle'

describe('ChromeThrottle', () => {
    let applied: string[] = []
    let t = new ChromeThrottle<string>(1000, v => applied.push(v))

    beforeEach(() => {
        vi.useFakeTimers()
        applied = []
        t = new ChromeThrottle<string>(1000, v => applied.push(v))
    })
    afterEach(() => vi.useRealTimers())

    it('applies the first change right away', () => {
        t.set('a')
        expect(applied).toEqual(['a'])
    })

    it('applies a 100 ms spinner at most once per interval, ending on the latest frame', () => {
        const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
        for (let i = 0; i < 50; i++) {
            t.set(`${frames[i % 10]} Working`)
            vi.advanceTimersByTime(100)
        }
        // 5 s of frames: the leading one plus one per elapsed second.
        expect(applied.length).toBeLessThanOrEqual(6)
        vi.advanceTimersByTime(1000)
        expect(applied[applied.length - 1]).toBe(`${frames[49 % 10]} Working`)
    })

    it('never re-applies the value already shown', () => {
        t.set('a')
        vi.advanceTimersByTime(5000)
        t.set('a')
        t.set('a')
        vi.advanceTimersByTime(5000)
        expect(applied).toEqual(['a'])
    })

    it('drops a change that is reverted within the interval', () => {
        t.set('a')
        t.set('b')
        t.set('a')
        vi.advanceTimersByTime(1000)
        expect(applied).toEqual(['a'])
    })

    it('applies a single late change after the interval without waiting again', () => {
        t.set('a')
        vi.advanceTimersByTime(3000)
        t.set('b')
        expect(applied).toEqual(['a', 'b'])
    })

    it('uses the given equality for structured values', () => {
        const seen: number[][] = []
        const s = new ChromeThrottle<number[]>(500, v => seen.push(v), (x, y) => x.join() === y.join())
        s.set([1, 2])
        vi.advanceTimersByTime(600)
        s.set([1, 2])
        expect(seen).toEqual([[1, 2]])
    })

    it('applies nothing after dispose', () => {
        t.set('a')
        t.set('b')
        t.dispose()
        vi.advanceTimersByTime(2000)
        t.set('c')
        expect(applied).toEqual(['a'])
    })

    it('keeps working when apply throws', () => {
        const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        let calls = 0
        const s = new ChromeThrottle<string>(100, () => { calls++; throw new Error('boom') })
        s.set('a')
        vi.advanceTimersByTime(200)
        s.set('b')
        expect(calls).toBe(2)
        err.mockRestore()
    })
})
