import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

import { scanFileLinesBackward } from '../chunked-reader'
import {
    codexHomeDir,
    findCodexRolloutPath,
    uuidV7Millis,
} from '../codex-files'
import { makeReadBudget } from '../chunked-reader'
import { readCodexRolloutSummary, ROLLOUT_TAIL_BUDGET_BYTES, UsageTrackerService } from '../usage-tracker.service'

/**
 * A resumed codex tab showed no model / tokens until its first turn (codex
 * sends its first hook only then). They are now read from the rollout of the
 * session the TUI argv names.
 *
 * (This file also pinned a writer-lock probe that decided whether auto-resume
 * added `--no-daemon`; auto-resume no longer adds the flag, so the probe and
 * its tests are gone.)
 */

const SESSION = '01a29256-674e-7262-b5b6-eab0eac425c1'   // UUIDv7, minted 2026-12-20
const FAR_SESSION = '01900000-0000-7000-8000-000000000000'

let tmp: string
beforeEach(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gt-codex-files-')) })
afterEach(async () => { await fs.rm(tmp, { recursive: true, force: true }) })

describe('codex home dir', () => {
    it('honours CODEX_HOME, else ~/.codex', () => {
        expect(codexHomeDir({ CODEX_HOME: '/Users/dev/alt-codex', HOME: '/Users/dev' })).toBe('/Users/dev/alt-codex')
        expect(codexHomeDir({ CODEX_HOME: '  ', HOME: '/Users/dev' })).toBe(path.join('/Users/dev', '.codex'))
        expect(codexHomeDir({ HOME: '/Users/dev' })).toBe(path.join('/Users/dev', '.codex'))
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
