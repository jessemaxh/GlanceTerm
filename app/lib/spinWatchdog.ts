import { app, BrowserWindow } from 'electron'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as yaml from 'js-yaml'

import { SpinDetector, SpinEvent, SpinReport, RendererSample, spinConfigFromEnv } from './spinDetector'

/**
 * Compositor-spin watchdog.
 *
 * After days or weeks of uptime a renderer can peg one core on Chromium's cc
 * Compositor thread: FrameSequenceTrackerCollection's removal list grows
 * without bound and is walked every frame. It is only cleared when the
 * LayerTreeFrameSink is released, i.e. on a GPU-process restart / context
 * loss, and Chromium has no fix. Killing the GPU helper (Chromium relaunches
 * it by itself) drops the renderer from ~100% to ~10%; since PR #145 the
 * xterm WebGL renderers recover cleanly from the resulting context loss.
 *
 * This service samples every window renderer's process CPU (app metrics) and
 * its JS main-thread CPU (`process.threadCpuUsage()` evaluated in the page,
 * which has nodeIntegration), lets SpinDetector decide, and on a confirmed
 * spin sends SIGTERM to the GPU process only. Renderers, the main process and
 * PTYs are never touched. Rate-limited, self-verifying, and it gives up after
 * repeated ineffective attempts. Controlled by `ai.gpuSpinWatchdog`
 * (default on).
 */

const LOG_AREA = 'spin-watchdog'
const MAIN_THREAD_PROBE_TIMEOUT_MS = 5000
const QUIET_LOG_MS = 30 * 60_000

function debugLog (msg: string): void {
    // Same file and line format as the renderer's DebugLog
    // (tabby-plugin-ai-sidebar/src/debug-log.service.ts). That one owns
    // rotation; appends from here are best-effort and never throw.
    try {
        const dir = path.join(os.homedir(), '.glanceterm')
        fs.mkdirSync(dir, { recursive: true })
        fs.appendFileSync(path.join(dir, 'debug.log'), `${new Date().toISOString()} INFO [${LOG_AREA}] ${msg}\n`)
    } catch { /* never throw from a diagnostic */ }
}

const f1 = (n: number): string => n.toFixed(1)
const fmtReport = (r: SpinReport): string =>
    `${r.label ?? '?'} pid=${r.pid} renderer=${f1(r.procPct)}% main-thread=${f1(r.mainPct)}% min-interval=${f1(r.minIntervalPct)}% over ${Math.round(r.spanMs / 1000)}s`

/** Whether the config enables the watchdog. Default on: only an explicit `false` disables it. */
export function watchdogEnabledInConfig (config: { ai?: { gpuSpinWatchdog?: unknown } } | null | undefined): boolean {
    return config?.ai?.gpuSpinWatchdog !== false
}

export class SpinWatchdog {
    private detector: SpinDetector
    private timer: ReturnType<typeof setInterval> | null = null
    private running = false
    private enabled = false
    private lastQuietLog = new Map<string, number>()
    /** Fallback integrator when Electron does not report cumulativeCPUUsage. */
    private integrated = new Map<number, { t: number, sec: number }>()

    constructor () {
        const { cfg, overridden } = spinConfigFromEnv(process.env)
        this.detector = new SpinDetector(cfg)
        if (overridden.length) {
            debugLog(`test overrides active: ${overridden.join(' ')}`)
        }
    }

    setEnabled (enabled: boolean): void {
        if (enabled === this.enabled) {
            return
        }
        this.enabled = enabled
        if (enabled) {
            const c = this.detector.cfg
            debugLog(`enabled: interval=${c.intervalMs / 1000}s window=${c.windowMs / 1000}s renderer>=${c.cpuPct}% (each interval>=${c.minIntervalCpuPct}%) main-thread<${c.mainPct}% cooldown=${c.cooldownMs / 1000}s verify=${c.verifyDelayMs / 1000}s`)
            this.timer = setInterval(() => void this.tick(), c.intervalMs)
            this.timer.unref()
        } else {
            debugLog('disabled by setting')
            if (this.timer) {
                clearInterval(this.timer)
            }
            this.timer = null
            this.detector.resetHistory()
        }
    }

    /** Re-read the toggle from a saved config YAML (the renderer saves the whole file). */
    applyConfigYaml (content: string): void {
        try {
            this.setEnabled(watchdogEnabledInConfig(yaml.load(content) as any))
        } catch { /* unparsable (e.g. encrypted) config: keep the current state */ }
    }

    private async tick (): Promise<void> {
        if (this.running || !this.enabled || this.detector.hasGivenUp) {
            return
        }
        this.running = true
        try {
            const samples = await this.sample()
            // May have been switched off while sampling was awaited.
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (!this.enabled) {
                return
            }
            for (const ev of this.detector.observe(Date.now(), samples)) {
                this.handle(ev)
            }
        } catch (e) {
            debugLog(`tick failed: ${e?.message ?? e}`)
        } finally {
            this.running = false
        }
    }

    private async sample (): Promise<RendererSample[]> {
        const now = Date.now()
        const cpuByPid = new Map<number, number>()
        for (const m of app.getAppMetrics()) {
            if (m.type !== 'Tab') {
                continue
            }
            let sec = m.cpu.cumulativeCPUUsage
            if (typeof sec !== 'number') {
                const prev = this.integrated.get(m.pid)
                sec = (prev?.sec ?? 0) + (prev ? m.cpu.percentCPUUsage / 100 * (now - prev.t) / 1000 : 0)
                this.integrated.set(m.pid, { t: now, sec })
            }
            cpuByPid.set(m.pid, sec)
        }
        for (const pid of [...this.integrated.keys()]) {
            if (!cpuByPid.has(pid)) {
                this.integrated.delete(pid)
            }
        }

        const samples: RendererSample[] = []
        await Promise.all(BrowserWindow.getAllWindows().map(async w => {
            if (w.isDestroyed() || w.webContents.isDestroyed()) {
                return
            }
            const pid = w.webContents.getOSProcessId()
            const procCpuSec = cpuByPid.get(pid)
            if (!pid || procCpuSec === undefined) {
                return
            }
            samples.push({ pid, label: `window#${w.id}`, procCpuSec, mainCpuSec: await this.mainThreadCpuSec(w) })
        }))
        return samples
    }

    /** Cumulative CPU seconds of the renderer's JS main thread, or undefined if it can't be read in time. */
    private async mainThreadCpuSec (w: BrowserWindow): Promise<number | undefined> {
        let timeout: ReturnType<typeof setTimeout> | null = null
        try {
            const probe = w.webContents.executeJavaScript(
                'typeof process !== "undefined" && process.threadCpuUsage ? process.threadCpuUsage() : null',
            )
            const r: any = await Promise.race([
                probe,
                new Promise(resolve => { timeout = setTimeout(() => resolve(null), MAIN_THREAD_PROBE_TIMEOUT_MS) }),
            ])
            if (r && typeof r.user === 'number' && typeof r.system === 'number') {
                return (r.user + r.system) / 1e6
            }
        } catch { /* crashed / navigating renderer */ } finally {
            // Assigned inside the Promise executor, which TS can't see.
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (timeout) {
                clearTimeout(timeout)
            }
        }
        return undefined
    }

    private handle (ev: SpinEvent): void {
        switch (ev.kind) {
            case 'kill':
                this.killGpu(ev.reports)
                break
            case 'suppressed':
                this.quietLog('suppressed', `high renderer CPU but main thread busy (legit work), not acting: ${ev.reports.map(fmtReport).join('; ')}`)
                break
            case 'cooldown':
                this.quietLog('cooldown', `spin still detected, rate-limited (${Math.round(ev.remainingMs / 60000)} min left): ${ev.reports.map(fmtReport).join('; ')}`)
                break
            case 'verified':
                if (!ev.results.length) {
                    debugLog('verify: inconclusive (trigger renderer gone or no data), not counted')
                } else {
                    debugLog(`verify: ${ev.effective ? 'EFFECTIVE' : 'INEFFECTIVE'} (${ev.results.map(r => `${r.label ?? '?'} pid=${r.pid} ${f1(r.beforePct)}% -> ${f1(r.afterPct)}%`).join('; ')}); ineffective so far=${ev.ineffectiveCount}`)
                }
                break
            case 'gave-up':
                debugLog(`giving up for this session after ${ev.ineffectiveCount} ineffective GPU restarts`)
                break
        }
    }

    private killGpu (reports: SpinReport[]): void {
        const rendererPids = new Set(app.getAppMetrics().filter(m => m.type === 'Tab').map(m => m.pid))
        const gpu = app.getAppMetrics().find(m => m.type === 'GPU')
        const detail = reports.map(fmtReport).join('; ')
        if (!gpu?.pid || gpu.pid === process.pid || rendererPids.has(gpu.pid)) {
            debugLog(`compositor spin detected but no GPU process to restart: ${detail}`)
            return
        }
        try {
            process.kill(gpu.pid, 'SIGTERM')
            debugLog(`compositor spin detected, restarted GPU process pid=${gpu.pid}: ${detail}`)
        } catch (e) {
            debugLog(`compositor spin detected, failed to signal GPU process pid=${gpu.pid} (${e?.message ?? e}): ${detail}`)
        }
    }

    private quietLog (key: string, msg: string): void {
        const now = Date.now()
        if (now - (this.lastQuietLog.get(key) ?? -Infinity) < QUIET_LOG_MS) {
            return
        }
        this.lastQuietLog.set(key, now)
        debugLog(msg)
    }
}
