import { describe, expect, it } from 'vitest'
import {
    probeWebgl2,
    RecoveryOptions,
    RecreateQueue,
    RendererAddon,
    RendererHost,
    Timers,
    WebglRendererAddon,
    WebglRendererController,
} from '../frontends/webglRecovery'

/** Deterministic fake clock + timers. */
class FakeTimers implements Timers {
    private t = 0
    private seq = 0
    private pending = new Map<number, { at: number, fn: () => void }>()

    now (): number {
        return this.t
    }

    setTimeout (fn: () => void, ms: number): number {
        const id = ++this.seq
        this.pending.set(id, { at: this.t + ms, fn })
        return id
    }

    clearTimeout (id: number): void {
        this.pending.delete(id)
    }

    get pendingCount (): number {
        return this.pending.size
    }

    advance (ms: number): void {
        const end = this.t + ms
        for (;;) {
            let next: [number, { at: number, fn: () => void }] | undefined = undefined
            for (const e of this.pending.entries()) {
                if (e[1].at <= end && (!next || e[1].at < next[1].at || e[1].at === next[1].at && e[0] < next[0])) {
                    next = e
                }
            }
            if (!next) {
                break
            }
            this.pending.delete(next[0])
            this.t = next[1].at
            next[1].fn()
        }
        this.t = end
    }
}

class FakeWebgl implements WebglRendererAddon {
    disposed = false
    clears = 0
    private listeners: (() => void)[] = []

    onContextLoss (l: () => void) {
        this.listeners.push(l)
        return { dispose: () => { this.listeners = this.listeners.filter(x => x !== l) } }
    }

    loseContext (): void {
        for (const l of [...this.listeners]) {
            l()
        }
    }

    get listenerCount (): number {
        return this.listeners.length
    }

    dispose (): void {
        this.disposed = true
    }

    clearTextureAtlas (): void {
        this.clears++
    }
}

class FakeCanvas implements RendererAddon {
    disposed = false
    clears = 0

    dispose (): void {
        this.disposed = true
    }

    clearTextureAtlas (): void {
        this.clears++
    }
}

class FakeEventTarget {
    listeners = new Map<string, () => void>()

    addEventListener (type: string, l: () => void): void {
        this.listeners.set(type, l)
    }

    removeEventListener (type: string, l: () => void): void {
        if (this.listeners.get(type) === l) {
            this.listeners.delete(type)
        }
    }

    fire (type: string): void {
        this.listeners.get(type)?.()
    }
}

function makeHost (opts: { failWebgl?: () => boolean, failCanvas?: boolean, visible?: () => boolean, probe?: () => boolean } = {}) {
    const webgls: FakeWebgl[] = []
    const canvases: FakeCanvas[] = []
    const loaded: RendererAddon[] = []
    const logs: string[] = []
    let redraws = 0
    let probes = 0
    const host: RendererHost = {
        canCreateWebgl: () => {
            probes++
            return opts.probe?.() ?? true
        },
        createWebgl: () => {
            const a = new FakeWebgl()
            webgls.push(a)
            return a
        },
        createFallback: () => {
            const c = new FakeCanvas()
            canvases.push(c)
            return c
        },
        load: addon => {
            if (addon instanceof FakeWebgl && opts.failWebgl?.()) {
                throw new Error('WebGL2 not supported')
            }
            if (addon instanceof FakeCanvas && opts.failCanvas) {
                throw new Error('canvas failed')
            }
            loaded.push(addon)
        },
        redraw: () => { redraws++ },
        isVisible: () => opts.visible?.() ?? true,
        log: (level, message) => { logs.push(`${level}: ${message}`) },
    }
    return { host, webgls, canvases, loaded, logs, get redraws () { return redraws }, get probes () { return probes } }
}

const options: RecoveryOptions = {
    initialDelayMs: 1000,
    retryDelaysMs: [2000, 5000],
    stableMs: 30_000,
    maxLosses: 3,
    lossWindowMs: 120_000,
    upgradeCooldownMs: 600_000,
    displayChangeUpgradeDelayMs: 2000,
}

function setup (hostOpts: Parameters<typeof makeHost>[0] = {}) {
    const timers = new FakeTimers()
    const queue = new RecreateQueue(100, timers)
    const target = new FakeEventTarget()
    const h = makeHost(hostOpts)
    const ctl = new WebglRendererController(h.host, target, queue, options, timers)
    return { timers, queue, target, h, ctl }
}

describe('WebglRendererController', () => {
    it('loads WebGL on start', () => {
        const { h, ctl } = setup()
        ctl.start()
        expect(ctl.mode).toBe('webgl')
        expect(h.webgls).toHaveLength(1)
        expect(ctl.addon).toBe(h.webgls[0])
    })

    it('falls back to canvas immediately if WebGL cannot be created at start', () => {
        const { h, ctl } = setup({ failWebgl: () => true })
        ctl.start()
        expect(ctl.mode).toBe('fallback')
        expect(ctl.addon).toBe(h.canvases[0])
        expect(h.webgls[0].disposed).toBe(true)
    })

    it('disposes the lost addon, redraws, and recreates after the delay', () => {
        const { h, ctl, timers } = setup()
        ctl.start()
        const first = h.webgls[0]
        first.loseContext()
        expect(first.disposed).toBe(true)
        expect(first.listenerCount).toBe(0)
        expect(ctl.addon).toBeUndefined()
        expect(h.redraws).toBe(1)

        timers.advance(999)
        expect(h.webgls).toHaveLength(1)
        timers.advance(1)
        expect(h.webgls).toHaveLength(2)
        expect(ctl.addon).toBe(h.webgls[1])
        // The shared atlas is not cleared per terminal; the settle pass does it.
        expect(h.webgls[1].clears).toBe(0)
        expect(h.redraws).toBe(2)
        expect(ctl.mode).toBe('webgl')
        timers.advance(500)
        expect(h.webgls[1].clears).toBe(1)
        expect(h.redraws).toBe(3)
    })

    it('reacts to the DOM webglcontextlost event (deferred) and ignores duplicates', () => {
        const { h, ctl, timers, target } = setup()
        ctl.start()
        target.fire('webglcontextlost')
        target.fire('webglcontextlost')
        // Deferred so xterm's own canvas listener runs first.
        expect(h.webgls[0].disposed).toBe(false)
        timers.advance(0)
        expect(h.webgls[0].disposed).toBe(true)
        // The addon's later onContextLoss for the same loss is a no-op.
        h.webgls[0].loseContext()
        timers.advance(1000)
        expect(h.webgls).toHaveLength(2)
        timers.advance(10_000)
        expect(h.webgls).toHaveLength(2)
    })

    it('retries failed recreation, then falls back to canvas', () => {
        let fail = false
        const { h, ctl, timers } = setup({ failWebgl: () => fail })
        ctl.start()
        fail = true
        h.webgls[0].loseContext()
        timers.advance(1000) // attempt 1 fails
        expect(ctl.mode).toBe('webgl')
        timers.advance(2000) // attempt 2 fails
        expect(ctl.mode).toBe('webgl')
        timers.advance(5000) // attempt 3 fails -> fallback
        expect(h.webgls).toHaveLength(4)
        expect(h.webgls.every(w => w.disposed)).toBe(true)
        expect(ctl.mode).toBe('fallback')
        expect(ctl.addon).toBe(h.canvases[0])
        expect(h.logs.some(l => l.includes('canvas renderer'))).toBe(true)
    })

    it('a retry that succeeds stays on WebGL', () => {
        let failures = 1
        const { h, ctl, timers } = setup({ failWebgl: () => h.webgls.length > 1 && failures-- > 0 })
        ctl.start()
        h.webgls[0].loseContext()
        timers.advance(1000)
        timers.advance(2000)
        expect(ctl.mode).toBe('webgl')
        expect(ctl.addon).toBe(h.webgls[2])
    })

    it('falls back after repeated losses in the window (no thrash)', () => {
        const { h, ctl, timers } = setup()
        ctl.start()
        h.webgls[0].loseContext()
        timers.advance(1000)
        h.webgls[1].loseContext()
        timers.advance(1000)
        h.webgls[2].loseContext()
        expect(ctl.mode).toBe('fallback')
        timers.advance(60_000)
        expect(h.webgls).toHaveLength(3)
    })

    it('losses far apart do not trigger the fallback', () => {
        const { h, ctl, timers } = setup()
        ctl.start()
        for (let i = 0; i < 5; i++) {
            h.webgls[i].loseContext()
            timers.advance(200_000)
        }
        expect(ctl.mode).toBe('webgl')
        expect(h.webgls).toHaveLength(6)
    })

    it('uses the DOM renderer if the canvas fallback also fails', () => {
        const { ctl } = setup({ failWebgl: () => true, failCanvas: true })
        ctl.start()
        expect(ctl.mode).toBe('dom')
        expect(ctl.addon).toBeUndefined()
        ctl.clearTextureAtlas() // must not throw
    })

    it('clearTextureAtlas targets the current addon only', () => {
        const { h, ctl, timers } = setup()
        ctl.start()
        ctl.clearTextureAtlas()
        expect(h.webgls[0].clears).toBe(1)
        h.webgls[0].loseContext()
        ctl.clearTextureAtlas()
        expect(h.webgls[0].clears).toBe(1)
        timers.advance(1000)
        ctl.clearTextureAtlas()
        expect(h.webgls[1].clears).toBe(1)
    })

    it('dispose cancels pending recreation and removes listeners', () => {
        const { h, ctl, timers, target, queue } = setup()
        ctl.start()
        h.webgls[0].loseContext()
        expect(queue.size).toBe(1)
        ctl.dispose()
        expect(queue.size).toBe(0)
        expect(target.listeners.size).toBe(0)
        timers.advance(10_000)
        expect(h.webgls).toHaveLength(1)
        expect(timers.pendingCount).toBe(0)
    })

    it('dispose disposes the live addon', () => {
        const { h, ctl, target } = setup()
        ctl.start()
        target.fire('webglcontextlost')
        ctl.dispose()
        expect(h.webgls[0].disposed).toBe(true)
    })

    it('dispose cancels a deferred DOM-event loss', () => {
        const { h, ctl, timers, target } = setup()
        ctl.start()
        target.fire('webglcontextlost')
        expect(timers.pendingCount).toBe(1)
        ctl.dispose()
        expect(timers.pendingCount).toBe(0)
        timers.advance(10_000)
        expect(h.webgls).toHaveLength(1)
    })

    it('does not construct a WebglAddon when the probe fails at start', () => {
        const { h, ctl } = setup({ probe: () => false })
        ctl.start()
        expect(h.webgls).toHaveLength(0)
        expect(ctl.mode).toBe('fallback')
        expect(ctl.addon).toBe(h.canvases[0])
    })

    it('a failing probe during recovery counts as a failed attempt without building an addon', () => {
        let probeOk = true
        const { h, ctl, timers } = setup({ probe: () => probeOk })
        ctl.start()
        probeOk = false
        h.webgls[0].loseContext()
        timers.advance(1000 + 2000 + 5000)
        expect(h.webgls).toHaveLength(1)
        expect(h.probes).toBe(4)
        expect(ctl.mode).toBe('fallback')
    })

    it('one-off losses of long-lived addons (GPU switch, docking) never force the fallback', () => {
        const { h, ctl, timers } = setup()
        ctl.start()
        for (let i = 0; i < 4; i++) {
            timers.advance(31_000)
            h.webgls[i].loseContext()
            timers.advance(1000)
        }
        expect(ctl.mode).toBe('webgl')
        expect(h.webgls).toHaveLength(5)
        expect(h.canvases).toHaveLength(0)
    })

    it('upgrades from the fallback back to WebGL after the cooldown', () => {
        let probeOk = false
        const { h, ctl, timers } = setup({ probe: () => probeOk })
        ctl.start()
        expect(ctl.mode).toBe('fallback')
        probeOk = true
        timers.advance(599_999)
        expect(ctl.mode).toBe('fallback')
        timers.advance(1)
        expect(ctl.mode).toBe('webgl')
        expect(h.canvases[0].disposed).toBe(true)
        expect(ctl.addon).toBe(h.webgls[0])
        expect(h.webgls[0].clears).toBe(0)
        timers.advance(500)
        expect(h.webgls[0].clears).toBe(1)
    })

    it('a failed upgrade keeps the fallback addon and tries again later', () => {
        let probeOk = false
        const { h, ctl, timers } = setup({ probe: () => probeOk })
        ctl.start()
        timers.advance(600_000)
        expect(ctl.mode).toBe('fallback')
        expect(h.canvases).toHaveLength(1)
        expect(h.canvases[0].disposed).toBe(false)
        expect(h.webgls).toHaveLength(0)
        probeOk = true
        timers.advance(600_000)
        expect(ctl.mode).toBe('webgl')
    })

    it('a WebGL load failure during upgrade returns to a fresh fallback', () => {
        let fail = true
        const { h, ctl, timers } = setup({ failWebgl: () => fail })
        ctl.start()
        expect(ctl.mode).toBe('fallback')
        timers.advance(600_000)
        expect(ctl.mode).toBe('fallback')
        expect(h.canvases).toHaveLength(2)
        expect(ctl.addon).toBe(h.canvases[1])
        fail = false
        // Second fallback in a row: the cooldown doubles.
        timers.advance(600_000)
        expect(ctl.mode).toBe('fallback')
        timers.advance(600_000)
        expect(ctl.mode).toBe('webgl')
    })

    it('backs off the upgrade cooldown while upgrades keep failing, capped at 6x', () => {
        const { h, ctl, timers } = setup({ failWebgl: () => true })
        ctl.start()
        const upgradesAfter = (ms: number) => {
            const before = h.canvases.length
            timers.advance(ms)
            return h.canvases.length - before
        }
        expect(upgradesAfter(600_000)).toBe(1)       // 10 min
        expect(upgradesAfter(1_199_999)).toBe(0)     // 20 min
        expect(upgradesAfter(1)).toBe(1)
        expect(upgradesAfter(2_400_000)).toBe(1)     // 40 min
        expect(upgradesAfter(3_600_000)).toBe(1)     // 60 min (cap)
        expect(upgradesAfter(3_600_000)).toBe(1)
        expect(ctl.mode).toBe('fallback')
    })

    it('a display change triggers an early upgrade attempt', () => {
        let probeOk = false
        const { h, ctl, timers } = setup({ probe: () => probeOk })
        ctl.start()
        probeOk = true
        ctl.displayMetricsChanged()
        ctl.displayMetricsChanged()
        timers.advance(2000)
        expect(ctl.mode).toBe('webgl')
        expect(h.webgls).toHaveLength(1)
    })

    it('a display change in WebGL mode only clears the atlas', () => {
        const { h, ctl, queue } = setup()
        ctl.start()
        ctl.displayMetricsChanged()
        expect(h.webgls[0].clears).toBe(1)
        expect(queue.size).toBe(0)
    })

    it('dispose in fallback mode clears the upgrade timer', () => {
        const { h, ctl, timers } = setup({ probe: () => false })
        ctl.start()
        ctl.dispose()
        expect(timers.pendingCount).toBe(0)
        expect(h.canvases[0].disposed).toBe(true)
    })
})

describe('RecreateQueue', () => {
    it('staggers many terminals and runs visible ones first', () => {
        const timers = new FakeTimers()
        const queue = new RecreateQueue(100, timers)
        const ran: string[] = []
        const names = ['h1', 'v1', 'h2', 'v2', 'h3']
        for (const n of names) {
            queue.enqueue(1000, () => n.startsWith('v'), () => ran.push(n))
        }
        timers.advance(1000)
        expect(ran).toEqual(['v1'])
        timers.advance(99)
        expect(ran).toEqual(['v1'])
        timers.advance(1)
        expect(ran).toEqual(['v1', 'v2'])
        timers.advance(300)
        expect(ran).toEqual(['v1', 'v2', 'h1', 'h2', 'h3'])
        // Only the (debounced) settle timer is left.
        expect(timers.pendingCount).toBe(1)
        timers.advance(500)
        expect(timers.pendingCount).toBe(0)
    })

    it('does not run jobs before they are due', () => {
        const timers = new FakeTimers()
        const queue = new RecreateQueue(100, timers)
        const ran: string[] = []
        queue.enqueue(5000, () => true, () => ran.push('late'))
        queue.enqueue(1000, () => false, () => ran.push('early'))
        timers.advance(1000)
        expect(ran).toEqual(['early'])
        timers.advance(3999)
        expect(ran).toEqual(['early'])
        timers.advance(1)
        expect(ran).toEqual(['early', 'late'])
    })

    it('a throwing job does not stall the queue', () => {
        const timers = new FakeTimers()
        const queue = new RecreateQueue(100, timers)
        const ran: string[] = []
        queue.enqueue(0, () => true, () => { throw new Error('boom') })
        queue.enqueue(0, () => true, () => ran.push('next'))
        timers.advance(200)
        expect(ran).toEqual(['next'])
    })

    it('cancel removes a job', () => {
        const timers = new FakeTimers()
        const queue = new RecreateQueue(100, timers)
        const ran: string[] = []
        const cancel = queue.enqueue(100, () => true, () => ran.push('x'))
        cancel()
        timers.advance(1000)
        expect(ran).toEqual([])
        expect(timers.pendingCount).toBe(0)
    })
})

describe('probeWebgl2', () => {
    function withContext (gl: any, fn: () => void) {
        const g = global as any
        const prev = g.document
        g.document = { createElement: () => ({ getContext: () => gl }) }
        try {
            fn()
        } finally {
            g.document = prev
        }
    }
    function fakeGl (opts: { lost?: boolean, program?: boolean }) {
        const state = { released: false, deleted: 0 }
        const gl = {
            isContextLost: () => !!opts.lost,
            createProgram: () => opts.program === false ? null : {},
            deleteProgram: () => { state.deleted++ },
            getExtension: () => ({ loseContext: () => { state.released = true } }),
        }
        return { gl, state }
    }

    it('fails when WebGL2 is unavailable', () => {
        withContext(null, () => expect(probeWebgl2()).toBe(false))
    })

    it('fails on a context that is already lost, and still releases it', () => {
        const { gl, state } = fakeGl({ lost: true })
        withContext(gl, () => expect(probeWebgl2()).toBe(false))
        expect(state.released).toBe(true)
    })

    it('fails when no program can be created', () => {
        const { gl, state } = fakeGl({ program: false })
        withContext(gl, () => expect(probeWebgl2()).toBe(false))
        expect(state.released).toBe(true)
    })

    it('passes on a live context and cleans up', () => {
        const { gl, state } = fakeGl({})
        withContext(gl, () => expect(probeWebgl2()).toBe(true))
        expect(state.deleted).toBe(1)
        expect(state.released).toBe(true)
    })
})

describe('settle pass', () => {
    function multi (n: number, hidden: number[] = []) {
        const timers = new FakeTimers()
        const queue = new RecreateQueue(150, timers, 500)
        const terms = Array.from({ length: n }, (_, i) => {
            const h = makeHost({ visible: () => !hidden.includes(i) })
            const ctl = new WebglRendererController(h.host, new FakeEventTarget(), queue, options, timers)
            ctl.start()
            return { h, ctl }
        })
        return { timers, queue, terms }
    }

    it('runs once after a burst of recreations and covers every terminal, hidden ones included', () => {
        const { timers, terms } = multi(4, [2, 3])
        // One GPU process: everything is lost at once.
        for (const t of terms) {
            t.h.webgls[0].loseContext()
        }
        // Recreations at 1000, 1150, 1300, 1450; no atlas clears during the burst.
        timers.advance(1450)
        expect(terms.every(t => t.h.webgls.length === 2)).toBe(true)
        expect(terms.every(t => t.h.webgls[1].clears === 0)).toBe(true)
        timers.advance(499)
        expect(terms.every(t => t.h.webgls[1].clears === 0)).toBe(true)
        timers.advance(1)
        expect(terms.map(t => t.h.webgls[1].clears)).toEqual([1, 1, 1, 1])
        const redraws = terms.map(t => t.h.redraws)
        // Never re-triggered by itself.
        timers.advance(3_600_000)
        expect(terms.map(t => t.h.webgls[1].clears)).toEqual([1, 1, 1, 1])
        expect(terms.map(t => t.h.redraws)).toEqual(redraws)
        expect(timers.pendingCount).toBe(0)
    })

    it('also repaints terminals that were not recreated', () => {
        const { timers, terms } = multi(3)
        terms[0].h.webgls[0].loseContext()
        timers.advance(1000 + 500)
        expect(terms[1].h.webgls[0].clears).toBe(1)
        expect(terms[2].h.webgls[0].clears).toBe(1)
        expect(terms[0].h.webgls[1].clears).toBe(1)
    })

    it('a later job starts a new settle pass; a disposed terminal is skipped', () => {
        const { timers, terms } = multi(2)
        terms[0].h.webgls[0].loseContext()
        timers.advance(1500)
        expect(terms[1].h.webgls[0].clears).toBe(1)
        terms[0].ctl.dispose()
        terms[1].h.webgls[0].loseContext()
        timers.advance(1500)
        expect(terms[1].h.webgls[1].clears).toBe(1)
        expect(terms[0].h.webgls[1].clears).toBe(1)
        expect(terms[0].h.webgls[1].disposed).toBe(true)
    })

    it('one throwing terminal does not skip the others', () => {
        const { timers, terms } = multi(3)
        terms[0].h.host.redraw = () => {
            throw new Error('boom')
        }
        terms[0].h.webgls[0].clearTextureAtlas = () => {
            throw new Error('boom')
        }
        terms[1].h.webgls[0].loseContext()
        timers.advance(1500)
        expect(terms[2].h.webgls[0].clears).toBe(1)
        expect(terms[1].h.webgls[1].clears).toBe(1)
    })
})
