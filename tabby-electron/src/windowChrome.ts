/**
 * Pure helpers for what a window shows outside its web content: Touch Bar
 * labels and the Dock progress bar. Kept free of electron/Angular imports so
 * they can be unit-tested.
 */

const TOUCH_BAR_LABEL_MAX = 15

/**
 * Leading characters that are animation frames rather than words: Braille
 * patterns (U+2800–U+28FF, the usual TUI spinner), Dingbats (U+2700–U+27BF,
 * star spinners such as ✳ ✶ ✻) and a few geometric shapes used the same way.
 * Selected by Unicode block, not by matching particular titles.
 */
const LEADING_SPINNER = /^[\u2800-\u28ff\u2700-\u27bf\u25a0-\u25ff\u00b7\s]+/u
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
