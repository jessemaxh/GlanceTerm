import { describe, it, expect } from 'vitest'

import { MainCpuWatchdog, MAIN_CPU_INTERVAL_MS, MAIN_CPU_WARN_EVERY_MS } from '../mainCpuWatchdog'

/** Drives the watchdog with a fake clock: each step is one interval at `pct` percent of a core. */
function harness () {
    let t = 0
    let sec = 0
    const logs: string[] = []
    const w = new MainCpuWatchdog({ now: () => t, cpuSec: () => sec, log: m => logs.push(m) })
    w.tick() // baseline
    const step = (pct: number, ms = MAIN_CPU_INTERVAL_MS) => {
        t += ms
        sec += pct / 100 * ms / 1000
        w.tick()
    }
    return { step, logs, w }
}

describe('MainCpuWatchdog', () => {
    it('warns once after a minute above the threshold', () => {
        const { step, logs } = harness()
        for (let i = 0; i < 5; i++) { step(80) }
        expect(logs).toEqual([])
        step(80)
        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatch(/main process busy: 80% .* 60s/)
        for (let i = 0; i < 30; i++) { step(80) }
        expect(logs).toHaveLength(1)
    })

    it('does not warn for short bursts', () => {
        const { step, logs } = harness()
        for (let i = 0; i < 20; i++) {
            step(i % 4 === 3 ? 10 : 90)
        }
        expect(logs).toEqual([])
    })

    it('stays quiet below the threshold', () => {
        const { step, logs } = harness()
        for (let i = 0; i < 20; i++) { step(30) }
        expect(logs).toEqual([])
    })

    it('rate-limits a recurring episode, then warns again', () => {
        const { step, logs } = harness()
        for (let i = 0; i < 6; i++) { step(90) }
        step(5)
        for (let i = 0; i < 6; i++) { step(90) }
        expect(logs).toHaveLength(1)
        step(5, MAIN_CPU_WARN_EVERY_MS)
        for (let i = 0; i < 6; i++) { step(90) }
        expect(logs).toHaveLength(2)
    })

    it('counts a late tick as busy when the CPU over the gap was high', () => {
        // A main thread too busy to run its timers on time: one tick 60 s late.
        const { step, logs } = harness()
        step(95, MAIN_CPU_INTERVAL_MS * 6)
        expect(logs).toHaveLength(1)
    })

    it('reads a gap with little CPU as quiet', () => {
        const { step, logs } = harness()
        for (let i = 0; i < 5; i++) { step(90) }
        step(2, MAIN_CPU_INTERVAL_MS * 30)
        step(90)
        expect(logs).toEqual([])
    })

    it('does not measure across sleep', () => {
        const { step, logs, w } = harness()
        for (let i = 0; i < 5; i++) { step(90) }
        w.onSuspend()
        step(90) // ignored while suspended
        w.onResume()
        step(90) // new baseline only
        expect(logs).toEqual([])
        for (let i = 0; i < 5; i++) { step(90) }
        expect(logs).toEqual([])
        step(90)
        expect(logs).toHaveLength(1)
    })
})
