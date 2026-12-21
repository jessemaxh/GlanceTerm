import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron', () => ({ app: {}, ipcMain: { on: vi.fn() } }))

import { DockBadge, DOCK_BADGE_MAX_WAIT_MS, DOCK_BADGE_SETTLE_MS } from '../dockBadge'

class FakeWindow {
    private handlers: (() => void)[] = []
    constructor (public readonly id: number) { }
    once (_event: string, fn: () => void): this { this.handlers.push(fn); return this }
    destroy (): void { for (const fn of this.handlers) { fn() } }
}

describe('DockBadge', () => {
    let written: string[] = []
    let badge = new DockBadge(() => undefined)
    const settle = () => vi.advanceTimersByTime(DOCK_BADGE_SETTLE_MS)

    beforeEach(() => {
        vi.useFakeTimers()
        written = []
        badge = new DockBadge(text => written.push(text))
    })
    afterEach(() => vi.useRealTimers())

    it('shows the sum of all windows', () => {
        const a = new FakeWindow(1); const b = new FakeWindow(2)
        badge.report(a, 1)
        badge.report(b, 2)
        settle()
        expect(written).toEqual(['3'])
        badge.report(a, 0)
        settle()
        expect(written).toEqual(['3', '2'])
    })

    it('one window going to 0 does not clear another window\'s count', () => {
        const a = new FakeWindow(1); const b = new FakeWindow(2)
        badge.report(b, 1)
        badge.report(a, 0)
        settle()
        expect(written).toEqual(['1'])
    })

    it('a closed window stops counting', () => {
        const a = new FakeWindow(1); const b = new FakeWindow(2)
        badge.report(a, 1)
        badge.report(b, 1)
        settle()
        b.destroy()
        settle()
        expect(written).toEqual(['2', '1'])
        a.destroy()
        settle()
        expect(written).toEqual(['2', '1', ''])
    })

    it('does not blink when a count flaps within the settle time', () => {
        const a = new FakeWindow(1)
        badge.report(a, 1)
        settle()
        badge.report(a, 0)
        vi.advanceTimersByTime(300)
        badge.report(a, 1)
        settle()
        expect(written).toEqual(['1'])
    })

    it('ignores a bad count', () => {
        badge.report(new FakeWindow(1), 'x')
        badge.report(new FakeWindow(2), -3)
        settle()
        expect(written).toEqual([])
        expect(badge.total).toBe(0)
    })

    it('still writes a count that keeps changing, at most every max wait', () => {
        const b = new DockBadge(text => written.push(text), () => Date.now())
        const a = new FakeWindow(1)
        // A report every 500 ms never lets the 800 ms settle time pass.
        for (let i = 1; i <= 12; i++) {
            b.report(a, i)
            vi.advanceTimersByTime(500)
        }
        expect(written.length).toBeGreaterThanOrEqual(1)
        expect(written.length).toBeLessThanOrEqual(Math.ceil(6000 / DOCK_BADGE_MAX_WAIT_MS))
        settle()
        expect(written[written.length - 1]).toBe('12')
    })
})
