import { app, BrowserWindow, ipcMain } from 'electron'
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
 *
 * Chromium-side limits a GPU restart runs into, and how they are handled:
 *  - 3D-API domain blocking: more than one GPU context loss for a domain
 *    within kBlockedDomainExpirationPeriod (2 min) blocks WebGL for that
 *    domain (gpu_data_manager_impl_private.cc, Are3DAPIsBlockedAtTime). Our
 *    UI is all file://, so two restarts close together would leave every
 *    terminal without WebGL. Opted out of at construction (before `ready`).
 *  - GPU crash budget: 3 GPU process crashes per session, one forgiven per
 *    5 min (gpu_process_host.cc, kForgiveGpuCrashMinutes), then Chromium
 *    falls back to software compositing. Our SIGTERM counts as a crash, so
 *    we never restart within 15 min of a GPU loss we did not cause.
 */

const LOG_AREA = 'spin-watchdog'
const MAIN_THREAD_PROBE_TIMEOUT_MS = 5000
const QUIET_LOG_MS = 30 * 60_000
/** Fallback for releasing held-back startup log lines when no renderer reports. */
const DEFERRED_LOG_FLUSH_MS = 30_000
/** Don't restart the GPU within this long after a GPU loss we did not cause. */
export const GPU_LOSS_QUIET_MS = 15 * 60_000
/** A GPU 'child-process-gone' this soon after our own SIGTERM is ours. */
const OWN_KILL_ATTRIBUTION_MS = 30_000
/** Renderer -> main: the decrypted `ai.gpuSpinWatchdog` value. */
export const SET_ENABLED_CHANNEL = 'spin-watchdog:set-enabled'

function writeDebugLog (msg: string): void {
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

type ConfigLike = { encrypted?: unknown, ai?: { gpuSpinWatchdog?: unknown } } | null | undefined

/**
 * The toggle as far as the config FILE can tell: true/false, or null when
 * the file is encrypted (vault) and the value can't be read from it.
 * Default on: only an explicit `false` disables it.
 */
export function watchdogSettingFromConfig (config: ConfigLike): boolean | null {
    if (config?.encrypted) {
        return null
    }
    return config?.ai?.gpuSpinWatchdog !== false
}

export interface SpinWatchdogDeps {
    log: (msg: string) => void
    env: Record<string, string | undefined>
    now: () => number
    kill: (pid: number, signal: 'SIGTERM') => void
}

export class SpinWatchdog {
    private detector: SpinDetector
    private deps: SpinWatchdogDeps
    private timer: ReturnType<typeof setInterval> | null = null
    private running = false
    private enabled = false
    private everEnabled = false
    private fileSetting: boolean | null = null
    private rendererSetting: boolean | null = null
    private lastQuietLog = new Map<string, number>()
    /** Fallback integrator when Electron does not report cumulativeCPUUsage. */
    private integrated = new Map<number, { t: number, sec: number }>()
    /** webContents ids with a main-thread probe still outstanding. */
    private inflight = new Set<number>()
    private ownKillAt: number | null = null
    private lastForeignGpuLossAt: number | null = null
    /** Lines logged before the first tick are held back: the renderer
     *  rotates debug.log at its startup, which would bury them in .1. */
    private deferred: string[] | null = []

    constructor (deps: Partial<SpinWatchdogDeps> = {}) {
        this.deps = {
            log: writeDebugLog,
            env: process.env,
            now: Date.now,
            kill: (pid, signal) => process.kill(pid, signal),
            ...deps,
        }
        const { cfg, overridden } = spinConfigFromEnv(this.deps.env)
        this.detector = new SpinDetector(cfg)
        if (overridden.length) {
            this.log(`test overrides active: ${overridden.join(' ')}`)
        }

        // See the class comment: a GPU restart, ours or a real crash, must
        // never get our own file:// UI blocked from WebGL. Only allowed
        // before `ready`; Application constructs this before then.
        try {
            app.disableDomainBlockingFor3DAPIs()
        } catch (e) {
            this.log(`disableDomainBlockingFor3DAPIs failed: ${e?.message ?? e}`)
        }

        app.on('child-process-gone', (_event, details) => {
            if (details.type === 'GPU') {
                this.onGpuGone(details.reason, details.exitCode)
            }
        })
        // Held-back lines are released by whichever comes first: the first
        // renderer report (proof a renderer ran DebugLog.init() and rotated
        // the log), the first tick, or this one-shot timer. Independent of
        // the toggle, so lines like a foreign GPU loss are not lost when the
        // watchdog is off.
        setTimeout(() => this.flushDeferred(), DEFERRED_LOG_FLUSH_MS).unref()
        ipcMain.on(SET_ENABLED_CHANNEL, (_event, value: unknown) => {
            this.flushDeferred()
            if (typeof value === 'boolean') {
                this.setRendererSetting(value)
            }
        })
    }

    get isEnabled (): boolean {
        return this.enabled
    }

    /** Startup: the config object loaded from disk (may be encrypted). */
    applyConfig (config: ConfigLike): void {
        this.fileSetting = watchdogSettingFromConfig(config)
        this.update()
    }

    /** Re-read the toggle from a saved config YAML (the renderer saves the whole file). */
    applyConfigYaml (content: string): void {
        let parsed: ConfigLike = null
        try {
            parsed = yaml.load(content) as ConfigLike
        } catch {
            return // unparsable: keep the current state
        }
        this.applyConfig(parsed)
    }

    /** The renderer's decrypted value. Wins over the file once it has arrived. */
    setRendererSetting (value: boolean): void {
        this.rendererSetting = value
        this.update()
    }

    private update (): void {
        // Unknown (encrypted file, renderer not reported yet) means off.
        this.setEnabled(this.rendererSetting ?? this.fileSetting ?? false)
    }

    private setEnabled (enabled: boolean): void {
        if (enabled === this.enabled) {
            return
        }
        this.enabled = enabled
        if (enabled) {
            if (this.everEnabled) {
                // Off and on again by the user: forget an earlier give-up.
                this.detector.rearm()
            }
            this.everEnabled = true
            const c = this.detector.cfg
            this.log(`enabled: interval=${c.intervalMs / 1000}s window=${c.windowMs / 1000}s renderer>=${c.cpuPct}% (each interval>=${c.minIntervalCpuPct}%) main-thread<${c.mainPct}% cooldown=${c.cooldownMs / 1000}s verify=${c.verifyDelayMs / 1000}s`)
            this.timer = setInterval(() => void this.tick(), c.intervalMs)
            this.timer.unref()
        } else {
            this.log('disabled by setting')
            if (this.timer) {
                clearInterval(this.timer)
            }
            this.timer = null
            this.detector.resetHistory()
        }
    }

    /** @internal exported for tests */
    onGpuGone (reason: string, exitCode: number): void {
        const now = this.deps.now()
        if (this.ownKillAt !== null && now - this.ownKillAt < OWN_KILL_ATTRIBUTION_MS) {
            this.ownKillAt = null
            this.log(`GPU process gone after our restart (reason=${reason} exitCode=${exitCode})`)
            return
        }
        this.lastForeignGpuLossAt = now
        this.log(`GPU process gone, not caused by us (reason=${reason} exitCode=${exitCode}); no restart for ${GPU_LOSS_QUIET_MS / 60000} min`)
    }

    /** @internal exported for tests */
    async tick (): Promise<void> {
        this.flushDeferred()
        if (this.running || !this.enabled || this.detector.hasGivenUp) {
            return
        }
        this.running = true
        try {
            const { now, samples } = await this.sample()
            // May have been switched off while sampling was awaited.
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (!this.enabled) {
                return
            }
            for (const ev of this.detector.observe(now, samples, this.blockedReason(now))) {
                this.handle(ev)
            }
        } catch (e) {
            this.log(`tick failed: ${e?.message ?? e}`)
        } finally {
            this.running = false
        }
    }

    private blockedReason (now: number): string | undefined {
        if (this.lastForeignGpuLossAt !== null && now - this.lastForeignGpuLossAt < GPU_LOSS_QUIET_MS) {
            const left = Math.ceil((GPU_LOSS_QUIET_MS - (now - this.lastForeignGpuLossAt)) / 60000)
            return `GPU process was lost ${Math.round((now - this.lastForeignGpuLossAt) / 1000)}s ago; waiting ${left} more min to stay clear of Chromium's GPU crash limit`
        }
        return undefined
    }

    /** @internal exported for tests. `now` is when the app metrics were read. */
    async sample (): Promise<{ now: number, samples: RendererSample[] }> {
        const now = this.deps.now()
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
        return { now, samples }
    }

    /**
     * Cumulative CPU seconds of the renderer's JS main thread, or undefined
     * if it can't be read in time. At most one probe per webContents is in
     * flight: while an earlier one is still outstanding (a hung page) the
     * window is sampled without a main-thread reading, which keeps its
     * process-CPU history but rules out acting on it.
     */
    private async mainThreadCpuSec (w: BrowserWindow): Promise<number | undefined> {
        const id = w.webContents.id
        if (this.inflight.has(id)) {
            return undefined
        }
        this.inflight.add(id)
        let timeout: ReturnType<typeof setTimeout> | null = null
        try {
            const probe = Promise.resolve(w.webContents.executeJavaScript(
                'typeof process !== "undefined" && process.threadCpuUsage ? process.threadCpuUsage() : null',
            ))
            void probe.catch(() => null).finally(() => this.inflight.delete(id))
            const r: any = await Promise.race([
                probe,
                new Promise(resolve => { timeout = setTimeout(() => resolve(null), MAIN_THREAD_PROBE_TIMEOUT_MS) }),
            ])
            if (r && typeof r.user === 'number' && typeof r.system === 'number') {
                return (r.user + r.system) / 1e6
            }
        } catch {
            /* crashed / navigating renderer */
            this.inflight.delete(id)
        } finally {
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
            case 'blocked':
                this.quietLog('blocked', `spin detected, restart postponed: ${ev.reason}: ${ev.reports.map(fmtReport).join('; ')}`)
                break
            case 'verified': {
                const detail = ev.results.map(r => `${r.label ?? '?'} pid=${r.pid} ${f1(r.beforePct)}% -> ${f1(r.afterPct)}% (main-thread ${r.afterMainPct === null ? '?' : f1(r.afterMainPct) + '%'})`).join('; ')
                if (ev.inconclusive) {
                    this.log(`verify: inconclusive, not counted (${detail || 'trigger renderers gone'}); renderer gone or main thread busy after the restart`)
                } else if (ev.forcedIneffective) {
                    this.log(`verify: inconclusive again, counted as INEFFECTIVE after too many inconclusive checks in a row (${detail || 'trigger renderers gone'}); ineffective so far=${ev.ineffectiveCount}`)
                } else {
                    this.log(`verify: ${ev.effective ? 'EFFECTIVE' : 'INEFFECTIVE'} (${detail}); ineffective so far=${ev.ineffectiveCount}`)
                }
                break
            }
            case 'gave-up':
                this.log(`giving up for this session after ${ev.ineffectiveCount} ineffective GPU restarts (toggle the setting off and on to re-arm)`)
                break
        }
    }

    /** @internal exported for tests */
    killGpu (reports: SpinReport[]): void {
        const metrics = app.getAppMetrics()
        const rendererPids = new Set(metrics.filter(m => m.type === 'Tab').map(m => m.pid))
        const gpu = metrics.find(m => m.type === 'GPU')
        const detail = reports.map(fmtReport).join('; ')
        if (!gpu?.pid || gpu.pid === process.pid || rendererPids.has(gpu.pid)) {
            this.log(`compositor spin detected but no GPU process to restart: ${detail}`)
            return
        }
        try {
            this.ownKillAt = this.deps.now()
            this.deps.kill(gpu.pid, 'SIGTERM')
            this.log(`compositor spin detected, restarted GPU process pid=${gpu.pid}: ${detail}`)
        } catch (e) {
            this.ownKillAt = null
            this.log(`compositor spin detected, failed to signal GPU process pid=${gpu.pid} (${e?.message ?? e}): ${detail}`)
        }
    }

    private quietLog (key: string, msg: string): void {
        const now = this.deps.now()
        if (now - (this.lastQuietLog.get(key) ?? -Infinity) < QUIET_LOG_MS) {
            return
        }
        this.lastQuietLog.set(key, now)
        this.log(msg)
    }

    private flushDeferred (): void {
        if (!this.deferred) {
            return
        }
        const held = this.deferred
        this.deferred = null
        for (const line of held) {
            this.deps.log(line)
        }
    }

    private log (msg: string): void {
        if (this.deferred) {
            this.deferred.push(`${msg} (logged at ${new Date(this.deps.now()).toISOString()})`)
            return
        }
        this.deps.log(msg)
    }
}
