import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/** Fake slice of Electron the watchdog touches. */
const fake = vi.hoisted(() => {
    const state = {
        metrics: [] as any[],
        windows: [] as any[],
        appHandlers: new Map<string, (...args: any[]) => void>(),
        ipcHandlers: new Map<string, (...args: any[]) => void>(),
        disableDomainBlocking: 0,
    }
    return state
})

vi.mock('electron', () => ({
    app: {
        getAppMetrics: () => fake.metrics,
        disableDomainBlockingFor3DAPIs: () => { fake.disableDomainBlocking++ },
        on: (ev: string, fn: any) => { fake.appHandlers.set(ev, fn) },
    },
    BrowserWindow: { getAllWindows: () => fake.windows },
    ipcMain: { on: (ch: string, fn: any) => { fake.ipcHandlers.set(ch, fn) } },
}))

import { SpinWatchdog, SET_ENABLED_CHANNEL, GPU_LOSS_QUIET_MS, watchdogSettingFromConfig } from '../spinWatchdog'

const MIN = 60_000

function makeWindow (id: number, pid: number, probe: () => Promise<any>) {
    return {
        id,
        isDestroyed: () => false,
        webContents: {
            id: id + 1000,
            isDestroyed: () => false,
            getOSProcessId: () => pid,
            executeJavaScript: vi.fn(probe),
        },
    }
}

const report = { pid: 101, label: 'window#1', procPct: 100, mainPct: 5, minIntervalPct: 90, spanMs: 600_000 }

describe('SpinWatchdog glue', () => {
    let logs: string[] = []
    let now = 0
    let kill = vi.fn()

    const make = (env: Record<string, string> = {}) => new SpinWatchdog({ log: m => logs.push(m), env, now: () => now, kill })

    beforeEach(() => {
        logs = []
        now = 1_000_000
        kill = vi.fn()
        fake.metrics = []
        fake.windows = []
        fake.appHandlers.clear()
        fake.ipcHandlers.clear()
        fake.disableDomainBlocking = 0
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it('opts out of Chromium 3D-API domain blocking at construction', () => {
        make()
        expect(fake.disableDomainBlocking).toBe(1)
        expect(fake.appHandlers.has('child-process-gone')).toBe(true)
        expect(fake.ipcHandlers.has(SET_ENABLED_CHANNEL)).toBe(true)
    })

    describe('held-back log lines', () => {
        it('are released by the first renderer report even while disabled, then written directly', () => {
            const wd = make()
            wd.applyConfig({ ai: { gpuSpinWatchdog: false } })
            wd.onGpuGone('crashed', 1)
            expect(logs).toHaveLength(0)
            fake.ipcHandlers.get(SET_ENABLED_CHANNEL)!({}, false)
            expect(logs.some(l => l.includes('not caused by us'))).toBe(true)
            const n = logs.length
            wd.onGpuGone('crashed', 1)
            expect(logs).toHaveLength(n + 1)
            expect(wd.isEnabled).toBe(false)
        })

        it('are released by a one-shot timer when no renderer reports', async () => {
            vi.useFakeTimers()
            const wd = make()
            wd.applyConfig({ encrypted: true } as any)
            wd.onGpuGone('crashed', 1)
            expect(logs).toHaveLength(0)
            await vi.advanceTimersByTimeAsync(30_000)
            expect(logs.some(l => l.includes('not caused by us'))).toBe(true)
            expect(wd.isEnabled).toBe(false)
        })
    })

    describe('killGpu guards', () => {
        it('kills the GPU process with SIGTERM', () => {
            fake.metrics = [{ pid: 101, type: 'Tab', cpu: {} }, { pid: 555, type: 'GPU', cpu: {} }]
            make().killGpu([report])
            expect(kill).toHaveBeenCalledWith(555, 'SIGTERM')
        })
        it('refuses when there is no GPU process', () => {
            fake.metrics = [{ pid: 101, type: 'Tab', cpu: {} }]
            make().killGpu([report])
            expect(kill).not.toHaveBeenCalled()
        })
        it('refuses a GPU entry without a pid', () => {
            fake.metrics = [{ pid: 0, type: 'GPU', cpu: {} }]
            make().killGpu([report])
            expect(kill).not.toHaveBeenCalled()
        })
        it('refuses the main process pid', () => {
            fake.metrics = [{ pid: process.pid, type: 'GPU', cpu: {} }]
            make().killGpu([report])
            expect(kill).not.toHaveBeenCalled()
        })
        it('refuses a pid that is also a renderer', () => {
            fake.metrics = [{ pid: 101, type: 'Tab', cpu: {} }, { pid: 101, type: 'GPU', cpu: {} }]
            make().killGpu([report])
            expect(kill).not.toHaveBeenCalled()
        })
    })

    describe('sampling', () => {
        it('uses cumulativeCPUUsage, and integrates percentCPUUsage when it is missing; stamps the metrics read time', async () => {
            const w = makeWindow(1, 101, async () => ({ user: 2e6, system: 1e6 }))
            const w2 = makeWindow(2, 102, async () => ({ user: 0, system: 0 }))
            fake.windows = [w, w2]
            fake.metrics = [
                { pid: 101, type: 'Tab', cpu: { cumulativeCPUUsage: 42, percentCPUUsage: 0 } },
                { pid: 102, type: 'Tab', cpu: { percentCPUUsage: 50 } },
            ]
            const wd = make()
            let r = await wd.sample()
            expect(r.now).toBe(now)
            const s1 = r.samples.find(s => s.pid === 101)!
            expect(s1.procCpuSec).toBe(42)
            expect(s1.mainCpuSec).toBe(3)
            expect(r.samples.find(s => s.pid === 102)!.procCpuSec).toBe(0)
            now += 10_000
            r = await wd.sample()
            // 50% of a core for 10 s = 5 CPU seconds.
            expect(r.samples.find(s => s.pid === 102)!.procCpuSec).toBeCloseTo(5)
        })

        it('times out a hung main-thread probe and skips the window while it is outstanding', async () => {
            vi.useFakeTimers()
            const w = makeWindow(1, 101, () => new Promise(() => { /* never settles */ }))
            fake.windows = [w]
            fake.metrics = [{ pid: 101, type: 'Tab', cpu: { cumulativeCPUUsage: 1 } }]
            const wd = make()
            const p = wd.sample()
            await vi.advanceTimersByTimeAsync(5_000)
            const r = await p
            expect(r.samples[0].mainCpuSec).toBeUndefined()
            expect(w.webContents.executeJavaScript).toHaveBeenCalledTimes(1)
            // Second round: the first probe is still pending, so no new probe;
            // process CPU is still sampled (history kept), main-thread unknown.
            const r2 = await wd.sample()
            expect(w.webContents.executeJavaScript).toHaveBeenCalledTimes(1)
            expect(r2.samples).toHaveLength(1)
            expect(r2.samples[0].mainCpuSec).toBeUndefined()
        })

        it('probes again once the previous probe settled', async () => {
            const w = makeWindow(1, 101, async () => ({ user: 1e6, system: 0 }))
            fake.windows = [w]
            fake.metrics = [{ pid: 101, type: 'Tab', cpu: { cumulativeCPUUsage: 1 } }]
            const wd = make()
            await wd.sample()
            await wd.sample()
            expect(w.webContents.executeJavaScript).toHaveBeenCalledTimes(2)
        })
    })

    describe('config', () => {
        it('reads the toggle from the file, default on', () => {
            expect(watchdogSettingFromConfig({})).toBe(true)
            expect(watchdogSettingFromConfig({ ai: { gpuSpinWatchdog: false } })).toBe(false)
            expect(watchdogSettingFromConfig({ encrypted: true, vault: 'x' } as any)).toBeNull()
        })

        it('enables from a plain config and follows saved YAML', () => {
            const wd = make()
            wd.applyConfig({})
            expect(wd.isEnabled).toBe(true)
            wd.applyConfigYaml('ai:\n  gpuSpinWatchdog: false\n')
            expect(wd.isEnabled).toBe(false)
            wd.applyConfigYaml(': : not yaml [')
            expect(wd.isEnabled).toBe(false)
            wd.applyConfigYaml('ai:\n  gpuSpinWatchdog: true\n')
            expect(wd.isEnabled).toBe(true)
            wd.applyConfig({ ai: { gpuSpinWatchdog: false } })
        })

        it('stays off with an encrypted config until the renderer reports', () => {
            const wd = make()
            wd.applyConfig({ encrypted: true, vault: 'x' } as any)
            expect(wd.isEnabled).toBe(false)
            fake.ipcHandlers.get(SET_ENABLED_CHANNEL)!({}, true)
            expect(wd.isEnabled).toBe(true)
            // A later save of the encrypted file must not override it.
            wd.applyConfigYaml('encrypted: true\nvault: x\n')
            expect(wd.isEnabled).toBe(true)
            fake.ipcHandlers.get(SET_ENABLED_CHANNEL)!({}, false)
            expect(wd.isEnabled).toBe(false)
        })

        it('prefers the renderer value over the file and ignores non-boolean IPC', () => {
            const wd = make()
            wd.applyConfig({})
            fake.ipcHandlers.get(SET_ENABLED_CHANNEL)!({}, false)
            expect(wd.isEnabled).toBe(false)
            wd.applyConfigYaml('ai:\n  gpuSpinWatchdog: true\n')
            expect(wd.isEnabled).toBe(false)
            fake.ipcHandlers.get(SET_ENABLED_CHANNEL)!({}, 'yes')
            expect(wd.isEnabled).toBe(false)
            wd.setRendererSetting(false)
        })
    })

    describe('end to end with fake windows', () => {
        // Small windows via the test-hook env: 1 s interval, 5 s window.
        const env = {
            GLANCETERM_SPIN_WATCHDOG_INTERVAL_S: '1',
            GLANCETERM_SPIN_WATCHDOG_WINDOW_S: '5',
            GLANCETERM_SPIN_WATCHDOG_VERIFY_S: '3',
        }
        let proc = 0
        let main = 0

        const setupSpin = () => {
            proc = 0
            main = 0
            fake.windows = [makeWindow(1, 101, async () => ({ user: main * 1e6, system: 0 }))]
            fake.metrics = [
                { pid: 101, type: 'Tab', get cpu () { return { cumulativeCPUUsage: proc } } },
                { pid: 555, type: 'GPU', cpu: { cumulativeCPUUsage: 0 } },
            ]
        }
        const step = async (wd: SpinWatchdog, procPct = 100, mainPct = 3) => {
            now += 1000
            proc += procPct / 100
            main += mainPct / 100
            await wd.tick()
        }

        it('kills on a spin and defers its startup lines to the first tick', async () => {
            setupSpin()
            const wd = make(env)
            wd.applyConfig({})
            expect(logs).toHaveLength(0) // held back until the renderer rotated the log
            for (let i = 0; i < 6; i++) {
                await step(wd)
            }
            expect(logs[0]).toMatch(/^test overrides active/)
            expect(logs[1]).toMatch(/^enabled:/)
            expect(kill).toHaveBeenCalledWith(555, 'SIGTERM')
            // Our own kill's process-gone is attributed to us.
            fake.appHandlers.get('child-process-gone')!({}, { type: 'GPU', reason: 'killed', exitCode: 15 })
            expect(logs.some(l => l.includes('after our restart'))).toBe(true)
            wd.applyConfig({ ai: { gpuSpinWatchdog: false } })
        })

        it('postpones a kill within 15 min of a GPU loss we did not cause', async () => {
            setupSpin()
            const wd = make(env)
            wd.applyConfig({})
            // A real GPU crash that ends its quiet period 10 s from now.
            const t0 = now
            now = t0 - GPU_LOSS_QUIET_MS + 10_000
            fake.appHandlers.get('child-process-gone')!({}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
            fake.appHandlers.get('child-process-gone')!({}, { type: 'Utility', reason: 'crashed', exitCode: 1 })
            now = t0
            for (let i = 0; i < 9; i++) {
                await step(wd)
            }
            expect(kill).not.toHaveBeenCalled()
            expect(logs.some(l => l.includes('not caused by us'))).toBe(true)
            expect(logs.some(l => l.includes('restart postponed'))).toBe(true)
            await step(wd)
            expect(kill).toHaveBeenCalledTimes(1)
            wd.applyConfig({ ai: { gpuSpinWatchdog: false } })
        })

        it('re-arms after a give-up when toggled off and on', async () => {
            setupSpin()
            const wd = make({ ...env, GLANCETERM_SPIN_WATCHDOG_COOLDOWN_S: '0' })
            wd.applyConfig({})
            for (let i = 0; i < 30; i++) {
                await step(wd)
            }
            expect(kill).toHaveBeenCalledTimes(2)
            expect(logs.some(l => l.startsWith('giving up'))).toBe(true)
            for (let i = 0; i < 10; i++) {
                await step(wd)
            }
            expect(kill).toHaveBeenCalledTimes(2)
            wd.applyConfig({ ai: { gpuSpinWatchdog: false } })
            wd.applyConfig({})
            for (let i = 0; i < 6; i++) {
                await step(wd)
            }
            expect(kill).toHaveBeenCalledTimes(3)
            wd.applyConfig({ ai: { gpuSpinWatchdog: false } })
        })

        it('ignores GPU losses older than the quiet period', async () => {
            setupSpin()
            const wd = make(env)
            wd.applyConfig({})
            fake.appHandlers.get('child-process-gone')!({}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
            now += 20 * MIN
            for (let i = 0; i < 6; i++) {
                await step(wd)
            }
            expect(kill).toHaveBeenCalledTimes(1)
            wd.applyConfig({ ai: { gpuSpinWatchdog: false } })
        })
    })
})
