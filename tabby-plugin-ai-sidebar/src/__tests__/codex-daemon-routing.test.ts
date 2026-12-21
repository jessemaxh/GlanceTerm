import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'child_process'
import * as fs from 'fs/promises'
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
    SHARED_CODEX_LOG,
    SHARED_CODEX_LOG_MAX_BYTES,
} from '../hook-watcher.service'
import { TabStatus } from '../tab-monitor'
import { AutoResumeHarness, makeTabState } from './auto-resume-harness'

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

/** Fixture line `i` with `ts` rebased so the first line is `now - 300 s`
 *  (relative spacing kept), as the new handler writes it, plus overrides. */
function fixtureLine (i: number, extra: Record<string, unknown> = {}): string {
    const now = Math.floor(Date.now() / 1000)
    const base = FIXTURE[i]
    return JSON.stringify({
        ...base,
        ts: now - 300 + ((base.ts as number) - FIX_START),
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
        svc.codexVersionProbe = async () => { probes++; return real() }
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

    it('probes once per app run', async () => {
        const h = new AutoResumeHarness()
        h.codexVersionOutput = 'codex-cli 0.179.0\n'
        const a = h.addTab({ restored: 'preexisting', active: true, resumeCommand: `codex resume ${SESSION}` })
        const b = h.addTab({ restored: 'preexisting', resumeCommand: `codex resume ${OTHER_SESSION}` })
        const svc = h.start()
        let probes = 0
        svc.codexVersionProbe = async () => { probes++; return 'codex-cli 0.179.0\n' }
        h.emitTick([makeTabState(a, { cwd: '/repo' }), makeTabState(b, { cwd: '/repo' })])
        await h.advance(3000)
        expect(a.sentInputs).toEqual([`codex resume ${SESSION} --no-daemon\r`])
        expect(b.sentInputs).toEqual([`codex resume ${OTHER_SESSION} --no-daemon\r`])
        expect(probes).toBe(1)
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
    })
})

// ── Watcher routing ─────────────────────────────────────────────────────────

interface Internals {
    ingest (p: string): Promise<void>
    heldCodexLines: Map<string, HookStatusFile[]>
    sharedCodexOffset: number
    rotatedCodexTail: { path: string, offset: number, until: number } | null
}

async function makeWatcher (): Promise<{ runtime: HookRuntimeService, watcher: HookWatcherService, shared: string, w: Internals }> {
    const runtime = new HookRuntimeService()
    await runtime.ensureReady()
    const watcher = new HookWatcherService(new HookAdapterRegistry(), runtime)
    // Let start() finish (watcher attached, cold load done) before we drive it.
    await new Promise(r => setTimeout(r, 50))
    // Drive every read by hand: no 1 s poll / 30 s rescan racing the test.
    const timers = watcher as unknown as { pollTimer: NodeJS.Timeout | null, rescanTimer: NodeJS.Timeout | null }
    if (timers.pollTimer) clearInterval(timers.pollTimer)
    if (timers.rescanTimer) clearInterval(timers.rescanTimer)
    timers.pollTimer = null
    timers.rescanTimer = null
    return { runtime, watcher, shared: path.join(runtime.stateDir, SHARED_CODEX_LOG), w: watcher as unknown as Internals }
}

/** One TabMonitor tick: the codex tabs (by argv) and the live tab set. */
function tick (watcher: HookWatcherService, live: string[], codexArgv: Record<string, string>): void {
    const tabs = new Map<string, CodexTabInfo>()
    for (const [tabId, argv] of Object.entries(codexArgv)) {
        tabs.set(tabId, { sessionId: codexArgvSessionId(argv), inProcess: codexArgvHasNoDaemon(argv) })
    }
    watcher.setCodexTabs(tabs)
    watcher.retainOnly(new Set(live))
}

async function settle (w: Internals, shared: string): Promise<void> {
    await w.ingest(shared)
    await new Promise(r => setTimeout(r, 30))
    await w.ingest(shared)
}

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
            await fs.appendFile(shared, fixtureLine(2, { ts: Math.floor(Date.now() / 1000) }))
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
            tick(watcher, [TAB_B], { [TAB_B]: `codex resume ${SESSION} --no-daemon` })
            await settle(w, shared)
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Working)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('no guessing: an unbound line naming a dead tab gives no tab a status — not even the only codex tab', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            await fs.writeFile(shared, fixtureLines())
            // Same cwd, only codex tab open, freshly started — still not bound.
            tick(watcher, [TAB_A, TAB_B], { [TAB_A]: 'codex' })
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toBeNull()
            expect(watcher.getStatus(TAB_B)).toBeNull()
            expect(watcher.getStatus(DEAD_TAB)).toBeNull()
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('an in-process line binds its session to its tab; later daemon lines of that session follow it', async () => {
        const { runtime, watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A], { [TAB_A]: 'codex' })
            const own = path.join(runtime.stateDir, `${TAB_A}.log`)
            await fs.writeFile(own, fixtureLine(0, { tab_id: TAB_A, codex_host: 'inproc' }))
            await w.ingest(own)
            expect(watcher.getStatus(TAB_A)?.sessionId).toBe(SESSION)
            // The same session now hosted by the shared server (started by a
            // closed tab): bound by the in-process line, so it reaches TAB_A.
            await fs.writeFile(shared, fixtureLines({}, [1, 2]))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)?.status).toBe(TabStatus.Working)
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
            // Both carry TAB_A's id: TAB_A started the shared server.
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

    it('an unbound line keeps going to its own open tab when that tab runs a plain codex (behaviour before)', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_C], { [TAB_C]: 'codex' })
            await fs.writeFile(shared, fixtureLines({ tab_id: TAB_C }, [0, 2]))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_C)?.status).toBe(TabStatus.Working)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('…but not when its argv rules the session out, or the tab is not running codex', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A, TAB_B, TAB_C], {
                [TAB_A]: `codex resume ${OTHER_SESSION}`, // a different session
                [TAB_B]: 'codex --no-daemon', // hosts its own sessions in-process
            }) // TAB_C: no codex at all
            await fs.writeFile(shared,
                fixtureLine(2, { tab_id: TAB_A }) +
                fixtureLine(2, { tab_id: TAB_B }) +
                fixtureLine(2, { tab_id: TAB_C }))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toBeNull()
            expect(watcher.getStatus(TAB_B)).toBeNull()
            expect(watcher.getStatus(TAB_C)).toBeNull()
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
            const stale = fixtureLine(2, { session_id: OTHER_SESSION, ts: Math.floor(Date.now() / 1000) - 3600 })
            await fs.writeFile(shared, many + sessions + stale)
            await settle(w, shared)
            expect(w.heldCodexLines.size).toBeLessThanOrEqual(HELD_CODEX_SESSIONS_MAX)
            for (const list of w.heldCodexLines.values()) {
                expect(list.length).toBeLessThanOrEqual(HELD_CODEX_LINES_PER_SESSION)
            }
            expect(w.heldCodexLines.has(OTHER_SESSION)).toBe(false)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('the shared log is rotated past its size cap; lines appended around the rotation are still read', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_B], { [TAB_B]: `codex resume ${SESSION}` })
            const one = fixtureLine(2)
            const n = Math.ceil(SHARED_CODEX_LOG_MAX_BYTES / one.length) + 1
            await fs.writeFile(shared, one.repeat(n))
            await w.ingest(shared)
            expect(w.rotatedCodexTail).not.toBeNull()
            expect(w.sharedCodexOffset).toBe(0)
            await expect(fs.stat(shared)).rejects.toThrow()
            // A handler that opened the old file just before the rename…
            await fs.appendFile(`${shared}.1`, fixtureLine(4, { ts: Math.floor(Date.now() / 1000) }))
            await w.ingest(shared)
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Idle)
            // Followed only for a few seconds after the rename.
            w.rotatedCodexTail!.until = 0
            await w.ingest(shared)
            expect(w.rotatedCodexTail).toBeNull()
            // …and the new file is read from its start.
            await fs.writeFile(shared, fixtureLine(2, { ts: Math.floor(Date.now() / 1000) + 1 }))
            await w.ingest(shared)
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Working)
            const rotatedSize = (await fs.stat(`${shared}.1`)).size
            expect(rotatedSize).toBeLessThan(SHARED_CODEX_LOG_MAX_BYTES + 4 * one.length)
        } finally {
            watcher.ngOnDestroy()
        }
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
