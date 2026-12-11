import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SizeArbiter, MIN_VIEWER_COLS, MIN_VIEWER_ROWS } from '../sizeArbiter'
import { routeResize, safely, PtyObserver } from '../resizeRouting'

function make () {
    const applied: [string, number, number][] = []
    const a = new SizeArbiter((id, s) => applied.push([id, s.cols, s.rows]))
    return { a, applied }
}

describe('SizeArbiter', () => {
    it('effective size = min over every VISIBLE viewer (Mac idle: its size does not count)', () => {
        const { a, applied } = make()
        a.track('p', 200, 50)
        expect(applied).toEqual([])
        a.setViewer('p', 'v1', 120, 60, true)
        expect(a.effective('p')).toEqual({ cols: 120, rows: 60 })
        a.setViewer('p', 'v2', 150, 40, true)
        expect(a.effective('p')).toEqual({ cols: 120, rows: 40 })
        expect(applied).toEqual([['p', 120, 60], ['p', 120, 40]])
    })

    it('while the Mac is active its size joins the minimum', () => {
        const { a } = make()
        a.track('p', 200, 50)
        a.setViewer('p', 'v1', 120, 60, true)
        a.noteMiniInput('p')
        expect(a.effective('p')).toEqual({ cols: 120, rows: 50 })
    })

    it('hidden viewers drop out; no visible viewer → back to the mini size', () => {
        const { a, applied } = make()
        a.track('p', 200, 50)
        a.setViewer('p', 'v1', 100, 30, true)
        a.setViewer('p', 'v2', 80, 20, false)
        expect(a.effective('p')).toEqual({ cols: 100, rows: 30 })
        a.setViewerVisible('v1', false)
        expect(a.effective('p')).toEqual({ cols: 200, rows: 50 })
        a.setViewerVisible('v2', true)
        expect(a.effective('p')).toEqual({ cols: 80, rows: 20 })
        a.removeViewer('v2')
        expect(a.effective('p')).toEqual({ cols: 200, rows: 50 })
        expect(applied[applied.length - 1]).toEqual(['p', 200, 50])
    })

    it('mini shrinking below viewers wins; applies only on change', () => {
        const { a, applied } = make()
        a.track('p', 200, 50)
        a.setViewer('p', 'v', 100, 30, true)
        a.noteMiniInput('p')
        a.setMini('p', 90, 40)
        expect(a.effective('p')).toEqual({ cols: 90, rows: 30 })
        const n = applied.length
        a.setMini('p', 90, 40)
        a.setViewer('p', 'v', 100, 30, true)
        expect(applied.length).toBe(n)
    })

    it('setMini on an untracked PTY applies the size', () => {
        const { a, applied } = make()
        a.setMini('q', 100, 30)
        expect(applied).toEqual([['q', 100, 30]])
    })

    it('clamps tiny / garbage viewer sizes', () => {
        const { a } = make()
        a.track('p', 200, 50)
        a.setViewer('p', 'v', 3, 1, true)
        expect(a.effective('p')).toEqual({ cols: MIN_VIEWER_COLS, rows: MIN_VIEWER_ROWS })
        a.setViewer('p', 'v', NaN as any, -5, true)
        expect(a.effective('p')).toEqual({ cols: MIN_VIEWER_COLS, rows: MIN_VIEWER_ROWS })
    })

    it('viewers of an unknown PTY are ignored', () => {
        const { a, applied } = make()
        a.setViewer('nope', 'v', 10, 10, true)
        expect(a.effective('nope')).toBeNull()
        expect(applied).toEqual([])
    })

    it('releaseAll restores every shrunk PTY to the mini size', () => {
        const { a, applied } = make()
        a.track('p', 200, 50)
        a.track('q', 100, 30)
        a.setViewer('p', 'v', 80, 20, true)
        applied.length = 0
        a.releaseAll()
        expect(applied).toEqual([['p', 200, 50]])
        expect(a.has('p')).toBe(false)
    })
})

describe('routeResize', () => {
    function pty () {
        return { setMiniSize: vi.fn(), resize: vi.fn() }
    }

    it('feature OFF (no observer): resizes the PTY directly, as before', () => {
        const p = pty()
        routeResize(p, null, 'id', 120, 40)
        expect(p.resize).toHaveBeenCalledWith(120, 40)
        expect(p.setMiniSize).toHaveBeenCalledWith(120, 40)
    })

    it('feature ON: only reports the mini size; the observer decides', () => {
        const p = pty()
        const obs: PtyObserver = { onPtySpawn: vi.fn(), onPtyData: vi.fn(), onPtyExit: vi.fn(), reportMiniSize: vi.fn() }
        routeResize(p, obs, 'id', 120, 40)
        expect(p.resize).not.toHaveBeenCalled()
        expect(obs.reportMiniSize).toHaveBeenCalledWith('id', 120, 40)
        expect(p.setMiniSize).toHaveBeenCalledWith(120, 40)
    })

    it('L1: a throwing observer never stops the PTY from being resized', () => {
        const p = pty()
        const obs: PtyObserver = { onPtySpawn: vi.fn(), onPtyData: vi.fn(), onPtyExit: vi.fn(), reportMiniSize: () => { throw new Error('EBADF') } }
        expect(() => routeResize(p, obs, 'id', 90, 30)).not.toThrow()
        expect(p.resize).toHaveBeenCalledWith(90, 30)
    })

    it('L1: safely() swallows throws', () => {
        expect(safely(() => { throw new Error('x') })).toBe(false)
        expect(safely(() => undefined)).toBe(true)
    })
})

describe('SizeArbiter apply carries the mini size (M3)', () => {
    it('passes the mini size so the host can tell "capped" from "back to normal"', () => {
        const calls: unknown[] = []
        const a = new SizeArbiter((id, size, mini) => calls.push([id, size, mini]))
        a.track('p', 200, 50)
        a.setViewer('p', 'v', 100, 30, true)
        a.removeViewer('v')
        expect(calls).toEqual([
            ['p', { cols: 100, rows: 30 }, { cols: 200, rows: 50 }],
            ['p', { cols: 200, rows: 50 }, { cols: 200, rows: 50 }],
        ])
    })
})

describe('decision 4 revision: the Mac votes only while active', () => {
    function arb () {
        let t = 1_000_000
        const applied: [string, number, number][] = []
        const caps: [string, unknown][] = []
        const a = new SizeArbiter((id, s) => applied.push([id, s.cols, s.rows]), {
            now: () => t,
            onCap: (id, cap) => caps.push([id, cap]),
        })
        return { a, applied, caps, advance: (ms: number) => { t += ms; vi.advanceTimersByTime(ms) } }
    }

    beforeEach(() => {
        vi.useFakeTimers()
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it('Mac inactive → PTY = browser size, even when larger than the Mac (the real-app 800×600 case)', () => {
        const { a, caps } = arb()
        a.track('p', 40, 33)
        a.setViewer('p', 'browser', 300, 55, true)
        expect(a.effective('p')).toEqual({ cols: 300, rows: 55 })
        // The Mac must draw the larger grid (scaled down): cap reported.
        expect(caps).toEqual([['p', { cols: 300, rows: 55 }]])
    })

    it('Mac input → min(Mac, browser) at once; 5 min later back to the browser size', () => {
        const { a, applied, advance } = arb()
        a.track('p', 40, 33)
        a.setViewer('p', 'browser', 300, 55, true)
        a.noteMiniInput('p')
        expect(applied[applied.length - 1]).toEqual(['p', 40, 33])
        advance(4 * 60_000)
        a.noteMiniInput('p') // typing again restarts the 5 minutes
        advance(4 * 60_000)
        expect(a.miniActive('p')).toBe(true)
        expect(applied[applied.length - 1]).toEqual(['p', 40, 33])
        advance(60_000 + 20)
        expect(a.miniActive('p')).toBe(false)
        expect(applied[applied.length - 1]).toEqual(['p', 300, 55])
    })

    it('no visible browser → exactly the Mac size, active or not; cap cleared', () => {
        const { a, caps } = arb()
        a.track('p', 40, 33)
        a.setViewer('p', 'browser', 300, 55, true)
        a.setViewerVisible('browser', false)
        expect(a.effective('p')).toEqual({ cols: 40, rows: 33 })
        expect(caps[caps.length - 1]).toEqual(['p', null])
    })

    it('a Mac window resize alone re-sends the cap so its grid keeps matching the PTY', () => {
        const { a, caps, applied } = arb()
        a.track('p', 100, 30)
        a.setViewer('p', 'browser', 100, 30, true)
        expect(caps).toEqual([])
        const n = applied.length
        a.setMini('p', 80, 24)
        expect(applied.length).toBe(n) // PTY unchanged (Mac idle)
        expect(caps).toEqual([['p', { cols: 100, rows: 30 }]])
    })
})
