import { app, ipcMain, WebContents } from 'electron'

/** Renderer → main: this window's badge count (a number). */
export const DOCK_BADGE_CHANNEL = 'dock-badge:set'

/**
 * Wait this long after the last change before writing the Dock. A permission
 * prompt that is redrawn shows "needs you", then not, then again within about a
 * second; without the wait the Dock number blinks.
 */
export const DOCK_BADGE_SETTLE_MS = 800

/**
 * Settling never holds a change back longer than this: a count that keeps
 * changing (each report restarts the settle wait) is still written this
 * often.
 */
export const DOCK_BADGE_MAX_WAIT_MS = 3000

/**
 * The Dock badge is one number for the whole app, but every window counts its
 * own tabs. Each window reports its count here and the Dock shows the sum. A
 * window that closes or crashes stops counting.
 */
export class DockBadge {
    private counts = new Map<number, number>()
    private shown = 0
    private timer: ReturnType<typeof setTimeout> | null = null
    /** When the oldest change not yet written came in. */
    private waitingSince: number | null = null

    constructor (
        private write: (text: string) => void = text => app.dock?.setBadge(text),
        private now: () => number = () => performance.now(),
    ) { }

    listen (): void {
        ipcMain.on(DOCK_BADGE_CHANNEL, (event, count: unknown) => this.report(event.sender, count))
    }

    report (sender: Pick<WebContents, 'id' | 'once'>, count: unknown): void {
        const n = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
        if (!this.counts.has(sender.id)) {
            sender.once('destroyed', () => this.drop(sender.id))
        }
        this.counts.set(sender.id, n)
        this.schedule()
    }

    drop (id: number): void {
        if (this.counts.delete(id)) { this.schedule() }
    }

    get total (): number {
        let sum = 0
        for (const n of this.counts.values()) { sum += n }
        return sum
    }

    private schedule (): void {
        if (this.timer) { clearTimeout(this.timer) }
        const now = this.now()
        this.waitingSince ??= now
        const left = DOCK_BADGE_MAX_WAIT_MS - (now - this.waitingSince)
        this.timer = setTimeout(() => this.flush(), Math.max(0, Math.min(DOCK_BADGE_SETTLE_MS, left)))
        this.timer.unref()
    }

    private flush (): void {
        this.timer = null
        this.waitingSince = null
        const total = this.total
        if (total === this.shown) { return }
        this.shown = total
        try {
            this.write(total > 0 ? String(total) : '')
        } catch { /* no Dock on this platform */ }
    }
}
