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
    now: () => Date.now(),
}

/** Minimal EventTarget surface (the terminal host element). */
export interface EventTargetLike {
    addEventListener: (type: string, listener: () => void, options?: { capture?: boolean }) => void
    removeEventListener: (type: string, listener: () => void, options?: { capture?: boolean }) => void
}

export interface RendererHost {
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
    /** This many losses within lossWindowMs means WebGL is not usable: fall back. */
    maxLosses: number
    lossWindowMs: number
}

export const defaultRecoveryOptions: RecoveryOptions = {
    initialDelayMs: 1000,
    retryDelaysMs: [2000, 5000],
    maxLosses: 3,
    lossWindowMs: 120_000,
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
 */
export class RecreateQueue {
    private entries: QueueEntry[] = []
    private timer: any = undefined
    private lastRunAt = -Infinity

    constructor (
        private spacingMs = 150,
        private timers: Timers = defaultTimers,
    ) { }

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
    }
}

/** One queue for the whole window: all terminals share one GPU process. */
export const sharedRecreateQueue = new RecreateQueue()

export type RendererMode = 'webgl' | 'fallback' | 'dom'

/**
 * Owns a terminal's renderer addon: loads WebGL, recovers it after a context
 * loss, and falls back to the canvas renderer (then xterm's DOM renderer)
 * when WebGL keeps failing.
 */
export class WebglRendererController {
    private current?: RendererAddon
    private lossSubscription?: Disposable
    private cancelPending?: () => void
    private deferredLoss: any = undefined
    private failedAttempts = 0
    private lossTimes: number[] = []
    private disposed = false
    private _mode: RendererMode = 'webgl'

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
        if (!this.tryLoadWebgl()) {
            this.fallBack('WebGL renderer could not be created')
        }
    }

    clearTextureAtlas (): void {
        this.current?.clearTextureAtlas()
    }

    /** Safe to call more than once per loss. */
    handleContextLoss (): void {
        if (this.disposed || this._mode !== 'webgl' || !this.current) {
            return
        }
        this.host.log('warn', 'WebGL context lost; recreating the renderer')
        this.disposeCurrent()
        // xterm is now on its DOM renderer; repaint so content shows at once.
        this.safeRedraw()

        const now = this.timers.now()
        this.lossTimes = this.lossTimes.filter(t => now - t < this.options.lossWindowMs)
        this.lossTimes.push(now)
        if (this.lossTimes.length >= this.options.maxLosses) {
            this.fallBack(`WebGL context lost ${this.lossTimes.length} times`)
            return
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
        if (this.deferredLoss !== undefined) {
            this.timers.clearTimeout(this.deferredLoss)
            this.deferredLoss = undefined
        }
        this.cancelPending?.()
        this.cancelPending = undefined
        this.disposeCurrent()
    }

    private scheduleRecreate (delayMs: number): void {
        this.cancelPending?.()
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
            addon.clearTextureAtlas()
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

    private tryLoadWebgl (): WebglRendererAddon | undefined {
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
        this.lossSubscription = addon.onContextLoss(() => this.handleContextLoss())
        return addon
    }

    private fallBack (reason: string): void {
        this.cancelPending?.()
        this.cancelPending = undefined
        this.disposeCurrent()
        let addon: RendererAddon | undefined = undefined
        try {
            addon = this.host.createFallback()
            this.host.load(addon)
            this.current = addon
            this._mode = 'fallback'
            this.host.log('warn', `${reason}; using the canvas renderer for this terminal`)
            addon.clearTextureAtlas()
        } catch (error) {
            this.safeDispose(addon)
            this.current = undefined
            this._mode = 'dom'
            this.host.log('error', `${reason}; canvas renderer also failed, using the DOM renderer`, error)
        }
        this.safeRedraw()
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
