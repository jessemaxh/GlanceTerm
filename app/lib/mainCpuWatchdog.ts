import { appendDebugLog } from './debugLog'

/**
 * Notes in debug.log when the main (browser) process stays busy.
 *
 * Keystrokes reach a terminal through the main process's main thread, so
 * when that thread is kept busy typing shows up late, even though the
 * renderer is idle. That has happened from window chrome being updated too
 * often (a terminal title spinner driving the macOS window title) and from
 * macOS's own window chrome after long uptime. This watchdog only detects
 * and logs, it changes nothing: one WARN line when the process has been
 * above the threshold for a sustained stretch, so a slow-typing report can
 * be matched against the log afterwards.
 */

export const MAIN_CPU_INTERVAL_MS = 10_000
/** Percent of one core. */
export const MAIN_CPU_THRESHOLD_PCT = 50
/** Consecutive busy intervals before a warning (6 x 10 s = 1 min). */
export const MAIN_CPU_BUSY_INTERVALS = 6
/** At most one warning per this long, even if it keeps recurring. */
export const MAIN_CPU_WARN_EVERY_MS = 30 * 60_000

const LOG_AREA = 'main-cpu'

export interface MainCpuWatchdogDeps {
    /** Cumulative CPU seconds of the main process (all its threads). */
    cpuSec: () => number
    now: () => number
    log: (msg: string) => void
}

export class MainCpuWatchdog {
    private deps: MainCpuWatchdogDeps
    private timer: ReturnType<typeof setInterval> | null = null
    private last: { t: number, sec: number } | null = null
    private busy: number[] = []
    private warned = false
    private lastWarnAt = -Infinity

    constructor (deps: Partial<MainCpuWatchdogDeps> = {}) {
        this.deps = {
            cpuSec: () => {
                const u = process.cpuUsage()
                return (u.user + u.system) / 1e6
            },
            now: Date.now,
            log: msg => appendDebugLog(LOG_AREA, msg, 'WARN'),
            ...deps,
        }
    }

    start (): void {
        if (this.timer) {
            return
        }
        this.timer = setInterval(() => this.tick(), MAIN_CPU_INTERVAL_MS)
        this.timer.unref()
    }

    stop (): void {
        if (this.timer) {
            clearInterval(this.timer)
        }
        this.timer = null
    }

    /** @internal exported for tests */
    tick (): void {
        const now = this.deps.now()
        const sec = this.deps.cpuSec()
        const prev = this.last
        this.last = { t: now, sec }
        if (!prev || now <= prev.t) {
            return
        }
        // A late tick (machine asleep) is not a measurement of busy-ness.
        if (now - prev.t > MAIN_CPU_INTERVAL_MS * 3) {
            this.busy = []
            return
        }
        const pct = (sec - prev.sec) / ((now - prev.t) / 1000) * 100
        if (pct < MAIN_CPU_THRESHOLD_PCT) {
            this.busy = []
            this.warned = false
            return
        }
        this.busy.push(pct)
        if (this.busy.length > MAIN_CPU_BUSY_INTERVALS) {
            this.busy.shift()
        }
        if (this.busy.length < MAIN_CPU_BUSY_INTERVALS || this.warned || now - this.lastWarnAt < MAIN_CPU_WARN_EVERY_MS) {
            return
        }
        this.warned = true
        this.lastWarnAt = now
        const avg = this.busy.reduce((a, b) => a + b, 0) / this.busy.length
        const secs = Math.round(this.busy.length * MAIN_CPU_INTERVAL_MS / 1000)
        this.deps.log(`main process busy: ${avg.toFixed(0)}% of a core on average over the last ${secs}s (threshold ${MAIN_CPU_THRESHOLD_PCT}%); typing may lag. Check \`sample <main pid>\` for what runs on its main thread.`)
    }
}
