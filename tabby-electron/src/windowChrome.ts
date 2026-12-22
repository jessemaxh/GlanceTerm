/**
 * Pure helpers for what a window shows outside its web content: Touch Bar
 * labels and the Dock progress bar. Kept free of electron/Angular imports so
 * they can be unit-tested.
 */

const TOUCH_BAR_LABEL_MAX = 15

/**
 * Leading characters that are animation frames rather than words:
 *  - Braille patterns (U+2800–U+28FF). Codex's title spinner is
 *    ⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏ (codex-rs tui chatwidget/status_surfaces.rs), and Braille
 *    dots are the usual TUI spinner in general.
 *  - The star frames of Claude Code's spinner: · ✢ ✳ ✶ ✻ ✽.
 *  - ● (U+25CF), which Codex puts before its spinner while the microphone
 *    is listening.
 * Only these characters: other symbols that can lead a title on purpose
 * (✅ ❌ ✔ ✓ ✗ ✨ ❯ ➜ ❤ ▶) are kept.
 */
const LEADING_SPINNER = /^(?:[\u2800-\u28ff\u00b7\u2722\u2733\u2736\u273b\u273d\u25cf]\s*)+/u
const SPLIT_TITLE_SEPARATOR = ' | '

/**
 * A tab title without the animation frames in front of it. Agent TUIs put a
 * spinner there and redraw it every 100 ms; without it the title only
 * changes when its words do. A title that is nothing but such characters is
 * returned unchanged.
 */
export function stripTitleSpinner (title: string | null | undefined): string {
    const raw = title ?? ''
    // A split tab's title joins its panes' titles with ' | ' (SplitTabComponent),
    // so a spinner can lead any part of it.
    return raw.split(SPLIT_TITLE_SEPARATOR)
        .map(part => part.replace(LEADING_SPINNER, '') || part)
        .join(SPLIT_TITLE_SEPARATOR)
}

/** Touch Bar label for a tab title: spinner frames dropped, then shortened. */
export function touchBarLabel (title: string | null | undefined): string {
    let label = stripTitleSpinner(title)
    if (label.length > TOUCH_BAR_LABEL_MAX) {
        label = label.substring(0, TOUCH_BAR_LABEL_MAX) + '...'
    }
    return label
}

/**
 * Progress of every tab in one window, combined into the single Dock progress
 * bar that window has. Each tab keeps its own value, so one tab clearing its
 * progress no longer wipes another tab's (they used to share one variable and
 * the bar flapped between them).
 */
export class WindowProgress<K> {
    private byTab = new Map<K, number>()

    /** Record a tab's progress (0–100), or null when it has none. */
    set (tab: K, progress: number | null): void {
        if (progress === null || !Number.isFinite(progress)) {
            this.byTab.delete(tab)
        } else {
            this.byTab.set(tab, progress)
        }
    }

    remove (tab: K): void {
        this.byTab.delete(tab)
    }

    /**
     * The value for the window's progress bar as a fraction 0–1, or -1 for
     * none: the active tab's progress if it has one, else the first tab in
     * `order` that has one.
     */
    value (activeTab: K | null | undefined, order: readonly K[]): number {
        const pick = (activeTab != null ? this.byTab.get(activeTab) : undefined)
            ?? order.map(t => this.byTab.get(t)).find(v => v !== undefined)
        return pick === undefined ? -1 : Math.max(0, Math.min(pick, 100)) / 100
    }
}

export interface TouchBarSegmentState {
    label: string
    hasActivity: boolean
}

export interface TouchBarSnapshot {
    segments: TouchBarSegmentState[]
    selectedIndex?: number
}

const sameSnapshot = (a: TouchBarSnapshot, b: TouchBarSnapshot): boolean =>
    a.selectedIndex === b.selectedIndex
    && a.segments.length === b.segments.length
    && a.segments.every((s, i) => s.label === b.segments[i].label && s.hasActivity === b.segments[i].hasActivity)

/**
 * Decides when the renderer sends Touch Bar state to the main process.
 * Identical states are dropped first, so a spinner whose frames strip to the
 * same label never even starts the rate limit. A tab opened, closed or
 * selected (segment count or selection changed) is sent at once so a tap
 * never lands on a stale layout; a label-only change is sent at most once
 * per interval, leading and trailing.
 */
export class TouchBarSender {
    private sent: TouchBarSnapshot | null = null
    private pending: TouchBarSnapshot | null = null
    private timer: ReturnType<typeof setTimeout> | null = null

    constructor (
        /** `urgent`: the main process should show it without delay. */
        private readonly send: (state: TouchBarSnapshot, urgent: boolean) => void,
        private readonly intervalMs = 1000,
    ) { }

    /** `layoutChanged`: tabs were opened, closed, moved or selected. */
    push (state: TouchBarSnapshot, layoutChanged = false): void {
        const latest = this.pending ?? this.sent
        if (latest && sameSnapshot(latest, state)) {
            return
        }
        const urgent = layoutChanged
            || !this.sent
            || this.sent.segments.length !== state.segments.length
            || this.sent.selectedIndex !== state.selectedIndex
        if (urgent || !this.timer) {
            this.sendNow(state, urgent)
            return
        }
        this.pending = state
    }

    dispose (): void {
        if (this.timer) {
            clearTimeout(this.timer)
        }
        this.timer = null
        this.pending = null
    }

    private sendNow (state: TouchBarSnapshot, urgent: boolean): void {
        this.pending = null
        if (this.timer) {
            clearTimeout(this.timer)
        }
        this.sent = state
        this.send(state, urgent)
        this.timer = setTimeout(() => {
            this.timer = null
            const pending = this.pending
            this.pending = null
            if (pending && !(this.sent && sameSnapshot(this.sent, pending))) {
                this.sendNow(pending, false)
            }
        }, this.intervalMs)
    }
}

/** A Touch Bar tap's segment index, or null if it doesn't name a current tab. */
export function touchBarTabIndex (index: unknown, tabCount: number): number | null {
    return typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < tabCount ? index : null
}

/**
 * The window title to send for a tab title, or null when it is the one
 * already sent. A leading spinner is left out so it doesn't change the window
 * title ten times a second while an agent works; each change is a native
 * window call on the main process's main thread.
 */
export function nextWindowTitle (tabTitle: string | null | undefined, lastSent: string | null): string | null {
    const next = stripTitleSpinner(tabTitle ?? '') || 'GlanceTerm'
    return next === lastSent ? null : next
}

/**
 * Feeds a window's Dock progress bar from its tabs: recompute on every tab
 * update and on tab switches, send only when the bar's value changes.
 */
export class WindowProgressBar<K> {
    private progress = new WindowProgress<K>()
    private shown: number | null = null

    constructor (
        private readonly current: () => { activeTab: K | null | undefined, tabs: readonly K[] },
        private readonly send: (value: number) => void,
    ) { }

    tabProgress (tab: K, value: number | null): void {
        this.progress.set(tab, value)
        this.refresh()
    }

    tabClosed (tab: K): void {
        this.progress.remove(tab)
        this.refresh()
    }

    refresh (): void {
        const { activeTab, tabs } = this.current()
        const value = this.progress.value(activeTab, tabs)
        if (value !== this.shown) {
            this.shown = value
            this.send(value)
        }
    }
}
