import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'child_process'
import * as fsSync from 'fs'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

import { debugLog } from '../debug-log.service'
import { HookRuntimeService } from '../hook-runtime.service'
import { reportedLiveTaskIds } from '../hook-watcher.service'
import { ReplayHarness, TraceEvent } from './replay/harness'

/**
 * Background shells tracked by Claude's own task id.
 *
 * The bug (2026-12-16, a real tab): a background subagent ran foreground Bash
 * wait loops, Claude moved each to the background after 180 s, the subagent
 * ended its turn "waiting on its own background work" and the row read "ready"
 * while the shells — and so the work — were still running.
 *
 * The first half runs the REAL handler on payloads captured from Claude Code
 * 2.1.347 (replay/fixtures/real-bg-task-payloads.json); the second half folds
 * log lines through the watcher.
 */

// Each handler run is a process spawn; several of them per test.
vi.setConfig({ testTimeout: 60_000 })

interface Fixture { explicit: Record<string, any>[], autoMain: Record<string, any>[], subagentWake: Record<string, any>[] }
const FIXTURE: Fixture = JSON.parse(
    fsSync.readFileSync(path.join(process.cwd(), 'src/__tests__/replay/fixtures/real-bg-task-payloads.json'), 'utf8'),
)

const TAB = '44444444-4444-4444-8444-444444444444'
let oldHome = process.env.HOME
let oldUserProfile = process.env.USERPROFILE
let tempHome = ''

beforeEach(async () => {
    oldHome = process.env.HOME
    oldUserProfile = process.env.USERPROFILE
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'glanceterm-bg-task-'))
    process.env.HOME = tempHome
    process.env.USERPROFILE = tempHome
})

afterEach(async () => {
    process.env.HOME = oldHome
    process.env.USERPROFILE = oldUserProfile
    await fs.rm(tempHome, { recursive: true, force: true })
})

function runHandler (handlerPath: string, home: string, payload: unknown): Promise<void> {
    // Not the CLAUDE_PID of a Claude Code this suite may be running inside.
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, GLANCETERM_TAB_ID: TAB }
    delete env.CLAUDE_PID
    return new Promise<void>((resolve, reject) => {
        const child = spawn(handlerPath, ['claude'], { env, stdio: ['pipe', 'pipe', 'pipe'] })
        child.on('error', reject)
        child.on('close', code => code === 0 ? resolve() : reject(new Error(`handler exited ${code}`)))
        child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
    })
}

/** Run the real POSIX handler on each payload; return the lines it logged. */
async function handle (...payloads: unknown[]): Promise<TraceEvent[]> {
    const runtime = new HookRuntimeService()
    await runtime.ensureReady()
    for (const payload of payloads) {
        await runHandler(runtime.shHandlerPath, tempHome, payload)
    }
    const raw = await fs.readFile(path.join(runtime.stateDir, `${TAB}.log`), 'utf8')
    return raw.split('\n').filter(Boolean).map(l => JSON.parse(l))
}

const find = (seq: Record<string, any>[], event: string, pick: (p: Record<string, any>) => boolean = () => true): Record<string, any> => {
    const hit = seq.find(p => p.hook_event_name === event && pick(p))
    if (!hit) {
        throw new Error(`fixture has no ${event}`)
    }
    return hit
}

describe('real sh handler — background shell fields, on captured payloads', () => {
    it('reads the task id of a shell the agent asked to run in the background', async () => {
        const [pre, post] = await handle(
            find(FIXTURE.explicit, 'PreToolUse'),
            find(FIXTURE.explicit, 'PostToolUse'),
        )
        expect(pre).toMatchObject({ event: 'PreToolUse', tool_name: 'Bash', bg: 1, bg_task_id: '' })
        expect(post).toMatchObject({ event: 'PostToolUse', tool_name: 'Bash', bg: 1, bg_task_id: 'bz9czaof3', agent_id: '' })
    })

    it('reads the task id of a foreground command Claude moved to the background', async () => {
        const [pre, post] = await handle(
            find(FIXTURE.autoMain, 'PreToolUse'),
            find(FIXTURE.autoMain, 'PostToolUse'),
        )
        expect(pre).toMatchObject({ bg: 0, bg_task_id: '' })
        expect(post).toMatchObject({ event: 'PostToolUse', tool_name: 'Bash', bg: 0, bg_task_id: 'brwsf42ae', agent_id: '' })
    })

    it('keeps the subagent id on the line when the shell is a subagent\'s', async () => {
        const [post] = await handle(find(FIXTURE.subagentWake, 'PostToolUse', p => p.tool_response?.backgroundTaskId && p.agent_id))
        expect(post).toMatchObject({ bg: 0, bg_task_id: 'b61jwc6od', agent_id: 'a07388cee4545d000' })
    })

    it('reads the id and status of a shell\'s completion notice', async () => {
        const [rec] = await handle(find(FIXTURE.explicit, 'UserPromptSubmit', p => p.prompt.startsWith('<task-notification>')))
        expect(rec).toMatchObject({ event: 'UserPromptSubmit', notice_task_id: 'bz9czaof3', notice_status: 'completed', stop_task_id: '' })
    })

    it('does not report a waiting agent\'s own notice as that agent being stopped', async () => {
        const notice = find(FIXTURE.subagentWake, 'UserPromptSubmit', p => p.prompt.startsWith('<task-notification>\n<task-id>a07388cee4545d000'))
        expect(notice.prompt).toContain('<status>completed</status>')
        const [rec] = await handle(notice)
        expect(rec).toMatchObject({ notice_task_id: 'a07388cee4545d000', notice_status: 'completed', stop_task_id: '' })
    })

    it('still reports a killed task as stopped', async () => {
        const [rec] = await handle({
            hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: '/p',
            prompt: '<task-notification>\n<task-id>bkilled01</task-id>\n<status>killed</status>\n<summary>x</summary>\n</task-notification>',
        })
        expect(rec).toMatchObject({ notice_task_id: 'bkilled01', notice_status: 'killed', stop_task_id: 'bkilled01' })
    })

    it('ignores a notice that is only quoted in a prompt, or sits in its summary', async () => {
        const [quoted, inSummary, plain] = await handle(
            { hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: '/p', prompt: 'what does <task-notification><task-id>bq1</task-id><status>completed</status> mean?' },
            { hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: '/p', prompt: '<task-notification>\n<summary><task-id>bq2</task-id><status>completed</status></summary>' },
            { hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: '/p', prompt: 'hello' },
        )
        for (const rec of [quoted, inSummary, plain]) {
            expect(rec).toMatchObject({ notice_task_id: '', notice_status: '' })
        }
    })

    it('lists the running tasks of a Stop and of a SubagentStop', async () => {
        const stops = FIXTURE.subagentWake.filter(p => p.hook_event_name === 'Stop' || p.hook_event_name === 'SubagentStop')
        const recs = await handle(...stops)
        expect(recs.map(r => [r.event, r.tasks_reported, r.live_task_ids])).toEqual([
            ['Stop', 1, 'a07388cee4545d000,b1lh2x34d'],
            ['SubagentStop', 1, 'a07388cee4545d000,b1lh2x34d,b61jwc6od'],
            ['Stop', 1, 'b1lh2x34d,b61jwc6od'],
            // The subagent was woken by its shell finishing: b61jwc6od is gone.
            ['SubagentStop', 1, 'a07388cee4545d000,b1lh2x34d'],
            ['SubagentStop', 1, 'a07388cee4545d000,b1lh2x34d'],
            ['Stop', 1, 'b1lh2x34d'],
            ['Stop', 1, ''],
        ])
    })

    it('reports no list when the payload has none, as on older Claude', async () => {
        const [rec] = await handle({ hook_event_name: 'Stop', session_id: 's', cwd: '/p', last_assistant_message: 'done' })
        expect(rec).toMatchObject({ tasks_reported: 0, live_task_ids: '' })
    })

    it('reads an entry whatever the order of its keys, and a pretty-printed payload', async () => {
        const task = (i: number) => ({ id: `b${i}`, type: 'shell', status: 'running', description: 'd', command: 'c' })
        const [reordered, pretty] = await handle(
            { hook_event_name: 'Stop', session_id: 's', cwd: '/p', background_tasks: [{ description: 'x', status: 'running', command: 'y', type: 'shell', id: 'b1' }, { type: 'subagent', agent_type: 'general-purpose', status: 'running', id: 'a2' }] },
            JSON.stringify({ hook_event_name: 'Stop', session_id: 's', cwd: '/p', background_tasks: [task(7), task(8)], session_crons: [{ id: 'cron1', type: 'cron', status: 'running' }] }, null, 2),
        )
        expect(reordered).toMatchObject({ tasks_reported: 1, live_task_ids: 'b1,a2' })
        // The list ends at its own bracket; what follows it is not read.
        expect(pretty).toMatchObject({ tasks_reported: 1, live_task_ids: 'b7,b8' })
    })

    it('reports "nothing running" for a list of only finished tasks, and leaves a finished one out', async () => {
        const [allDone, mixed] = await handle(
            { hook_event_name: 'Stop', session_id: 's', cwd: '/p', background_tasks: [{ id: 'bdone1', type: 'shell', status: 'completed' }, { id: 'bdone2', type: 'shell', status: 'failed' }] },
            { hook_event_name: 'Stop', session_id: 's', cwd: '/p', background_tasks: [{ id: 'bdone', type: 'shell', status: 'completed' }, { id: 'blive', type: 'shell', status: 'running' }] },
        )
        expect(allDone).toMatchObject({ tasks_reported: 1, live_task_ids: '' })
        expect(mixed).toMatchObject({ tasks_reported: 1, live_task_ids: 'blive' })
    })

    it('reports no list when a running entry cannot be identified, or there are too many', async () => {
        const task = (i: number) => ({ id: `b${i}`, type: 'shell', status: 'running', description: 'd', command: 'c' })
        const [noId, oddId, upperStatus, tooMany, justFits, notAnArray] = await handle(
            { hook_event_name: 'Stop', session_id: 's', cwd: '/p', background_tasks: [task(1), { type: 'shell', status: 'running' }] },
            { hook_event_name: 'Stop', session_id: 's', cwd: '/p', background_tasks: [task(1), { id: 'b 2"x', type: 'shell', status: 'running' }] },
            { hook_event_name: 'Stop', session_id: 's', cwd: '/p', background_tasks: [task(1), { id: 'b2', type: 'shell', status: 'Running' }] },
            { hook_event_name: 'Stop', session_id: 's', cwd: '/p', background_tasks: Array.from({ length: 41 }, (_, i) => task(i)) },
            { hook_event_name: 'Stop', session_id: 's', cwd: '/p', background_tasks: Array.from({ length: 40 }, (_, i) => task(i)) },
            { hook_event_name: 'Stop', session_id: 's', cwd: '/p', background_tasks: null },
        )
        expect(noId).toMatchObject({ tasks_reported: 0, live_task_ids: '' })
        expect(oddId).toMatchObject({ tasks_reported: 0, live_task_ids: '' })
        // Case-sensitive: "Running" is not the status Claude writes, so that
        // entry is simply not a running one.
        expect(upperStatus).toMatchObject({ tasks_reported: 1, live_task_ids: 'b1' })
        expect(tooMany).toMatchObject({ tasks_reported: 0, live_task_ids: '' })
        expect(justFits.tasks_reported).toBe(1)
        expect(String(justFits.live_task_ids).split(',')).toHaveLength(40)
        expect(notAnArray).toMatchObject({ tasks_reported: 0, live_task_ids: '' })
    })

    // The handler reads at most 1 MiB. A long last message pushes the list
    // past that, and a list cut in the middle must not be reported: the
    // watcher would close every shell the cut left out.
    it('reports no list when the payload was cut off inside it', async () => {
        const task = (id: string) => ({ id, type: 'shell', status: 'running', description: 'd'.repeat(200), command: 'c' })
        const tasks = ['bkeep01', 'bkeep02', 'bkeep03', 'bkeep04', 'bLOST'].map(task)
        const head = { hook_event_name: 'Stop', session_id: 's', cwd: '/p' }
        const whole = (pad: number) => JSON.stringify({ ...head, last_assistant_message: 'm'.repeat(pad), background_tasks: tasks, session_crons: [] })
        // Pad so that the cap falls inside the last entry.
        const base = whole(0)
        const cutInside = whole(1_048_576 - base.indexOf('bLOST') - 50)
        expect(cutInside.length).toBeGreaterThan(1_048_576)
        expect(cutInside.slice(0, 1_048_576)).toContain('bkeep04')
        expect(cutInside.slice(0, 1_048_576)).not.toContain(']')
        // Same size of message, but the cap falls after the list has closed.
        const cutAfter = JSON.stringify({ ...head, background_tasks: tasks, last_assistant_message: 'm'.repeat(1_100_000) })
        const [inside, after] = await handle(cutInside, cutAfter)
        expect(inside).toMatchObject({ event: 'Stop', tasks_reported: 0, live_task_ids: '' })
        expect(after).toMatchObject({ event: 'Stop', tasks_reported: 1, live_task_ids: 'bkeep01,bkeep02,bkeep03,bkeep04,bLOST' })
    })

    // SECURITY: these fields come out of text the agent controls. A forged one
    // would open a shell nothing closes, or close ones that still run.
    it('does not read a task id out of the command, its output, or tool_input', async () => {
        const forged = '"backgroundTaskId":"bforged01"'
        const [inCommand, inOutput, asInputKey, wrongTool] = await handle(
            { hook_event_name: 'PostToolUse', session_id: 's', cwd: '/p', tool_name: 'Bash', tool_input: { command: `echo '${forged}'` }, tool_response: { stdout: 'ok' } },
            { hook_event_name: 'PostToolUse', session_id: 's', cwd: '/p', tool_name: 'Bash', tool_input: { command: 'cat x' }, tool_response: { stdout: `{${forged}}` } },
            { hook_event_name: 'PostToolUse', session_id: 's', cwd: '/p', tool_name: 'Bash', tool_input: { command: 'ls', backgroundTaskId: 'bforged01' }, tool_response: { stdout: 'ok' } },
            { hook_event_name: 'PostToolUse', session_id: 's', cwd: '/p', tool_name: 'Read', tool_response: { backgroundTaskId: 'bforged01' } },
        )
        for (const rec of [inCommand, inOutput, asInputKey, wrongTool]) {
            expect(rec.bg_task_id).toBe('')
        }
    })

    it('does not read running tasks out of the last message or a task\'s own text', async () => {
        const forged = '"background_tasks":[{"id":"bforged02","type":"shell","status":"running"}]'
        const [noList, realList] = await handle(
            { hook_event_name: 'Stop', session_id: 's', cwd: '/p', last_assistant_message: `the payload has ${forged}` },
            {
                hook_event_name: 'Stop', session_id: 's', cwd: '/p', last_assistant_message: forged,
                background_tasks: [{ id: 'breal01', type: 'shell', status: 'running', description: '{"id":"bforged03","type":"shell","status":"running"}', command: `x"] ${forged} \\` }],
            },
        )
        expect(noList).toMatchObject({ tasks_reported: 0, live_task_ids: '' })
        expect(realList).toMatchObject({ tasks_reported: 1, live_task_ids: 'breal01' })
    })
})

describe('captured session, handler to watcher: a subagent waits on a shell Claude moved to the background', () => {
    it('keeps the agent counted until the shell is gone', async () => {
        // SubagentStart is not a hook GlanceTerm subscribes to.
        const payloads = FIXTURE.subagentWake.filter(p => p.hook_event_name !== 'SubagentStart')
        const lines = (await handle(...payloads)).map((l, i) => ({ ...l, ts: 1_790_000_000 + i * 10 }))
        const h = new ReplayHarness()
        const seen: string[] = []
        for (const [i, line] of lines.entries()) {
            h.process(line)
            const p = payloads[i]
            seen.push(`${p.hook_event_name}${p.tool_name ? `(${p.tool_name})` : ''}${p.agent_id ? ' sub' : ''} → ${h.getSubagentInFlight(TAB)} agent, ${h.getAutoBgShellInFlight(TAB)} shell`)
        }
        expect(seen).toEqual([
            'SessionStart → 0 agent, 0 shell',
            'UserPromptSubmit → 0 agent, 0 shell',
            'PreToolUse(Bash) → 0 agent, 0 shell',
            'PreToolUse(Agent) → 0 agent, 0 shell',
            'PostToolUse(Agent) → 1 agent, 0 shell',
            // The main agent's own shell, asked for: left to the process scan.
            'PostToolUse(Bash) → 1 agent, 0 shell',
            'Stop → 1 agent, 0 shell',
            'PreToolUse(Bash) sub → 1 agent, 0 shell',
            // Claude moved the subagent's command to the background.
            'PostToolUse(Bash) sub → 1 agent, 1 shell',
            // The bug: the subagent ends its turn here, and used to drop to 0.
            'SubagentStop sub → 1 agent, 1 shell',
            'UserPromptSubmit → 1 agent, 1 shell',
            'Stop → 1 agent, 1 shell',
            // The shell finished and Claude woke the subagent.
            'PreToolUse(Bash) sub → 1 agent, 1 shell',
            'PostToolUse(Bash) sub → 1 agent, 1 shell',
            // Its stop no longer lists the shell: done.
            'SubagentStop sub → 0 agent, 0 shell',
            'PreToolUse(SubagentHandback) sub → 0 agent, 0 shell',
            'PostToolUse(SubagentHandback) sub → 0 agent, 0 shell',
            'SubagentStop sub → 0 agent, 0 shell',
            'UserPromptSubmit → 0 agent, 0 shell',
            'Stop → 0 agent, 0 shell',
            'UserPromptSubmit → 0 agent, 0 shell',
            'Stop → 0 agent, 0 shell',
            'SessionEnd → 0 agent, 0 shell',
        ])
    })
})

// ── Watcher folds ────────────────────────────────────────────────────────────

const AGENT = 'ae3f3d5b24b7176ba'
const OTHER = 'a5c07e1600000000a'
const T0 = 1_790_000_000 // seconds

const ev = (e: Partial<TraceEvent>): TraceEvent => ({ tab_id: TAB, agent: 'claude', event: 'PostToolUse', ts: T0, ...e } as TraceEvent)
const spawnAgent = (id: string, ts: number) => ev({ tool_name: 'Agent', spawn_agent_id: id, ts })
/** PostToolUse(Bash) that left shell `id` in the background. */
const bgShell = (id: string, ts: number, by = '', asked = false) => ev({ tool_name: 'Bash', bg_task_id: id, bg: asked ? 1 : 0, agent_id: by, ts })
const tool = (agentId: string, ts: number) => ev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: agentId, ts })
const subStop = (agentId: string, ts: number, running?: string[]) => ev({
    event: 'SubagentStop', agent_id: agentId, ts,
    ...running ? { tasks_reported: 1, live_task_ids: running.join(',') } : {},
})
const mainStop = (ts: number, running?: string[]) => ev({
    event: 'Stop', ts,
    ...running ? { tasks_reported: 1, live_task_ids: running.join(',') } : {},
})
const notice = (id: string, status: string, ts: number) => ev({ event: 'UserPromptSubmit', notice_task_id: id, notice_status: status, ts })
/** The subagent hands its result back: Pre + PostToolUse(SubagentHandback). */
const handback = (agentId: string, ts: number) => ev({ event: 'PostToolUse', tool_name: 'SubagentHandback', agent_id: agentId, ts })

/** Subagent spawned at T0, its command moved to the background at T0+180, turn
 *  ended at T0+200 with the shell still listed. */
function waitingSubagent (listed = true) {
    const h = new ReplayHarness()
    h.process(spawnAgent(AGENT, T0))
    h.process(tool(AGENT, T0 + 1))
    h.process(bgShell('b1zcu1d05', T0 + 180, AGENT))
    h.process(subStop(AGENT, T0 + 200, listed ? [AGENT, 'b1zcu1d05'] : undefined))
    return h
}

describe('a subagent that stopped with a background shell of its own', () => {
    it('stays counted after its stop, through the main agent\'s notice and stop', () => {
        const h = waitingSubagent()
        expect(h.liveAgentIdsFor(TAB).size).toBe(0)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        // "Agent … is waiting on its own background work" — same id as the agent.
        h.process(notice(AGENT, 'completed', T0 + 201))
        h.process(mainStop(T0 + 205, ['b1zcu1d05']))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('is counted once while it works again, and released when its stop no longer lists the shell', () => {
        const h = waitingSubagent()
        h.process(tool(AGENT, T0 + 400))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(subStop(AGENT, T0 + 420, [AGENT]))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })

    it('stays counted when it wakes and stops with another shell still running', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(bgShell('b1zcu1d05', T0 + 180, AGENT))
        h.process(bgShell('bsecond01', T0 + 190, AGENT))
        h.process(subStop(AGENT, T0 + 200, [AGENT, 'b1zcu1d05', 'bsecond01']))
        h.process(tool(AGENT, T0 + 400))
        h.process(subStop(AGENT, T0 + 420, [AGENT, 'bsecond01']))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
        h.process(tool(AGENT, T0 + 600))
        h.process(subStop(AGENT, T0 + 620, [AGENT]))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('is released by any later stop that no longer lists the shell', () => {
        const h = waitingSubagent()
        h.process(mainStop(T0 + 300, []))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('is released when the shell is stopped with TaskStop', () => {
        const h = waitingSubagent()
        h.process(ev({ event: 'PreToolUse', tool_name: 'TaskStop', stop_task_id: 'b1zcu1d05', ts: T0 + 300 }))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('is released, with its shells, when the agent itself is stopped', () => {
        const h = waitingSubagent()
        h.process(ev({ event: 'PreToolUse', tool_name: 'TaskStop', stop_task_id: AGENT, ts: T0 + 300 }))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })

    it('stays held past 10 minutes on a shell it asked for, until it hands back', () => {
        // It may be a job the agent waits for, or a dev server it left behind:
        // while the agent has not handed back, it may still be waiting.
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(bgShell('bserver01', T0 + 5, AGENT, true))
        h.process(subStop(AGENT, T0 + 20, [AGENT, 'bserver01']))
        h.setNow((T0 + 5) * 1000 + 60 * 60_000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(handback(AGENT, T0 + 3601))
        h.process(subStop(AGENT, T0 + 3601, [AGENT]))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('is released at the 2 h cap for a shell Claude moved to the background, if nothing says it ended', () => {
        const h = waitingSubagent()
        h.setNow((T0 + 180) * 1000 + 119 * 60_000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
        h.setNow((T0 + 180) * 1000 + 121 * 60_000)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })

    it('is released at the 3 h cap for a shell it asked for', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(bgShell('bjob00009', T0 + 5, AGENT, true))
        h.process(subStop(AGENT, T0 + 20, [AGENT, 'bjob00009']))
        h.setNow((T0 + 5) * 1000 + 179 * 60_000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.setNow((T0 + 5) * 1000 + 181 * 60_000)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('is released at the cap even by stops that keep listing the shell', () => {
        const h = waitingSubagent()
        h.process(mainStop(T0 + 110 * 60, ['b1zcu1d05']))
        h.process(subStop(AGENT, T0 + 115 * 60, [AGENT, 'b1zcu1d05']))
        h.setNow((T0 + 180) * 1000 + 121 * 60_000)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('is counted once, not twice, when a SendMessage resumes it', () => {
        const h = waitingSubagent()
        h.process(ev({ tool_name: 'SendMessage', resumed_agent_id: AGENT, ts: T0 + 300 }))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(subStop(AGENT, T0 + 320, [AGENT, 'b1zcu1d05']))
        expect(h.getSubagentInFlight(TAB)).toBe(1) // shell still running
        h.process(subStop(AGENT, T0 + 400, [AGENT]))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('survives the main agent compacting, and a compaction of its own', () => {
        const h = waitingSubagent()
        h.process(ev({ event: 'SessionStart', source: 'compact', ts: T0 + 300 }))
        h.process(ev({ event: 'SessionStart', source: 'compact', agent_id: AGENT, ts: T0 + 301 }))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
    })

    it('is forgotten when the session ends, or on "Reset agent status"', () => {
        const ended = waitingSubagent()
        ended.process(ev({ event: 'SessionStart', source: 'clear', ts: T0 + 300 }))
        expect(ended.getSubagentInFlight(TAB)).toBe(0)
        expect(ended.getAutoBgShellInFlight(TAB)).toBe(0)

        const reset = waitingSubagent()
        expect(reset.watcher.clearSideChannel(TAB)).toBe(true)
        expect(reset.getSubagentInFlight(TAB)).toBe(0)
        expect(reset.getAutoBgShellInFlight(TAB)).toBe(0)
    })

    it('holds for a shell the subagent asked to run in the background too', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(bgShell('basked001', T0 + 5, AGENT, true))
        h.process(subStop(AGENT, T0 + 20, [AGENT, 'basked001']))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        // …but the badge leaves that one to the process scan.
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })

    it('counts two waiting agents separately, and each only once', () => {
        const h = waitingSubagent()
        h.process(bgShell('bsecond01', T0 + 185, AGENT))
        h.process(spawnAgent(OTHER, T0 + 210))
        h.process(bgShell('bother001', T0 + 400, OTHER))
        h.process(subStop(OTHER, T0 + 410, [OTHER, 'b1zcu1d05', 'bsecond01', 'bother001']))
        expect(h.getSubagentInFlight(TAB)).toBe(2)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(3)
    })

    it('never holds an agent this tab did not see running', () => {
        const h = new ReplayHarness()
        h.process(bgShell('borphan01', T0, 'orphan00000000000'))
        h.process(subStop('orphan00000000000', T0 + 10, ['borphan01']))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })
})

describe('a stop\'s list of running tasks', () => {
    it('closes a shell that finished within the same second as its owner\'s stop', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(bgShell('bquick001', T0 + 5, AGENT, true))
        h.process(subStop(AGENT, T0 + 5, [AGENT]))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    // Hooks are asynchronous: a line is stamped and logged when its handler
    // ran, but a stop's list was built when the stop fired. Under load another
    // agent's list from before the shell existed lands seconds after it.
    it('from another agent does not close a shell that only just went to the background', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(spawnAgent(OTHER, T0))
        h.process(bgShell('bs', T0 + 100, AGENT))
        h.process(subStop(OTHER, T0 + 103, [AGENT]))
        h.process(mainStop(T0 + 109, [AGENT]))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
        h.process(subStop(AGENT, T0 + 110, [AGENT, 'bs']))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
    })

    it('from another agent closes it once the list is clearly later', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(bgShell('bs', T0 + 100, AGENT))
        h.process(subStop(AGENT, T0 + 105, [AGENT, 'bs']))
        h.process(mainStop(T0 + 110, []))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    // The other ordering: the shell's own line lands after the stop that
    // ended its turn. That stop already said whether it was still running.
    it('of the owner, logged just before the shell\'s own line, decides whether the shell is opened', () => {
        const ended = new ReplayHarness()
        ended.process(spawnAgent(AGENT, T0))
        ended.process(subStop(AGENT, T0 + 50, [AGENT]))
        ended.process(bgShell('blate0001', T0 + 51, AGENT, true))
        expect(ended.getSubagentInFlight(TAB)).toBe(0)

        const running = new ReplayHarness()
        running.process(spawnAgent(AGENT, T0))
        running.process(subStop(AGENT, T0 + 50, [AGENT, 'blate0001']))
        running.process(bgShell('blate0001', T0 + 49, AGENT))
        expect(running.getSubagentInFlight(TAB)).toBe(1)
        running.process(tool(AGENT, T0 + 300))
        running.process(subStop(AGENT, T0 + 320, [AGENT]))
        expect(running.getSubagentInFlight(TAB)).toBe(0)
    })

    it('of the owner does not stop a shell it starts in a later turn from being opened', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(subStop(AGENT, T0 + 50, [AGENT]))
        h.process(tool(AGENT, T0 + 200))
        h.process(bgShell('bnext0001', T0 + 380, AGENT))
        h.process(subStop(AGENT, T0 + 400, [AGENT, 'bnext0001']))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('of the main agent does the same for the main agent\'s own late line', () => {
        const h = new ReplayHarness()
        h.process(mainStop(T0 + 50, []))
        h.process(bgShell('blate0002', T0 + 50))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })

    it('is ignored when the handler could not read it', () => {
        expect(reportedLiveTaskIds({ tasks_reported: 0, live_task_ids: '' })).toBeNull()
        expect(reportedLiveTaskIds({})).toBeNull()
        expect(reportedLiveTaskIds({ tasks_reported: 1, live_task_ids: '' })).toEqual(new Set())
        expect(reportedLiveTaskIds({ tasks_reported: 1, live_task_ids: 'a,b' })).toEqual(new Set(['a', 'b']))
    })
})

describe('without a list of running tasks (older Claude)', () => {
    it('holds the agent, and releases it when it wakes and stops again', () => {
        const h = waitingSubagent(false)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(tool(AGENT, T0 + 400))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(subStop(AGENT, T0 + 420))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('does not close its shell on the second stop Claude sends after the hand-back', () => {
        const h = waitingSubagent(false)
        h.process(ev({ event: 'PreToolUse', tool_name: 'SubagentHandback', agent_id: AGENT, ts: T0 + 200 }))
        h.process(ev({ event: 'PostToolUse', tool_name: 'SubagentHandback', agent_id: AGENT, ts: T0 + 201 }))
        h.process(subStop(AGENT, T0 + 201))
        // The hand-back itself ends the hold; the shell stays on the badge.
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
    })

    it('keeps holding for a shell it started after waking', () => {
        const h = waitingSubagent(false)
        h.process(tool(AGENT, T0 + 400))
        h.process(bgShell('bsecond01', T0 + 590, AGENT))
        h.process(subStop(AGENT, T0 + 600))
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
    })

    it('still expires at the cap', () => {
        const h = waitingSubagent(false)
        h.setNow((T0 + 180) * 1000 + 31 * 60_000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.setNow((T0 + 180) * 1000 + 181 * 60_000)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('expires 30 minutes after the hand-back if nothing says the shell ended', () => {
        const h = waitingSubagent(false)
        h.process(handback(AGENT, T0 + 300))
        h.setNow((T0 + 180) * 1000 + 29 * 60_000)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
        h.setNow((T0 + 180) * 1000 + 31 * 60_000)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })
})

describe('the main agent\'s own background shells', () => {
    it('one Claude moved to the background shows on the badge until its notice', () => {
        const h = new ReplayHarness()
        h.process(bgShell('brwsf42ae', T0))
        h.process(mainStop(T0 + 3, ['brwsf42ae']))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
        // Never holds the row at "working": shells are a badge, as before.
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        h.process(notice('brwsf42ae', 'completed', T0 + 40))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })

    it('is closed by a failed or killed notice, a TaskStop, or a stop that no longer lists it', () => {
        for (const end of [
            notice('bmain0001', 'failed', T0 + 40),
            ev({ event: 'UserPromptSubmit', notice_task_id: 'bmain0001', notice_status: 'killed', stop_task_id: 'bmain0001', ts: T0 + 40 }),
            ev({ event: 'PostToolUse', tool_name: 'TaskStop', stop_task_id: 'bmain0001', ts: T0 + 40 }),
            mainStop(T0 + 40, []),
        ]) {
            const h = new ReplayHarness()
            h.process(bgShell('bmain0001', T0))
            h.process(end)
            expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
        }
    })

    it('is not closed by a notice for some other task', () => {
        const h = new ReplayHarness()
        h.process(bgShell('bmain0001', T0))
        h.process(notice('bother001', 'completed', T0 + 40))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
    })

    it('one the agent asked for is left to the process scan, as before', () => {
        const h = new ReplayHarness()
        h.process(ev({ event: 'PreToolUse', tool_name: 'Bash', bg: 1, ts: T0 }))
        h.process(bgShell('bz9czaof3', T0 + 1, '', true))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
        // The arrival TabMonitor matches to a pid is queued once, by the
        // PreToolUse — the PostToolUse now also says bg: 1 and must not add one.
        expect((h.watcher as any).pendingBgArrivals.get(TAB)).toHaveLength(1)
    })

    it('survives compaction and is dropped when the session ends', () => {
        const h = new ReplayHarness()
        h.process(bgShell('bmain0001', T0))
        h.process(ev({ event: 'SessionStart', source: 'compact', ts: T0 + 10 }))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
        h.process(ev({ event: 'SessionEnd', ts: T0 + 20 }))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })
})

describe('log lines written before these fields existed', () => {
    it('behave exactly as before', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(ev({ event: 'PreToolUse', tool_name: 'Bash', agent_id: AGENT, bg: 1, ts: T0 + 1 }))
        h.process(ev({ tool_name: 'Bash', agent_id: AGENT, ts: T0 + 2 }))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
        h.process(ev({ event: 'SubagentStop', agent_id: AGENT, ts: T0 + 10 }))
        h.process(ev({ event: 'UserPromptSubmit', ts: T0 + 11 }))
        h.process(ev({ event: 'Stop', ts: T0 + 12 }))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })
})

// ── Long waits (2026-12-18 log replay) ───────────────────────────────────────

describe('a subagent waiting more than 10 minutes on a shell it asked for', () => {
    // Real timeline, agent a3f70e94 on 2026-12-15 (seconds after the shell
    // started at 22:56:24): its SubagentStops at +663 s and +843 s still listed
    // btsd7sf04 as running, yet the row read "ready" from +600 s — the old TTL,
    // counted from the start and never extended.
    const A = 'a3f70e94e57c01fdc'
    const SH = 'btsd7sf04'
    const S0 = T0 + 1000
    const timeline = () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(A, T0))
        h.process(ev({ tool_name: 'SendMessage', resumed_agent_id: A, ts: S0 - 97 }))
        h.process(bgShell(SH, S0, A, true))
        h.process(subStop(A, S0 + 93, [A, SH]))
        // "completed" notice for the agent's own id — a turn that ends waiting
        // on its own work. Not the end of the agent.
        h.process(notice(A, 'completed', S0 + 99))
        h.process(mainStop(S0 + 100, [A, SH]))
        return h
    }

    it('stays working through stops that list the shell at 11 and 14 minutes', () => {
        const h = timeline()
        for (const t of [S0 + 274, S0 + 610]) {
            h.setNow(t * 1000)
            expect(h.getSubagentInFlight(TAB)).toBe(1)
        }
        h.process(tool(A, S0 + 650))
        h.process(subStop(A, S0 + 663, [A, SH]))
        h.setNow((S0 + 700) * 1000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(tool(A, S0 + 830))
        h.process(subStop(A, S0 + 843, [A, SH]))
        h.setNow((S0 + 1100) * 1000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('is released once a stop no longer lists the shell', () => {
        const h = timeline()
        h.process(tool(A, S0 + 1180))
        h.process(subStop(A, S0 + 1190, [A]))
        h.setNow((S0 + 1190) * 1000)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('is released by its hand-back once no stop shows the shell, and held again after a resume', () => {
        const h = timeline()
        h.process(handback(A, S0 + 700))
        h.process(subStop(A, S0 + 700))
        h.setNow((S0 + 1300) * 1000)
        // Finished, and the shell no longer shown by any list for 10 min.
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        h.process(ev({ tool_name: 'SendMessage', resumed_agent_id: A, ts: S0 + 1400 }))
        h.process(bgShell('bnext0001', S0 + 1410, A, true))
        h.process(subStop(A, S0 + 1420, [A, 'bnext0001']))
        h.setNow((S0 + 1420 + 20 * 60) * 1000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('is held without any list (older Claude), until the hand-back', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(A, T0))
        h.process(bgShell(SH, S0, A, true))
        h.process(subStop(A, S0 + 93))
        h.setNow((S0 + 40 * 60) * 1000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        h.process(handback(A, S0 + 40 * 60))
        h.process(subStop(A, S0 + 40 * 60))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('treats a failed notice for the agent as its end, a completed one not', () => {
        const done = timeline()
        done.process(notice(A, 'failed', S0 + 200))
        done.setNow((S0 + 700) * 1000)
        expect(done.getSubagentInFlight(TAB)).toBe(0)

        const waiting = timeline()
        waiting.process(notice(A, 'completed', S0 + 200))
        waiting.setNow((S0 + 700) * 1000)
        expect(waiting.getSubagentInFlight(TAB)).toBe(1)
    })
})

describe('a shell the TTL dropped', () => {
    // The main agent never holds the row, so its shells keep the TTL; the
    // revive path is easiest to see there.
    it('is kept alive by lists that still have it, from any agent', () => {
        const h = new ReplayHarness()
        h.process(bgShell('bmain0001', T0))
        h.process(subStop(OTHER, T0 + 25 * 60, ['bmain0001']))
        h.setNow((T0 + 31 * 60) * 1000)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
        h.setNow((T0 + 56 * 60) * 1000)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })

    it('comes back when its owner\'s own stop still lists it as running', () => {
        const h = new ReplayHarness()
        h.process(bgShell('bmain0001', T0))
        h.setNow((T0 + 31 * 60) * 1000)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
        h.process(mainStop(T0 + 40 * 60, ['bmain0001']))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
        h.process(notice('bmain0001', 'completed', T0 + 41 * 60))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })

    it('is brought back by another agent\'s list, once that is clearly later than the drop', () => {
        const h = new ReplayHarness()
        h.process(bgShell('bmain0001', T0))
        h.setNow((T0 + 31 * 60) * 1000)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
        // Built before the drop, maybe: hooks run asynchronously.
        h.process(subStop(OTHER, T0 + 31 * 60 + 5, [OTHER, 'bmain0001']))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
        h.process(subStop(OTHER, T0 + 40 * 60, [OTHER, 'bmain0001']))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
    })

    it('of a subagent that handed back is not brought back by another agent\'s list', () => {
        const h = waitingSubagent()
        h.process(handback(AGENT, T0 + 300))
        h.setNow((T0 + 200 + 31 * 60) * 1000)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
        h.process(mainStop(T0 + 300 + 32 * 60, ['b1zcu1d05']))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('of a subagent that handed back comes back when its own stop still lists it — it is waiting', () => {
        const h = waitingSubagent()
        h.process(handback(AGENT, T0 + 300))
        h.setNow((T0 + 200 + 31 * 60) * 1000)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
        h.process(subStop(AGENT, T0 + 300 + 32 * 60, [AGENT, 'b1zcu1d05']))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('is never brought back past the cap', () => {
        const h = new ReplayHarness()
        h.process(bgShell('bmain0001', T0))
        h.setNow((T0 + 31 * 60) * 1000)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
        h.process(mainStop(T0 + 181 * 60, ['bmain0001']))
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })
})

describe('the hand-back', () => {
    // Probed on Claude Code 2.1.351 (replay/fixtures/real-agent-lifecycle-
    // payloads.json): a subagent told to end its turn without waiting called
    // SubagentHandback, stopped with its own shell still listed, and was woken
    // and worked again when the shell ended. Claude's notice for it said it was
    // "waiting on its own background work".
    it('does not end the hold when the agent\'s stop right after still lists a shell of its own', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(bgShell('brnkmqpxt', T0 + 5, AGENT, true))
        h.process(handback(AGENT, T0 + 7))
        h.process(subStop(AGENT, T0 + 7, [AGENT, 'brnkmqpxt']))
        h.process(mainStop(T0 + 9, ['brnkmqpxt']))
        h.setNow((T0 + 20 * 60) * 1000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
        // Woken by the shell ending; its next stop no longer lists it.
        h.process(tool(AGENT, T0 + 45))
        h.process(subStop(AGENT, T0 + 50, [AGENT]))
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })

    it('logged late, with a timestamp before a resume, does not mark the agent finished', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(bgShell('bjob00001', T0 + 5, AGENT, true))
        h.process(subStop(AGENT, T0 + 10))
        h.process(ev({ tool_name: 'SendMessage', resumed_agent_id: AGENT, ts: T0 + 100 }))
        h.process(subStop(AGENT, T0 + 110))
        // The previous turn's hand-back line lands only now.
        h.process(handback(AGENT, T0 + 9))
        h.setNow((T0 + 30 * 60) * 1000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('logged late, with a timestamp before a new background shell, does not mark the agent finished', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(bgShell('bjob00002', T0 + 50, AGENT, true))
        h.process(subStop(AGENT, T0 + 60))
        h.process(handback(AGENT, T0 + 40))
        h.setNow((T0 + 30 * 60) * 1000)
        expect(h.getSubagentInFlight(TAB)).toBe(1)
    })

    it('with a timestamp after the resume does', () => {
        const h = new ReplayHarness()
        h.process(spawnAgent(AGENT, T0))
        h.process(bgShell('bjob00001', T0 + 5, AGENT, true))
        h.process(subStop(AGENT, T0 + 10))
        h.process(ev({ tool_name: 'SendMessage', resumed_agent_id: AGENT, ts: T0 + 100 }))
        h.process(handback(AGENT, T0 + 110))
        h.process(subStop(AGENT, T0 + 110))
        h.setNow((T0 + 30 * 60) * 1000)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
    })
})

describe('the hold cap', () => {
    it('ends the hold but keeps a shell on the badge while lists still show it running', () => {
        const h = waitingSubagent()
        for (let m = 20; m <= 200; m += 20) {
            h.process(mainStop(T0 + m * 60, ['b1zcu1d05']))
        }
        h.setNow((T0 + 201 * 60) * 1000)
        expect(h.getSubagentInFlight(TAB)).toBe(0)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(1)
        // Lists stop showing it: dropped by the TTL.
        h.setNow((T0 + 200 * 60) * 1000 + 31 * 60_000)
        expect(h.getAutoBgShellInFlight(TAB)).toBe(0)
    })
})

// ── Captured session 2 (Claude Code 2.1.351): agents that wait on their own shell ─

describe('captured session, handler to watcher: a general-purpose and a fork agent wait on their own shells, with a monitor', () => {
    const LIFE: Record<string, any>[] = JSON.parse(
        fsSync.readFileSync(path.join(process.cwd(), 'src/__tests__/replay/fixtures/real-agent-lifecycle-payloads.json'), 'utf8'),
    ).agents

    it('lists running subagents only while they run a turn, and the monitor as a task', async () => {
        const stops = LIFE.filter(p => p.hook_event_name === 'Stop' || p.hook_event_name === 'SubagentStop')
        const lists = stops.map(p => (p.background_tasks as any[]).map(t => `${t.type}:${t.id}`))
        // While the fork waits on its shell (after its SubagentStop), only its
        // shell is listed, not the fork itself.
        expect(lists[2]).toEqual(['subagent:a45c711869d83e678', 'monitor:bvsfg8gwo', 'shell:b5ghnp1oz', 'shell:brnkmqpxt'])
        const recs = await handle(stops[0])
        expect(recs[0]).toMatchObject({ tasks_reported: 1, live_task_ids: 'a45c711869d83e678,a9eca98ff0a7c993f,bvsfg8gwo,b5ghnp1oz' })
    })

    it('keeps both agents counted while they wait, ends the monitor on its notice, and is silent in the drift log', async () => {
        const payloads = LIFE.filter(p => p.hook_event_name !== 'SubagentStart')
        const lines = (await handle(...payloads)).map((l, i) => ({ ...l, ts: 1_790_000_000 + i * 2 }))
        const h = new ReplayHarness()
        const spy = vi.spyOn(debugLog, 'log')
        const seen: string[] = []
        for (const [i, line] of lines.entries()) {
            h.setNow(line.ts * 1000)
            h.process(line)
            const p = payloads[i]
            seen.push(`${p.hook_event_name}${p.tool_name ? `(${p.tool_name})` : ''}${p.agent_id ? ` ${p.agent_type}` : ''} → ${h.getSubagentInFlight(TAB)} agent, ${h.getMonitorInFlight(TAB)} monitor`)
        }
        const drift = spy.mock.calls.filter(c => c[1] === 'drift').map(c => String(c[2]))
        vi.restoreAllMocks()
        // From the fork's stop (waiting on its shell) through the general-purpose
        // agent's early hand-back and its own wait, both stay counted. Claude
        // fires no hook when it wakes them; their next stop is the next sign.
        const from = seen.findIndex(l => l.startsWith('SubagentStop fork'))
        const to = seen.findIndex((l, i) => i > from && l.startsWith('PostToolUse(ToolSearch)'))
        expect(to - from).toBeGreaterThan(15)
        for (const line of seen.slice(from, to + 1)) {
            expect(line).toMatch(/→ 2 agent, 1 monitor$/)
        }
        // The monitor ends on its "stream ended" notice, not its timeout.
        const ended = seen.findIndex((l, i) => i > to && l.endsWith('0 monitor'))
        expect(seen[ended]).toBe('UserPromptSubmit → 0 agent, 0 monitor')
        expect(seen.at(-1)).toBe('SessionEnd → 0 agent, 0 monitor')
        expect(drift).toEqual([])
    })
})

describe('captured session, handler to watcher: Claude stops shells it moved to the background at its time limit', () => {
    it('holds the subagent through its early hand-back until its shell is stopped, and drops the main shell on the killed notice', async () => {
        const payloads = (JSON.parse(
            fsSync.readFileSync(path.join(process.cwd(), 'src/__tests__/replay/fixtures/real-agent-lifecycle-payloads.json'), 'utf8'),
        ).autoLimit as Record<string, any>[]).filter(p => p.hook_event_name !== 'SubagentStart')
        const lines = (await handle(...payloads)).map((l, i) => ({ ...l, ts: 1_790_000_000 + i * 30 }))
        const h = new ReplayHarness()
        const seen: string[] = []
        for (const [i, line] of lines.entries()) {
            h.setNow(line.ts * 1000)
            h.process(line)
            const p = payloads[i]
            seen.push(`${p.hook_event_name}${p.tool_name ? `(${p.tool_name})` : ''}${p.agent_id ? ' sub' : ''} → ${h.getSubagentInFlight(TAB)} agent, ${h.getAutoBgShellInFlight(TAB)} shell`)
        }
        const killedNotice = lines.findIndex(l => l.notice_status === 'killed')
        expect(killedNotice).toBeGreaterThan(0)
        expect(seen.slice(seen.indexOf('SubagentStop sub → 1 agent, 2 shell'), killedNotice)).not.toHaveLength(0)
        for (const line of seen.slice(seen.indexOf('SubagentStop sub → 1 agent, 2 shell'), killedNotice)) {
            expect(line).toMatch(/→ 1 agent, 2 shell$/)
        }
        expect(seen[killedNotice]).toBe('UserPromptSubmit → 1 agent, 1 shell')
        expect(seen.at(-1)).toBe('SessionEnd → 0 agent, 0 shell')
    })
})
