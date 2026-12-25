import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

import { codexArgvHasNoDaemon, codexArgvSessionId } from '../codex-routing'
import { HookAdapterRegistry } from '../hook-adapters/registry'
import { HookRuntimeService } from '../hook-runtime.service'
import {
    CodexTabInfo,
    HookStatusFile,
    HookWatcherService,
    SHARED_CODEX_LOG,
    codexTabShowsSession,
} from '../hook-watcher.service'
import { TabStatus } from '../tab-monitor'

/**
 * Rule 3 of shared codex routing: a tab whose terminal title shows codex's
 * opt-in `thread-id` item (first 29 chars of the session id + "...") takes
 * that session's shared-server hook lines. This is what lets a plain `codex`
 * (no `resume <id>` in argv) or a `/new` inside a daemon-attached tab keep
 * its sidebar status. Structural only: an exact prefix of `session_id`.
 */

const DEAD_TAB = '3f3c5171-afeb-4a05-ba8a-761c33b6c079'
const SESSION = '01a29256-674e-7262-b5b6-eab0eac425c1'
const OTHER_SESSION = '01a2993b-fc4f-7ae1-b732-13a18baefa3d'
const P = (sid: string): string => sid.slice(0, 29)
const TAB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TAB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const now = (): number => Math.floor(Date.now() / 1000)
function line (event: string, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({
        tab_id: DEAD_TAB, agent: 'codex', event, matcher: '', tool_name: event.includes('Tool') ? 'Bash' : '',
        session_id: SESSION, cwd: '/Users/dev/work/proj', transcript_path: '', ts: now(), bg: 0, interrupted: 0,
        agent_id: '', agent_type: '', spawn_agent_id: '', resumed_agent_id: '', monitor_task_id: '', monitor_timeout_ms: 0,
        stop_task_id: '', model: 'gpt-6.3-astra', auto_approved: 0, source: '', sm_result: '', claude_pid: '',
        codex_host: 'daemon', ...extra,
    }) + '\n'
}

interface Internals {
    ingest (p: string): Promise<void>
    heldCodexLines: Map<string, HookStatusFile[]>
    codexBoundSync: Promise<void>
}

let oldHome: string | undefined
let oldUserProfile: string | undefined
let tempHome: string
beforeEach(async () => {
    oldHome = process.env.HOME
    oldUserProfile = process.env.USERPROFILE
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'glanceterm-codex-title-'))
    process.env.HOME = tempHome
    process.env.USERPROFILE = tempHome
})
afterEach(async () => {
    process.env.HOME = oldHome
    process.env.USERPROFILE = oldUserProfile
    await fs.rm(tempHome, { recursive: true, force: true })
})

async function makeWatcher (): Promise<{ runtime: HookRuntimeService, watcher: HookWatcherService, shared: string, w: Internals }> {
    const runtime = new HookRuntimeService()
    await runtime.ensureReady()
    const watcher = new HookWatcherService(new HookAdapterRegistry(), runtime)
    await new Promise(r => setTimeout(r, 50))
    const timers = watcher as unknown as { pollTimer: NodeJS.Timeout | null, rescanTimer: NodeJS.Timeout | null, watcher: { close (): void } | null }
    if (timers.pollTimer) clearInterval(timers.pollTimer)
    if (timers.rescanTimer) clearInterval(timers.rescanTimer)
    timers.watcher?.close()
    timers.pollTimer = null
    timers.rescanTimer = null
    timers.watcher = null
    return { runtime, watcher, shared: path.join(runtime.stateDir, SHARED_CODEX_LOG), w: watcher as unknown as Internals }
}

/** One TabMonitor tick: per codex tab its argv, pid and title prefix. */
function tick (watcher: HookWatcherService, live: string[], codex: Record<string, { argv?: string, pid?: number, title?: string | null }>): void {
    const tabs = new Map<string, CodexTabInfo>()
    for (const [tabId, v] of Object.entries(codex)) {
        const argv = v.argv ?? 'codex'
        tabs.set(tabId, { sessionId: codexArgvSessionId(argv), inProcess: codexArgvHasNoDaemon(argv), pid: v.pid ?? 1000, titleThreadPrefix: v.title ?? null })
    }
    watcher.setCodexTabs(tabs)
    watcher.retainOnly(new Set(live))
}

async function settle (w: Internals, shared: string): Promise<void> {
    await w.ingest(shared)
    await new Promise(r => setTimeout(r, 30))
    await w.ingest(shared)
}

describe('codexTabShowsSession', () => {
    it('title prefix wins over argv; no title falls back to argv', () => {
        expect(codexTabShowsSession({ sessionId: null, inProcess: false, pid: 1, titleThreadPrefix: P(SESSION) }, SESSION)).toBe(true)
        expect(codexTabShowsSession({ sessionId: SESSION, inProcess: false, pid: 1, titleThreadPrefix: P(OTHER_SESSION) }, SESSION)).toBe(false)
        expect(codexTabShowsSession({ sessionId: SESSION, inProcess: false, pid: 1 }, SESSION)).toBe(true)
        expect(codexTabShowsSession({ sessionId: SESSION, inProcess: false, pid: 1, titleThreadPrefix: null }, OTHER_SESSION)).toBe(false)
        expect(codexTabShowsSession({ sessionId: null, inProcess: false, pid: 1, titleThreadPrefix: P(SESSION) }, '')).toBe(false)
    })
})

describe('HookWatcher — shared codex lines routed by the title thread id', () => {
    it('a plain codex whose title shows the thread gets its lines', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A, TAB_B], { [TAB_A]: { title: P(SESSION) }, [TAB_B]: {} })
            await fs.writeFile(shared, line('SessionStart') + line('UserPromptSubmit') + line('PreToolUse'))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toMatchObject({ status: TabStatus.Working, sessionId: SESSION })
            expect(watcher.getStatus(TAB_B)).toBeNull()
            expect(watcher.getStatus(DEAD_TAB)).toBeNull()
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('held lines are delivered when the title binding appears', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A], { [TAB_A]: {} })
            await fs.writeFile(shared, line('UserPromptSubmit') + line('PreToolUse'))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toBeNull()
            expect(w.heldCodexLines.get(SESSION)).toHaveLength(2)
            tick(watcher, [TAB_A], { [TAB_A]: { title: P(SESSION) } })
            expect(watcher.getStatus(TAB_A)?.status).toBe(TabStatus.Working)
            expect(w.heldCodexLines.size).toBe(0)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('/new in a `codex resume <id>` tab: the new thread follows the title, the old one no longer reaches the tab', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A], { [TAB_A]: { argv: `codex resume ${SESSION}`, title: P(SESSION) } })
            await fs.writeFile(shared, line('UserPromptSubmit') + line('Stop'))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toMatchObject({ status: TabStatus.Idle, sessionId: SESSION })
            // /new: the title now shows OTHER_SESSION; argv still says SESSION.
            tick(watcher, [TAB_A], { [TAB_A]: { argv: `codex resume ${SESSION}`, title: P(OTHER_SESSION) } })
            await fs.appendFile(shared, line('UserPromptSubmit', { session_id: OTHER_SESSION, ts: now() + 1 }))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toMatchObject({ status: TabStatus.Working, sessionId: OTHER_SESSION })
            // A late line of the old thread (still running elsewhere) is not this tab's any more.
            await fs.appendFile(shared, line('Stop', { ts: now() + 2 }))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toMatchObject({ status: TabStatus.Working, sessionId: OTHER_SESSION })
            expect(w.heldCodexLines.get(SESSION)).toHaveLength(1)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('two tabs showing the same thread both get its lines; a tab showing another gets none', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            tick(watcher, [TAB_A, TAB_B], { [TAB_A]: { title: P(SESSION), pid: 1 }, [TAB_B]: { title: P(SESSION), pid: 2 } })
            await fs.writeFile(shared, line('PreToolUse'))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)?.status).toBe(TabStatus.Working)
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Working)
            tick(watcher, [TAB_A, TAB_B], { [TAB_A]: { title: P(SESSION), pid: 1 }, [TAB_B]: { title: P(OTHER_SESSION), pid: 2 } })
            await fs.appendFile(shared, line('Stop', { ts: now() + 1 }))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)?.status).toBe(TabStatus.Idle)
            expect(watcher.getStatus(TAB_B)?.status).toBe(TabStatus.Working)
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('a prefix that only nearly matches binds nothing; an in-process tab takes no shared lines', async () => {
        const { watcher, shared, w } = await makeWatcher()
        try {
            const near = P(SESSION).slice(0, 28) + 'f'
            tick(watcher, [TAB_A, TAB_B], { [TAB_A]: { title: near }, [TAB_B]: { argv: 'codex --no-daemon', title: P(SESSION) } })
            await fs.writeFile(shared, line('PreToolUse'))
            await settle(w, shared)
            expect(watcher.getStatus(TAB_A)).toBeNull()
            expect(watcher.getStatus(TAB_B)).toBeNull()
        } finally {
            watcher.ngOnDestroy()
        }
    })

    it('keeps the codex-bound grant file for a title-bound session once its full id is seen, and drops it when the title moves on', async () => {
        const { runtime, watcher, shared, w } = await makeWatcher()
        const dir = path.join(runtime.stateDir, 'codex-bound')
        try {
            tick(watcher, [TAB_A], { [TAB_A]: { title: P(SESSION) } })
            await w.codexBoundSync
            expect(await fs.readdir(dir).catch(() => [])).toEqual([])   // only a prefix known so far
            await fs.writeFile(shared, line('UserPromptSubmit'))
            await settle(w, shared)
            await w.codexBoundSync
            expect(await fs.readdir(dir)).toEqual([SESSION])
            expect((await fs.readFile(path.join(dir, SESSION), 'utf8')).split(' ')[0]).toBe(TAB_A)
            tick(watcher, [TAB_A], { [TAB_A]: { title: P(OTHER_SESSION) } })
            await w.codexBoundSync
            expect(await fs.readdir(dir)).toEqual([])
            // An argv binding is dropped when the title shows another thread too.
            tick(watcher, [TAB_A], { [TAB_A]: { argv: `codex resume ${SESSION}`, title: P(OTHER_SESSION) } })
            await w.codexBoundSync
            expect(await fs.readdir(dir)).toEqual([])
        } finally {
            watcher.ngOnDestroy()
        }
    })
})
