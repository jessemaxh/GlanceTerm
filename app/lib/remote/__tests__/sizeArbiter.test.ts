import { describe, expect, it, vi } from 'vitest'

import { SizeArbiter, MIN_VIEWER_COLS, MIN_VIEWER_ROWS } from '../sizeArbiter'
import { routeResize, PtyObserver } from '../resizeRouting'

function make () {
    const applied: [string, number, number][] = []
    const a = new SizeArbiter((id, s) => applied.push([id, s.cols, s.rows]))
    return { a, applied }
}

describe('SizeArbiter', () => {
    it('effective size = min over the mini and every VISIBLE viewer', () => {
        const { a, applied } = make()
        a.track('p', 200, 50)
        expect(applied).toEqual([])
        a.setViewer('p', 'v1', 120, 60, true)
        expect(a.effective('p')).toEqual({ cols: 120, rows: 50 })
        a.setViewer('p', 'v2', 150, 40, true)
        expect(a.effective('p')).toEqual({ cols: 120, rows: 40 })
        expect(applied).toEqual([['p', 120, 50], ['p', 120, 40]])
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
})
