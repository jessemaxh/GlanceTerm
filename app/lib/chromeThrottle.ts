/**
 * Rate limiter for window chrome updates (title, Touch Bar, Dock progress).
 *
 * Programs running in a terminal can change what these show many times a
 * second: Codex rewrites the terminal title with a spinner every ~100 ms
 * while it works. Every tab title change rebuilt the Touch Bar's segmented
 * control, and the active tab's also set the window title, each a native
 * call on the main thread of the main process. On macOS 26 rebuilding the
 * Touch Bar items re-renders SwiftUI-backed chrome (ViewGraphRootValueUpdater,
 * ObservationRegistrar) and the cost of each rebuild grows with how many
 * there have been: in a test, 100 title changes a second took the main
 * process from 16% to 59% of a core within two minutes. Keystrokes go
 * through the same thread, so typing showed up seconds late.
 *
 * Values are applied at most once per interval: the first change right away,
 * then whatever value is latest when the interval ends. A value equal to the
 * one already applied is never re-applied. The last value always lands, so
 * the chrome ends up correct, only less often updated. A change the caller
 * marks urgent (a tab opened, closed or selected) is applied at once.
 */
export class ChromeThrottle<T> {
    private applied: { value: T } | null = null
    private pending: { value: T } | null = null
    private lastApplyAt = -Infinity
    private timer: ReturnType<typeof setTimeout> | null = null
    private disposed = false

    constructor (
        private readonly intervalMs: number,
        private readonly apply: (value: T) => void,
        private readonly equals: (a: T, b: T) => boolean = (a, b) => a === b,
        // Monotonic, so a wall-clock change can't hold an update back.
        private readonly now: () => number = () => performance.now(),
    ) { }

    /** The value most recently applied or waiting to be, if any. */
    get latest (): T | undefined {
        return (this.pending ?? this.applied)?.value
    }

    set (value: T, urgent = false): void {
        if (this.disposed) {
            return
        }
        if (urgent) {
            if (this.timer) {
                clearTimeout(this.timer)
                this.timer = null
            }
            this.pending = null
            if (!(this.applied && this.equals(this.applied.value, value))) {
                this.applyNow(value)
            }
            return
        }
        if (this.timer) {
            // Inside the interval: remember the latest, the timer applies it.
            this.pending = { value }
            return
        }
        if (this.applied && this.equals(this.applied.value, value)) {
            return
        }
        // Clamped: even if the clock misbehaves, never wait past one interval.
        const wait = Math.min(this.lastApplyAt + this.intervalMs - this.now(), this.intervalMs)
        if (wait <= 0) {
            this.applyNow(value)
            return
        }
        this.pending = { value }
        this.schedule(wait)
    }

    /** Drop anything pending, e.g. when the window closes. */
    dispose (): void {
        this.disposed = true
        this.pending = null
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
    }

    private applyNow (value: T): void {
        this.applied = { value }
        this.lastApplyAt = this.now()
        try {
            this.apply(value)
        } catch (e) {
            console.error('window chrome update failed', e)
        }
        // Open the interval: changes arriving within it are held back.
        this.schedule(this.intervalMs)
    }

    private schedule (ms: number): void {
        this.timer = setTimeout(() => this.flush(), ms)
        // Never keep the app alive just to apply a title.
        ;(this.timer as any).unref?.()
    }

    private flush (): void {
        this.timer = null
        const pending = this.pending
        this.pending = null
        if (pending && !(this.applied && this.equals(this.applied.value, pending.value))) {
            this.applyNow(pending.value)
        }
    }
}
