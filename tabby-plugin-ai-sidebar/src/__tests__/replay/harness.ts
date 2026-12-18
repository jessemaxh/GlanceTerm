/**
 * Layer 2 test harness — drives HookWatcherService from synthetic or
 * captured NDJSON traces without touching the filesystem, without
 * needing Angular DI, and without standing up the renderer.
 *
 * What it covers:
 *   - Replays one fixture line at a time so a spec can assert state
 *     after specific events (e.g. "phantom SubagentStop doesn't pop").
 *   - Skips the watcher's start() side effects (fs.watch, periodic
 *     rescan, hooks dir create), so a CI run leaves no file artefacts
 *     and runs in milliseconds.
 *   - Resets startupTs to 0 so fixture timestamps from years ago still
 *     pass the staleness gate that gates counter mutations on the real
 *     `Date.now()`-derived value.
 *
 * Design intent: this is the seam Layer 3 (CDP-driven E2E) will plug
 * into a different driver (renderer + real watcher fed from real
 * Tabby tabs). Tests stay declarative; the harness is the only piece
 * that knows how to talk to one transport vs another.
 */

import * as fs from 'fs'
import * as path from 'path'

import { HookAdapterRegistry } from '../../hook-adapters/registry'
import type { HookRuntimeService } from '../../hook-runtime.service'
import { HookWatcherService, HookSnapshot } from '../../hook-watcher.service'

/**
 * Shape of one NDJSON line the on-disk handler writes. Kept as a wide
 * type because fixtures are authored by hand and may omit optional
 * fields the runtime would populate; the real `HookStatusFile`
 * interface inside hook-watcher.service.ts is the same shape but
 * private. Mirrored here so tests can construct events without
 * exposing the production interface.
 */
export interface TraceEvent {
    tab_id: string
    agent: string
    event: string
    matcher?: string
    tool_name?: string
    session_id?: string
    cwd?: string
    ts: number
    bg?: 0 | 1
    interrupted?: 0 | 1
    /** Active model slug — Codex stamps every event, Claude only SessionStart.
     *  Mirrors HookStatusFile.model; drives the sticky-model assertions. */
    model?: string
    /** Top-level on subagent-context events (its tool calls, its
     *  SubagentStop). Empty / missing on main-agent events. */
    agent_id?: string
    /** Companion to agent_id — informational. */
    agent_type?: string
    /** Extracted from PostToolUse(Agent).tool_response.agentId in the
     *  real handler. Empty / missing on every other event. */
    spawn_agent_id?: string
    /** Extracted from PostToolUse(SendMessage).tool_input.to in the real
     *  handler, ONLY when the result confirms "resumed from transcript in
     *  the background". A second authoritative spawn source (tombstone-
     *  exempt). Empty / missing on every other event. */
    resumed_agent_id?: string
    /** Extracted from PostToolUse(Monitor).tool_response.{taskId,task_id}
     *  in the real handler. Empty / missing on every other event. */
    monitor_task_id?: string
    /** Extracted from PostToolUse(Monitor).tool_input.timeout_ms in the
     *  real handler — the monitor's give-up deadline, used for TTL
     *  eviction. Missing / 0 → watcher falls back to its default cap. */
    monitor_timeout_ms?: number
    /** Extracted from PreToolUse(TaskStop).tool_input.{task_id,taskId}
     *  in the real handler. Empty / missing on every other event. */
    stop_task_id?: string
    /** Set to 1 by the handler on an auto-approved PermissionRequest — drives
     *  the processEvent override that maps it to `working` instead of
     *  needs_permission. Missing / 0 on every genuinely user-gated request. */
    auto_approved?: 0 | 1
    /** SessionStart source (`startup`/`resume`/`clear`/`compact`). Only
     *  `compact` is acted on — a post-compaction SessionStart is held as a
     *  status no-op so the row doesn't read idle while the agent works on. */
    source?: string
    /** `tool_response.backgroundTaskId` of a PostToolUse(Bash) that left a
     *  shell in the background; `bg` on the same line says whether the agent
     *  asked for that. Mirrors HookStatusFile.bg_task_id. */
    bg_task_id?: string
    /** `<task-id>` / `<status>` of a task notification (UserPromptSubmit). */
    notice_task_id?: string
    notice_status?: string
    /** 1 when a Stop / SubagentStop carried Claude's list of running
     *  background tasks; `live_task_ids` is then that list, comma-separated. */
    tasks_reported?: 0 | 1
    live_task_ids?: string
    /** PostToolUse(Agent) of a foreground agent that already finished: its id.
     *  Mirrors HookStatusFile.fg_done_agent_id; read by the drift detector only. */
    fg_done_agent_id?: string
}

/**
 * Test-friendly subclass of HookWatcherService:
 *   - start() is a no-op (real version creates the hooks dir, attaches
 *     fs.watch, schedules a 30s rescan — all of which the harness
 *     replaces with explicit replay() calls).
 *   - startupTs is forced to 0 so any fixture timestamp counts as
 *     "fresh" and runs through the counter-mutation path (real value
 *     is `Date.now()` floored to the second).
 *   - replay() exposes the private processEvent() under a clean name
 *     and dispatches to the registry adapter for the event's `agent`
 *     field. Returns the same `changed` boolean processEvent does so
 *     a future test can assert "this event was a no-op for state".
 */
class ReplayWatcher extends (HookWatcherService as any) {
    /** Controllable wall-clock for monitor-TTL eviction. Defaults to 0 so
     *  every monitor a spec adds stays live (deadlines are positive — a
     *  monitor's eventAt + timeout is always > 0), preserving the
     *  lifecycle assertions that predate the TTL. A spec that exercises
     *  eviction calls setNow() to advance past a monitor's deadline. */
    private _now = 0

    async start (): Promise<void> {
        // Intentionally empty — see class docstring.
    }

    constructor (registry: HookAdapterRegistry, runtime: HookRuntimeService) {
        super(registry, runtime)
        // Force-zero the staleness gate. Done in the subclass constructor
        // because the parent set it from Date.now() before this body runs;
        // overwriting `private readonly` here is a deliberate test seam.
        ;(this as any).startupTs = 0
    }

    protected now (): number {
        return this._now
    }

    setNow (ms: number): void {
        this._now = ms
    }

    replay (parsed: TraceEvent): boolean {
        const reg = (this as any).registry as HookAdapterRegistry
        const adapter = reg.forTool(parsed.agent as any)
        if (!adapter) return false
        return (this as any).processEvent(parsed, adapter)
    }

    /** Direct read of the per-tab live-id set for assertions that go
     *  beyond just the count. Returns a frozen copy so tests can't
     *  mutate state by accident. */
    liveAgentIdsFor (tabId: string): ReadonlySet<string> {
        const set = (this as any).liveAgentIds.get(tabId) as Set<string> | undefined
        return new Set(set ?? [])
    }
}

/**
 * Public harness API used by spec files. Hides the DI / subclass
 * mechanics; specs deal in `process(event)` + `getSubagentInFlight()`.
 */
export class ReplayHarness {
    readonly watcher: ReplayWatcher

    constructor () {
        const registry = new HookAdapterRegistry()
        // HookWatcherService only touches `runtime` inside start() /
        // rescan paths, both of which the subclass disables. A typed
        // stub is enough — the harness will throw if a future refactor
        // makes processEvent reach into runtime.
        const runtime = {} as HookRuntimeService
        this.watcher = new ReplayWatcher(registry, runtime)
    }

    /** Feed one event through the watcher. Returns whether internal
     *  state changed — useful for asserting "phantom event was dropped
     *  on the floor". */
    process (event: TraceEvent): boolean {
        return this.watcher.replay(event)
    }

    /** Convenience: process every line in a fixture in order, without
     *  checkpoints. For specs that just want end-state assertions. */
    processAll (events: TraceEvent[]): void {
        for (const e of events) this.process(e)
    }

    getSubagentInFlight (tabId: string): number {
        return this.watcher.getSubagentInFlight(tabId)
    }

    getMonitorInFlight (tabId: string): number {
        return this.watcher.getMonitorInFlight(tabId)
    }

    getAutoBgShellInFlight (tabId: string): number {
        return this.watcher.getAutoBgShellInFlight(tabId)
    }

    getWorkflowInFlight (tabId: string): number {
        return this.watcher.getWorkflowInFlight(tabId)
    }

    getWorkflowStartedAt (tabId: string): number | null {
        return this.watcher.getWorkflowStartedAt(tabId)
    }

    /** Advance the harness's monitor-TTL clock (ms-since-epoch). Lets a
     *  spec assert that a monitor self-evicts once `now` passes its
     *  `eventAt + timeout_ms + grace` deadline, without real time. */
    setNow (ms: number): void {
        this.watcher.setNow(ms)
    }

    getStatus (tabId: string): HookSnapshot | null {
        return this.watcher.getStatus(tabId)
    }

    liveAgentIdsFor (tabId: string): ReadonlySet<string> {
        return this.watcher.liveAgentIdsFor(tabId)
    }
}

/**
 * Load and parse an NDJSON fixture file by name. Fixtures live in a
 * fixed location relative to the package root (`src/__tests__/replay/
 * fixtures/`); vitest runs from the package directory so process.cwd()
 * resolves correctly. Skips blank lines so fixtures can be visually
 * grouped with empty separators.
 *
 * Authoring choice over import.meta-relative resolution: the root
 * tsconfig still targets module=es2015 for the production bundle,
 * which forbids import.meta. A fixed lookup directory keeps tests
 * portable across both the bundler-built and ts-node-direct paths.
 */
export function loadFixture (name: string): TraceEvent[] {
    const fullPath = path.resolve(process.cwd(), 'src/__tests__/replay/fixtures', name)
    const raw = fs.readFileSync(fullPath, 'utf8')
    return raw
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
        .map(line => JSON.parse(line) as TraceEvent)
}
