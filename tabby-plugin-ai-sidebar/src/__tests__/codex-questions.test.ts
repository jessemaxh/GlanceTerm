import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'child_process'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

import { HookAdapterRegistry } from '../hook-adapters/registry'
import { HookRuntimeService } from '../hook-runtime.service'
import { HookWatcherService, questionGroupOf } from '../hook-watcher.service'
import { TabStatus } from '../tab-monitor'
import { ReplayHarness, TraceEvent } from './replay/harness'

/**
 * Codex "ask the user" questions.
 *
 *   request_user_input_async — codex keeps working; the question waits in the
 *     TUI until answered (a user message → UserPromptSubmit) or the turn ends
 *     (the TUI drops it). Badge only, status untouched.
 *   request_user_input — the tool call blocks on the answer → needs_permission
 *     until codex's next event.
 */

const TAB = '44444444-4444-4444-8444-444444444444'
const T0 = 1_797_913_000

function ev (event: string, extra: Partial<TraceEvent> & Record<string, unknown> = {}): TraceEvent {
    return { tab_id: TAB, agent: 'codex', event, session_id: 'sess-1', cwd: '/repo', ts: T0, model: 'gpt-x', ...extra } as TraceEvent
}

function asyncQuestion (ts: number, titles: string[]): TraceEvent[] {
    const extra = { tool_name: 'request_user_input_async', q_count: titles.length, q_titles: titles }
    return [ev('PreToolUse', { ts, ...extra }), ev('PostToolUse', { ts, ...extra })]
}

describe('codex async question badge (request_user_input_async)', () => {
    it('sets a pending badge without changing the working status, cleared by the next UserPromptSubmit', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.processAll(asyncQuestion(T0 + 60, ['Which channel ships first?']))
        h.process(ev('PreToolUse', { ts: T0 + 61, tool_name: 'Bash' }))
        h.process(ev('PostToolUse', { ts: T0 + 62, tool_name: 'Bash' }))

        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.watcher.getQuestionBadge(TAB)).toEqual({ state: 'pending', count: 1, titles: ['Which channel ships first?'], blocking: false })

        // The answer arrives as a (steered) user message.
        h.process(ev('UserPromptSubmit', { ts: T0 + 90 }))
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
    })

    it('a PreToolUse alone (codex may still reject the call) sets nothing', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.process(ev('PreToolUse', { ts: T0 + 1, tool_name: 'request_user_input_async', q_count: 1, q_titles: ['x'] }))
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
    })

    it('counts every question across calls (the 12:18 / 13:12 real case: two calls, one turn)', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.processAll(asyncQuestion(T0 + 120, ['Q1 identity?', 'Q2 channel?']))
        h.process(ev('PreToolUse', { ts: T0 + 200, tool_name: 'Bash' }))
        h.processAll(asyncQuestion(T0 + 3360, ['Q3 may I quit Hark?']))
        expect(h.watcher.getQuestionBadge(TAB)).toEqual({
            state: 'pending', count: 3, titles: ['Q1 identity?', 'Q2 channel?', 'Q3 may I quit Hark?'], blocking: false,
        })
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
    })

    it('Stop with questions still open → unanswered marker on the done row, kept until the next prompt', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.processAll(asyncQuestion(T0 + 10, ['A?', 'B?']))
        h.process(ev('Stop', { ts: T0 + 500 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
        expect(h.watcher.getQuestionBadge(TAB)).toEqual({ state: 'unanswered', count: 2, titles: ['A?', 'B?'], blocking: false })

        // Another Stop (no prompt between) keeps it.
        h.process(ev('Stop', { ts: T0 + 501 }))
        expect(h.watcher.getQuestionBadge(TAB)?.state).toBe('unanswered')

        h.process(ev('UserPromptSubmit', { ts: T0 + 900 }))
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
    })

    it('Stop with no question open leaves nothing behind', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.process(ev('Stop', { ts: T0 + 5 }))
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
    })

    it('ESC changes nothing (codex ESC only collapses the question pane)', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.processAll(asyncQuestion(T0 + 10, ['A?']))
        h.watcher.noteEsc(TAB, 'test-esc', (T0 + 20) * 1000)
        expect(h.watcher.getQuestionBadge(TAB)).toEqual({ state: 'pending', count: 1, titles: ['A?'], blocking: false })
    })

    it('a question line stamped before an ESC but delivered after it sets nothing (late-line rule)', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.watcher.noteEsc(TAB, 'test-esc', (T0 + 20) * 1000 + 400)
        h.processAll(asyncQuestion(T0 + 19, ['late?']))
        h.process(ev('PreToolUse', { ts: T0 + 19, tool_name: 'request_user_input' }))
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
        // The ESC's own second and later still count.
        h.processAll(asyncQuestion(T0 + 20, ['now?']))
        expect(h.watcher.getQuestionBadge(TAB)?.titles).toEqual(['now?'])
    })

    it('another session id only wipes on SessionStart / UserPromptSubmit; its other lines are ignored', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.processAll(asyncQuestion(T0 + 10, ['A?']))
        // A codex sub-session (own thread id, no agent_id) works and stops.
        h.process(ev('PreToolUse', { ts: T0 + 11, tool_name: 'Bash', session_id: 'thread-2' }))
        h.process(ev('Stop', { ts: T0 + 12, session_id: 'thread-2' }))
        expect(h.watcher.getQuestionBadge(TAB)?.state).toBe('pending')
        h.process(ev('Stop', { ts: T0 + 13 }))
        expect(h.watcher.getQuestionBadge(TAB)?.state).toBe('unanswered')
        h.process(ev('UserPromptSubmit', { ts: T0 + 14, session_id: 'sess-2' }))
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()

        h.processAll(asyncQuestion(T0 + 13, ['B?']).map(e => ({ ...e, session_id: 'sess-2' })))
        h.process(ev('SessionStart', { ts: T0 + 14, session_id: 'sess-2', source: 'startup' }))
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
    })

    it('codex exit (clearSideChannel) and tab close (retainOnly) drop it', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.processAll(asyncQuestion(T0 + 10, ['A?']))
        expect(h.watcher.clearSideChannel(TAB)).toBe(true)
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()

        h.processAll(asyncQuestion(T0 + 11, ['A?']))
        h.watcher.retainOnly(new Set(['55555555-5555-4555-8555-555555555555']))
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
    })

    it('a subagent line (agent_id) never sets a badge', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.processAll(asyncQuestion(T0 + 10, ['sub?']).map(e => ({ ...e, agent_id: 'sub-1', agent_type: 'worker', session_id: 'sub-sess' })))
        h.process(ev('PreToolUse', { ts: T0 + 11, tool_name: 'request_user_input', agent_id: 'sub-1', session_id: 'sub-sess' }))
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
    })

    it('an older handler line without q_count still counts as one question', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.process(ev('PostToolUse', { ts: T0 + 1, tool_name: 'request_user_input_async' }))
        expect(h.watcher.getQuestionBadge(TAB)).toEqual({ state: 'pending', count: 1, titles: [], blocking: false })
    })
})

describe('codex blocking question (request_user_input)', () => {
    it('PreToolUse → needs_permission; PostToolUse → working, badge gone', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.process(ev('PreToolUse', { ts: T0 + 1, tool_name: 'request_user_input', q_count: 1, q_titles: ['Pick a mode'] }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.NeedsPermission)
        expect(h.watcher.getQuestionBadge(TAB)).toEqual({ state: 'pending', count: 1, titles: ['Pick a mode'], blocking: true })

        h.process(ev('PostToolUse', { ts: T0 + 40, tool_name: 'request_user_input' }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
    })

    it('a failed call (no PostToolUse) ends at the next tool or Stop; never becomes "unanswered"', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.process(ev('PreToolUse', { ts: T0 + 1, tool_name: 'request_user_input' }))
        h.process(ev('PreToolUse', { ts: T0 + 2, tool_name: 'Bash' }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()

        h.process(ev('PreToolUse', { ts: T0 + 3, tool_name: 'request_user_input' }))
        h.process(ev('Stop', { ts: T0 + 4 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
    })

    it('ESC leaves the blocking question open (ESC there often just closes a confirmation)', () => {
        const h = new ReplayHarness()
        h.process(ev('UserPromptSubmit'))
        h.process(ev('PreToolUse', { ts: T0 + 1, tool_name: 'request_user_input', q_count: 1 }))
        h.watcher.noteEsc(TAB, 'test-esc', (T0 + 5) * 1000)
        expect(h.watcher.getQuestionBadge(TAB)?.blocking).toBe(true)
    })

    it('UserPromptSubmit clears it', () => {
        const h = new ReplayHarness()
        h.process(ev('PreToolUse', { ts: T0 + 1, tool_name: 'request_user_input' }))
        h.process(ev('UserPromptSubmit', { ts: T0 + 2 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
    })
})

describe('no effect on Claude', () => {
    it('Claude tool lines named like the codex tools change neither status nor badge', () => {
        const h = new ReplayHarness()
        const c = (event: string, extra: Record<string, unknown> = {}): TraceEvent =>
            ({ tab_id: TAB, agent: 'claude', event, session_id: 'c1', cwd: '/r', ts: T0, ...extra }) as TraceEvent
        h.process(c('UserPromptSubmit'))
        h.process(c('PreToolUse', { tool_name: 'request_user_input', q_count: 1 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        h.process(c('PostToolUse', { tool_name: 'request_user_input_async', q_count: 2 }))
        h.process(c('Stop'))
        expect(h.watcher.getQuestionBadge(TAB)).toBeNull()
    })
})

describe('questionGroupOf', () => {
    it('cleans texts, drops a byte-cut stub and caps the list', () => {
        const g = questionGroupOf({ q_count: 7, q_titles: ['  a\u00a0 b ', 'cut\uFFFD', 5, '', 'c', 'd', 'e', 'f'] })
        expect(g.count).toBe(7)
        expect(g.titles).toEqual(['a b', 'cut', 'c', 'd', 'e'])
    })
    it('rejects junk counts', () => {
        expect(questionGroupOf({ q_count: 'x' as unknown as number }).count).toBe(1)
        expect(questionGroupOf({ q_count: 500 }).count).toBe(99)
    })
})

// ── real POSIX handler + real watcher (file-based) ──────────────────────────

let oldHome: string | undefined
let oldUserProfile: string | undefined
let tempHome: string

beforeEach(async () => {
    oldHome = process.env.HOME
    oldUserProfile = process.env.USERPROFILE
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'glanceterm-codex-questions-'))
    process.env.HOME = tempHome
    process.env.USERPROFILE = tempHome
})

afterEach(async () => {
    process.env.HOME = oldHome
    process.env.USERPROFILE = oldUserProfile
    await fs.rm(tempHome, { recursive: true, force: true })
})

async function runHandler (runtime: HookRuntimeService, agent: string, payload: string, extraEnv: Record<string, string> = {}): Promise<string> {
    const { CLAUDE_PID: _c, GLANCETERM_TAB_ID: _g, NODE_PATH: _n, TABBY_CONFIG_DIRECTORY: _t, LC_ALL: _la, LC_CTYPE: _lc, LANG: _l, ...baseEnv } = process.env
    return await new Promise((resolve, reject) => {
        const child = spawn(runtime.shHandlerPath, [agent], {
            // A UTF-8 locale by default, like the user's shell — the cut-CJK
            // case only broke there.
            env: { ...baseEnv, LANG: 'en_US.UTF-8', ...extraEnv, HOME: tempHome, GLANCETERM_TAB_ID: TAB },
            stdio: ['pipe', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', c => { stdout += c })
        child.stderr.on('data', c => { stderr += c })
        child.on('error', reject)
        child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`handler exited ${code}: ${stderr}`)))
        child.stdin.end(payload)
    })
}

async function lines (runtime: HookRuntimeService): Promise<Record<string, any>[]> {
    const raw = await fs.readFile(path.join(runtime.stateDir, `${TAB}.log`), 'utf8')
    return raw.split('\n').filter(Boolean).map(l => JSON.parse(l))
}

function codexPayload (event: string, tool: string, toolInput: unknown, extra: Record<string, unknown> = {}): string {
    // Field order as codex serializes PreToolUseCommandInput / PostToolUseCommandInput.
    return JSON.stringify({
        session_id: 'sess-1', turn_id: 't1', transcript_path: null, cwd: '/repo',
        hook_event_name: event, model: 'gpt-x', permission_mode: 'default',
        tool_name: tool, tool_input: toolInput, tool_use_id: 'call_1', ...extra,
    })
}

describe.skipIf(process.platform === 'win32')('POSIX handler — question extraction', () => {
    it('captures count + titles of request_user_input_async (multi-byte, escapes, options)', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        const input = {
            questions: [
                { title: 'Microsoft Store 正式包需要 Partner Center 的产品标识 — "Identity Name"?\nThanks \\ ok', options: ['a "x"', 'b'] },
                { options: ['only options'], title: 'Second {[":,]} q' },
                { title: 'Third' },
                { title: 'Fourth (dropped from texts, still counted)' },
            ],
        }
        const out = await runHandler(runtime, 'codex', codexPayload('PostToolUse', 'request_user_input_async', input, { tool_response: '{"accepted":true}' }))
        expect(out).toBe('')   // non-blocking: no output that could steer codex
        const [l] = await lines(runtime)
        expect(l.q_count).toBe(4)
        expect(l.q_titles).toHaveLength(3)
        expect(l.q_titles[0].startsWith("Microsoft Store 正式包需要 Partner Center 的产品标识 — 'Identity Name'? Thanks")).toBe(true)
        expect(l.q_titles[1]).toBe("Second {[':,]} q")
        expect(l.q_titles[2]).toBe('Third')
        // Every kept text survives the watcher's clean-up.
        expect(questionGroupOf(l).titles[0]).not.toMatch(/\uFFFD/)
    })

    it('reads "question" for the blocking tool and cuts long texts', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        const long = '问'.repeat(100)   // 300 bytes
        const input = { questions: [{ id: 'q1', header: 'H', question: long, options: [{ label: 'x', description: 'y' }] }] }
        await runHandler(runtime, 'codex', codexPayload('PreToolUse', 'request_user_input', input))
        const [l] = await lines(runtime)
        expect(l.q_count).toBe(1)
        const t = questionGroupOf(l).titles[0]
        expect(t.length).toBe(40)   // 120 bytes of 3-byte chars
        expect(t).toBe('问'.repeat(40))
    })

    for (const locale of ['en_US.UTF-8', 'C']) {
        it(`a cut inside a CJK character keeps whole characters only (LANG=${locale})`, async () => {
            const runtime = new HookRuntimeService()
            await runtime.ensureReady()
            const input = { questions: [{ title: 'a' + '问'.repeat(60), options: ['x'] }, { title: '第二个问题？' }] }
            await runHandler(runtime, 'codex', codexPayload('PostToolUse', 'request_user_input_async', input), { LANG: locale })
            const raw = await fs.readFile(path.join(runtime.stateDir, `${TAB}.log`))
            // The handler itself writes valid UTF-8 — no partial character.
            expect(raw.toString('utf8')).not.toMatch(/\uFFFD/)
            const [l] = await lines(runtime)
            expect(l.q_count).toBe(2)
            expect(l.q_titles).toEqual(['a' + '问'.repeat(39), '第二个问题？'])
        })
    }

    it('stays fast on a huge payload: walks at most 64 KiB and stops at 99 questions', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        const questions = Array.from({ length: 4000 }, (_, i) => ({ title: `问题 ${i} ` + 'x'.repeat(200), options: ['a', 'b'] }))
        const payload = codexPayload('PostToolUse', 'request_user_input_async', { questions })
        expect(payload.length).toBeGreaterThan(900_000)
        const start = Date.now()
        await runHandler(runtime, 'codex', payload)
        expect(Date.now() - start).toBeLessThan(3000)
        const [l] = await lines(runtime)
        expect(l.q_count).toBeGreaterThan(50)   // what fits in 64 KiB
        expect(l.q_count).toBeLessThanOrEqual(99)
        expect(l.q_titles).toHaveLength(3)
    })

    it('ignores other tools, other agents and a tool_input that is not an object', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        await runHandler(runtime, 'codex', codexPayload('PreToolUse', 'exec_command', { questions: [{ title: 'no' }] }))
        await runHandler(runtime, 'claude', codexPayload('PreToolUse', 'request_user_input_async', { questions: [{ title: 'no' }] }))
        await runHandler(runtime, 'codex', codexPayload('PreToolUse', 'request_user_input_async', 'not json'))
        await runHandler(runtime, 'codex', codexPayload('Stop', '', undefined))
        for (const l of await lines(runtime)) {
            expect(l.q_count).toBe(0)
            expect(l.q_titles).toEqual([])
        }
    })

    it('real handler lines → real watcher: badge set, kept as unanswered, rebuilt identically by a fresh watcher (window reload)', async () => {
        const runtime = new HookRuntimeService()
        await runtime.ensureReady()
        await runHandler(runtime, 'codex', JSON.stringify({ session_id: 'sess-1', cwd: '/repo', hook_event_name: 'UserPromptSubmit', model: 'gpt-x', prompt: 'go' }))
        const q = { questions: [{ title: 'Ship now?', options: ['yes', 'no'] }] }
        await runHandler(runtime, 'codex', codexPayload('PreToolUse', 'request_user_input_async', q))
        await runHandler(runtime, 'codex', codexPayload('PostToolUse', 'request_user_input_async', q, { tool_response: '{"accepted":true}' }))
        await runHandler(runtime, 'codex', JSON.stringify({ session_id: 'sess-1', cwd: '/repo', hook_event_name: 'Stop', model: 'gpt-x' }))

        const read = async (): Promise<unknown> => {
            const w = new HookWatcherService(new HookAdapterRegistry(), runtime)
            try {
                const start = Date.now()
                while (!w.getStatus(TAB) && Date.now() - start < 2000) await new Promise(r => setTimeout(r, 20))
                return { status: w.getStatus(TAB)?.status, badge: w.getQuestionBadge(TAB) }
            } finally {
                w.ngOnDestroy()
            }
        }
        const first = await read()
        expect(first).toEqual({ status: TabStatus.Idle, badge: { state: 'unanswered', count: 1, titles: ['Ship now?'], blocking: false } })
        expect(await read()).toEqual(first)
    })
})
