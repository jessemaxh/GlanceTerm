import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'child_process'
import * as fs from 'fs/promises'
import * as fsSync from 'fs'
import * as os from 'os'
import * as path from 'path'

import {
    canAddNoDaemon,
    codexArgvHasNoDaemon,
    codexArgvSessionId,
    codexSupportsNoDaemon,
    parseCodexVersion,
    withCodexNoDaemon,
} from '../codex-routing'
import { HookAdapterRegistry } from '../hook-adapters/registry'
import { HookRuntimeService } from '../hook-runtime.service'
import {
    CodexTabInfo,
    HELD_CODEX_LINES_PER_SESSION,
    HELD_CODEX_SESSIONS_MAX,
    HookStatusFile,
    HookWatcherService,
    CODEX_BOUND_TTL_S,
    SHARED_CODEX_COLD_TAIL_BYTES,
    SHARED_CODEX_LOG,
    SHARED_CODEX_LOG_MAX_BYTES,
} from '../hook-watcher.service'
import { TabStatus } from '../tab-monitor'
import { AutoResumeHarness, makeTabState } from './auto-resume-harness'
import { probeCodexVersionOutput } from '../auto-resume.service'

/**
 * codex-cli 0.156+ attaches every interactive `codex` to one shared background
 * server, and hooks run inside that server with the environment it started
 * with — so GLANCETERM_TAB_ID on a hook line is the tab that STARTED the
 * server. Real case (2026-12-20): after an app restart, auto-resume typed
 * `codex resume 01a29256-…` into a tab; all 899 hook lines went to the log of
 * a tab that no longer existed and the tab never showed a status.
 *
 * The fix, pinned here:
 *   - our auto-resume adds `--no-daemon` when the installed codex knows it;
 *   - the handler marks where a codex hook ran (`codex_host`) and sends lines
 *     that cannot be trusted to a shared log;
 *   - the watcher routes shared lines by session id, bound only structurally
 *     (TUI argv `codex resume <id>`, or an in-process line) — never guessed.
 */

// ── Fixture: real codex hook lines (anonymized) ─────────────────────────────
// From a real ~/.glanceterm/hooks/<dead-tab>.log written by codex-cli 0.179.0
// through its shared server. Paths anonymized; `ts` is rebased to "now" by
// fixtureLine so the lines are fresh for the watcher.
const DEAD_TAB = '3f3c5171-afeb-4a05-ba8a-761c33b6c079'
const SESSION = '01a29256-674e-7262-b5b6-eab0eac425c1'
const FIXTURE: Record<string, unknown>[] = [
    { tab_id: DEAD_TAB, agent: 'codex', event: 'SessionStart', matcher: '', tool_name: '', session_id: SESSION, cwd: '/Users/dev/work/proj', transcript_path: '/Users/dev/.codex/sessions/2026/12/20/rollout-2026-12-20T15-24-25-01a29256-674e-7262-b5b6-eab0eac425c1.jsonl', ts: 1797751504, bg: 0, interrupted: 0, agent_id: '', agent_type: '', spawn_agent_id: '', resumed_agent_id: '', monitor_task_id: '', monitor_timeout_ms: 0, stop_task_id: '', model: 'gpt-6.3-astra', auto_approved: 0, source: 'startup', sm_result: '', claude_pid: '' },
    { tab_id: DEAD_TAB, agent: 'codex', event: 'UserPromptSubmit', matcher: '', tool_name: '', session_id: SESSION, cwd: '/Users/dev/work/proj', transcript_path: '/Users/dev/.codex/sessions/2026/12/20/rollout-2026-12-20T15-24-25-01a29256-674e-7262-b5b6-eab0eac425c1.jsonl', ts: 1797751504, bg: 0, interrupted: 0, agent_id: '', agent_type: '', spawn_agent_id: '', resumed_agent_id: '', monitor_task_id: '', monitor_timeout_ms: 0, stop_task_id: '', model: 'gpt-6.3-astra', auto_approved: 0, source: '', sm_result: '', claude_pid: '' },
    { tab_id: DEAD_TAB, agent: 'codex', event: 'PreToolUse', matcher: '', tool_name: 'Bash', session_id: SESSION, cwd: '/Users/dev/work/proj', transcript_path: '/Users/dev/.codex/sessions/2026/12/20/rollout-2026-12-20T15-24-25-01a29256-674e-7262-b5b6-eab0eac425c1.jsonl', ts: 1797751512, bg: 0, interrupted: 0, agent_id: '', agent_type: '', spawn_agent_id: '', resumed_agent_id: '', monitor_task_id: '', monitor_timeout_ms: 0, stop_task_id: '', model: 'gpt-6.3-astra', auto_approved: 0, source: '', sm_result: '', claude_pid: '' },
    { tab_id: DEAD_TAB, agent: 'codex', event: 'PostToolUse', matcher: '', tool_name: 'Bash', session_id: SESSION, cwd: '/Users/dev/work/proj', transcript_path: '/Users/dev/.codex/sessions/2026/12/20/rollout-2026-12-20T15-24-25-01a29256-674e-7262-b5b6-eab0eac425c1.jsonl', ts: 1797751513, bg: 0, interrupted: 0, agent_id: '', agent_type: '', spawn_agent_id: '', resumed_agent_id: '', monitor_task_id: '', monitor_timeout_ms: 0, stop_task_id: '', model: 'gpt-6.3-astra', auto_approved: 0, source: '', sm_result: '', claude_pid: '' },
    { tab_id: DEAD_TAB, agent: 'codex', event: 'Stop', matcher: '', tool_name: '', session_id: SESSION, cwd: '/Users/dev/work/proj', transcript_path: '/Users/dev/.codex/sessions/2026/12/20/rollout-2026-12-20T15-24-25-01a29256-674e-7262-b5b6-eab0eac425c1.jsonl', ts: 1797751696, bg: 0, interrupted: 0, agent_id: '', agent_type: '', spawn_agent_id: '', resumed_agent_id: '', monitor_task_id: '', monitor_timeout_ms: 0, stop_task_id: '', model: 'gpt-6.3-astra', auto_approved: 0, source: '', sm_result: '', claude_pid: '' },
]
const FIX_START = FIXTURE[0].ts as number

/** Fixture line `i` with `ts` rebased so the first line is `now`
 *  (relative spacing kept), as the new handler writes it, plus overrides. */
function fixtureLine (i: number, extra: Record<string, unknown> = {}): string {
    const now = Math.floor(Date.now() / 1000)
    const base = FIXTURE[i]
    return JSON.stringify({
        ...base,
        ts: now + ((base.ts as number) - FIX_START),
        codex_host: 'daemon',
        ...extra,
    }) + '\n'
}
const ALL = [0, 1, 2, 3, 4]
const fixtureLines = (extra: Record<string, unknown> = {}, idx = ALL): string => idx.map(i => fixtureLine(i, extra)).join('')

const TAB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TAB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TAB_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER_SESSION = '01a2993b-fc4f-7ae1-b732-13a18baefa3d'

// ── Pure argv / version helpers ─────────────────────────────────────────────

describe('codexArgvSessionId — session named by the TUI argv words', () => {
    it('reads `codex resume <id>` with options before or after the subcommand', () => {
        expect(codexArgvSessionId(`codex resume ${SESSION}`)).toBe(SESSION)
        expect(codexArgvSessionId(`/usr/local/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex resume ${SESSION} --no-daemon`)).toBe(SESSION)
        expect(codexArgvSessionId(`codex -c model="x" -m gpt resume --all ${SESSION}`)).toBe(SESSION)
        expect(codexArgvSessionId(`node /usr/local/bin/codex.js resume ${SESSION}`)).toBe(SESSION)
        expect(codexArgvSessionId(`node /usr/local/bin/codex resume ${SESSION}`)).toBe(SESSION)
    })

    it('binds nothing for a fresh codex, a picker, --last, a fork or a non-id', () => {
        expect(codexArgvSessionId('codex')).toBeNull()
        expect(codexArgvSessionId('codex resume')).toBeNull()
        expect(codexArgvSessionId('codex resume --last')).toBeNull()
        expect(codexArgvSessionId('codex resume my-thread-name')).toBeNull()
        // A fork runs a NEW session; the id names the original conversation.
        expect(codexArgvSessionId(`codex fork ${SESSION}`)).toBeNull()
        // An option value is not the subcommand.
        expect(codexArgvSessionId(`codex -m resume ${SESSION}`)).toBeNull()
        // A prompt that merely mentions the words.
        expect(codexArgvSessionId(`codex fix resume ${SESSION}`)).toBeNull()
        // Not codex.
        expect(codexArgvSessionId(`claude --resume ${SESSION}`)).toBeNull()
        expect(codexArgvSessionId(`/bin/zsh -c codex resume ${SESSION}`)).toBeNull()
        expect(codexArgvSessionId(null)).toBeNull()
    })

    it('sees --no-daemon only as an argv word of codex', () => {
        expect(codexArgvHasNoDaemon(`codex resume ${SESSION} --no-daemon`)).toBe(true)
        expect(codexArgvHasNoDaemon('codex --no-daemon')).toBe(true)
        expect(codexArgvHasNoDaemon('codex')).toBe(false)
        expect(codexArgvHasNoDaemon('vim --no-daemon')).toBe(false)
    })
})

describe('codex --no-daemon capability by version', () => {
    it('parses the version line out of shell noise', () => {
        expect(parseCodexVersion('codex-cli 0.179.0\n')).toEqual({ major: 0, minor: 179, patch: 0, prerelease: '' })
        expect(parseCodexVersion('Welcome!\nnvm: using node 22\ncodex-cli 0.156.0-alpha.3\n')).toEqual({ major: 0, minor: 156, patch: 0, prerelease: 'alpha.3' })
        expect(parseCodexVersion('the codex-cli 0.179.0 is great')).toBeNull()
        expect(parseCodexVersion('zsh: command not found: codex')).toBeNull()
        expect(parseCodexVersion('')).toBeNull()
        expect(parseCodexVersion(null)).toBeNull()
    })

    it('supports it from 0.156.0 on; unknown and older versions do not', () => {
        const v = (s: string) => parseCodexVersion(`codex-cli ${s}`)
        expect(codexSupportsNoDaemon(v('0.179.0'))).toBe(true)
        expect(codexSupportsNoDaemon(v('0.156.0'))).toBe(true)
        expect(codexSupportsNoDaemon(v('0.156.1'))).toBe(true)
        expect(codexSupportsNoDaemon(v('1.0.0'))).toBe(true)
        expect(codexSupportsNoDaemon(v('0.155.9'))).toBe(false)
        expect(codexSupportsNoDaemon(v('0.156.0-alpha.1'))).toBe(false)
        expect(codexSupportsNoDaemon(v('0.99.0'))).toBe(false)
        expect(codexSupportsNoDaemon(null)).toBe(false)
    })

    it('adds the flag only to a root / resume / fork codex command that lacks it', () => {
        expect(withCodexNoDaemon(`codex resume ${SESSION}`, true)).toBe(`codex resume ${SESSION} --no-daemon`)
        expect(withCodexNoDaemon('codex', true)).toBe('codex --no-daemon')
        expect(withCodexNoDaemon('codex --model gpt-5', true)).toBe('codex --model gpt-5 --no-daemon')
        expect(withCodexNoDaemon(`codex resume ${SESSION}`, false)).toBe(`codex resume ${SESSION}`)
        expect(canAddNoDaemon(`codex resume ${SESSION} --no-daemon`)).toBe(false)
        expect(canAddNoDaemon('codex --remote ws://x')).toBe(false)
        expect(canAddNoDaemon('codex queue hello')).toBe(false)
        expect(canAddNoDaemon('codex exec hello')).toBe(false)
        expect(canAddNoDaemon(`claude --resume ${SESSION}`)).toBe(false)
    })
})

// ── Auto-resume replay ──────────────────────────────────────────────────────

describe('auto-resume adds --no-daemon to its own codex replay, by version', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    async function replay (versionOutput: string | null, command: string): Promise<{ sent: string[], probes: number }> {
        const h = new AutoResumeHarness()
        h.codexVersionOutput = versionOutput
        const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: command })
        const svc = h.start()
        let probes = 0
        const real = svc.codexVersionProbe
        svc.codexVersionProbe = async cwd => { probes++; return real(cwd) }
        h.emitTick([makeTabState(a, { cwd: '/repo' })])
        await h.advance(3000)
        return { sent: a.sentInputs, probes }
    }

    it('adds it when codex is new enough', async () => {
        const r = await replay('codex-cli 0.179.0\n', `codex resume ${SESSION}`)
        expect(r.sent).toEqual([`codex resume ${SESSION} --no-daemon\r`])
    })

    it('does not add it for a codex older than 0.156.0', async () => {
        const r = await replay('codex-cli 0.155.0\n', `codex resume ${SESSION}`)
        expect(r.sent).toEqual([`codex resume ${SESSION}\r`])
    })

    it('does not add it when the version cannot be determined', async () => {
        expect((await replay(null, `codex resume ${SESSION}`)).sent).toEqual([`codex resume ${SESSION}\r`])
        expect((await replay('zsh: command not found: codex\n', `codex resume ${SESSION}`)).sent).toEqual([`codex resume ${SESSION}\r`])
    })

    it('leaves non-codex commands alone and never probes for them', async () => {
        const r = await replay('codex-cli 0.179.0\n', 'claude --resume abc')
        expect(r.sent).toEqual(['claude --resume abc\r'])
        expect(r.probes).toBe(0)
    })

    it('probes once per cwd per app run, in that cwd', async () => {
        const h = new AutoResumeHarness()
        const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: `codex resume ${SESSION}` })
        const b = h.addTab({ restored: 'preexisting', resumeCommand: `codex resume ${OTHER_SESSION}` })
        const c = h.addTab({ restored: 'preexisting', resumeCommand: 'codex' })
        const svc = h.start()
        const cwds: (string | null)[] = []
        svc.codexVersionProbe = async cwd => {
            cwds.push(cwd)
            return { output: cwd === '/old' ? 'codex-cli 0.150.0\n' : 'codex-cli 0.179.0\n', failed: false }
        }
        h.emitTick([makeTabState(a, { cwd: '/repo' }), makeTabState(b, { cwd: '/repo' }), makeTabState(c, { cwd: '/old' })])
        await h.advance(3000)
        expect(a.sentInputs).toEqual([`codex resume ${SESSION} --no-daemon\r`])
        expect(b.sentInputs).toEqual([`codex resume ${OTHER_SESSION} --no-daemon\r`])
        expect(c.sentInputs).toEqual(['codex\r'])
        expect(cwds.sort()).toEqual(['/old', '/repo'])
    })

    it('a probe that timed out or failed is not cached: the next replay probes again (bounded)', async () => {
        const h = new AutoResumeHarness()
        const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: `codex resume ${SESSION}` })
        const svc = h.start()
        const results = [{ output: null, failed: true }, { output: 'codex-cli 0.179.0\n', failed: false }]
        let probes = 0
        svc.codexVersionProbe = async () => results[Math.min(probes++, 1)]
        const p = svc as unknown as { codexSupportsNoDaemon (cwd: string | null): Promise<boolean> }
        expect(await p.codexSupportsNoDaemon('/repo')).toBe(false)
        expect(await p.codexSupportsNoDaemon('/repo')).toBe(true)
        expect(await p.codexSupportsNoDaemon('/repo')).toBe(true)
        expect(probes).toBe(2)
        // Bounded: a cwd whose probe keeps failing stops being probed.
        let fails = 0
        svc.codexVersionProbe = async () => { fails++; return { output: null, failed: true } }
        for (let i = 0; i < 6; i++) await p.codexSupportsNoDaemon('/broken')
        expect(fails).toBe(3)
        void a
    })

    it('a probe that never answers resolves as "no flag" after the hard timeout', async () => {
        const h = new AutoResumeHarness()
        const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: `codex resume ${SESSION}` })
        const svc = h.start()
        svc.codexVersionProbe = () => new Promise(() => { /* never */ })
        h.emitTick([makeTabState(a, { cwd: '/repo' })])
        await h.advance(20_000)
        expect(a.sentInputs).toEqual([`codex resume ${SESSION}\r`])
    })

    it('a second schedule while the first waits on the probe types the command once', async () => {
        const h = new AutoResumeHarness()
        const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: `codex resume ${SESSION}` })
        const svc = h.start()
        let release: (r: { output: string | null, failed: boolean }) => void = () => {}
        svc.codexVersionProbe = () => new Promise(r => { release = r })
        const state = makeTabState(a, { cwd: '/repo' })
        const sched = svc as unknown as { scheduleResume (s: unknown, c: string): void }
        sched.scheduleResume(state, `codex resume ${SESSION}`)
        await h.advance(2500)   // first timer fired; waiting on the probe
        sched.scheduleResume(state, `codex resume ${SESSION}`)
        await h.advance(2500)   // second timer fired too
        release({ output: 'codex-cli 0.179.0\n', failed: false })
        await h.advance(100)
        expect(a.sentInputs).toEqual([`codex resume ${SESSION} --no-daemon\r`])
    })
})

const describePosixProbe = process.platform === 'win32' ? describe.skip : describe

describePosixProbe('probeCodexVersionOutput — never hangs', () => {
    let dir: string
    let oldShell: string | undefined
    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'glanceterm-probe-'))
        oldShell = process.env.SHELL
    })
    afterEach(async () => {
        process.env.SHELL = oldShell
        await fs.rm(dir, { recursive: true, force: true })
    })

    it('answers when the shell exits even if a background child still holds stdout', async () => {
        const sh = path.join(dir, 'fake-shell')
        await fs.writeFile(sh, '#!/bin/sh\necho "rc noise"\npwd\necho "codex-cli 0.179.0"\nsleep 3 &\nexit 0\n', { mode: 0o755 })
        process.env.SHELL = sh
        const started = Date.now()
        const r = await probeCodexVersionOutput(dir, 5000)
        expect(Date.now() - started).toBeLessThan(2500)
        expect(r.failed).toBe(false)
        expect(parseCodexVersion(r.output)).toMatchObject({ minor: 179 })
        // Ran in the given cwd.
        expect(r.output).toContain(await fs.realpath(dir))
    })

    it('times out, kills the process group and reports failure', async () => {
        const sh = path.join(dir, 'fake-shell')
        const marker = path.join(dir, 'child.pid')
        await fs.writeFile(sh, `#!/bin/sh\nsleep 30 &\necho $! > ${marker}\nwait\n`, { mode: 0o755 })
        process.env.SHELL = sh
        const r = await probeCodexVersionOutput(dir, 3000)
        expect(r).toEqual({ output: null, failed: true })
        await new Promise(res => setTimeout(res, 100))
        const pid = Number((await fs.readFile(marker, 'utf8')).trim())
        expect(() => process.kill(pid, 0)).toThrow()
    })
})

// ── Real sh handler ─────────────────────────────────────────────────────────

let oldHome: string | undefined
let oldUserProfile: string | undefined
let tempHome: string

beforeEach(async () => {
    oldHome = process.env.HOME
    oldUserProfile = process.env.USERPROFILE
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'glanceterm-codex-daemon-'))
    process.env.HOME = tempHome
    process.env.USERPROFILE = tempHome
})

afterEach(async () => {
    process.env.HOME = oldHome
    process.env.USERPROFILE = oldUserProfile
    await fs.rm(tempHome, { recursive: true, force: true })
})

/**
 * Run the real handler as codex does — as a child of a process whose argv is
 * `codex <codexArgs…>`. `exec -a codex` gives a bash that argv; its
 * `-c '$HOOKCMD;:'` script (one word, so `ps` shows argv words intact, and
 * `-c` is a value option the handler skips just as codex's own `-c k=v`)
 * starts the handler as its child. `codexArgs` null = no codex ancestor.
 */
async function runHandlerUnder (
    runtime: HookRuntimeService,
    codexArgs: string[] | null,
    payload: unknown,
    env: Record<string, string | undefined>,
    agent = 'codex',
): Promise<string> {
    const childEnv: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && k !== 'GLANCETERM_TAB_ID' && k !== 'CLAUDE_PID') childEnv[k] = v
    }
    childEnv.HOME = tempHome
    for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete childEnv[k]
        else childEnv[k] = v
    }
    childEnv.HOOKCMD = `${runtime.shHandlerPath} ${agent}`
    const [file, args] = codexArgs
        ? ['/bin/bash', ['-c', 'exec -a codex /bin/bash -c \'$HOOKCMD;:\' "$@"', 'outer', ...codexArgs]]
        : [runtime.shHandlerPath, [agent]]
    return await new Promise((resolve, reject) => {
        const child = spawn(file, args, { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', c => { stdout += c })
        child.stderr.on('data', c => { stderr += c })
        child.on('error', reject)
        child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}: ${stderr}`)))
        child.stdin.end(JSON.stringify(payload))
    })
}

async function readLines (file: string): Promise<Record<string, unknown>[]> {
    try {
        const raw = await fs.readFile(file, 'utf8')
        return raw.split('\n').filter(Boolean).map(l => JSON.parse(l))
    } catch {
        return []
    }
}

const describePosix = process.platform === 'win32' ? describe.skip : describe

describePosix('real sh handler — codex_host and the shared codex log', () => {
    const payload = { hook_event_name: 'PreToolUse', session_id: SESSION, cwd: '/tmp/p', tool_name: 'Bash', model: 'gpt' }

    it('marks a hook run by the shared server as daemon and writes it to the shared log', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        await runHandlerUnder(runtime, ['app-server', '--listen', 'unix://x'], payload, { GLANCETERM_TAB_ID: TAB_A })
        const shared = await readLines(path.join(runtime.stateDir, SHARED_CODEX_LOG))
        expect(shared).toHaveLength(1)
        expect(shared[0]).toMatchObject({ tab_id: TAB_A, agent: 'codex', event: 'PreToolUse', session_id: SESSION, codex_host: 'daemon' })
        expect(await readLines(path.join(runtime.stateDir, `${TAB_A}.log`))).toEqual([])
    })

    it('reads past codex options before the subcommand, like the real daemon argv', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        await runHandlerUnder(runtime, ['-c', 'features.x=true', 'app-server', '--analytics-default-enabled'], payload, { GLANCETERM_TAB_ID: TAB_A })
        expect((await readLines(path.join(runtime.stateDir, SHARED_CODEX_LOG)))[0]).toMatchObject({ codex_host: 'daemon' })
    })

    it('marks a hook run by the TUI itself as inproc and keeps it in the tab log', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        await runHandlerUnder(runtime, ['resume', SESSION, '--no-daemon'], payload, { GLANCETERM_TAB_ID: TAB_A })
        const own = await readLines(path.join(runtime.stateDir, `${TAB_A}.log`))
        expect(own).toHaveLength(1)
        expect(own[0]).toMatchObject({ tab_id: TAB_A, codex_host: 'inproc' })
        expect(await readLines(path.join(runtime.stateDir, SHARED_CODEX_LOG))).toEqual([])
    })

    it('an option value that reads app-server is skipped, not taken as the subcommand', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        await runHandlerUnder(runtime, ['--model', 'app-server', 'resume', SESSION], payload, { GLANCETERM_TAB_ID: TAB_A })
        expect((await readLines(path.join(runtime.stateDir, `${TAB_A}.log`)))[0]).toMatchObject({ codex_host: 'inproc' })
    })

    it('leaves codex_host empty with no codex ancestor (tab log, as before)', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        await runHandlerUnder(runtime, null, payload, { GLANCETERM_TAB_ID: TAB_A })
        expect((await readLines(path.join(runtime.stateDir, `${TAB_A}.log`)))[0]).toMatchObject({ codex_host: '' })
    })

    it('keeps a codex line with no tab id in the shared log, and grants nothing for it', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        await fs.writeFile(path.join(runtime.root, 'auto-approve.flag'), '1')
        const stdout = await runHandlerUnder(runtime, ['app-server'],
            { ...payload, hook_event_name: 'PermissionRequest' }, { GLANCETERM_TAB_ID: undefined })
        expect(stdout).toBe('')
        const shared = await readLines(path.join(runtime.stateDir, SHARED_CODEX_LOG))
        expect(shared[0]).toMatchObject({ tab_id: '', event: 'PermissionRequest', auto_approved: 0, codex_host: 'daemon' })
    })

    it('still drops a non-codex line with no tab id', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        await runHandlerUnder(runtime, null, payload, { GLANCETERM_TAB_ID: undefined }, 'claude')
        expect(await fs.readdir(runtime.stateDir)).toEqual([])
    })

    it('a shared-server PermissionRequest is granted only for a session bound to a tab, under that tab', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        await fs.writeFile(path.join(runtime.root, 'auto-approve.flag'), '1')
        const perm = { ...payload, hook_event_name: 'PermissionRequest' }
        // Unbound session (e.g. a codex in Terminal.app attached to the server
        // a GlanceTerm tab started): no grant, logged as not auto-approved.
        expect(await runHandlerUnder(runtime, ['app-server'], perm, { GLANCETERM_TAB_ID: TAB_A })).toBe('')
        // Bound to TAB_B by the watcher.
        const boundDir = path.join(runtime.stateDir, 'codex-bound')
        await fs.mkdir(boundDir, { recursive: true })
        const future = Math.floor(Date.now() / 1000) + 120
        await fs.writeFile(path.join(boundDir, SESSION), `${TAB_B} ${future}`)
        const out = await runHandlerUnder(runtime, ['app-server'], perm, { GLANCETERM_TAB_ID: TAB_A })
        expect(out).toContain('"behavior":"allow"')
        const audit = await fs.readFile(path.join(runtime.root, 'auto-approve.log'), 'utf8')
        expect(audit.trim().split('\t')[1]).toBe(TAB_B)
        // Also when the server has no tab id at all.
        expect(await runHandlerUnder(runtime, ['app-server'], perm, { GLANCETERM_TAB_ID: undefined })).toContain('"behavior":"allow"')
        const shared = await readLines(path.join(runtime.stateDir, SHARED_CODEX_LOG))
        expect(shared.map(l => l.auto_approved)).toEqual([0, 1, 1])
        // An expired file, a malformed file, or a session id that is not a
        // plain word grants nothing.
        await fs.writeFile(path.join(boundDir, SESSION), `${TAB_B} ${future - 3600}`)
        expect(await runHandlerUnder(runtime, ['app-server'], perm, { GLANCETERM_TAB_ID: TAB_A })).toBe('')
        await fs.writeFile(path.join(boundDir, SESSION), 'garbage')
        expect(await runHandlerUnder(runtime, ['app-server'], perm, { GLANCETERM_TAB_ID: TAB_A })).toBe('')
        await fs.writeFile(path.join(runtime.stateDir, 'x'), `${TAB_B} ${future}`)
        expect(await runHandlerUnder(runtime, ['app-server'], { ...perm, session_id: '../x' }, { GLANCETERM_TAB_ID: TAB_A })).toBe('')
        // An in-process codex hook is granted under its own tab as before.
        expect(await runHandlerUnder(runtime, ['resume', SESSION, '--no-daemon'], perm, { GLANCETERM_TAB_ID: TAB_A })).toContain('"behavior":"allow"')
    })

    it('the handler rotates the shared log past its cap', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        const shared = path.join(runtime.stateDir, SHARED_CODEX_LOG)
        await fs.writeFile(shared, Buffer.alloc(SHARED_CODEX_LOG_MAX_BYTES + 10, 0x0a))
        await runHandlerUnder(runtime, ['app-server'], payload, { GLANCETERM_TAB_ID: TAB_A })
        expect((await fs.stat(`${shared}.1`)).size).toBeGreaterThan(SHARED_CODEX_LOG_MAX_BYTES)
        await expect(fs.stat(shared)).rejects.toThrow()
        await runHandlerUnder(runtime, ['app-server'], payload, { GLANCETERM_TAB_ID: TAB_A })
        expect(await readLines(shared)).toHaveLength(1)
    })

    it('the PowerShell handler writes the same field and shared-log routing', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        const ps1 = await fs.readFile(runtime.ps1HandlerPath, 'utf8')
        expect(ps1).toContain('codex_host      = $codexHost')
        expect(ps1).toContain('if ($subCmd -ceq "app-server") { "daemon" } else { "inproc" }')
        expect(ps1).toContain('$outPath = Join-Path $stateDir "codex-daemon.log"')
        expect(ps1).toContain('if (-not $tabId -and $Agent -ne "codex")')
        expect(ps1).toContain("-split '[\\\\/]'")
        expect(ps1).toContain(`'"[^"]*"|\\S+'`)
        expect(ps1).toContain('if ($grantTab -and ($Agent -eq "claude" -or $Agent -eq "codex")')
        expect(ps1).toContain("$sid -cmatch '^[A-Za-z0-9_-]{1,128}$'")
        expect(ps1).toContain('$tabId = $grantTab')
        // One process-table query, not one per level.
        expect(ps1.match(/Get-CimInstance/g)).toHaveLength(1)
    })
})

/**
 * Bracket balance of the generated PowerShell handler, outside strings and
 * comments. A stray ')' (as in the first version of this change) makes every
 * Windows hook fail to parse, for every agent.
 */
function psBalance (src: string): string | null {
    const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
    const stack: { c: string, line: number }[] = []
    let line = 1
    let i = 0
    while (i < src.length) {
        const c = src[i]
        if (c === '\n') { line++; i++; continue }
        if (c === '<' && src[i + 1] === '#') { const e = src.indexOf('#>', i + 2); i = e < 0 ? src.length : e + 2; continue }
        if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue }
        if (c === '`') { i += 2; continue }
        if (c === "'") {
            i++
            while (i < src.length) {
                if (src[i] === "'" && src[i + 1] === "'") { i += 2; continue }
                if (src[i] === "'") break
                if (src[i] === '\n') line++
                i++
            }
            i++
            continue
        }
        if (c === '"') {
            // Double-quoted: skip text, but a $( … ) subexpression is code.
            i++
            while (i < src.length && src[i] !== '"') {
                if (src[i] === '`') { i += 2; continue }
                if (src[i] === '\n') line++
                i++
            }
            i++
            continue
        }
        if (c === '(' || c === '[' || c === '{') stack.push({ c, line })
        else if (c === ')' || c === ']' || c === '}') {
            const top = stack.pop()
            if (!top || top.c !== pairs[c]) return `unbalanced '${c}' at line ${line}`
        }
        i++
    }
    return stack.length ? `unclosed '${stack[stack.length - 1].c}' from line ${stack[stack.length - 1].line}` : null
}

describe('generated PowerShell handler parses', () => {
    it('has balanced brackets outside strings and comments', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        const ps1 = await fs.readFile(runtime.ps1HandlerPath, 'utf8')
        expect(psBalance(ps1)).toBeNull()
        // The checker itself catches the bug that shipped in the first version.
        expect(psBalance('if ($a -and ($b -or $c) -and $d)) { x }')).not.toBeNull()
    })

    const pwsh = ['/usr/local/bin/pwsh', '/opt/homebrew/bin/pwsh', '/usr/bin/pwsh', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe']
        .find(p => { try { return fsSync.statSync(p).isFile() } catch { return false } })
    const itPwsh = pwsh ? it : it.skip
    itPwsh('is accepted by the PowerShell parser', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        const script = `$e = $null; $t = $null; [System.Management.Automation.Language.Parser]::ParseFile('${runtime.ps1HandlerPath}', [ref]$t, [ref]$e) | Out-Null; if ($e.Count) { $e | ForEach-Object { $_.ToString() }; exit 1 }`
        const out = await new Promise<{ code: number | null, text: string }>(resolve => {
            const ch = spawn(pwsh!, ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'] })
            let text = ''
            ch.stdout.on('data', c => { text += c })
            ch.stderr.on('data', c => { text += c })
            ch.on('close', code => resolve({ code, text }))
        })
        expect(out.text).toBe('')
        expect(out.code).toBe(0)
    })
})

// ── Watcher routing ─────────────────────────────────────────────────────────

interface Internals {
    ingest (p: string): Promise<void>
    heldCodexLines: Map<string, HookStatusFile[]>
    sharedCodexOffset: number
    inprocCodexSession: Map<string, { tabId: string, pid: number | null }>
    codexBoundSync: Promise<void>
    startupTs: number
}

async function makeWatcher (): Promise<{ runtime: HookRuntimeService, watcher: HookWatcherService, shared: string, w: Internals }> {
    const runtime = new HookRuntimeService()
    await runtime.ensureReady()
    const watcher = new HookWatcherService(new HookAdapterRegistry(), runtime)
    // Let start() finish (watcher attached, cold load done) before we drive it.
    await new Promise(r => setTimeout(r, 50))
    // Drive every read by hand: no fs.watch / 1 s poll / 30 s rescan racing the test.
    const timers = watcher as unknown as { pollTimer: NodeJS.Timeout | null, rescanTimer: NodeJS.Timeout | null, watcher: { close (): void } | null }
    if (timers.pollTimer) clearInterval(timers.pollTimer)
    if (timers.rescanTimer) clearInterval(timers.rescanTimer)
    timers.watcher?.close()
    timers.pollTimer = null
    timers.rescanTimer = null
    timers.watcher = null
    return { runtime, watcher, shared: path.join(runtime.stateDir, SHARED_CODEX_LOG), w: watcher as unknown as Internals }
}

/** One TabMonitor tick: the codex tabs (argv, pid) and the live tab set. */
function tick (watcher: HookWatcherService, live: string[], codexArgv: Record<string, string | [string, number]>): void {
    const tabs = new Map<string, CodexTabInfo>()
    for (const [tabId, v] of Object.entries(codexArgv)) {
        const [argv, pid] = Array.isArray(v) ? v : [v, 1000]
        tabs.set(tabId, { sessionId: codexArgvSessionId(argv), inProcess: codexArgvHasNoDaemon(argv), pid })
    }
    watcher.setCodexTabs(tabs)
    watcher.retainOnly(new Set(live))
}

async function settle (w: Internals, shared: string): Promise<void> {
    await w.ingest(shared)
    await new Promise(r => setTimeout(r, 30))
    await w.ingest(shared)
}

const now = (): number => Math.floor(Date.now() / 1000)

describe('HookWatcher — shared codex log routed by session id', () => {
    it('real case: a line naming a dead tab reaches the tab whose TUI argv is `codex resume <id>`', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            await fs.writeFile(shared, fixtureLines())
            tick(watcher, [TAB_B], { [TAB_B]: `/usr/local/bin/codex resume ${SESSION}` })
            await settle(w, shared)
            const snap = watcher.getStatus(TAB_B)
            expect(snap).toMatchObject({ tool: 'codex', status: TabStatus.Idle, sessionId: SESSION, model: 'gpt-6.3-astra', cwd: '/Users/dev/work/proj' })
            expect(watcher.getStatus(DEAD_TAB)).toBeNull()
            await fs.appendFile(shared, fixtureLine(2, { ts: now() + 400 }))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Working)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('a line with no tab id at all is routed the same way', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            await fs.writeFile(shared, fixtureLines({ tab_id: '' }, [0, 1, 2]))
            tick(watcher, [TAB_B], { [TAB_B]: `codex resume ${SESSION}` })
            await settle(w, shared)
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Working)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('a tab running its resumed codex in-process takes no shared lines (its own come through its own log)', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            await fs.writeFile(shared, fixtureLines({}, [0, 2]))
            tick(watcher, [TAB_B], { [TAB_B]: `codex resume ${SESSION} --no-daemon` })
            await settle(w, shared)
            expect(watcher.getStatus(TAB_B)).toBeNull()
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('no guessing: an unbound line naming a dead tab gives no tab a status — not even the only codex tab', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            await fs.writeFile(shared, fixtureLines())
            tick(watcher, [TAB_A, TAB_B], { [TAB_A]: 'codex' })
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toBeNull()
            expect(watcher.getStatus(TAB_B)).toBeNull()
            expect(watcher.getStatus(DEAD_TAB)).toBeNull()
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('no guessing: two plain codex tabs — B\'s lines carry A\'s tab id (A started the server) and reach neither', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A, TAB_B], { [TAB_A]: ['codex', 1001], [TAB_B]: ['codex', 1002] })
            await fs.writeFile(shared,
                fixtureLine(2, { tab_id: TAB_A, session_id: OTHER_SESSION }) +
                fixtureLine(2, { tab_id: TAB_A }))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toBeNull()
            expect(watcher.getStatus(TAB_B)).toBeNull()
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('an in-process line binds its session to its tab; later shared lines of that session follow it', async () => {
        const { runtime, watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A], { [TAB_A]: ['codex', 4242] })
            const own = path.join(runtime.stateDir, `${TAB_A}.log`)
            await fs.writeFile(own, fixtureLine(0, { tab_id: TAB_A, codex_host: 'inproc' }))
            await w.ingest(own)
            expect(watcher.getStatus(TAB_A)?.sessionId).toBe(SESSION)
            expect(w.inprocCodexSession.get(SESSION)).toEqual({ tabId: TAB_A, pid: 4242 })
            expect(watcher.isCodexSessionInProcess(TAB_A, SESSION)).toBe(true)
            expect(watcher.isCodexSessionInProcess(TAB_B, SESSION)).toBe(false)
            expect(watcher.isCodexSessionInProcess(TAB_A, OTHER_SESSION)).toBe(false)
            await fs.writeFile(shared, fixtureLines({}, [1, 2]))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)?.status).toBe(TabStatus.Working)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('the in-process binding ends when the tab\'s codex pid changes or codex is gone', async () => {
        const { runtime, watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A], { [TAB_A]: ['codex', 4242] })
            const own = path.join(runtime.stateDir, `${TAB_A}.log`)
            await fs.writeFile(own, fixtureLine(0, { tab_id: TAB_A, codex_host: 'inproc' }))
            await w.ingest(own)
            tick(watcher, [TAB_A], { [TAB_A]: ['codex', 5555] })   // a new codex in the tab
            expect(w.inprocCodexSession.has(SESSION)).toBe(false)
            expect(watcher.isCodexSessionInProcess(TAB_A, SESSION)).toBe(false)
            await fs.writeFile(shared, fixtureLine(2))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)?.status).toBe(TabStatus.Idle)   // still the SessionStart
            // …and when codex is gone from the tab.
            await fs.appendFile(own, fixtureLine(1, { tab_id: TAB_A, codex_host: 'inproc' }))
            await w.ingest(own)
            expect(w.inprocCodexSession.get(SESSION)?.pid).toBe(5555)
            tick(watcher, [TAB_A], {})
            expect(w.inprocCodexSession.has(SESSION)).toBe(false)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('two codex tabs resumed on different sessions never cross', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A, TAB_B], {
                [TAB_A]: `codex resume ${SESSION}`,
                [TAB_B]: `codex resume ${OTHER_SESSION}`,
            })
            await fs.writeFile(shared,
                fixtureLine(2, { tab_id: TAB_A }) +
                fixtureLine(4, { tab_id: TAB_A, session_id: OTHER_SESSION }))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toMatchObject({ sessionId: SESSION, status: TabStatus.Working })
            expect(watcher.getStatus(TAB_B)).toMatchObject({ sessionId: OTHER_SESSION, status: TabStatus.Idle })
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('a bound line goes to the bound tab even when its tab_id names another open codex tab', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_B, TAB_C], { [TAB_B]: `codex resume ${SESSION}`, [TAB_C]: 'codex' })
            await fs.writeFile(shared, fixtureLines({ tab_id: TAB_C }, [0, 2]))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Working)
            expect(watcher.getStatus(TAB_C)).toBeNull()
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('restart: lines from before the app started are never delivered — auto-resumed or not', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            const before = Math.floor(w.startupTs / 1000) - 60
            await fs.writeFile(shared,
                fixtureLine(2, { ts: before }) +
                fixtureLine(2, { ts: before, session_id: OTHER_SESSION }))
            tick(watcher, [TAB_A, TAB_B], {
                [TAB_A]: `codex resume ${SESSION}`, // user-typed, shared server
                [TAB_B]: `codex resume ${OTHER_SESSION} --no-daemon`, // our auto-resume
            })
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toBeNull()
            expect(watcher.getStatus(TAB_B)).toBeNull()
            expect(w.heldCodexLines.size).toBe(0)
            await fs.appendFile(shared, fixtureLine(2))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)?.status).toBe(TabStatus.Working)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('a line read before the binding is seen is held and delivered once the argv binds it', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_B], {})
            await fs.writeFile(shared, fixtureLines({}, [0, 1, 2]))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_B)).toBeNull()
            expect(w.heldCodexLines.get(SESSION)).toHaveLength(3)
            tick(watcher, [TAB_B], { [TAB_B]: `codex resume ${SESSION}` })
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Working)
            expect(w.heldCodexLines.size).toBe(0)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('held lines are bounded per session, in sessions, and in age', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_B], {})
            const many = Array.from({ length: HELD_CODEX_LINES_PER_SESSION + 50 }, () => fixtureLine(2)).join('')
            const sessions = Array.from({ length: HELD_CODEX_SESSIONS_MAX + 8 }, (_, i) =>
                fixtureLine(2, { session_id: `01a29256-674e-7262-b5b6-${String(i).padStart(12, '0')}` })).join('')
            await fs.writeFile(shared, many + sessions)
            await settle(w, shared)
            expect(w.heldCodexLines.size).toBeLessThanOrEqual(HELD_CODEX_SESSIONS_MAX)
            for (const list of w.heldCodexLines.values()) {
                expect(list.length).toBeLessThanOrEqual(HELD_CODEX_LINES_PER_SESSION)
            }
            // Age: a held line past HELD_CODEX_LINE_MS is dropped on the next flush.
            const anyList = [...w.heldCodexLines.values()][0]
            for (const l of anyList) l.ts = now() - 3600
            tick(watcher, [TAB_B], {})
            expect([...w.heldCodexLines.values()]).not.toContain(anyList)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('follows the handler\'s rotation by inode: the rest of the old file is read from .1, then the new file', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_B], { [TAB_B]: `codex resume ${SESSION}` })
            await fs.writeFile(shared, fixtureLine(0))
            await w.ingest(shared)
            // A handler appends, then another handler rotates, then writes anew.
            await fs.appendFile(shared, fixtureLine(2, { ts: now() + 1 }))
            await fs.rename(shared, `${shared}.1`)
            await fs.writeFile(shared, fixtureLine(4, { ts: now() + 2 }))
            const seen: string[] = []
            const orig = (watcher as unknown as { processEvent (p: HookStatusFile, a: unknown): boolean })
            const pe = orig.processEvent.bind(watcher)
            orig.processEvent = (p, a) => { seen.push(p.event); return pe(p, a) }
            await w.ingest(shared)
            expect(seen).toEqual(['PreToolUse', 'Stop'])
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Idle)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('a watcher\'s first read takes only the tail of a large shared log', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_B, TAB_C], { [TAB_B]: `codex resume ${SESSION}`, [TAB_C]: `codex resume ${OTHER_SESSION}` })
            const filler = fixtureLine(2, { session_id: '01a29256-674e-7262-b5b6-000000000000' })
            const n = Math.ceil(SHARED_CODEX_COLD_TAIL_BYTES / filler.length) + 10
            await fs.writeFile(shared, fixtureLine(2, { session_id: OTHER_SESSION }) + filler.repeat(n) + fixtureLine(2))
            await w.ingest(shared)
            expect(watcher.getStatus(TAB_C)).toBeNull()   // beyond the tail
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Working)
            expect(w.sharedCodexOffset).toBe((await fs.stat(shared)).size)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('keeps codex-bound grant files for bound sessions only, and removes them when the binding ends', async () => {
        const { runtime, watcher, w } = await makeWatcher()
        const dir = path.join(runtime.stateDir, 'codex-bound')
        try {
            tick(watcher, [TAB_A, TAB_B, TAB_C], {
                [TAB_A]: `codex resume ${SESSION}`,
                [TAB_B]: `codex resume ${OTHER_SESSION} --no-daemon`, // in-process: never shared-server hosted
                [TAB_C]: 'codex',
            })
            await w.codexBoundSync
            const files = await fs.readdir(dir)
            expect(files).toEqual([SESSION])
            const [tab, exp] = (await fs.readFile(path.join(dir, SESSION), 'utf8')).split(' ')
            expect(tab).toBe(TAB_A)
            expect(Number(exp)).toBeGreaterThan(now())
            expect(Number(exp)).toBeLessThanOrEqual(now() + CODEX_BOUND_TTL_S)
            // The tab quits codex: the binding and its file go.
            tick(watcher, [TAB_A, TAB_B, TAB_C], { [TAB_C]: 'codex' })
            await w.codexBoundSync
            expect(await fs.readdir(dir)).toEqual([])
            // Another window's expired leftover is swept; a live one is not.
            await fs.writeFile(path.join(dir, OTHER_SESSION), `${TAB_C} ${now() - 10}`)
            await fs.writeFile(path.join(dir, '01a29256-674e-7262-b5b6-000000000001'), `${TAB_C} ${now() + 100}`)
            ;(watcher as unknown as { codexBoundSweptAt: number }).codexBoundSweptAt = 0
            tick(watcher, [TAB_A], {})
            await w.codexBoundSync
            expect(await fs.readdir(dir)).toEqual(['01a29256-674e-7262-b5b6-000000000001'])
            // Closing the window removes this watcher's own files.
            tick(watcher, [TAB_A], { [TAB_A]: `codex resume ${SESSION}` })
            await w.codexBoundSync
            expect((await fs.readdir(dir)).sort()).toContain(SESSION)
        } finally {
            watcher.ngOnDestroy()
        }
        expect(await fs.readdir(dir)).toEqual(['01a29256-674e-7262-b5b6-000000000001'])
    })

    it('per-tab codex logs from an older handler (no codex_host) still work as before', async () => {
        const { runtime, watcher, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A], { [TAB_A]: 'codex' })
            const own = path.join(runtime.stateDir, `${TAB_A}.log`)
            const legacy = JSON.parse(fixtureLine(2, { tab_id: TAB_A }))
            delete legacy.codex_host
            await fs.writeFile(own, JSON.stringify(legacy) + '\n')
            await w.ingest(own)
            expect(watcher.getStatus(TAB_A)?.status).toBe(TabStatus.Working)
        } finally {
            watcher.ngOnDestroy()
        }
    })
})
