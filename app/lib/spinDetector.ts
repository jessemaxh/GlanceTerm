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
    /** Main-thread average since the kill; null when it could not be read. */
    afterMainPct: number | null
    /** null = not judged: the main thread was busy (or unreadable) after the
     *  kill, so unrelated work may hide the effect either way. */
    effective: boolean | null
}

export type SpinEvent =
    /** Spin detected on these renderers: kill the GPU process now. */
    | { kind: 'kill', reports: SpinReport[] }
    /** Process CPU matched but the main thread was busy: legit work, not acted on. */
    | { kind: 'suppressed', reports: SpinReport[] }
    /** Spin detected but an earlier kill is still in its cooldown or verification. */
    | { kind: 'cooldown', reports: SpinReport[], remainingMs: number }
    /** Spin detected but the caller vetoed acting now (e.g. a recent GPU crash); retried on later samples. */
    | { kind: 'blocked', reports: SpinReport[], reason: string }
    /** Result of the post-kill check. Inconclusive (not counted) when no
     *  trigger renderer could be judged: all gone, or all busy after the kill. */
    | { kind: 'verified', effective: boolean, inconclusive: boolean, forcedIneffective?: boolean, results: VerifyResult[], ineffectiveCount: number }
    /** Too many ineffective kills: the watchdog stops acting for this session. */
    | { kind: 'gave-up', ineffectiveCount: number }

/** CPU seconds over a wall-clock span, as percent of one core. */
function pct (cpuSec: number, wallMs: number): number {
    return wallMs > 0 ? cpuSec * 1000 / wallMs * 100 : 0
}

/** Consecutive inconclusive verifies tolerated; the next one counts as ineffective. */
export const MAX_INCONCLUSIVE_STREAK = 3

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
    private inconclusiveStreak = 0
    private gaveUp = false

    constructor (public readonly cfg: SpinConfig = DEFAULT_SPIN_CONFIG) { }

    get hasGivenUp (): boolean {
        return this.gaveUp
    }

    get ineffectiveCount (): number {
        return this.ineffective
    }

    /** Forget all measurements (e.g. the watchdog was switched off). Keeps the rate limit and give-up state. */
    resetHistory (): void {
        this.history.clear()
        this.labels.clear()
        this.pending = null
    }

    /** The user switched the watchdog off and on again: allow it to act
     *  again after an earlier give-up. The hourly rate limit still holds. */
    rearm (): void {
        this.resetHistory()
        this.gaveUp = false
        this.ineffective = 0
        this.inconclusiveStreak = 0
    }

    /**
     * Feed one sampling round. `samples` must contain every live window
     * renderer; a pid that is missing is treated as gone and its history is
     * dropped. `blockedReason`, when set, vetoes a kill this round (the
     * spin is reported as 'blocked' and nothing is recorded, so a later
     * round can still act). Returns the events to act on / log, in order.
     */
    observe (now: number, samples: RendererSample[], blockedReason?: string): SpinEvent[] {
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
        if (blockedReason) {
            events.push({ kind: 'blocked', reports: spinning, reason: blockedReason })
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
        let waiting = false
        const capped = now - pending.actionAt >= this.cfg.verifyDelayMs * 3
        for (const [pid, before] of pending.before) {
            const pts = this.history.get(pid)
            if (!pts) {
                continue // renderer gone
            }
            const first = pts[0]
            const last = pts[pts.length - 1]
            const span = last.t - first.t
            if (span < this.cfg.verifyDelayMs / 2) {
                waiting = true // not enough post-kill data for this renderer yet
                continue
            }
            const afterPct = pct(last.proc - first.proc, span)
            // Main-thread average over the post-kill points that have a
            // reading (a probe can time out or still be in flight on any one
            // sample). No usable reading yet: wait, like for missing data,
            // up to the 3x cap, instead of giving up on judging at once.
            const withMain = pts.filter(p => p.main !== undefined)
            const mFirst = withMain[0]
            const mLast = withMain[withMain.length - 1]
            const mainSpan = withMain.length >= 2 ? mLast.t - mFirst.t : 0
            const afterMainPct = mainSpan >= this.cfg.verifyDelayMs / 2 ? pct(mLast.main! - mFirst.main!, mainSpan) : null
            if (afterMainPct === null && !capped) {
                waiting = true
                continue
            }
            // Unrelated work on the main thread (an output storm, a busy
            // agent UI) also burns renderer CPU and would read as "the
            // restart did not help". Don't judge, so it can't use up the
            // ineffective-attempt budget.
            const judgeable = afterMainPct !== null && afterMainPct < this.cfg.mainPct
            // Helped = back under the per-interval floor AND at least
            // halved. Both, so a renderer that is merely a bit less busy, or
            // one that was barely above threshold, does not count.
            const effective = judgeable ? afterPct < Math.min(this.cfg.minIntervalCpuPct, before.procPct / 2) : null
            results.push({ pid, label: before.label, beforePct: before.procPct, afterPct, afterMainPct, effective })
        }
        const judged = results.filter(r => r.effective !== null)
        if (!judged.length && waiting && !capped) {
            return [] // keep waiting a little for the slow ones
        }
        this.pending = null
        let forcedIneffective = false
        if (!judged.length) {
            // Inconclusive results never count, so a trigger that keeps
            // ending up unjudgeable could restart the GPU once an hour
            // forever. Bound it: after MAX_INCONCLUSIVE_STREAK in a row, the
            // next one counts as ineffective, so the give-up still applies.
            this.inconclusiveStreak++
            if (this.inconclusiveStreak <= MAX_INCONCLUSIVE_STREAK) {
                return [{ kind: 'verified', effective: false, inconclusive: true, results, ineffectiveCount: this.ineffective }]
            }
            forcedIneffective = true
        }
        this.inconclusiveStreak = 0
        const effective = !forcedIneffective && judged.every(r => r.effective)
        const events: SpinEvent[] = []
        if (!effective) {
            this.ineffective++
        }
        events.push({ kind: 'verified', effective, inconclusive: false, forcedIneffective, results, ineffectiveCount: this.ineffective })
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
