import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import * as fs from 'fs/promises'
import * as fsSync from 'fs'
import * as os from 'os'
import * as path from 'path'

import { scanFileLinesBackward } from '../chunked-reader'
import {
    classifyCodexHolder,
    codexHomeDir,
    codexWriterLockPath,
    findCodexRolloutPath,
    probeCodexWriterLock,
    runLsof,
    uuidV7Millis,
    type LsofResult,
} from '../codex-files'
import { makeReadBudget } from '../chunked-reader'
import { readCodexRolloutSummary, ROLLOUT_TAIL_BUDGET_BYTES, UsageTrackerService } from '../usage-tracker.service'
import { AutoResumeHarness, makeTabState } from './auto-resume-harness'

/**
 * Two codex follow-ups to the shared-server routing fix (#171):
 *
 * 1. Real case (2026-12-22): session 01a2993b had been started by a plain
 *    `codex`, so codex's shared background server hosted it. After a
 *    GlanceTerm restart the TUI was gone but the server still held the
 *    session's writer lock, and auto-resume's `codex resume <id> --no-daemon`
 *    opened it read-only ("open in another app — press R"). Auto-resume now
 *    adds `--no-daemon` only when the writer lock is FREE.
 *
 * 2. A resumed codex tab showed no model / tokens until its first turn (codex
 *    sends its first hook only then). They are now read from the rollout of
 *    the session the TUI argv names.
 */

const SESSION = '01a29256-674e-7262-b5b6-eab0eac425c1'   // UUIDv7, minted 2026-12-20
const OTHER_SESSION = '01a2993b-fc4f-7ae1-b732-13a18baefa3d'
const FAR_SESSION = '01900000-0000-7000-8000-000000000000'

let tmp: string
beforeEach(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-codex-files-')) })
afterEach(async () => { await fs.rm(tmp, { recursive: true, force: true }) })

const lsofSays = (r: Partial<LsofResult>) => {
    const calls: string[] = []
    const fn = async (file: string): Promise<LsofResult> => {
        calls.push(file)
        return { code: 0, stdout: '', stderr: '', failed: false, ...r }
    }
    return { fn, calls }
}

/** Probe options for a home that knows the session (rollout present). */
const KNOWN = { rolloutExists: async () => true, processArgs: async () => new Map<number, string>() }

async function makeLock (home: string, id = SESSION): Promise<string> {
    const p = codexWriterLockPath(home, id)
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, '')
    return p
}

// ── Writer lock probe ───────────────────────────────────────────────────────

describe('codex writer-lock probe', () => {
    it('held: some other process has the lock file open', async () => {
        const file = await makeLock(tmp)
        const l = lsofSays({ code: 0, stdout: '62017\n' })
        const r = await probeCodexWriterLock(SESSION, { ...KNOWN, home: tmp, lsof: l.fn, platform: 'darwin' })
        expect(r.state).toBe('held')
        expect(l.calls).toEqual([file])
        expect(file).toBe(path.join(tmp, 'thread-writer-locks', `${SESSION}.lock`))
    })

    it('free: the lock file exists but no process has it open (a stale leftover)', async () => {
        await makeLock(tmp)
        const l = lsofSays({ code: 1, stdout: '', stderr: '' })
        expect((await probeCodexWriterLock(SESSION, { ...KNOWN, home: tmp, lsof: l.fn, platform: 'darwin' })).state).toBe('free')
    })

    it('free: no lock file (or no lock dir) — lsof is not even run', async () => {
        const l = lsofSays({ code: 0, stdout: '1\n' })
        expect((await probeCodexWriterLock(SESSION, { ...KNOWN, home: tmp, lsof: l.fn, platform: 'darwin' })).state).toBe('free')
        await makeLock(tmp, OTHER_SESSION)
        expect((await probeCodexWriterLock(SESSION, { ...KNOWN, home: tmp, lsof: l.fn, platform: 'darwin' })).state).toBe('free')
        expect(l.calls).toEqual([])
    })

    it('unknown whenever the answer is not clear', async () => {
        await makeLock(tmp)
        const probe = (r: Partial<LsofResult>) =>
            probeCodexWriterLock(SESSION, { ...KNOWN, home: tmp, lsof: lsofSays(r).fn, platform: 'darwin' }).then(x => x.state)
        expect(await probe({ code: null, failed: true })).toBe('unknown')                    // not installed / timed out
        expect(await probe({ code: 1, stderr: 'lsof: status error on …' })).toBe('unknown')  // file vanished mid-probe
        expect(await probe({ code: 1, stderr: 'lsof: WARNING: can\'t stat() nfs file system …' })).toBe('unknown')
        expect(await probe({ code: 0, stdout: '62017\n', stderr: 'lsof: WARNING: …' })).toBe('unknown')
        expect(await probe({ code: 0, stdout: 'COMMAND PID\n' })).toBe('unknown')             // not -t output
        expect(await probe({ code: 2 })).toBe('unknown')
        const throwing = async (): Promise<LsofResult> => { throw new Error('boom') }
        expect((await probeCodexWriterLock(SESSION, { home: tmp, lsof: throwing, platform: 'darwin' })).state).toBe('unknown')
        // Windows with a lock file: codex locks with LockFileEx there and we have no lsof.
        expect((await probeCodexWriterLock(SESSION, { ...KNOWN, home: tmp, lsof: lsofSays({ code: 1 }).fn, platform: 'win32' })).state).toBe('unknown')
        // Not a session id: never turned into a path.
        expect((await probeCodexWriterLock('../../etc/passwd', { ...KNOWN, home: tmp, lsof: lsofSays({ code: 1 }).fn, platform: 'darwin' })).state).toBe('unknown')
        // A directory where the lock file should be.
        await fs.mkdir(codexWriterLockPath(tmp, OTHER_SESSION))
        expect((await probeCodexWriterLock(OTHER_SESSION, { ...KNOWN, home: tmp, lsof: lsofSays({ code: 1 }).fn, platform: 'darwin' })).state).toBe('unknown')
    })

    it('our own pid is never a holder', async () => {
        await makeLock(tmp)
        const r = await probeCodexWriterLock(SESSION, { ...KNOWN, home: tmp, lsof: lsofSays({ code: 0, stdout: '4242\n' }).fn, platform: 'darwin', selfPid: 4242 })
        expect(r.state).toBe('free')
    })

    it('Windows: no lock file is free (if the home knows the session); an existing one is unknown', async () => {
        const l = lsofSays({ code: 1 })
        expect((await probeCodexWriterLock(SESSION, { ...KNOWN, home: tmp, lsof: l.fn, platform: 'win32' })).state).toBe('free')
        await makeLock(tmp)
        expect((await probeCodexWriterLock(SESSION, { ...KNOWN, home: tmp, lsof: l.fn, platform: 'win32' })).state).toBe('unknown')
        expect(l.calls).toEqual([])
    })

    it('free needs this home to know the session: no rollout here → unknown (wrong CODEX_HOME?)', async () => {
        const none = { rolloutExists: async () => false }
        expect((await probeCodexWriterLock(SESSION, { ...none, home: tmp, lsof: lsofSays({ code: 1 }).fn, platform: 'darwin' })).state).toBe('unknown')
        await makeLock(tmp)
        const r = await probeCodexWriterLock(SESSION, { ...none, home: tmp, lsof: lsofSays({ code: 1 }).fn, platform: 'darwin' })
        expect(r.state).toBe('unknown')
        expect(r.detail).toContain('CODEX_HOME')
        // Default check: the real lookup under `home`.
        await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`)
        expect((await probeCodexWriterLock(SESSION, { home: tmp, lsof: lsofSays({ code: 1 }).fn, platform: 'darwin' })).state).toBe('free')
        await fs.rm(path.join(tmp, 'sessions'), { recursive: true })
        expect((await probeCodexWriterLock(SESSION, { home: tmp, lsof: lsofSays({ code: 1 }).fn, platform: 'darwin' })).state).toBe('unknown')
    })

    it('held: says which kind of process holds it, from the holders\' argv', async () => {
        await makeLock(tmp)
        const argv = new Map<number, string>([
            [5055, `/Users/dev/.codex/packages/app-server-daemon/releases/0.179.0-aarch64-apple-darwin/bin/codex app-server --listen unix:// -c features.code_mode_host=true --managed-daemon`],
            [73995, '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c features.code_mode_host=true app-server --analytics-default-enabled'],
        ])
        const r = await probeCodexWriterLock(SESSION, {
            ...KNOWN, home: tmp, platform: 'darwin',
            lsof: lsofSays({ code: 0, stdout: '5055\n73995\n' }).fn,
            processArgs: async () => argv,
        })
        expect(r.state).toBe('held')
        expect(r.holders).toEqual([{ pid: 5055, kind: 'daemon' }, { pid: 73995, kind: 'app-server' }])
        expect(r.detail).toBe('held by daemon pid 5055, app-server pid 73995')
        // argv unreadable → still held, kind unknown.
        const r2 = await probeCodexWriterLock(SESSION, { ...KNOWN, home: tmp, platform: 'darwin', lsof: lsofSays({ code: 0, stdout: '9\n' }).fn, processArgs: async () => null })
        expect(r2).toMatchObject({ state: 'held', holders: [{ pid: 9, kind: 'other' }] })
    })

    it('classifies holder argv structurally', () => {
        const NPM_BIN = '/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex'
        expect(classifyCodexHolder(`/Users/dev/.codex/packages/app-server-daemon/releases/0.179.0-aarch64-apple-darwin/bin/codex app-server --listen unix:// --managed-daemon`)).toBe('daemon')
        expect(classifyCodexHolder('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c features.x=true app-server --analytics-default-enabled')).toBe('app-server')
        expect(classifyCodexHolder(`${NPM_BIN} resume ${SESSION} --no-daemon`)).toBe('tui')
        expect(classifyCodexHolder(`node /usr/local/bin/codex.js --no-daemon`)).toBe('tui')
        expect(classifyCodexHolder(`${NPM_BIN} -m gpt-6.3-astra exec "fix it"`)).toBe('exec')
        // A value that reads app-server is an option value, not the subcommand.
        expect(classifyCodexHolder(`${NPM_BIN} -c app-server resume ${SESSION}`)).toBe('tui')
        expect(classifyCodexHolder('/usr/bin/vim notes.txt')).toBe('other')
        expect(classifyCodexHolder(undefined)).toBe('other')
    })

    it('honours CODEX_HOME, else ~/.codex', async () => {
        expect(codexHomeDir({ CODEX_HOME: '/Users/dev/alt-codex', HOME: '/Users/dev' })).toBe('/Users/dev/alt-codex')
        expect(codexHomeDir({ CODEX_HOME: '  ', HOME: '/Users/dev' })).toBe(path.join('/Users/dev', '.codex'))
        expect(codexHomeDir({ HOME: '/Users/dev' })).toBe(path.join('/Users/dev', '.codex'))
        // The probe's default home is codexHomeDir(): with CODEX_HOME pointing
        // at tmp it finds the lock there.
        const prev = process.env.CODEX_HOME
        process.env.CODEX_HOME = tmp
        try {
            const file = await makeLock(tmp)
            const l = lsofSays({ code: 0, stdout: '777\n' })
            expect((await probeCodexWriterLock(SESSION, { ...KNOWN, lsof: l.fn, platform: 'darwin' })).state).toBe('held')
            expect(l.calls).toEqual([file])
        } finally {
            if (prev === undefined) delete process.env.CODEX_HOME
            else process.env.CODEX_HOME = prev
        }
    })

    const lsofBin = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof'
    const haveLsof = process.platform !== 'win32' && spawnSync(lsofBin, ['-v'], { stdio: 'ignore' }).error === undefined
    it.skipIf(!haveLsof)('real lsof: held while another process has the file open, free after it exits', async () => {
        const file = await makeLock(tmp)
        await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`)
        expect((await probeCodexWriterLock(SESSION, { home: tmp })).state).toBe('free')
        // A child that keeps the file open, like codex's lock holder does.
        let child: ChildProcess | null = spawn('/bin/sh', ['-c', 'exec 3<"$1"; echo ready; exec sleep 30', 'sh', file], { stdio: ['ignore', 'pipe', 'ignore'] })
        try {
            await new Promise<void>(resolve => child!.stdout!.once('data', () => resolve()))
            const r = await probeCodexWriterLock(SESSION, { home: tmp })
            expect(r.state).toBe('held')
            expect(r.holders?.map(h => h.pid)).toContain(child.pid)
            // Read-only: the probe never wrote to or removed the file.
            expect(fsSync.readFileSync(file, 'utf8')).toBe('')
        } finally {
            child?.kill('SIGKILL')
            await new Promise(r => child!.once('exit', r))
            child = null
        }
        expect((await probeCodexWriterLock(SESSION, { home: tmp })).state).toBe('free')
        const raw = await runLsof(file)
        expect(raw).toMatchObject({ code: 1, stdout: '', failed: false })
    }, 20_000)
})

// ── Auto-resume uses it ─────────────────────────────────────────────────────

describe('auto-resume adds --no-daemon only when the session is not hosted elsewhere', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    async function replay (
        lock: 'held' | 'free' | 'unknown' | 'throws' | 'hangs',
        command = `codex resume ${SESSION}`,
        version = 'codex-cli 0.179.0\n',
    ): Promise<{ sent: string[], probed: string[] }> {
        const h = new AutoResumeHarness()
        h.codexVersionOutput = version
        const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: command })
        const svc = h.start()
        if (lock === 'throws') {
            svc.codexWriterLockProbe = async id => { h.lockProbed.push(id); throw new Error('boom') }
        } else if (lock === 'hangs') {
            svc.codexWriterLockProbe = id => { h.lockProbed.push(id); return new Promise(() => { /* never */ }) }
        } else {
            h.codexWriterLock = lock
        }
        h.emitTick([makeTabState(a, { cwd: '/repo' })])
        await h.advance(20_000)
        return { sent: a.sentInputs, probed: h.lockProbed }
    }

    it('real case: the shared server still holds the session → plain `codex resume <id>` (attach to it)', async () => {
        const r = await replay('held')
        expect(r.sent).toEqual([`codex resume ${SESSION}\r`])
        expect(r.probed).toEqual([SESSION])
    })

    it('lock free → in-process resume with --no-daemon, as before', async () => {
        expect((await replay('free')).sent).toEqual([`codex resume ${SESSION} --no-daemon\r`])
    })

    it('cannot tell (unknown / probe error / probe never answers) → no --no-daemon', async () => {
        expect((await replay('unknown')).sent).toEqual([`codex resume ${SESSION}\r`])
        expect((await replay('throws')).sent).toEqual([`codex resume ${SESSION}\r`])
        expect((await replay('hangs')).sent).toEqual([`codex resume ${SESSION}\r`])
    })

    it('held by something that is not the shared server (another TUI, the ChatGPT app): still typed, without the flag', async () => {
        const h = new AutoResumeHarness()
        h.codexVersionOutput = 'codex-cli 0.179.0\n'
        const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: `codex resume ${SESSION}` })
        const svc = h.start()
        svc.codexWriterLockProbe = async () => ({ state: 'held', detail: 'held by tui pid 62017', holders: [{ pid: 62017, kind: 'tui' }] })
        h.emitTick([makeTabState(a, { cwd: '/repo' })])
        await h.advance(20_000)
        expect(a.sentInputs).toEqual([`codex resume ${SESSION}\r`])
    })

    it('a fresh `codex` names no session: no lock to check, flag added', async () => {
        const r = await replay('held', 'codex')
        expect(r.sent).toEqual(['codex --no-daemon\r'])
        expect(r.probed).toEqual([])
    })

    it('a codex too old for --no-daemon is never lock-probed', async () => {
        const r = await replay('free', `codex resume ${SESSION}`, 'codex-cli 0.150.0\n')
        expect(r.sent).toEqual([`codex resume ${SESSION}\r`])
        expect(r.probed).toEqual([])
    })
})

// ── Backward line reader ────────────────────────────────────────────────────

describe('scanFileLinesBackward', () => {
    async function lines (content: string, chunk: number, maxLine?: number, stopAfter = Infinity): Promise<string[]> {
        const f = path.join(tmp, 'f.jsonl')
        await fs.writeFile(f, content)
        const out: string[] = []
        await scanFileLinesBackward(f, Buffer.byteLength(content), l => { out.push(l); return out.length >= stopAfter }, undefined, chunk, maxLine)
        return out
    }

    it('yields complete lines newest first at every chunk size, multi-byte text intact', async () => {
        const content = 'a1\n模型二\nccc3\n{"x":"ñé"}\nunfinished'
        for (let chunk = 1; chunk <= content.length + 4; chunk++) {
            expect(await lines(content, chunk)).toEqual(['{"x":"ñé"}', 'ccc3', '模型二', 'a1'])
        }
    })

    it('stops as soon as the callback says so', async () => {
        expect(await lines('1\n2\n3\n4\n', 2, undefined, 2)).toEqual(['4', '3'])
    })

    it('skips a line longer than the cap and keeps going', async () => {
        const long = 'x'.repeat(50)
        expect(await lines(`first\n${long}\nlast\n`, 8, 16)).toEqual(['last', 'first'])
    })

    it('a missing file yields nothing and does not throw', async () => {
        const out: string[] = []
        await scanFileLinesBackward(path.join(tmp, 'nope'), 100, l => { out.push(l); return false })
        expect(out).toEqual([])
    })
})

// ── Rollout lookup + summary ────────────────────────────────────────────────

/** Anonymized from a real codex-cli 0.179.0 rollout (paths → /Users/dev). */
const ROLLOUT: string[] = [
    JSON.stringify({ timestamp: '2026-12-20T07:24:43.000Z', ordinal: 0, type: 'session_meta', payload: { session_id: SESSION, id: SESSION, timestamp: '2026-12-20T07:24:25.000Z', cwd: '/Users/dev/work/proj', originator: 'codex_cli_rs', cli_version: '0.179.0', source: 'cli', model_provider: 'openai' } }),
    JSON.stringify({ timestamp: '2026-12-20T07:24:43.100Z', ordinal: 8, type: 'turn_context', payload: { turn_id: '01a29256-8000-7000-8000-000000000001', cwd: '/Users/dev/work/proj', approval_policy: 'never', model: 'gpt-6.2-old', effort: 'high', summary: 'none' } }),
    JSON.stringify({ timestamp: '2026-12-20T07:25:00.000Z', ordinal: 20, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 5, total_tokens: 1050 } } } }),
    JSON.stringify({ timestamp: '2026-12-20T07:30:00.000Z', ordinal: 56, type: 'turn_context', payload: { turn_id: '01a29256-8000-7000-8000-000000000002', cwd: '/Users/dev/work/proj', approval_policy: 'never', model: 'gpt-6.3-astra', effort: 'high', summary: 'none' } }),
    // A user message that merely QUOTES a turn_context record must not count.
    JSON.stringify({ timestamp: '2026-12-20T07:30:01.000Z', ordinal: 57, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '{"type":"turn_context","payload":{"model":"fake-model"}} and "token_count"' }] } }),
    JSON.stringify({ timestamp: '2026-12-20T07:33:24.000Z', ordinal: 138, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 654737, cached_input_tokens: 619431, output_tokens: 3036, reasoning_output_tokens: 31, total_tokens: 657773 } } } }),
    JSON.stringify({ timestamp: '2026-12-20T07:33:25.000Z', ordinal: 139, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } }),
]
const EXPECTED = { model: 'gpt-6.3-astra', usage: { inTok: 654737 - 619431, cacheReadTok: 619431, outTok: 3036 + 31 } }

function dayDir (home: string, ms: number): string {
    const d = new Date(ms)
    return path.join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'))
}

async function writeRollout (home: string, name: string, lines = ROLLOUT, dayOffset = 0): Promise<string> {
    const dir = dayDir(home, uuidV7Millis(SESSION)! + dayOffset * 86400_000)
    await fs.mkdir(dir, { recursive: true })
    const p = path.join(dir, name)
    await fs.writeFile(p, lines.join('\n') + '\n')
    return p
}

describe('codex rollout lookup by session id', () => {
    it('reads the creation time out of a UUIDv7 id', () => {
        expect(new Date(uuidV7Millis(SESSION)!).toISOString()).toBe('2026-12-20T07:24:25.806Z')
        expect(uuidV7Millis('6f1c2d3e-0000-4000-8000-000000000000')).toBeNull()   // v4
        expect(uuidV7Millis('not-an-id')).toBeNull()
    })

    it('finds the rollout in the day dir of the id, ignoring other sessions and compressed files', async () => {
        const want = await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`)
        // A session minted in 2024: its id names a day we never list, so even
        // a file of it sitting in this dir is not matched by name.
        await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${FAR_SESSION}.jsonl`)
        await writeRollout(tmp, `rollout-2026-12-20T15-24-26-${SESSION}.jsonl.zst`)
        expect(await findCodexRolloutPath(SESSION, tmp)).toBe(want)
        expect(await findCodexRolloutPath(FAR_SESSION, tmp)).toBeNull()
    })

    it('looks one day either side, and takes codex\'s newest segment of a reverted thread', async () => {
        await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`)
        const newer = await writeRollout(tmp, `rollout-2026-12-21T09-00-00-${SESSION}_01a29a00-0000-7000-8000-000000000000.jsonl`, ROLLOUT, 1)
        expect(await findCodexRolloutPath(SESSION, tmp)).toBe(newer)
    })

    it('a revert segment written days later (named by the revert\'s date) is found via today/yesterday', async () => {
        await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`)
        const later = await writeRollout(tmp, `rollout-2026-12-30T09-00-00-${SESSION}_01a2c000-0000-7000-8000-000000000000.jsonl`, ROLLOUT, 10)
        const tenDaysOn = uuidV7Millis(SESSION)! + 10 * 86400_000
        expect(await findCodexRolloutPath(SESSION, tmp, tenDaysOn)).toBe(later)
        expect(await findCodexRolloutPath(SESSION, tmp, tenDaysOn + 86400_000)).toBe(later)   // as "yesterday"
    })

    it('summary: CRLF line endings parse the same', async () => {
        const p = path.join(tmp, 'crlf.jsonl')
        await fs.writeFile(p, ROLLOUT.join('\r\n') + '\r\n')
        expect(await readCodexRolloutSummary(p, (await fs.stat(p)).size, undefined, 97)).toEqual(EXPECTED)
    })

    it('summary: draws from the caller\'s budget, and never more than its own cap', async () => {
        const p = await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`)
        const size = (await fs.stat(p)).size
        const budget = makeReadBudget(10_000_000)
        expect(await readCodexRolloutSummary(p, size, budget)).toEqual(EXPECTED)
        expect(budget.left).toBeLessThan(10_000_000)
        expect(budget.left).toBeGreaterThanOrEqual(10_000_000 - size)
        // An exhausted caller budget reads nothing.
        expect(await readCodexRolloutSummary(p, size, makeReadBudget(0))).toEqual({ model: null, usage: null })
        expect(ROLLOUT_TAIL_BUDGET_BYTES).toBe(32 * 1024 * 1024)
    })

    it('nothing on disk → null', async () => {
        expect(await findCodexRolloutPath(SESSION, tmp)).toBeNull()
    })

    it('summary: newest turn_context model and token total, read from the tail', async () => {
        const p = await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`)
        const size = (await fs.stat(p)).size
        for (const chunk of [7, 64, 333, 1 << 20]) {
            expect(await readCodexRolloutSummary(p, size, undefined, chunk)).toEqual(EXPECTED)
        }
    })

    it('summary: a rollout with no turn yet has neither', async () => {
        const p = await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`, [ROLLOUT[0]])
        expect(await readCodexRolloutSummary(p, (await fs.stat(p)).size)).toEqual({ model: null, usage: null })
    })
})

describe('UsageTracker.computeCodexResumed — a resumed codex tab before its first hook', () => {
    let prevHome: string | undefined
    beforeEach(() => { prevHome = process.env.CODEX_HOME; process.env.CODEX_HOME = tmp })
    afterEach(() => {
        if (prevHome === undefined) delete process.env.CODEX_HOME
        else process.env.CODEX_HOME = prevHome
        vi.useRealTimers()
    })

    it('shows the model and tokens from the rollout, re-reading only when the file changes', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        const p = await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`)
        const fixedTime = new Date('2026-12-20T08:00:00Z')
        await fs.utimes(p, fixedTime, fixedTime)
        const svc = new UsageTrackerService()
        expect(await svc.computeCodexResumed(SESSION)).toEqual({ model: 'gpt-6.3-astra', ...EXPECTED.usage })

        // Same size and mtime: not re-read, even past the throttle (proved by
        // swapping the model in place without changing either).
        const raw = await fs.readFile(p, 'utf8')
        await fs.writeFile(p, raw.replace('gpt-6.3-astra', 'gpt-6.3-ASTRA'))
        await fs.utimes(p, fixedTime, fixedTime)
        vi.setSystemTime(Date.now() + 7_000)
        expect((await svc.computeCodexResumed(SESSION))?.model).toBe('gpt-6.3-astra')

        // The session moves on (e.g. a turn run by the server that hosts it).
        await fs.appendFile(p, JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.4-nova' } }) + '\n')
        vi.setSystemTime(Date.now() + 7_000)
        expect((await svc.computeCodexResumed(SESSION))?.model).toBe('gpt-6.4-nova')
    })

    it('no rollout found → null, and the miss is remembered for a while', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        const svc = new UsageTrackerService()
        expect(await svc.computeCodexResumed(SESSION)).toBeNull()
        // Rollout appears: within the lookup TTL the miss is still cached…
        await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`)
        vi.setSystemTime(Date.now() + 7_000)
        expect(await svc.computeCodexResumed(SESSION)).toBeNull()
        // …and finds it once the TTL is up.
        vi.setSystemTime(Date.now() + 31_000)
        expect((await svc.computeCodexResumed(SESSION))?.model).toBe('gpt-6.3-astra')
    })

    it('a newer revert segment replaces the cached path once the lookup TTL is up', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(uuidV7Millis(SESSION)! + 3600_000)
        await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`)
        const svc = new UsageTrackerService()
        expect((await svc.computeCodexResumed(SESSION))?.model).toBe('gpt-6.3-astra')
        const reverted = [ROLLOUT[0], JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-reverted' } })]
        await writeRollout(tmp, `rollout-2026-12-20T16-00-00-${SESSION}_01a29300-0000-7000-8000-000000000000.jsonl`, reverted)
        vi.setSystemTime(Date.now() + 31_000)
        expect((await svc.computeCodexResumed(SESSION))?.model).toBe('gpt-6.2-reverted')
    })

    it('a rollout with a model but no token total yet shows the model alone', async () => {
        await writeRollout(tmp, `rollout-2026-12-20T15-24-25-${SESSION}.jsonl`, [ROLLOUT[0], ROLLOUT[1]])
        expect(await new UsageTrackerService().computeCodexResumed(SESSION))
            .toEqual({ model: 'gpt-6.2-old', inTok: null, cacheReadTok: null, outTok: null })
    })
})
