/**
 * GlanceTerm: WebGL context-loss recovery for the xterm renderer.
 *
 * A WebGL context can be lost at any time (GPU process crash, driver reset,
 * the OS reclaiming GPU memory, Chromium's active-context cap). xterm's
 * WebglAddon does not recover by itself: the consumer must dispose it and
 * load a new one. Disposing the addon makes xterm fall back to its DOM
 * renderer, so the terminal shows its content again right away; the fresh
 * WebGL addon is loaded a moment later.
 *
 * All terminals in a window share one GPU process, so they all lose their
 * contexts at the same moment. Re-creation goes through a shared queue that
 * runs one terminal at a time with a fixed spacing, visible terminals first.
 *
 * This file has no xterm or Angular imports so it can be unit-tested.
 */

export interface Disposable {
    dispose: () => void
}

/** The part of a renderer addon (WebglAddon / CanvasAddon) we rely on. */
export interface RendererAddon extends Disposable {
    clearTextureAtlas: () => void
}

export interface WebglRendererAddon extends RendererAddon {
    onContextLoss: (listener: () => void) => Disposable
}

export interface Timers {
    setTimeout: (fn: () => void, ms: number) => any
    clearTimeout: (handle: any) => void
    now: () => number
}

export const defaultTimers: Timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: h => clearTimeout(h),
    // Monotonic: wall-clock jumps (NTP, sleep) must not reorder the queue.
    now: () => performance.now(),
}

/** Minimal EventTarget surface (the terminal host element). */
export interface EventTargetLike {
    addEventListener: (type: string, listener: () => void, options?: { capture?: boolean }) => void
    removeEventListener: (type: string, listener: () => void, options?: { capture?: boolean }) => void
}

export interface RendererHost {
    /**
     * Cheap check that a WebGL2 context can be created right now. Called
     * before every WebglAddon construction: a WebglAddon whose constructor
     * throws leaves listeners and a canvas behind that dispose() can't free.
     */
    canCreateWebgl: () => boolean
    createWebgl: () => WebglRendererAddon
    createFallback: () => RendererAddon
    /** Loads the addon into the terminal (xterm.loadAddon). May throw. */
    load: (addon: RendererAddon) => void
    /** Repaints every row. */
    redraw: () => void
    isVisible: () => boolean
    log: (level: 'info' | 'warn' | 'error', message: string, error?: unknown) => void
}

export interface RecoveryOptions {
    /** Wait before the first re-creation, so the GPU process can come back. */
    initialDelayMs: number
    /** Delays before each retry after a failed re-creation. Then fall back. */
    retryDelaysMs: number[]
    /**
     * Only a loss of an addon younger than this counts toward maxLosses.
     * A one-off loss (GPU switch, docking, GPU process crash) hits addons that
     * have been fine for a long time; churn (Chromium's active-context cap
     * evicting the oldest context, a flapping driver) hits fresh ones.
     */
    stableMs: number
    /** This many counted losses within lossWindowMs: fall back. */
    maxLosses: number
    lossWindowMs: number
    /** In fallback mode, try WebGL again after this long. */
    upgradeCooldownMs: number
    /** Delay of the upgrade attempt queued by a display change. */
    displayChangeUpgradeDelayMs: number
}

export const defaultRecoveryOptions: RecoveryOptions = {
    initialDelayMs: 1000,
    retryDelaysMs: [2000, 5000],
    stableMs: 5 * 60_000,
    maxLosses: 3,
    lossWindowMs: 10 * 60_000,
    upgradeCooldownMs: 10 * 60_000,
    displayChangeUpgradeDelayMs: 2000,
}

/** Something the queue repaints in its settle pass (one per terminal). */
export interface Settleable {
    settle: () => void
}

interface QueueEntry {
    notBefore: number
    isVisible: () => boolean
    run: () => void
}

/**
 * Runs queued jobs one at a time, at least spacingMs apart. A job never runs
 * before its notBefore time. Among the jobs that are due, a visible terminal
 * goes first; otherwise the oldest job goes first.
 *
 * Settle pass: settleDelayMs after the last job of a burst ran, every
 * registered terminal (visible or not, recreated or not) gets its texture
 * atlas cleared and all rows repainted, in one synchronous loop. xterm shares
 * one texture atlas between all terminals with the same font/theme config.
 * Clearing it from one terminal resets the shared glyph pages, but only that
 * terminal drops its render model; the others keep cell vertices that point
 * at the old glyph positions and draw wrong glyph fragments once the pages
 * are re-uploaded. Clearing every terminal in the same task, before any frame
 * renders, keeps all models consistent with the atlas.
 */
export class RecreateQueue {
    private entries: QueueEntry[] = []
    private timer: any = undefined
    private lastRunAt = -Infinity
    private settleables = new Set<Settleable>()
    private settleTimer: any = undefined

    constructor (
        private spacingMs = 150,
        private timers: Timers = defaultTimers,
        private settleDelayMs = 500,
    ) { }

    /** Adds a terminal to the settle pass. Returns the function that removes it. */
    register (settleable: Settleable): () => void {
        this.settleables.add(settleable)
        return () => {
            this.settleables.delete(settleable)
        }
    }

    get size (): number {
        return this.entries.length
    }

    /** Returns a function that removes the job if it has not run yet. */
    enqueue (delayMs: number, isVisible: () => boolean, run: () => void): () => void {
        const entry: QueueEntry = { notBefore: this.timers.now() + delayMs, isVisible, run }
        this.entries.push(entry)
        this.reschedule()
        return () => {
            const i = this.entries.indexOf(entry)
            if (i !== -1) {
                this.entries.splice(i, 1)
                this.reschedule()
            }
        }
    }

    private reschedule (): void {
        if (this.timer !== undefined) {
            this.timers.clearTimeout(this.timer)
            this.timer = undefined
        }
        if (!this.entries.length) {
            return
        }
        const earliest = Math.min(...this.entries.map(e => e.notBefore))
        const at = Math.max(earliest, this.lastRunAt + this.spacingMs)
        this.timer = this.timers.setTimeout(() => {
            this.timer = undefined
            this.runOne()
            this.reschedule()
        }, Math.max(0, at - this.timers.now()))
    }

    private runOne (): void {
        const now = this.timers.now()
        const due = this.entries.filter(e => e.notBefore <= now)
        if (!due.length) {
            return
        }
        const pick = due.find(e => {
            try {
                return e.isVisible()
            } catch {
                return false
            }
        }) ?? due[0]
        this.entries.splice(this.entries.indexOf(pick), 1)
        this.lastRunAt = now
        try {
            pick.run()
        } catch {
            // Jobs handle their own errors; never let one stall the queue.
        }
        this.armSettle()
    }

    /** Debounced: a burst of jobs leads to one settle pass after its last job. */
    private armSettle (): void {
        if (this.settleTimer !== undefined) {
            this.timers.clearTimeout(this.settleTimer)
        }
        this.settleTimer = this.timers.setTimeout(() => {
            this.settleTimer = undefined
            // Settling never enqueues jobs, so it cannot re-trigger itself.
            for (const s of [...this.settleables]) {
                try {
                    s.settle()
                } catch {
                    // One broken terminal must not skip the others.
                }
            }
        }, this.settleDelayMs)
    }
}

/** One queue for the whole window: all terminals share one GPU process. */
export const sharedRecreateQueue = new RecreateQueue()


/**
 * Creates a throwaway WebGL2 context and releases it at once. Lets us skip
 * constructing a WebglAddon that would fail half-way.
 */
export function probeWebgl2 (): boolean {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl) {
        return false
    }
    // While the GPU process restarts, getContext can hand back a context that
    // is already lost; WebglAddon would then fail half-way (after attaching
    // canvases and listeners it cannot free). Require a live, usable context.
    let usable = !gl.isContextLost()
    if (usable) {
        const program = gl.createProgram()
        usable = !!program
        if (program) {
            gl.deleteProgram(program)
        }
    }
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return usable
}

export type RendererMode = 'webgl' | 'fallback' | 'dom'

/**
 * Owns a terminal's renderer addon: loads WebGL, recovers it after a context
 * loss, falls back to the canvas renderer (then xterm's DOM renderer) when
 * WebGL keeps failing, and periodically tries to get back to WebGL.
 */
export class WebglRendererController {
    private current?: RendererAddon
    private currentCreatedAt = 0
    private lossSubscription?: Disposable
    /** The queued recreate/upgrade job, if any. At most one at a time. */
    private cancelPending?: () => void
    private deferredLoss: any = undefined
    private upgradeTimer: any = undefined
    private failedAttempts = 0
    /** Fallbacks in a row without WebGL staying up; stretches the upgrade cooldown. */
    private fallbackStreak = 0
    private lossTimes: number[] = []
    private disposed = false
    private _mode: RendererMode = 'webgl'

    private unregisterSettle?: () => void

    private onDomContextLost = () => {
        // Let xterm's own listener on the canvas run first, then replace the
        // addon. Waiting for onContextLoss would leave the terminal black for
        // the addon's 3 s restore window.
        if (this.deferredLoss !== undefined || this.disposed) {
            return
        }
        this.deferredLoss = this.timers.setTimeout(() => {
            this.deferredLoss = undefined
            this.handleContextLoss()
        }, 0)
    }

    constructor (
        private host: RendererHost,
        private eventTarget?: EventTargetLike,
        private queue: RecreateQueue = sharedRecreateQueue,
        private options: RecoveryOptions = defaultRecoveryOptions,
        private timers: Timers = defaultTimers,
    ) { }

    get mode (): RendererMode {
        return this._mode
    }

    /** The loaded renderer addon, if any (none while recovering or in DOM mode). */
    get addon (): RendererAddon | undefined {
        return this.current
    }

    start (): void {
        // webglcontextlost does not bubble; a capture listener on an ancestor
        // still sees it.
        this.eventTarget?.addEventListener('webglcontextlost', this.onDomContextLost, { capture: true })
        this.unregisterSettle = this.queue.register(this)
        if (!this.tryLoadWebgl()) {
            this.fallBack('WebGL renderer could not be created')
        }
    }

    clearTextureAtlas (): void {
        this.current?.clearTextureAtlas()
    }

    /** Called by the queue's settle pass, for every terminal at once. */
    settle (): void {
        if (this.disposed) {
            return
        }
        try {
            this.current?.clearTextureAtlas()
        } catch (error) {
            this.host.log('warn', 'Clearing the texture atlas failed', error)
        }
        this.safeRedraw()
    }

    /**
     * Display metrics changed (monitor plugged/unplugged, scale change):
     * clear the atlas, and if we are on a fallback renderer, the GPU setup
     * may have changed, so try WebGL again soon.
     */
    displayMetricsChanged (): void {
        this.clearTextureAtlas()
        if (!this.disposed && this._mode !== 'webgl') {
            this.queueUpgrade(this.options.displayChangeUpgradeDelayMs)
        }
    }

    /** Safe to call more than once per loss. */
    handleContextLoss (): void {
        if (this.disposed || this._mode !== 'webgl' || !this.current) {
            return
        }
        const now = this.timers.now()
        const lived = now - this.currentCreatedAt
        if (lived >= this.options.stableMs) {
            // WebGL held up; a later fallback starts the cooldown from scratch.
            this.fallbackStreak = 0
        }
        this.host.log('warn', 'WebGL context lost; recreating the renderer')
        this.disposeCurrent()
        // xterm is now on its DOM renderer; repaint so content shows at once.
        this.safeRedraw()

        this.lossTimes = this.lossTimes.filter(t => now - t < this.options.lossWindowMs)
        if (lived < this.options.stableMs) {
            this.lossTimes.push(now)
            if (this.lossTimes.length >= this.options.maxLosses) {
                this.fallBack(`WebGL context lost ${this.lossTimes.length} times shortly after creation`)
                return
            }
        }
        this.failedAttempts = 0
        this.scheduleRecreate(this.options.initialDelayMs)
    }

    dispose (): void {
        if (this.disposed) {
            return
        }
        this.disposed = true
        this.eventTarget?.removeEventListener('webglcontextlost', this.onDomContextLost, { capture: true })
        this.unregisterSettle?.()
        this.unregisterSettle = undefined
        if (this.deferredLoss !== undefined) {
            this.timers.clearTimeout(this.deferredLoss)
            this.deferredLoss = undefined
        }
        this.clearUpgradeTimer()
        this.cancelQueued()
        this.disposeCurrent()
    }

    private scheduleRecreate (delayMs: number): void {
        this.cancelQueued()
        this.cancelPending = this.queue.enqueue(delayMs, () => this.host.isVisible(), () => {
            this.cancelPending = undefined
            this.recreate()
        })
    }

    private recreate (): void {
        if (this.disposed || this._mode !== 'webgl' || this.current) {
            return
        }
        const addon = this.tryLoadWebgl()
        if (addon) {
            this.host.log('info', 'WebGL renderer recreated')
            // No clearTextureAtlas() here: the atlas is shared with the other
            // terminals and clearing it from one corrupts the rest. A fresh
            // renderer uploads every atlas page anyway; the queue's settle
            // pass clears and repaints all terminals together afterwards.
            this.safeRedraw()
            return
        }
        this.failedAttempts++
        if (this.failedAttempts > this.options.retryDelaysMs.length) {
            this.fallBack(`WebGL renderer recreation failed ${this.failedAttempts} times`)
            return
        }
        this.scheduleRecreate(this.options.retryDelaysMs[this.failedAttempts - 1])
    }

    private queueUpgrade (delayMs: number): void {
        if (this.cancelPending) {
            return
        }
        this.cancelPending = this.queue.enqueue(delayMs, () => this.host.isVisible(), () => {
            this.cancelPending = undefined
            this.upgrade()
        })
    }

    /** From the fallback renderer back to WebGL. */
    private upgrade (): void {
        if (this.disposed || this._mode === 'webgl') {
            return
        }
        this.clearUpgradeTimer()
        if (!this.canCreateWebgl()) {
            this.armUpgradeTimer()
            return
        }
        // The fallback addon must go first: disposing it later would reset
        // xterm to the DOM renderer on top of the new WebGL one.
        this.disposeCurrent()
        this._mode = 'webgl'
        const addon = this.tryLoadWebgl()
        if (!addon) {
            this.fallBack('WebGL renderer could not be restored')
            return
        }
        this.failedAttempts = 0
        this.host.log('info', 'Switched back to the WebGL renderer')
        // See recreate(): the settle pass handles the atlas.
        this.safeRedraw()
    }

    private canCreateWebgl (): boolean {
        try {
            return this.host.canCreateWebgl()
        } catch {
            return false
        }
    }

    private tryLoadWebgl (): WebglRendererAddon | undefined {
        if (!this.canCreateWebgl()) {
            this.host.log('warn', 'WebGL2 is not available right now')
            return undefined
        }
        let addon: WebglRendererAddon | undefined = undefined
        try {
            addon = this.host.createWebgl()
            this.host.load(addon)
        } catch (error) {
            this.host.log('warn', 'Failed to create the WebGL renderer', error)
            this.safeDispose(addon)
            return undefined
        }
        this.current = addon
        this.currentCreatedAt = this.timers.now()
        this.lossSubscription = addon.onContextLoss(() => this.handleContextLoss())
        return addon
    }

    private fallBack (reason: string): void {
        this.fallbackStreak++
        this.cancelQueued()
        this.disposeCurrent()
        let addon: RendererAddon | undefined = undefined
        try {
            addon = this.host.createFallback()
            this.host.load(addon)
            this.current = addon
            this._mode = 'fallback'
            this.host.log('warn', `${reason}; using the canvas renderer for this terminal`)
        } catch (error) {
            this.safeDispose(addon)
            this.current = undefined
            this._mode = 'dom'
            this.host.log('error', `${reason}; canvas renderer also failed, using the DOM renderer`, error)
        }
        this.safeRedraw()
        this.armUpgradeTimer()
    }

    private armUpgradeTimer (): void {
        this.clearUpgradeTimer()
        // 1x, 2x, 4x, then 6x the cooldown (10, 20, 40, 60 min by default), so a
        // setup where fresh WebGL contexts keep dying doesn't flicker forever.
        const factor = Math.min(2 ** Math.max(this.fallbackStreak - 1, 0), 6)
        this.upgradeTimer = this.timers.setTimeout(() => {
            this.upgradeTimer = undefined
            this.queueUpgrade(0)
        }, this.options.upgradeCooldownMs * factor)
    }

    private clearUpgradeTimer (): void {
        if (this.upgradeTimer !== undefined) {
            this.timers.clearTimeout(this.upgradeTimer)
            this.upgradeTimer = undefined
        }
    }

    private cancelQueued (): void {
        this.cancelPending?.()
        this.cancelPending = undefined
    }

    private disposeCurrent (): void {
        this.lossSubscription?.dispose()
        this.lossSubscription = undefined
        this.safeDispose(this.current)
        this.current = undefined
    }

    private safeDispose (addon?: Disposable): void {
        try {
            addon?.dispose()
        } catch (error) {
            this.host.log('warn', 'Failed to dispose a renderer addon', error)
        }
    }

    private safeRedraw (): void {
        try {
            this.host.redraw()
        } catch (error) {
            this.host.log('warn', 'Terminal redraw failed', error)
        }
    }
}
