import { ChromeThrottle } from './chromeThrottle'

/**
 * How often window chrome that terminal programs can drive is updated (see
 * ChromeThrottle). Nobody reads a window title faster than once a second.
 * Touch Bar labels get a longer interval: a label-only change (a tab's title
 * changed) waits up to this long, while a tab being opened, closed or
 * selected is shown at once.
 */
export const TITLE_UPDATE_INTERVAL_MS = 1000
export const TOUCH_BAR_LABEL_INTERVAL_MS = 5000
export const PROGRESS_UPDATE_INTERVAL_MS = 500

export interface TouchBarSegment {
    label: string
    hasActivity: boolean
}

export interface TouchBarState {
    segments: TouchBarSegment[]
    selectedIndex?: number
}

export interface WindowChromeTarget {
    setTitle: (title: string) => void
    setTouchBar: (state: TouchBarState) => void
    /** 0–1, or -1 for none. */
    setProgressBar: (value: number) => void
}

const sameTouchBar = (a: TouchBarState, b: TouchBarState): boolean =>
    a.selectedIndex === b.selectedIndex
    && a.segments.length === b.segments.length
    && a.segments.every((s, i) => s.label === b.segments[i].label && s.hasActivity === b.segments[i].hasActivity)

/**
 * What the renderer asks for over IPC, turned into rate-limited native window
 * calls. Pure apart from the target, so the IPC wiring can be tested.
 */
export class WindowChromeUpdates {
    private title: ChromeThrottle<string>
    private touchBar: ChromeThrottle<TouchBarState>
    private progress: ChromeThrottle<number>

    constructor (target: WindowChromeTarget, now?: () => number) {
        this.title = new ChromeThrottle(TITLE_UPDATE_INTERVAL_MS, t => target.setTitle(t), undefined, now)
        this.touchBar = new ChromeThrottle(TOUCH_BAR_LABEL_INTERVAL_MS, s => target.setTouchBar(s), sameTouchBar, now)
        this.progress = new ChromeThrottle(PROGRESS_UPDATE_INTERVAL_MS, v => target.setProgressBar(v), undefined, now)
    }

    /** IPC 'window-set-title' */
    setTitle (title: unknown): void {
        this.title.set(String(title ?? ''))
    }

    /**
     * IPC 'window-set-touch-bar'. `urgent`: the renderer says tabs were
     * opened, closed, moved or selected.
     */
    setTouchBar (segments: unknown, selectedIndex: unknown, urgent?: unknown): void {
        const state: TouchBarState = {
            segments: (Array.isArray(segments) ? segments : []).map(s => ({
                label: String(s?.label ?? ''),
                hasActivity: !!s?.hasActivity,
            })),
            selectedIndex: typeof selectedIndex === 'number' ? selectedIndex : undefined,
        }
        // A tab opened, closed or selected is shown at once; only a label
        // change (a tab's title changed) waits for the interval. Otherwise a
        // tap could land on a stale layout.
        const prev = this.touchBar.latest
        const structural = urgent === true
            || !prev
            || prev.segments.length !== state.segments.length
            || prev.selectedIndex !== state.selectedIndex
        this.touchBar.set(state, structural)
    }

    /** IPC 'window-set-progress-bar' */
    setProgressBar (value: unknown): void {
        const n = typeof value === 'number' && Number.isFinite(value) ? value : -1
        this.progress.set(n < 0 ? -1 : Math.min(n, 1))
    }

    dispose (): void {
        this.title.dispose()
        this.touchBar.dispose()
        this.progress.dispose()
    }
}
