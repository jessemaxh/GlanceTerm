import { describe, expect, it } from 'vitest'

import { CodexProcessGen, codexSnapshotUsable } from '../tab-monitor'

/**
 * Which hook snapshot a codex tab may show (TabMonitor). The argv of a
 * resumed TUI names its session; a snapshot of ANOTHER session left in the
 * tab (an earlier codex there, or a session this tab's id was stamped on by
 * the shared server it once started) must not supply the row's model and
 * tokens — the argv session's rollout does until its own first hook arrives.
 */

const A = '01a29256-674e-7262-b5b6-eab0eac425c1'
const B = '01a2993b-fc4f-7ae1-b732-13a18baefa3d'
const T0 = 1_797_000_000_000

describe('codexSnapshotUsable — precedence of snapshot vs argv session', () => {
    it('a snapshot of the argv session is used (also one older than this process: same session)', () => {
        expect(codexSnapshotUsable({ sessionId: A, eventAt: T0 }, A, false, 0)).toBe(true)
        expect(codexSnapshotUsable({ sessionId: A, eventAt: T0 }, A, false, T0 + 5000)).toBe(true)
    })

    it('another session\'s snapshot in a server-attached tab is ignored → rollout fallback', () => {
        expect(codexSnapshotUsable({ sessionId: B, eventAt: T0 }, A, false, 0)).toBe(false)
        expect(codexSnapshotUsable({ sessionId: B, eventAt: T0 + 9000 }, A, false, T0)).toBe(false)
    })

    it('switches to hooks as soon as the argv session\'s first hook lands', () => {
        // Before: only a stale B snapshot → ignored.
        expect(codexSnapshotUsable({ sessionId: B, eventAt: T0 - 60_000 }, A, false, T0)).toBe(false)
        // The first hook of A replaces the tab's snapshot → used.
        expect(codexSnapshotUsable({ sessionId: A, eventAt: T0 + 30_000 }, A, false, T0)).toBe(true)
    })

    it('an in-process TUI that moved to a new session (/new, /resume) keeps its fresh snapshot', () => {
        expect(codexSnapshotUsable({ sessionId: B, eventAt: T0 + 9000 }, A, true, T0)).toBe(true)
        // …but not one written before this process appeared.
        expect(codexSnapshotUsable({ sessionId: B, eventAt: T0 - 9000 }, A, true, T0)).toBe(false)
    })

    it('no argv session (plain `codex`): an earlier process\'s snapshot is ignored, its own is used', () => {
        expect(codexSnapshotUsable({ sessionId: B, eventAt: T0 - 1000 }, null, false, T0)).toBe(false)
        expect(codexSnapshotUsable({ sessionId: B, eventAt: T0 }, null, false, T0)).toBe(true)
        expect(codexSnapshotUsable({ sessionId: B, eventAt: T0 - 1000 }, null, false, 0)).toBe(true)
    })

    it('a snapshot without a session id is not a mismatch', () => {
        expect(codexSnapshotUsable({ sessionId: null, eventAt: T0 }, A, false, 0)).toBe(true)
    })
})

describe('CodexProcessGen — since when the current codex has been in the tab', () => {
    it('the first codex seen after app start is trusted from 0', () => {
        const g = new CodexProcessGen()
        const tab = {}
        expect(g.observe(tab, null, T0)).toBe(0)
        expect(g.observe(tab, 100, T0 + 1000)).toBe(0)
        expect(g.observe(tab, 100, T0 + 2000)).toBe(0)
    })

    it('codex exits, a new one starts: counts from when the old one was seen gone', () => {
        const g = new CodexProcessGen()
        const tab = {}
        g.observe(tab, 100, T0)
        g.observe(tab, null, T0 + 2500)          // exited (seen gone)
        g.observe(tab, null, T0 + 5500)
        const since = g.observe(tab, 200, T0 + 8000)
        expect(since).toBe(T0 + 5000)              // last tick without codex, floored to the second
        // The old codex's snapshot is now stale for a plain `codex` …
        expect(codexSnapshotUsable({ sessionId: B, eventAt: T0 + 1000 }, null, false, since)).toBe(false)
        // … and the new one's first hook is not.
        expect(codexSnapshotUsable({ sessionId: A, eventAt: T0 + 9000 }, null, false, since)).toBe(true)
    })

    it('a pid change between ticks counts from when the old pid was last seen', () => {
        const g = new CodexProcessGen()
        const tab = {}
        g.observe(tab, 100, T0)
        g.observe(tab, 100, T0 + 1700)
        expect(g.observe(tab, 200, T0 + 3400)).toBe(T0 + 1000)
    })

    it('the same pid back after a detection blip keeps its generation', () => {
        const g = new CodexProcessGen()
        const tab = {}
        g.observe(tab, 100, T0)
        g.observe(tab, null, T0 + 1500)
        expect(g.observe(tab, 100, T0 + 3000)).toBe(0)
    })

    it('tabs are independent', () => {
        const g = new CodexProcessGen()
        const a = {}, b = {}
        g.observe(a, 100, T0)
        g.observe(a, 101, T0 + 2000)
        expect(g.observe(b, 300, T0 + 2000)).toBe(0)
    })
})
