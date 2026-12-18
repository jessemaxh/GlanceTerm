import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CONTINUED_IN_RETRY_MS, CONTINUED_IN_TAIL_BYTES, PENDING_FORK_EVENT_MAX, PENDING_FORK_EVENT_MS, readContinuedInSessions } from '../hook-watcher.service'
import { TabStatus } from '../tab-monitor'
import { ReplayHarness, TraceEvent } from './replay/harness'

/**
 * Claude Code 2.1.347 (real tab, 2026-12-17): after esc, Claude moved the
 * tab's conversation 0d383375 into its background daemon by FORKING it. The
 * tab's claude 7116 (`claude --resume 0d383375-…`) stayed alive as a viewer
 * and sent no more hooks; the conversation went on in pid 30130
 * (`… --session-id 7860fb2d-… --fork-session --resume …/0d383375-….jsonl`),
 * which is neither the owner nor a `claude bg-spare`, under a NEW session id.
 * Every event from it was dropped as nested and the row read "ready" for 13 h.
 * The daemon also claimed a spare (pid 29913, session 62a10cb5) that emitted
 * an event under the same tab id; it is not this conversation.
 *
 * The link is the `continued-in` record Claude appended to the owner's
 * transcript ~4 s before the fork's first hook (verbatim below).
 */

const TAB = '5c0f6f0e-6a1b-4c2d-9e3f-0a1b2c3d4e5f'
const OWNER = 7116
const FORK = 30130
const SPARE = 29913
const OWNER_SESSION = '0d383375-f089-4390-9654-8bb4d0e070f8'
const FORK_SESSION = '7860fb2d-3f33-4632-be11-694e47ffc67a'
const SPARE_SESSION = '62a10cb5-0000-4000-8000-000000000000'
const NEWER_SESSION = '9a1b2c3d-0000-4000-8000-000000000000'
const NEWER = 31000
const FLUTTER = 'a5e1045c27de4bded'

const CONTINUED_IN = '{"type":"continued-in","timestamp":"2026-12-17T12:29:31.555Z","sessionId":"0d383375-f089-4390-9654-8bb4d0e070f8","continuedInSessionId":"7860fb2d-3f33-4632-be11-694e47ffc67a"}'
const transcriptLine = (session: string, i: number) => JSON.stringify({
    type: 'assistant', sessionId: session, uuid: `u-${i}`,
    message: { role: 'assistant', content: [{ type: 'text', text: `reply ${i} continued-in continuedInSessionId` }] },
})

let dir = ''
let ownerTx = ''
let forkTx = ''

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-fork-'))
    ownerTx = path.join(dir, `${OWNER_SESSION}.jsonl`)
    forkTx = path.join(dir, `${FORK_SESSION}.jsonl`)
    fs.writeFileSync(ownerTx, [0, 1, 2].map(i => transcriptLine(OWNER_SESSION, i)).join('\n') + '\n')
    fs.writeFileSync(forkTx, '')
})
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

const ev = (e: Partial<TraceEvent> & { claude_pid?: string }): TraceEvent => ({
    tab_id: TAB, agent: 'claude', event: 'PostToolUse', ts: 0, ...e,
} as TraceEvent)
const own = (e: Partial<TraceEvent>) => ev({ session_id: OWNER_SESSION, transcript_path: ownerTx, claude_pid: String(OWNER), ...e } as Partial<TraceEvent>)
const fork = (e: Partial<TraceEvent>) => ev({ session_id: FORK_SESSION, transcript_path: forkTx, claude_pid: String(FORK), ...e } as Partial<TraceEvent>)
const spare = (e: Partial<TraceEvent>) => ev({ session_id: SPARE_SESSION, transcript_path: path.join(dir, `${SPARE_SESSION}.jsonl`), claude_pid: String(SPARE), ...e } as Partial<TraceEvent>)

function setup (opts: { alive?: (pid: number) => boolean, record?: boolean } = {}) {
    if (opts.record ?? true) {
        fs.appendFileSync(ownerTx, CONTINUED_IN + '\n')
    }
    const h = new ReplayHarness()
    const reads: string[] = []
    h.watcher.isPidAlive = opts.alive ?? (() => true)
    // No ps needed: a fork is not a bg-spare, and Windows has no ps at all.
    h.watcher.processArgs = () => null
    h.watcher.readContinuedIn = (p: string, s: string) => {
        reads.push(p)
        return readContinuedInSessions(p, s)
    }
    h.watcher.setNow(100_000)
    h.watcher.setTabOwnerPid(TAB, OWNER)
    h.process(own({ event: 'UserPromptSubmit', ts: 1000 }))
    h.process(own({ event: 'Stop', ts: 1010 }))
    return { h, reads }
}

describe('a conversation forked into a background session', () => {
    it('follows the forked session (froze before the fix)', () => {
        const { h } = setup()
        h.process(fork({ event: 'UserPromptSubmit', ts: 2000 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.getStatus(TAB)?.sessionId).toBe(FORK_SESSION)
        h.process(fork({ event: 'PostToolUse', tool_name: 'Agent', spawn_agent_id: FLUTTER, ts: 2005 }))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(fork({ event: 'Stop', ts: 2010 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('reads the transcript once, not per event, after adopting', () => {
        const { h, reads } = setup()
        for (let i = 0; i < 10; i++) {
            h.process(fork({ event: 'PostToolUse', ts: 2000 + i }))
        }
        expect(reads).toHaveLength(1)
    })

    it('still refuses the claimed spare running another session', () => {
        const { h, reads } = setup()
        h.process(fork({ event: 'UserPromptSubmit', ts: 2000 }))
        h.process(spare({ event: 'SessionStart', source: 'startup', ts: 2010 } as Partial<TraceEvent>))
        h.process(spare({ event: 'Stop', ts: 2020 }))
        expect(h.getStatus(TAB)?.sessionId).toBe(FORK_SESSION)
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        // Looked up in the fork's transcript (the anchor now), which has no record.
        expect(reads.filter(p => p === forkTx).length).toBeLessThanOrEqual(1)
    })

    it('refuses the spare even before the fork is adopted, and throttles its lookups', () => {
        const { h, reads } = setup()
        for (let i = 0; i < 5; i++) {
            h.process(spare({ event: 'PostToolUse', ts: 2000 + i }))
        }
        expect(h.getStatus(TAB)?.sessionId).toBe(OWNER_SESSION)
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
        expect(reads).toHaveLength(1)
    })

    it('refuses a record whose sessionId is not the tab\'s session', () => {
        const { h } = setup({ record: false })
        fs.appendFileSync(ownerTx, JSON.stringify({
            type: 'continued-in', timestamp: '2026-12-17T12:29:31.555Z',
            sessionId: SPARE_SESSION, continuedInSessionId: FORK_SESSION,
        }) + '\n')
        h.process(fork({ event: 'UserPromptSubmit', ts: 2000 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
        expect(h.getStatus(TAB)?.sessionId).toBe(OWNER_SESSION)
    })

    it('refuses a record of another type naming the session', () => {
        const { h } = setup({ record: false })
        fs.appendFileSync(ownerTx, JSON.stringify({
            type: 'user', sessionId: OWNER_SESSION, continuedInSessionId: FORK_SESSION,
        }) + '\n')
        h.process(fork({ event: 'UserPromptSubmit', ts: 2000 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('picks the fork up once the record lands after its first events', () => {
        const { h, reads } = setup({ record: false })
        h.process(fork({ event: 'SessionStart', source: 'resume', ts: 2000 } as Partial<TraceEvent>))
        h.process(fork({ event: 'UserPromptSubmit', ts: 2001 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
        expect(reads).toHaveLength(1)
        fs.appendFileSync(ownerTx, CONTINUED_IN + '\n')
        // Within the retry window: still throttled.
        h.watcher.setNow(100_000 + CONTINUED_IN_RETRY_MS - 1)
        h.process(fork({ event: 'PostToolUse', ts: 2002 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
        expect(reads).toHaveLength(1)
        h.watcher.setNow(100_000 + CONTINUED_IN_RETRY_MS)
        h.process(fork({ event: 'PostToolUse', ts: 2003 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.getStatus(TAB)?.sessionId).toBe(FORK_SESSION)
        expect(reads).toHaveLength(2)
    })

    it('follows a fork of the fork (chained handoff)', () => {
        const { h } = setup()
        h.process(fork({ event: 'Stop', ts: 2000 }))
        fs.appendFileSync(forkTx, JSON.stringify({
            type: 'continued-in', timestamp: '2026-12-17T13:00:00.000Z',
            sessionId: FORK_SESSION, continuedInSessionId: NEWER_SESSION,
        }) + '\n')
        h.process(ev({ session_id: NEWER_SESSION, transcript_path: path.join(dir, `${NEWER_SESSION}.jsonl`), claude_pid: String(NEWER), event: 'UserPromptSubmit', ts: 3000 } as Partial<TraceEvent>))
        expect(h.getStatus(TAB)?.sessionId).toBe(NEWER_SESSION)
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
    })

    it('does not follow the fork once a new claude owns the tab', () => {
        const { h } = setup()
        h.process(fork({ event: 'Stop', ts: 2000 }))
        h.watcher.setTabOwnerPid(TAB, 55555)
        h.process(fork({ event: 'UserPromptSubmit', ts: 2100 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('does not adopt a fork after an owner change wiped the anchor', () => {
        const { h } = setup()
        h.watcher.setTabOwnerPid(TAB, 55555)
        h.process(fork({ event: 'UserPromptSubmit', ts: 2000 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('stops following when the forked process exits', () => {
        let forkAlive = true
        const { h } = setup({ alive: pid => pid !== FORK || forkAlive })
        h.process(fork({ event: 'Stop', ts: 2000 }))
        forkAlive = false
        h.process(fork({ event: 'UserPromptSubmit', ts: 2100 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('refuses a nested `claude -p` with a fresh session', () => {
        const { h } = setup({ record: false })
        h.process(ev({ session_id: 'nested-1', claude_pid: '51234', event: 'SessionStart', source: 'startup', ts: 2000 } as Partial<TraceEvent>))
        h.process(ev({ session_id: 'nested-1', claude_pid: '51234', event: 'SessionEnd', ts: 2010 }))
        expect(h.getStatus(TAB)?.sessionId).toBe(OWNER_SESSION)
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })
})

describe('review follow-ups', () => {
    it('adopts the daemon respawning the forked session under a new pid', () => {
        const RESPAWN = 30131
        let forkAlive = true
        const { h } = setup({ alive: pid => pid !== FORK || forkAlive })
        h.process(fork({ event: 'Stop', ts: 2000 }))
        forkAlive = false
        // The respawned worker is not a bg-spare: a ps probe would refuse it.
        h.watcher.processArgs = () => '/Users/dev/.local/share/claude/versions/2.1.347 --session-id 7860fb2d --fork-session'
        h.process(ev({ session_id: FORK_SESSION, transcript_path: forkTx, claude_pid: String(RESPAWN), event: 'UserPromptSubmit', ts: 2100 } as Partial<TraceEvent>))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.getStatus(TAB)?.sessionId).toBe(FORK_SESSION)
    })

    it('does not let a second pid on the forked session in while the adopted one lives', () => {
        const { h } = setup()
        h.process(fork({ event: 'Stop', ts: 2000 }))
        h.process(ev({ session_id: FORK_SESSION, transcript_path: forkTx, claude_pid: '30131', event: 'UserPromptSubmit', ts: 2100 } as Partial<TraceEvent>))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('rebuilds the anchor after a window reload from the owner\'s replayed events', () => {
        fs.appendFileSync(ownerTx, CONTINUED_IN + '\n')
        const h = new ReplayHarness()
        h.watcher.isPidAlive = () => true
        h.watcher.processArgs = () => null
        h.watcher.setNow(100_000)
        // Cold load: the log is replayed before TabMonitor knows the owner.
        h.process(own({ event: 'UserPromptSubmit', ts: 1000 }))
        h.process(own({ event: 'Stop', ts: 1010 }))
        h.process(fork({ event: 'UserPromptSubmit', ts: 2000 }))
        h.process(fork({ event: 'Stop', ts: 2010 }))
        // First poll after the reload; the viewer claude sends no more hooks.
        h.watcher.setTabOwnerPid(TAB, OWNER)
        h.process(fork({ event: 'UserPromptSubmit', ts: 3000 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.getStatus(TAB)?.sessionId).toBe(FORK_SESSION)
    })

    it('replays the fork\'s events that were dropped before the record landed', () => {
        const { h } = setup({ record: false })
        h.process(fork({ event: 'SessionStart', source: 'resume', ts: 2000 } as Partial<TraceEvent>))
        h.process(fork({ event: 'UserPromptSubmit', ts: 2001 }))
        h.process(fork({ event: 'PostToolUse', tool_name: 'Agent', spawn_agent_id: FLUTTER, ts: 2002 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        fs.appendFileSync(ownerTx, CONTINUED_IN + '\n')
        h.watcher.setNow(100_000 + CONTINUED_IN_RETRY_MS)
        h.process(fork({ event: 'PreToolUse', tool_name: 'Bash', ts: 2010 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.getStatus(TAB)?.sessionId).toBe(FORK_SESSION)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('drops held events that are too old', () => {
        const { h } = setup({ record: false })
        h.process(fork({ event: 'PostToolUse', tool_name: 'Agent', spawn_agent_id: FLUTTER, ts: 2000 }))
        fs.appendFileSync(ownerTx, CONTINUED_IN + '\n')
        h.watcher.setNow(100_000 + PENDING_FORK_EVENT_MS + 1)
        h.process(fork({ event: 'UserPromptSubmit', ts: 2100 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('holds a bounded number of events per session and few sessions per tab', () => {
        const { h } = setup({ record: false })
        for (let s = 0; s < 10; s++) {
            for (let i = 0; i < PENDING_FORK_EVENT_MAX + 20; i++) {
                h.process(ev({ session_id: `spare-${s}`, claude_pid: String(40000 + s), event: 'PostToolUse', ts: 2000 + i } as Partial<TraceEvent>))
            }
        }
        const held = (h.watcher as any).pendingForkEvents.get(TAB) as Map<string, unknown[]>
        expect(held.size).toBeLessThanOrEqual(4)
        for (const list of held.values()) {
            expect(list.length).toBeLessThanOrEqual(PENDING_FORK_EVENT_MAX)
        }
        h.watcher.setTabOwnerPid(TAB, 8000)
        expect((h.watcher as any).pendingForkEvents.has(TAB)).toBe(false)
    })

    it('does not replay the spare\'s held events into the tab', () => {
        const { h } = setup({ record: false })
        h.process(spare({ event: 'PostToolUse', tool_name: 'Agent', spawn_agent_id: 'spare-agent', ts: 2000 }))
        fs.appendFileSync(ownerTx, CONTINUED_IN + '\n')
        h.watcher.setNow(100_000 + CONTINUED_IN_RETRY_MS)
        h.process(fork({ event: 'UserPromptSubmit', ts: 2010 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Working)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('resets the adoption when a new claude owns the tab after a null', () => {
        const { h } = setup()
        h.process(fork({ event: 'Stop', ts: 2000 }))
        h.watcher.setTabOwnerPid(TAB, null)
        h.watcher.setTabOwnerPid(TAB, 8000)
        h.process(fork({ event: 'UserPromptSubmit', ts: 2100 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
    })

    it('handles owner events without transcript_path: no crash, no adoption', () => {
        fs.appendFileSync(ownerTx, CONTINUED_IN + '\n')
        const h = new ReplayHarness()
        h.watcher.isPidAlive = () => true
        h.watcher.processArgs = () => null
        h.watcher.setNow(100_000)
        h.watcher.setTabOwnerPid(TAB, OWNER)
        const noTx = (e: Partial<TraceEvent>) => ev({ session_id: OWNER_SESSION, claude_pid: String(OWNER), ...e } as Partial<TraceEvent>)
        h.process(noTx({ event: 'UserPromptSubmit', ts: 1000 }))
        h.process(noTx({ event: 'Stop', ts: 1010 }))
        h.process(fork({ event: 'UserPromptSubmit', ts: 2000 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
        expect(h.getStatus(TAB)?.sessionId).toBe(OWNER_SESSION)
    })

    it('goes back to the viewer once the tab\'s own claude reports again', () => {
        // Documented behaviour: the owner speaking again moves the anchor back
        // to its session; the fork's later events are then refused, as with an
        // adopted bg-spare whose session no longer matches.
        const { h } = setup()
        h.process(fork({ event: 'UserPromptSubmit', ts: 2000 }))
        expect(h.getStatus(TAB)?.sessionId).toBe(FORK_SESSION)
        h.process(own({ event: 'UserPromptSubmit', ts: 3000 }))
        h.process(own({ event: 'Stop', ts: 3010 }))
        expect(h.getStatus(TAB)?.sessionId).toBe(OWNER_SESSION)
        h.process(fork({ event: 'UserPromptSubmit', ts: 3100 }))
        expect(h.getStatus(TAB)?.status).toBe(TabStatus.Idle)
        expect(h.getStatus(TAB)?.sessionId).toBe(OWNER_SESSION)
    })
})

describe('readContinuedInSessions', () => {
    it('finds the real record', () => {
        fs.appendFileSync(ownerTx, CONTINUED_IN + '\n')
        expect(readContinuedInSessions(ownerTx, OWNER_SESSION)).toEqual([FORK_SESSION])
        expect(readContinuedInSessions(ownerTx, FORK_SESSION)).toEqual([])
    })

    it('reads only a bounded tail of a large transcript', () => {
        // Record buried before 1 MB of later lines: outside the tail window.
        fs.appendFileSync(ownerTx, CONTINUED_IN + '\n')
        const filler = transcriptLine(OWNER_SESSION, 9) + '\n'
        fs.appendFileSync(ownerTx, filler.repeat(Math.ceil(1024 * 1024 / filler.length)))
        expect(fs.statSync(ownerTx).size).toBeGreaterThan(CONTINUED_IN_TAIL_BYTES * 4)
        expect(readContinuedInSessions(ownerTx, OWNER_SESSION)).toEqual([])
        // At the end it is found, and a partial first line is skipped safely.
        fs.appendFileSync(ownerTx, CONTINUED_IN + '\n')
        expect(readContinuedInSessions(ownerTx, OWNER_SESSION)).toEqual([FORK_SESSION])
        expect(readContinuedInSessions(ownerTx, OWNER_SESSION, CONTINUED_IN.length + 10)).toEqual([FORK_SESSION])
    })

    it('returns nothing for a missing file', () => {
        expect(readContinuedInSessions(path.join(dir, 'nope.jsonl'), OWNER_SESSION)).toEqual([])
    })
})
