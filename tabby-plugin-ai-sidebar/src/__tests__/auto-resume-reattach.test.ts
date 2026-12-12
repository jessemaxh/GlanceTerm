import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// `execFile` is mocked so the real foreground probe can be driven with canned
// `ps` output (busy / idle / empty / timeout) — see the probe tests below.
const execFileMock = vi.hoisted(() => {
    return vi.fn()
})
vi.mock('child_process', async orig => {
    const real = await orig<typeof import('child_process')>()
    return { ...real, execFile: execFileMock }
})

/* eslint-disable import/first */
import { AutoResumeHarness, makeTabState } from './auto-resume-harness'
import {
    analyzeForeground, defaultProbeDeps, parsePsTable, probeShellForeground, ptyOriginOf, ForegroundProbeDeps,
} from '../auto-resume.service'
import { debugLog } from '../debug-log.service'
/* eslint-enable import/first */

/** Build `ps -A -o pid=,ppid=,pgid=,tpgid=,comm=` output. */
const ps = (rows: [number, number, number, number, string][]): string =>
    rows.map(r => `  ${r[0]}  ${r[1]}  ${r[2]}  ${r[3]} ${r[4]}`).join('\n') + '\n'
/** Make the mocked execFile answer `ps` with `out`, or fail with `err`. */
const psReturns = (out: string, err: Error | null = null): void => {
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (e: Error | null, so: string) => void) => {
        cb(err, err ? '' : out)
    })
}
const spawnedTab = (shellPid: number | null, origin = 'spawned'): any => ({
    session: { ptyOrigin: origin, pty: { getPID: () => shellPid } },
})
const IDLE = ps([[100, 1, 100, 100, '-zsh'], [150, 100, 150, 0, 'gitstatusd']])
const BUSY = ps([[100, 1, 100, 300, '/bin/zsh'], [300, 100, 300, 300, '/Users/me/.local/bin/claude']])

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
            h.foreground = { ok: false, reason: 'foreground is claude (pid 4242), not the shell' }
            h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            // 2 s resume delay + 4 retries 1 s apart, then gives up.
            await h.advance(10_000)
            expect(h.probed).toEqual([a, a, a, a, a])
            expect(a.sentInputs).toEqual([])
            expect(logged('SEND retry')).toBe(true)
            expect(logged('never reached the foreground after 5 checks')).toBe(true)
        })

        it('retries a busy foreground (prompt hook) and types once the shell is back', async () => {
            // zsh precmd / bash PROMPT_COMMAND run in their own foreground
            // group, so a genuinely fresh shell can fail the first check.
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude' })
            h.foreground = { ok: false, reason: 'foreground is git (pid 500), not the shell' }
            h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(2000)
            await h.advance(1000)
            expect(h.probed.length).toBe(2)
            expect(a.sentInputs).toEqual([])
            h.foreground = { ok: true, reason: 'idle' }
            await h.advance(1000)
            expect(h.probed.length).toBe(3)
            expect(a.sentInputs).toEqual(['claude\r'])
        })

        it('ngOnDestroy cancels pending resume and retry timers', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude' })
            h.foreground = { ok: false, reason: 'busy' }
            const svc = h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(2000)
            expect(h.probed.length).toBe(1)
            svc.ngOnDestroy()
            h.foreground = { ok: true, reason: 'idle' }
            await h.advance(10_000)
            expect(h.probed.length).toBe(1)
            expect(a.sentInputs).toEqual([])
        })

        it('ngOnDestroy before the resume delay elapses sends nothing', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude' })
            const svc = h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            svc.ngOnDestroy()
            await h.advance(10_000)
            expect(h.probed).toEqual([])
            expect(a.sentInputs).toEqual([])
        })

        it('stops at once on a fatal failure (no retries)', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude' })
            h.foreground = { ok: false, fatal: true, reason: 'PTY origin is restored, not a freshly spawned shell' }
            h.start()
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(10_000)
            expect(h.probed).toEqual([a])
            expect(a.sentInputs).toEqual([])
        })

        it('re-checks the PTY origin on every retry with the real probe', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude' })
            ;(a.session as any).pty = { getPID: () => 100 }
            const deps: ForegroundProbeDeps = { platform: 'darwin', psTable: async () => BUSY, windowsChildren: async () => [] }
            const probe = vi.fn((inner: any) => probeShellForeground(inner, deps))
            h.start().shellForegroundProbe = probe
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(2000)
            expect(probe).toHaveBeenCalledTimes(1)
            a.session!.ptyOrigin = 'restored'
            await h.advance(10_000)
            expect(probe).toHaveBeenCalledTimes(2)
            expect(a.sentInputs).toEqual([])
            expect(logged('PTY origin is restored')).toBe(true)
        })

        it('does not type when the probe throws (fails closed)', async () => {
            const h = new AutoResumeHarness()
            const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: 'claude' })
            const svc = h.start()
            svc.shellForegroundProbe = async () => { throw new Error('ps exploded') }
            h.emitTick([makeTabState(a, { cwd: '/repo' })])
            await h.advance(10_000)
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

        it('analyzeForeground: shell at its prompt (background helpers ignored)', () => {
            expect(analyzeForeground(parsePsTable(IDLE), 100).ok).toBe(true)
        })

        it('analyzeForeground: an agent in the foreground', () => {
            const r = analyzeForeground(parsePsTable(BUSY), 100)
            expect(r.ok).toBe(false)
            expect(r.reason).toContain('claude')
        })

        it('analyzeForeground: a prompt hook (precmd git) holds the foreground', () => {
            const t = parsePsTable(ps([[100, 1, 100, 500, 'zsh'], [500, 100, 500, 500, '/usr/bin/git']]))
            expect(analyzeForeground(t, 100).ok).toBe(false)
        })

        it('analyzeForeground: wrapper profile (login -fp user zsh) at its prompt', () => {
            const t = parsePsTable(ps([[100, 1, 100, 200, '/usr/bin/login'], [200, 100, 200, 200, '-zsh']]))
            const r = analyzeForeground(t, 100)
            expect(r.ok).toBe(true)
            expect(r.reason).toContain('wrapper')
        })

        it('analyzeForeground: wrapper profile with claude in the foreground', () => {
            const t = parsePsTable(ps([
                [100, 1, 100, 300, 'login'], [200, 100, 200, 300, '-zsh'], [300, 200, 300, 300, 'claude'],
            ]))
            expect(analyzeForeground(t, 100).ok).toBe(false)
        })

        it('analyzeForeground: a shell started by an agent is not the tab shell', () => {
            // Plain tab shell → rejected before any descendant walk.
            const plain = parsePsTable(ps([
                [100, 1, 100, 400, 'zsh'], [300, 100, 300, 400, 'claude'], [400, 300, 400, 400, 'zsh'],
            ]))
            expect(analyzeForeground(plain, 100).ok).toBe(false)
            // Under a wrapper, the walk still refuses to pass through claude.
            const wrapped = parsePsTable(ps([
                [90, 1, 90, 400, 'login'], [100, 90, 100, 400, '-zsh'], [300, 100, 300, 400, 'claude'], [400, 300, 400, 400, 'zsh'],
            ]))
            const r = analyzeForeground(wrapped, 90)
            expect(r.ok).toBe(false)
            expect(r.reason).toContain('claude')
        })

        it('analyzeForeground: a foreground shell that is not ours, or a missing leader', () => {
            expect(analyzeForeground(parsePsTable(ps([[100, 1, 100, 900, 'zsh'], [900, 1, 900, 900, 'zsh']])), 100).ok).toBe(false)
            expect(analyzeForeground(parsePsTable(ps([[100, 1, 100, 900, 'zsh']])), 100).ok).toBe(false)
            expect(analyzeForeground(parsePsTable(ps([[100, 1, 100, 900, 'login'], [900, 1, 900, 900, 'zsh']])), 100).ok).toBe(false)
            expect(analyzeForeground(parsePsTable(ps([[100, 1, 100, 900, 'login']])), 100).ok).toBe(false)
        })

        // Re-review regression (617b32cc1): a plain zsh running `bash -c
        // 'sleep 3; true'` has the bash as its foreground leader (ppid = zsh)
        // with sleep in the same group. The walk used to accept it, so the
        // resume text could be typed into an agent launched via `bash -c` or
        // a non-exec wrapper script.
        it('analyzeForeground: zsh → bash -c → sleep in the foreground is rejected', () => {
            const t = parsePsTable(ps([
                [100, 1, 100, 200, '-zsh'], [200, 100, 200, 200, '/bin/bash'], [201, 200, 200, 200, 'sleep'],
            ]))
            expect(analyzeForeground(t, 100).ok).toBe(false)
        })

        it('analyzeForeground: a non-exec `cc` script running claude is rejected', () => {
            const t = parsePsTable(ps([
                [100, 1, 100, 200, 'zsh'], [200, 100, 200, 200, 'bash'], [201, 200, 200, 200, 'claude'],
            ]))
            expect(analyzeForeground(t, 100).ok).toBe(false)
        })

        it('analyzeForeground: plain zsh with a shell job in the foreground is rejected', () => {
            // `bash` typed at the prompt: the child shell sits at ITS prompt,
            // alone in its group, no children — still not the tab's shell.
            const t = parsePsTable(ps([[100, 1, 100, 200, 'zsh'], [200, 100, 200, 200, 'bash']]))
            expect(analyzeForeground(t, 100).ok).toBe(false)
        })

        it('analyzeForeground: wrapper whose foreground shell group has another member is rejected', () => {
            const t = parsePsTable(ps([
                [100, 1, 100, 200, '/usr/bin/login'], [200, 100, 200, 200, 'bash'], [201, 200, 200, 200, 'sleep'],
            ]))
            const r = analyzeForeground(t, 100)
            expect(r.ok).toBe(false)
            expect(r.reason).toContain('sleep')
        })

        it('analyzeForeground: login wrapper whose shell has a background helper is accepted', () => {
            // p10k's gitstatusd: a child of the shell in its own process group.
            const t = parsePsTable(ps([
                [100, 1, 100, 200, '/usr/bin/login'], [200, 100, 200, 200, '-zsh'], [300, 200, 300, 200, 'gitstatusd'],
            ]))
            expect(analyzeForeground(t, 100).ok).toBe(true)
        })

        // `script` / `tmux` / `screen` run the real shell on a pty of their own
        // and stay in our pty's foreground no matter what runs inside, so the
        // outer pty can't tell an idle shell from a running agent: fail closed.
        it('analyzeForeground: script / tmux / screen tabs never pass, idle or busy', () => {
            for (const wrapper of ['/usr/bin/script', 'tmux', 'screen']) {
                // Outer pty: the multiplexer owns the foreground (pgid === tpgid)
                // even while the inner shell runs claude on its own pty.
                const busy = parsePsTable(ps([
                    [100, 1, 100, 100, wrapper], [200, 100, 200, 0, '-zsh'], [300, 200, 300, 0, 'claude'],
                ]))
                const r = analyzeForeground(busy, 100)
                expect(r.ok).toBe(false)
                expect(r.reason).toContain('can\'t be read')
                const idle = parsePsTable(ps([[100, 1, 100, 100, wrapper], [200, 100, 200, 0, '-zsh']]))
                expect(analyzeForeground(idle, 100).ok).toBe(false)
            }
        })

        it('analyzeForeground: shell missing or without a tty fails closed', () => {
            expect(analyzeForeground(parsePsTable(''), 100).ok).toBe(false)
            expect(analyzeForeground(parsePsTable(ps([[100, 1, 100, 0, 'zsh']])), 100).ok).toBe(false)
            expect(analyzeForeground(parsePsTable(ps([[100, 1, 100, -1, 'zsh']])), 100).ok).toBe(false)
        })

        it('parsePsTable keeps command names with spaces', () => {
            const t = parsePsTable(ps([[7, 1, 7, 0, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']]))
            expect(t.get(7)?.comm).toBe('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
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

    describe('probeShellForeground with execFile mocked', () => {
        beforeEach(() => {
            vi.useRealTimers()
            execFileMock.mockReset()
        })
        // Real psTable (→ mocked execFile), POSIX branch regardless of host.
        const posix: ForegroundProbeDeps = { ...defaultProbeDeps, platform: 'darwin' }

        it('idle shell → ok, and asks ps for the whole table', async () => {
            psReturns(IDLE)
            const r = await probeShellForeground(spawnedTab(100), posix)
            expect(r.ok).toBe(true)
            expect(execFileMock.mock.calls[0][0]).toBe('ps')
            expect(execFileMock.mock.calls[0][1]).toEqual(['-A', '-o', 'pid=,ppid=,pgid=,tpgid=,comm='])
        })

        it('busy foreground → not ok, retryable', async () => {
            psReturns(BUSY)
            const r = await probeShellForeground(spawnedTab(100), posix)
            expect(r.ok).toBe(false)
            expect(r.fatal).toBeFalsy()
        })

        it('empty output → not ok', async () => {
            psReturns('')
            const r = await probeShellForeground(spawnedTab(100), posix)
            expect(r.ok).toBe(false)
        })

        it('ps timeout (killed) → not ok, retryable', async () => {
            psReturns('', Object.assign(new Error('Command failed: ps'), { killed: true, signal: 'SIGTERM' }))
            const r = await probeShellForeground(spawnedTab(100), posix)
            expect(r.ok).toBe(false)
            expect(r.fatal).toBeFalsy()
        })

        it('re-attached session → fatal failure without running ps', async () => {
            const r = await probeShellForeground(spawnedTab(100, 'restored'), posix)
            expect(r.ok).toBe(false)
            expect(r.fatal).toBe(true)
            expect(execFileMock).not.toHaveBeenCalled()
        })
    })

    describe('probeShellForeground on Windows (process tree mocked)', () => {
        beforeEach(() => { vi.useRealTimers() })
        const win = (children: number[] | null): ForegroundProbeDeps => ({
            platform: 'win32',
            psTable: async () => { throw new Error('ps must not run on Windows') },
            windowsChildren: vi.fn(async () => children),
        })

        it('no children of the shell pid → ok', async () => {
            const deps = win([])
            expect((await probeShellForeground(spawnedTab(100), deps)).ok).toBe(true)
            expect(deps.windowsChildren).toHaveBeenCalledWith(100)
        })

        it('a running child → not ok', async () => {
            expect((await probeShellForeground(spawnedTab(100), win([555]))).ok).toBe(false)
        })

        it('tree unreadable → not ok', async () => {
            expect((await probeShellForeground(spawnedTab(100), win(null))).ok).toBe(false)
        })
    })
})
