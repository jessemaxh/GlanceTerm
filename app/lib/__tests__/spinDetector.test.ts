import { describe, it, expect } from 'vitest'
import { SpinDetector, SpinConfig, SpinEvent, DEFAULT_SPIN_CONFIG, RendererSample, spinConfigFromEnv, MAX_INCONCLUSIVE_STREAK } from '../spinDetector'

const S = 1000
const MIN = 60 * S

/** A fake renderer whose cumulative counters advance at the given rates (percent of one core). */
class FakeRenderer {
    proc = 0
    main = 0

    constructor (public pid: number, public procPct: number, public mainPct: number, public mainReadable = true) { }
    advance (ms: number): void {
        this.proc += this.procPct / 100 * ms / 1000
        this.main += this.mainPct / 100 * ms / 1000
    }

    sample (): RendererSample {
        return { pid: this.pid, label: `window#${this.pid}`, procCpuSec: this.proc, mainCpuSec: this.mainReadable ? this.main : undefined }
    }
}

class Harness {
    now = 1_000_000
    events: SpinEvent[] = []
    constructor (public det: SpinDetector, public renderers: FakeRenderer[]) { }
    /** Advance by `ms` in sampling steps, collecting every event. */
    run (ms: number): SpinEvent[] {
        const out: SpinEvent[] = []
        const step = this.det.cfg.intervalMs
        for (let t = 0; t < ms; t += step) {
            this.now += step
            for (const r of this.renderers) {
                r.advance(step)
            }
            out.push(...this.det.observe(this.now, this.renderers.map(r => r.sample())))
        }
        this.events.push(...out)
        return out
    }
}

const kinds = (evs: SpinEvent[], kind: SpinEvent['kind']) => evs.filter(e => e.kind === kind)

/** Step until a kill happens (true) or `maxMs` passes (false). */
function runUntilKill (h: Harness, maxMs: number): boolean {
    for (let t = 0; t < maxMs; t += h.det.cfg.intervalMs) {
        if (kinds(h.run(h.det.cfg.intervalMs), 'kill').length) {
            return true
        }
    }
    return false
}

function setup (renderers: FakeRenderer[], cfg: Partial<SpinConfig> = {}): Harness {
    const h = new Harness(new SpinDetector({ ...DEFAULT_SPIN_CONFIG, ...cfg }), renderers)
    h.det.observe(h.now, renderers.map(r => r.sample()))
    return h
}

describe('SpinDetector', () => {
    it('triggers on sustained high renderer CPU with an idle main thread, once the window is covered', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r])
        expect(kinds(h.run(9.5 * MIN), 'kill')).toHaveLength(0)
        const kills = kinds(h.run(1 * MIN), 'kill')
        expect(kills).toHaveLength(1)
        const rep = (kills[0] as any).reports[0]
        expect(rep.pid).toBe(101)
        expect(rep.procPct).toBeCloseTo(105, 0)
        expect(rep.mainPct).toBeCloseTo(5, 0)
    })

    it('does not trigger when the main thread is busy (terminal output storm)', () => {
        const r = new FakeRenderer(101, 120, 70)
        const h = setup([r])
        const evs = h.run(30 * MIN)
        expect(kinds(evs, 'kill')).toHaveLength(0)
        expect(kinds(evs, 'suppressed').length).toBeGreaterThan(0)
    })

    it('does not trigger on a short spike', () => {
        const r = new FakeRenderer(101, 2, 1)
        const h = setup([r])
        h.run(15 * MIN)
        r.procPct = 150
        h.run(3 * MIN)
        r.procPct = 2
        expect(kinds(h.run(20 * MIN), 'kill')).toHaveLength(0)
        expect(kinds(h.events, 'kill')).toHaveLength(0)
    })

    it('does not trigger when one interval in the window dips (bursty load)', () => {
        const r = new FakeRenderer(101, 110, 5)
        const h = setup([r])
        h.run(5 * MIN)
        r.procPct = 10
        h.run(30 * S)
        r.procPct = 110
        expect(kinds(h.run(5 * MIN), 'kill')).toHaveLength(0)
    })

    it('never acts without a main-thread signal', () => {
        const r = new FakeRenderer(101, 105, 5, false)
        const h = setup([r])
        expect(kinds(h.run(30 * MIN), 'kill')).toHaveLength(0)
    })

    it('restarts its window after a sampling gap (sleep)', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r])
        h.run(8 * MIN)
        // Laptop sleeps for an hour: no samples, counters frozen.
        h.now += 60 * MIN
        expect(kinds(h.run(8 * MIN), 'kill')).toHaveLength(0)
        expect(kinds(h.run(3 * MIN), 'kill')).toHaveLength(1)
    })

    it('verifies a kill as effective when the renderer CPU drops', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r])
        h.run(10 * MIN) // the kill lands on the last sample
        expect(kinds(h.events, 'kill')).toHaveLength(1)
        r.procPct = 12
        const v = kinds(h.run(4 * MIN), 'verified') as any[]
        expect(v).toHaveLength(1)
        expect(v[0].effective).toBe(true)
        expect(v[0].results[0].afterPct).toBeCloseTo(12, 0)
        expect(h.det.ineffectiveCount).toBe(0)
    })

    it('respects the rate limit: no second kill within the cooldown', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r])
        h.run(10.5 * MIN)
        r.procPct = 10
        h.run(5 * MIN)
        // Spin comes back right away.
        r.procPct = 105
        const evs = h.run(40 * MIN)
        expect(kinds(evs, 'kill')).toHaveLength(0)
        expect(kinds(evs, 'cooldown').length).toBeGreaterThan(0)
        // After the hour has passed it may act again.
        expect(kinds(h.run(20 * MIN), 'kill')).toHaveLength(1)
    })

    it('gives up for the session after two ineffective kills', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r])
        h.run(10.5 * MIN)
        expect(kinds(h.events, 'kill')).toHaveLength(1)
        h.run(65 * MIN)
        expect(kinds(h.events, 'kill')).toHaveLength(2)
        h.run(10 * MIN)
        const verified = kinds(h.events, 'verified') as any[]
        expect(verified.map(v => v.effective)).toEqual([false, false])
        expect(kinds(h.events, 'gave-up')).toHaveLength(1)
        expect(h.det.hasGivenUp).toBe(true)
        expect(kinds(h.run(5 * 60 * MIN), 'kill')).toHaveLength(0)
    })

    it('ignores renderers that disappear, and does not count an inconclusive verify', () => {
        const a = new FakeRenderer(101, 105, 5)
        const h = setup([a])
        h.run(8 * MIN)
        h.renderers = [] // window closed before the window filled
        expect(kinds(h.run(5 * MIN), 'kill')).toHaveLength(0)
        // A new renderer with the same pid starts from scratch.
        const b = new FakeRenderer(101, 105, 5)
        h.renderers = [b]
        expect(kinds(h.run(9 * MIN), 'kill')).toHaveLength(0)
        expect(kinds(h.run(2 * MIN), 'kill')).toHaveLength(1)
        // Closed right after the kill: verify is inconclusive, not ineffective.
        h.renderers = []
        const v = kinds(h.run(15 * MIN), 'verified') as any[]
        expect(v).toHaveLength(1)
        expect(v[0].results).toHaveLength(0)
        expect(h.det.ineffectiveCount).toBe(0)
    })

    it('handles several windows: acts once for all spinning ones, ignores healthy ones', () => {
        const spinA = new FakeRenderer(101, 105, 4)
        const spinB = new FakeRenderer(102, 95, 6)
        const busy = new FakeRenderer(103, 130, 80)
        const idle = new FakeRenderer(104, 3, 1)
        const h = setup([spinA, spinB, busy, idle])
        const kills = kinds(h.run(11 * MIN), 'kill') as any[]
        expect(kills).toHaveLength(1)
        expect(kills[0].reports.map(r => r.pid).sort()).toEqual([101, 102])
        // Only A recovers: the kill did not help B, so it is ineffective.
        spinA.procPct = 10
        const v = kinds(h.run(4 * MIN), 'verified') as any[]
        expect(v).toHaveLength(1)
        expect(v[0].effective).toBe(false)
        expect(v[0].results.find(r => r.pid === 101).effective).toBe(true)
    })

    it('does not count a verify whose main thread was busy after the kill (unrelated load)', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r])
        h.run(10 * MIN)
        // An output storm starts right after the restart: CPU stays high, but
        // the main thread is the one working.
        r.procPct = 110
        r.mainPct = 60
        const v = kinds(h.run(4 * MIN), 'verified') as any[]
        expect(v).toHaveLength(1)
        expect(v[0].inconclusive).toBe(true)
        expect(v[0].results[0].effective).toBeNull()
        expect(v[0].results[0].afterMainPct).toBeCloseTo(60, 0)
        expect(h.det.ineffectiveCount).toBe(0)
    })

    it('waits for a main-thread reading on verify instead of going inconclusive at once', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r])
        h.run(10 * MIN)
        expect(kinds(h.events, 'kill')).toHaveLength(1)
        r.procPct = 10
        r.mainReadable = false // probes time out for a while after the restart
        expect(kinds(h.run(4 * MIN), 'verified')).toHaveLength(0)
        r.mainReadable = true
        const v = kinds(h.run(3 * MIN), 'verified') as any[]
        expect(v).toHaveLength(1)
        expect(v[0].inconclusive).toBe(false)
        expect(v[0].effective).toBe(true)
        expect(v[0].results[0].afterMainPct).toBeCloseTo(5, 0)
    })

    it('goes inconclusive only at the 3x cap when the main thread stays unreadable', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r])
        h.run(10 * MIN)
        r.mainReadable = false
        expect(kinds(h.run(8.5 * MIN), 'verified')).toHaveLength(0)
        const v = kinds(h.run(1 * MIN), 'verified') as any[]
        expect(v).toHaveLength(1)
        expect(v[0].inconclusive).toBe(true)
        expect(v[0].results[0].afterMainPct).toBeNull()
        expect(h.det.ineffectiveCount).toBe(0)
    })

    it('counts the next verify as ineffective after too many inconclusive ones in a row, so the give-up still bounds it', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r], { cooldownMs: 0 })
        const verified: any[] = []
        for (let cycle = 0; cycle < 2 * (MAX_INCONCLUSIVE_STREAK + 1) + 2; cycle++) {
            r.mainPct = 5
            if (!runUntilKill(h, 30 * MIN)) {
                break
            }
            // Every restart is followed by unrelated main-thread work.
            r.mainPct = 60
            verified.push(...kinds(h.run(3.5 * MIN), 'verified'))
        }
        const streak = MAX_INCONCLUSIVE_STREAK
        expect(verified.slice(0, streak).every(v => v.inconclusive)).toBe(true)
        expect(verified[streak]).toMatchObject({ inconclusive: false, effective: false, forcedIneffective: true, ineffectiveCount: 1 })
        expect(verified.slice(streak + 1, 2 * streak + 1).every(v => v.inconclusive)).toBe(true)
        expect(verified[2 * streak + 1]).toMatchObject({ forcedIneffective: true, ineffectiveCount: 2 })
        expect(h.det.hasGivenUp).toBe(true)
        expect(kinds(h.events, 'kill')).toHaveLength(2 * (streak + 1))
    })

    it('a judged verify resets the inconclusive streak', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r], { cooldownMs: 0 })
        const verified: any[] = []
        const cycle = (afterMain: number, afterProc: number) => {
            r.mainPct = 5
            r.procPct = 105
            expect(runUntilKill(h, 30 * MIN)).toBe(true)
            r.mainPct = afterMain
            r.procPct = afterProc
            verified.push(...kinds(h.run(3.5 * MIN), 'verified'))
        }
        for (let i = 0; i < MAX_INCONCLUSIVE_STREAK; i++) {
            cycle(60, 110)
        }
        cycle(5, 10) // effective
        cycle(60, 110) // inconclusive again, streak restarted
        expect(verified.map(v => v.inconclusive)).toEqual([true, true, true, false, true])
        expect(verified[3].effective).toBe(true)
        expect(h.det.ineffectiveCount).toBe(0)
    })

    it('postpones a kill while the caller blocks it, then acts once unblocked', () => {
        const r = new FakeRenderer(101, 105, 5)
        const det = new SpinDetector(DEFAULT_SPIN_CONFIG)
        let now = 0
        det.observe(now, [r.sample()])
        const evs: SpinEvent[] = []
        for (let i = 0; i < 30; i++) {
            now += 30 * S
            r.advance(30 * S)
            evs.push(...det.observe(now, [r.sample()], now < 13 * MIN ? 'recent GPU crash' : undefined))
        }
        const blocked = kinds(evs, 'blocked') as any[]
        expect(blocked.length).toBeGreaterThan(0)
        expect(blocked[0].reason).toBe('recent GPU crash')
        const killIdx = evs.findIndex(e => e.kind === 'kill')
        expect(killIdx).toBeGreaterThan(evs.lastIndexOf(blocked[blocked.length - 1]))
        expect(kinds(evs, 'kill')).toHaveLength(1)
    })

    it('rearm() lifts a give-up', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r])
        h.run(90 * MIN)
        expect(h.det.hasGivenUp).toBe(true)
        h.det.rearm()
        expect(h.det.hasGivenUp).toBe(false)
        expect(h.det.ineffectiveCount).toBe(0)
        // The hourly rate limit still applies from the last kill (at 70 min).
        expect(kinds(h.run(30 * MIN), 'kill')).toHaveLength(0)
        expect(kinds(h.run(20 * MIN), 'kill')).toHaveLength(1)
    })

    it('treats a counter that goes backwards (pid reuse) as a new renderer', () => {
        const r = new FakeRenderer(101, 105, 5)
        const h = setup([r])
        h.run(8 * MIN)
        r.proc = 0
        r.main = 0
        expect(kinds(h.run(8 * MIN), 'kill')).toHaveLength(0)
    })
})

describe('spinConfigFromEnv', () => {
    it('keeps defaults when nothing is set or values are invalid', () => {
        const { cfg, overridden } = spinConfigFromEnv({ GLANCETERM_SPIN_WATCHDOG_WINDOW_S: 'abc', GLANCETERM_SPIN_WATCHDOG_INTERVAL_S: '0' })
        expect(cfg).toEqual(DEFAULT_SPIN_CONFIG)
        expect(overridden).toEqual([])
    })

    it('applies timing and threshold overrides, scaling the per-interval floor', () => {
        const { cfg, overridden } = spinConfigFromEnv({
            GLANCETERM_SPIN_WATCHDOG_INTERVAL_S: '2',
            GLANCETERM_SPIN_WATCHDOG_WINDOW_S: '20',
            GLANCETERM_SPIN_WATCHDOG_CPU_PCT: '0',
            GLANCETERM_SPIN_WATCHDOG_MAIN_PCT: '100',
            GLANCETERM_SPIN_WATCHDOG_COOLDOWN_S: '30',
            GLANCETERM_SPIN_WATCHDOG_VERIFY_S: '10',
        })
        expect(cfg).toMatchObject({ intervalMs: 2000, windowMs: 20000, cpuPct: 0, minIntervalCpuPct: 0, mainPct: 100, cooldownMs: 30000, verifyDelayMs: 10000, maxIneffective: 2 })
        expect(overridden).toHaveLength(6)
    })

    it('with test thresholds an idle renderer triggers, verifies ineffective, and gives up after two', () => {
        const { cfg } = spinConfigFromEnv({
            GLANCETERM_SPIN_WATCHDOG_INTERVAL_S: '2',
            GLANCETERM_SPIN_WATCHDOG_WINDOW_S: '20',
            GLANCETERM_SPIN_WATCHDOG_CPU_PCT: '0',
            GLANCETERM_SPIN_WATCHDOG_MAIN_PCT: '100',
            GLANCETERM_SPIN_WATCHDOG_COOLDOWN_S: '30',
            GLANCETERM_SPIN_WATCHDOG_VERIFY_S: '10',
        })
        const h = setup([new FakeRenderer(101, 3, 1)], cfg)
        h.run(3 * MIN)
        expect(kinds(h.events, 'kill')).toHaveLength(2)
        expect(kinds(h.events, 'gave-up')).toHaveLength(1)
    })
})
