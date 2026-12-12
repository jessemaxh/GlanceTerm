import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import { AutoResumeHarness, makeTabState } from './auto-resume-harness'
import { parseShellForeground, probeShellForeground, ptyOriginOf } from '../auto-resume.service'
import { debugLog } from '../debug-log.service'

/**
 * Fresh-shell gates for auto-resume (2026-12-12 incident).
 *
 * A DevTools Cmd+R reloaded the renderer while the main process, every pty and
 * every claude stayed alive. Tabs re-attached to their existing ptys, the
 * monitor briefly reported "no agent" with a known cwd, and auto-resume typed
 * `claude --resume <id>` + Enter into 7 live Claude sessions as a prompt.
 *
 *   primary   — a session re-attached to an existing pty (`ptyOrigin:
 *               'restored'`) never replays, even when a tick says "no agent".
 *   secondary — right before typing, the shell must own the terminal's
 *               foreground group; anything else cancels the send.
 *   real path — a freshly spawned shell after an app restart still replays.
 */
describe('AutoResumeService — fresh-shell gates', () => {
    const logSpy = vi.spyOn(debugLog, 'log')
    beforeEach(() => {
        vi.useFakeTimers()
        logSpy.mockClear()
    })
    afterEach(() => {
        vi.useRealTimers()
    })
    const logged = (needle: string): boolean =>
        logSpy.mock.calls.some(c => String(c[2]).includes(needle))

    describe('primary gate: re-attached PTY', () => {
        it('never replays into a tab that re-attached to its live pty (window reload)', async () => {
            // The incident tick: restored, focused, cwd known, the monitor has
            // not detected the running claude yet, command on the tab.
            const h = new AutoResumeHarness()
            const a = h.addTab({
                restored: 'preexisting',
                active: true,
                resumeCommand: 'claude --resume 0d383375-f089-4390-9654-8bb4d0e070f8',
                ptyOrigin: 'restored',
            })
            h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(3000)
            // Later "no agent" ticks (e.g. the agent exits) must not fire it.
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(3000)
            expect(a.sentInputs).toEqual([])
            expect(h.probed).toEqual([])
            expect(logged('REPLAY skip')).toBe(true)
            expect(logged('re-attached to an existing PTY')).toBe(true)
        })

        it('skips every re-attached tab at once, as in the 7-tab incident', async () => {
            const h = new AutoResumeHarness({
                preexistingTabs: Array.from({ length: 7 }, (_, i) => ({
                    title: `t${i}`, resumeCommand: 'claude', ptyOrigin: 'restored' as const,
                })),
            })
            h.start()
            h.emitTick(h.app.tabs.map(t => makeTabState(t, { cwd: '/repo' })))
            await h.advance(3000)
            for (const t of h.app.tabs) {
                expect(t.sentInputs).toEqual([])
            }
        })

        it('keeps the command on a re-attached tab so a later real restart can still resume', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude', ptyOrigin: 'restored' })
            h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(3000)
            expect(a.glancetermResumeCommand).toBe('claude')
        })

        it('waits while the origin is pending, then replays once the shell is spawned', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude', ptyOrigin: 'pending' })
            h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(3000)
            expect(a.sentInputs).toEqual([])
            a.session!.ptyOrigin = 'spawned'
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(2000)
            expect(a.sentInputs).toEqual(['claude\r'])
        })

        it('waits for a lazy tab with no session yet instead of giving up', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude', ptyOrigin: null })
            h.start()
            h.emitTick([makeTabState(a)])
            await h.advance(3000)
            a.session = { ptyOrigin: 'spawned' }
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(2000)
            expect(a.sentInputs).toEqual(['claude\r'])
        })

        it('skips a session with no PTY origin (not a local shell)', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude' })
            a.session = {}
            h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(3000)
            expect(a.sentInputs).toEqual([])
            expect(logged('session has no PTY origin')).toBe(true)
        })
    })

    describe('secondary gate: foreground process before typing', () => {
        it('does not type when something other than the shell is in the foreground', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude' })
            h.foreground = { ok: false, reason: 'foreground process group 4242 is not the shell\'s (100)' }
            h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(3000)
            expect(h.probed).toEqual([a])
            expect(a.sentInputs).toEqual([])
            expect(logged('SEND skip')).toBe(true)
        })

        it('does not type when the probe throws (fails closed)', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude' })
            const svc = h.start()
            svc.shellForegroundProbe = async () => { throw new Error('ps exploded') }
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(3000)
            expect(a.sentInputs).toEqual([])
            expect(logged('foreground probe threw')).toBe(true)
        })

        it('blocks only the tab whose foreground is busy', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude --resume A' })
            const b = h.addTab({ restored: 'preexisting', resumeCommand: 'claude --resume B' })
            h.foregroundByTab.set(b, { ok: false, reason: 'busy' })
            h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' }), makeTabState(b, { cwd: '/repo' })])
            await h.advance(3000)
            expect(a.sentInputs).toEqual(['claude --resume A\r'])
            expect(b.sentInputs).toEqual([])
        })
    })

    describe('real restart path', () => {
        it('a fresh restart (spawned shell, shell in foreground) still replays', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude --resume foo', ptyOrigin: 'spawned' })
            h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(2000)
            expect(h.probed).toEqual([a])
            expect(a.sentInputs).toEqual(['claude --resume foo\r'])
        })
    })

    describe('helpers', () => {
        it('ptyOriginOf reads the session origin', () => {
            expect(ptyOriginOf({ session: { ptyOrigin: 'spawned' } } as any)).toBe('spawned')
            expect(ptyOriginOf({ session: { ptyOrigin: 'restored' } } as any)).toBe('restored')
            expect(ptyOriginOf({ session: null } as any)).toBe('pending')
            expect(ptyOriginOf({} as any)).toBe('pending')
            expect(ptyOriginOf({ session: {} } as any)).toBe('unknown')
        })

        it('parseShellForeground: shell owns the foreground', () => {
            expect(parseShellForeground('  100   100\n', 100).ok).toBe(true)
        })

        it('parseShellForeground: another job owns the foreground', () => {
            const r = parseShellForeground('  100  4242\n', 100)
            expect(r.ok).toBe(false)
            expect(r.reason).toContain('4242')
        })

        it('parseShellForeground: unreadable or no tty fails closed', () => {
            expect(parseShellForeground('', 100).ok).toBe(false)
            expect(parseShellForeground('garbage', 100).ok).toBe(false)
            expect(parseShellForeground('100 -1', 100).ok).toBe(false)
            expect(parseShellForeground('100 0', 100).ok).toBe(false)
        })

        it('probeShellForeground refuses a re-attached or pid-less session', async () => {
            vi.useRealTimers()
            const restored = await probeShellForeground({ session: { ptyOrigin: 'restored', pty: { getPID: () => 1 } } } as any)
            expect(restored.ok).toBe(false)
            const noPid = await probeShellForeground({ session: { ptyOrigin: 'spawned', pty: { getPID: () => null } } } as any)
            expect(noPid.ok).toBe(false)
            expect(noPid.reason).toContain('pid unknown')
        })
    })
})
