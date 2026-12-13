import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

// fs.watch under test control: events arrive only when a test fires them.
const watchState = vi.hoisted(() => ({ fire: null as ((event: string, file: string) => void) | null }))
vi.mock('fs', async importOriginal => {
    const orig = await importOriginal<typeof import('fs')>()
    return {
        ...orig,
        watch: (_dir: string, _opts: unknown, cb: (event: string, file: string) => void) => {
            watchState.fire = cb
            return { close: () => undefined }
        },
    }
})

import { HookAdapterRegistry } from '../hook-adapters/registry'
import { HookRuntimeService } from '../hook-runtime.service'
import { HookWatcherService } from '../hook-watcher.service'
import { TabStatus } from '../tab-monitor'

/**
 * How hook events reach the watcher when fs.watch is late or noisy:
 *  - events from before the user's ESC that arrive after it
 *  - live tabs' logs polled, so a lagging fs.watch doesn't matter
 *  - closed tabs' logs never replayed
 */

const TAB = '66666666-6666-4666-8666-666666666666'
const OTHER = '77777777-7777-4777-8777-777777777777'

let oldHome: string | undefined = undefined
let oldUserProfile: string | undefined = undefined
let tempHome = ''
let runtime = null as unknown as HookRuntimeService
let watcher: any = null

/** A whole second, safely after the watcher's startup stamp. */
const SEC = Math.floor(Date.now() / 1000) + 100

function line (event: string, ts: number, extra: Record<string, unknown> = {}, tabId = TAB): string {
    return JSON.stringify({
        tab_id: tabId, agent: 'claude', event, matcher: '', tool_name: '',
        session_id: 's', cwd: '/tmp', transcript_path: '/t/s.jsonl', ts,
        bg: 0, agent_id: '', agent_type: '', spawn_agent_id: '', monitor_task_id: '', stop_task_id: '',
        ...extra,
    }) + '\n'
}

const logOf = (tabId = TAB) => path.join(runtime.stateDir, `${tabId}.log`)

async function waitFor (fn: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now()
    while (!fn()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error('timed out')
        }
        await new Promise(r => setTimeout(r, 20))
    }
}

/** Append lines and ingest them, as a delivered fs.watch event would. */
async function deliver (...lines: string[]): Promise<void> {
    await fs.appendFile(logOf(), lines.join(''))
    await watcher.ingest(logOf())
}

beforeEach(async () => {
    oldHome = process.env.HOME
    oldUserProfile = process.env.USERPROFILE
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'glanceterm-delivery-'))
    process.env.HOME = tempHome
    process.env.USERPROFILE = tempHome
    watchState.fire = null
    runtime = new HookRuntimeService()
    await runtime.ensureReady()
    watcher = new HookWatcherService(new HookAdapterRegistry(), runtime)
    await waitFor(() => !!watcher.rescanTimer)
})

afterEach(async () => {
    watcher.ngOnDestroy()
    process.env.HOME = oldHome
    process.env.USERPROFILE = oldUserProfile
    await fs.rm(tempHome, { recursive: true, force: true })
})

describe('events from before an ESC, delivered after it', () => {
    const ESC_AT = SEC * 1000 + 400
    const status = () => watcher.getStatus(TAB)?.status

    it.each(['UserPromptSubmit', 'PreToolUse'])('late %s does not set the row working', async event => {
        await deliver(line('SessionStart', SEC - 10))
        watcher.noteEsc(TAB, 'user-esc', ESC_AT)
        await deliver(line(event, SEC - 3))
        expect(status()).toBe(TabStatus.Idle)
    })

    it('holds when the row was not known at all, and within the same second', async () => {
        watcher.noteEsc(TAB, 'user-esc', ESC_AT)
        await deliver(line('UserPromptSubmit', SEC))
        expect(status()).toBe(TabStatus.Idle)
    })

    it('still takes session, transcript and side-channel updates from the late event', async () => {
        watcher.noteEsc(TAB, 'user-esc', ESC_AT)
        await deliver(line('PostToolUse', SEC - 1, {
            session_id: 'new', transcript_path: '/t/new.jsonl', tool_name: 'Agent', spawn_agent_id: 'a1',
        }))
        expect(watcher.getStatus(TAB)).toMatchObject({ status: TabStatus.Idle, sessionId: 'new', transcriptPath: '/t/new.jsonl' })
        expect(watcher.getSubagentInFlight(TAB)).toBe(1)
    })

    it('the next turn is working again, and its Stop idle', async () => {
        watcher.noteEsc(TAB, 'user-esc', ESC_AT)
        await deliver(line('UserPromptSubmit', SEC - 1), line('UserPromptSubmit', SEC + 1))
        expect(status()).toBe(TabStatus.Working)
        await deliver(line('Stop', SEC + 2))
        expect(status()).toBe(TabStatus.Idle)
    })

    it('a late Stop still lands', async () => {
        await deliver(line('UserPromptSubmit', SEC - 5))
        expect(status()).toBe(TabStatus.Working)
        watcher.noteEsc(TAB, 'user-esc', ESC_AT)
        await deliver(line('Stop', SEC - 1, { session_id: 'after-stop' }))
        expect(watcher.getStatus(TAB)).toMatchObject({ status: TabStatus.Idle, sessionId: 'after-stop' })
    })

    it('needs_permission: shown in or after the ESC second, cancelled when older', async () => {
        watcher.noteEsc(TAB, 'user-esc', ESC_AT)
        await deliver(line('PermissionRequest', SEC - 2))
        expect(status()).toBe(TabStatus.Idle)
        await deliver(line('PermissionRequest', SEC))
        expect(status()).toBe(TabStatus.NeedsPermission)
        await deliver(line('PermissionRequest', SEC + 5))
        expect(status()).toBe(TabStatus.NeedsPermission)
    })

    it('forgets the ESC when the tab closes', () => {
        watcher.noteEsc(TAB, 'user-esc', ESC_AT)
        watcher.retainOnly(new Set([OTHER]))
        expect(watcher.lastEscAt.size).toBe(0)
    })
})

describe('live logs are polled', () => {
    it('picks up appends that fs.watch never reports', async () => {
        watcher.retainOnly(new Set([TAB]))
        await fs.writeFile(logOf(), line('UserPromptSubmit', SEC))
        await waitFor(() => watcher.getStatus(TAB)?.status === TabStatus.Working)
        await fs.appendFile(logOf(), line('Stop', SEC + 1))
        await waitFor(() => watcher.getStatus(TAB)?.status === TabStatus.Idle)
    })

    it('reads only live logs that changed, never two passes at once', async () => {
        await fs.writeFile(logOf(), line('UserPromptSubmit', SEC))
        await fs.writeFile(logOf(OTHER), line('UserPromptSubmit', SEC, {}, OTHER))
        watcher.lastKnownLiveTabIds = new Set([TAB])
        const ingest = vi.spyOn(watcher, 'ingest')
        await Promise.all([watcher.pollLiveLogs(), watcher.pollLiveLogs()])
        await watcher.pollLiveLogs()
        expect(ingest.mock.calls.map(c => c[0])).toEqual([logOf()])
    })

    it('stops on destroy', () => {
        expect(watcher.pollTimer).toBeTruthy()
        watcher.ngOnDestroy()
        expect(watcher.pollTimer).toBeNull()
    })
})

describe('fs.watch events for tabs that are not live', () => {
    it('do not read a closed tab log, however often it is appended to', async () => {
        await deliver(line('UserPromptSubmit', SEC))
        watcher.retainOnly(new Set([OTHER]))
        const processed = vi.spyOn(watcher, 'processEvent')
        for (let i = 0; i < 3; i++) {
            await fs.appendFile(logOf(), line('PreToolUse', SEC + i))
            watchState.fire!('change', `${TAB}.log`)
            watcher.retainOnly(new Set([OTHER]))
        }
        await new Promise(r => setTimeout(r, 150))
        expect(processed).not.toHaveBeenCalled()
        expect(watcher.getStatus(TAB)).toBeNull()
    })

    it('a new tab keeps the events it wrote before it was known to be live', async () => {
        watcher.retainOnly(new Set([OTHER]))
        await fs.writeFile(logOf(), line('SessionStart', SEC, { source: 'startup', model: 'opus' }) + line('UserPromptSubmit', SEC + 1))
        watchState.fire!('rename', `${TAB}.log`)
        watcher.retainOnly(new Set([OTHER, TAB]))
        await waitFor(() => !!watcher.getStatus(TAB))
        expect(watcher.getStatus(TAB)).toMatchObject({ status: TabStatus.Working, model: 'opus' })
    })

    it('a closed id that becomes live again is read from the start', async () => {
        await deliver(line('SessionStart', SEC, { source: 'startup', model: 'opus' }))
        watcher.retainOnly(new Set([OTHER]))
        await fs.appendFile(logOf(), line('UserPromptSubmit', SEC + 1))
        watcher.retainOnly(new Set([OTHER, TAB]))
        await waitFor(() => !!watcher.getStatus(TAB))
        expect(watcher.getStatus(TAB)).toMatchObject({ status: TabStatus.Working, model: 'opus' })
    })

    it('are read while the live set is still unknown', async () => {
        await fs.writeFile(logOf(), line('UserPromptSubmit', SEC))
        watchState.fire!('rename', `${TAB}.log`)
        await waitFor(() => !!watcher.getStatus(TAB))
    })
})
