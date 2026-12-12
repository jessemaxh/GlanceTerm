/**
 * Pure detection / decision logic for the compositor-spin watchdog (see
 * spinWatchdog.ts for the Electron glue and the background).
 *
 * No Electron, no timers, no I/O: the caller feeds cumulative CPU counters
 * and a timestamp, and gets back what to do. That keeps every rule here
 * unit-testable with a fake clock.
 *
 * The signal: a renderer that burns a lot of CPU for a long time while its
 * JS main thread is nearly idle. The busy thread is then Chromium's cc
 * Compositor thread (the unbounded FrameSequenceTracker list), not anything
 * our code or a terminal output storm does, because both of those run on the
 * main thread.
 */

export interface SpinConfig {
    /** How often the caller samples. Used to detect sampling gaps. */
    intervalMs: number
    /** Rolling window the averages are taken over. */
    windowMs: number
    /** Renderer process CPU (percent of one core), averaged over the window, at or above which it is suspicious. */
    cpuPct: number
    /** Every single sample interval inside the window must also be at least this busy (rejects bursty load). */
    minIntervalCpuPct: number
    /** JS main-thread CPU (percent of one core), averaged over the window, below which the main thread counts as idle. */
    mainPct: number
    /** Minimum time between two GPU-process kills. */
    cooldownMs: number
    /** How long after a kill to judge whether it helped. */
    verifyDelayMs: number
    /** Give up for the session after this many kills that did not help. */
    maxIneffective: number
}

export const DEFAULT_SPIN_CONFIG: SpinConfig = {
    intervalMs: 30_000,
    windowMs: 10 * 60_000,
    cpuPct: 80,
    minIntervalCpuPct: 50,
    mainPct: 25,
    cooldownMs: 60 * 60_000,
    verifyDelayMs: 3 * 60_000,
    maxIneffective: 2,
}

/** One renderer's cumulative counters at sample time. */
export interface RendererSample {
    pid: number
    /** Human label for logs (e.g. "window#3"). */
    label?: string
    /** Cumulative CPU seconds of the whole renderer process. */
    procCpuSec: number
    /** Cumulative CPU seconds of the renderer's JS main thread; undefined when it could not be read. */
    mainCpuSec?: number
}

export interface SpinReport {
    pid: number
    label?: string
    /** Averages over the window, percent of one core. */
    procPct: number
    mainPct: number
    /** Least busy single interval in the window. */
    minIntervalPct: number
    spanMs: number
}

export interface VerifyResult {
    pid: number
    label?: string
    beforePct: number
    afterPct: number
    effective: boolean
}

export type SpinEvent =
    /** Spin detected on these renderers: kill the GPU process now. */
    | { kind: 'kill', reports: SpinReport[] }
    /** Process CPU matched but the main thread was busy: legit work, not acted on. */
    | { kind: 'suppressed', reports: SpinReport[] }
    /** Spin detected but an earlier kill is still in its cooldown or verification. */
    | { kind: 'cooldown', reports: SpinReport[], remainingMs: number }
    /** Result of the post-kill check. `results` is empty when every trigger renderer went away (inconclusive, not counted). */
    | { kind: 'verified', effective: boolean, results: VerifyResult[], ineffectiveCount: number }
    /** Too many ineffective kills: the watchdog stops acting for this session. */
    | { kind: 'gave-up', ineffectiveCount: number }

/** CPU seconds over a wall-clock span, as percent of one core. */
function pct (cpuSec: number, wallMs: number): number {
    return wallMs > 0 ? cpuSec * 1000 / wallMs * 100 : 0
}

interface Point {
    t: number
    proc: number
    main?: number
}

interface PendingVerify {
    actionAt: number
    before: Map<number, SpinReport>
}

export class SpinDetector {
    private history = new Map<number, Point[]>()
    private labels = new Map<number, string | undefined>()
    private lastActionAt: number | null = null
    private pending: PendingVerify | null = null
    private ineffective = 0
    private gaveUp = false

    constructor (public readonly cfg: SpinConfig = DEFAULT_SPIN_CONFIG) { }

    get hasGivenUp (): boolean {
        return this.gaveUp
    }

    get ineffectiveCount (): number {
        return this.ineffective
    }

    /** Forget all measurements (e.g. the watchdog was switched off and on again). Keeps the rate limit and give-up state. */
    resetHistory (): void {
        this.history.clear()
        this.labels.clear()
    }

    /**
     * Feed one sampling round. `samples` must contain every live window
     * renderer; a pid that is missing is treated as gone and its history is
     * dropped. Returns the events to act on / log, in order.
     */
    observe (now: number, samples: RendererSample[]): SpinEvent[] {
        const events: SpinEvent[] = []
        this.ingest(now, samples)

        if (this.pending && now - this.pending.actionAt >= this.cfg.verifyDelayMs) {
            events.push(...this.verify(now))
        }
        if (this.gaveUp) {
            return events
        }

        const spinning: SpinReport[] = []
        const suppressed: SpinReport[] = []
        for (const pid of this.history.keys()) {
            const r = this.evaluate(pid, now)
            if (!r) {
                continue
            }
            if (r.mainPct < this.cfg.mainPct) {
                spinning.push(r)
            } else {
                suppressed.push(r)
            }
        }
        if (suppressed.length) {
            events.push({ kind: 'suppressed', reports: suppressed })
        }
        if (!spinning.length) {
            return events
        }

        const sinceAction = this.lastActionAt === null ? Infinity : now - this.lastActionAt
        if (this.pending !== null || sinceAction < this.cfg.cooldownMs) {
            const remainingMs = Math.max(0, this.cfg.cooldownMs - sinceAction)
            events.push({ kind: 'cooldown', reports: spinning, remainingMs })
            return events
        }

        this.lastActionAt = now
        this.pending = { actionAt: now, before: new Map(spinning.map(r => [r.pid, r])) }
        // Measure the after-state from scratch; the pre-kill points would
        // dilute it, and a fresh window must fill before any re-trigger.
        for (const pts of this.history.values()) {
            pts.splice(0, pts.length - 1)
        }
        events.push({ kind: 'kill', reports: spinning })
        return events
    }

    private ingest (now: number, samples: RendererSample[]): void {
        const seen = new Set<number>()
        const maxGap = this.cfg.intervalMs * 3
        const keepMs = this.cfg.windowMs + maxGap
        for (const s of samples) {
            if (!Number.isFinite(s.procCpuSec)) {
                continue
            }
            seen.add(s.pid)
            this.labels.set(s.pid, s.label)
            const p: Point = { t: now, proc: s.procCpuSec, main: Number.isFinite(s.mainCpuSec) ? s.mainCpuSec : undefined }
            let pts = this.history.get(s.pid)
            const last = pts?.[pts.length - 1]
            // Start over on a sampling gap (sleep, stalled main process) or a
            // counter that went backwards (pid reused by a new renderer).
            if (!pts || !last || now - last.t > maxGap || now <= last.t || p.proc < last.proc) {
                pts = []
                this.history.set(s.pid, pts)
            }
            pts.push(p)
            // Keep exactly one point at or before the window start as the baseline.
            while (pts.length > 2 && pts[1].t <= now - this.cfg.windowMs) {
                pts.shift()
            }
            while (pts.length > 1 && now - pts[0].t > keepMs) {
                pts.shift()
            }
        }
        for (const pid of [...this.history.keys()]) {
            if (!seen.has(pid)) {
                this.history.delete(pid)
                this.labels.delete(pid)
            }
        }
    }

    /** Window averages for one renderer, or null when the window is not covered or the process criteria are not met. */
    private evaluate (pid: number, now: number): SpinReport | null {
        const pts = this.history.get(pid)
        if (!pts || pts.length < 2) {
            return null
        }
        const base = pts[0]
        const last = pts[pts.length - 1]
        const spanMs = last.t - base.t
        if (base.t > now - this.cfg.windowMs || spanMs <= 0) {
            return null // window not fully covered yet
        }
        const procPct = pct(last.proc - base.proc, spanMs)
        let minIntervalPct = Infinity
        for (let i = 1; i < pts.length; i++) {
            minIntervalPct = Math.min(minIntervalPct, pct(pts[i].proc - pts[i - 1].proc, pts[i].t - pts[i - 1].t))
        }
        if (procPct < this.cfg.cpuPct || minIntervalPct < this.cfg.minIntervalCpuPct) {
            return null
        }
        if (base.main === undefined || last.main === undefined) {
            return null // no main-thread signal: never act blind
        }
        return {
            pid,
            label: this.labels.get(pid),
            procPct,
            mainPct: pct(last.main - base.main, spanMs),
            minIntervalPct,
            spanMs,
        }
    }

    private verify (now: number): SpinEvent[] {
        const pending = this.pending!
        const results: VerifyResult[] = []
        for (const [pid, before] of pending.before) {
            const pts = this.history.get(pid)
            if (!pts || pts.length < 2) {
                continue
            }
            const first = pts[0]
            const last = pts[pts.length - 1]
            if (last.t - first.t < this.cfg.verifyDelayMs / 2) {
                continue // not enough post-kill data for this renderer
            }
            const afterPct = pct(last.proc - first.proc, last.t - first.t)
            // Helped = back under the spin threshold's lower bound AND at
            // least halved. Both, so a renderer that is merely a bit less
            // busy, or one that was barely above threshold, does not count.
            const effective = afterPct < Math.min(this.cfg.minIntervalCpuPct, before.procPct / 2)
            results.push({ pid, label: before.label, beforePct: before.procPct, afterPct, effective })
        }
        if (!results.length) {
            // All trigger renderers vanished or lacked data. Keep waiting a
            // bit if some are still alive, else drop it as inconclusive.
            const anyAlive = [...pending.before.keys()].some(pid => this.history.has(pid))
            if (anyAlive && now - pending.actionAt < this.cfg.verifyDelayMs * 3) {
                return []
            }
            this.pending = null
            return [{ kind: 'verified', effective: false, results, ineffectiveCount: this.ineffective }]
        }
        this.pending = null
        const effective = results.every(r => r.effective)
        const events: SpinEvent[] = []
        if (!effective) {
            this.ineffective++
        }
        events.push({ kind: 'verified', effective, results, ineffectiveCount: this.ineffective })
        if (this.ineffective >= this.cfg.maxIneffective) {
            this.gaveUp = true
            events.push({ kind: 'gave-up', ineffectiveCount: this.ineffective })
        }
        return events
    }
}

/**
 * Test hook: environment overrides for the watchdog's OWN timing and
 * thresholds, so it can be exercised in a test instance without waiting
 * days for a real spin. They change nothing else and expose no control
 * from outside the process. Unset / invalid values keep the default.
 *
 *   GLANCETERM_SPIN_WATCHDOG_INTERVAL_S  sampling interval (s, min 1)
 *   GLANCETERM_SPIN_WATCHDOG_WINDOW_S    rolling window (s, min 1)
 *   GLANCETERM_SPIN_WATCHDOG_CPU_PCT     renderer CPU threshold (%, the per-interval floor follows at 5/8 of it)
 *   GLANCETERM_SPIN_WATCHDOG_MAIN_PCT    main-thread idle threshold (%)
 *   GLANCETERM_SPIN_WATCHDOG_COOLDOWN_S  min time between kills (s)
 *   GLANCETERM_SPIN_WATCHDOG_VERIFY_S    post-kill check delay (s, min 1)
 */
export function spinConfigFromEnv (env: Record<string, string | undefined>, base: SpinConfig = DEFAULT_SPIN_CONFIG): { cfg: SpinConfig, overridden: string[] } {
    const cfg = { ...base }
    const overridden: string[] = []
    const num = (name: string, min: number): number | null => {
        const raw = env[`GLANCETERM_SPIN_WATCHDOG_${name}`]
        if (raw === undefined || raw.trim() === '') {
            return null
        }
        const v = Number(raw)
        if (!Number.isFinite(v) || v < min) {
            return null
        }
        overridden.push(`${name}=${v}`)
        return v
    }
    const interval = num('INTERVAL_S', 1)
    if (interval !== null) {
        cfg.intervalMs = interval * 1000
    }
    const window = num('WINDOW_S', 1)
    if (window !== null) {
        cfg.windowMs = window * 1000
    }
    const cpu = num('CPU_PCT', 0)
    if (cpu !== null) {
        cfg.cpuPct = cpu
        cfg.minIntervalCpuPct = cpu * base.minIntervalCpuPct / base.cpuPct
    }
    const main = num('MAIN_PCT', 0)
    if (main !== null) {
        cfg.mainPct = main
    }
    const cooldown = num('COOLDOWN_S', 0)
    if (cooldown !== null) {
        cfg.cooldownMs = cooldown * 1000
    }
    const verify = num('VERIFY_S', 1)
    if (verify !== null) {
        cfg.verifyDelayMs = verify * 1000
    }
    return { cfg, overridden }
}
