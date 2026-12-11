export interface Size {
    cols: number
    rows: number
}

interface ViewerSize extends Size {
    visible: boolean
}

interface Entry {
    mini: Size
    viewers: Map<string, ViewerSize>
    applied: Size | null
    /** The Mac's view votes until this time (last local input + activeMs). */
    miniActiveUntil: number
    miniTimer: ReturnType<typeof setTimeout> | null
    /** Last grid cap reported to the renderer (null = the Mac's own size). */
    cap: Size | null
}

export interface ArbiterOptions {
    now?: () => number
    /** How long one local keystroke/paste keeps the Mac's vote. */
    activeMs?: number
    /** The grid the Mac's renderer must draw: the PTY size whenever it
     *  differs from the Mac's own size, else null. Fired on every change. */
    onCap?: (id: string, cap: Size | null) => void
}

/** Default: the Mac votes for 5 minutes after local input into the tab. */
export const MINI_ACTIVE_MS = 5 * 60_000

/** Smallest size a browser viewer may impose — a mis-measured or tiny
 *  window must not collapse the mini's terminal to nothing. */
export const MIN_VIEWER_COLS = 20
export const MIN_VIEWER_ROWS = 5

function sane (n: unknown, fallback: number): number {
    return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 2000) : fallback
}

/**
 * Decision 4 (revised 2026-12-11): a PTY's effective size is min(cols) ×
 * min(rows) over every browser viewer of that PTY whose page is visible —
 * plus the Mac's own view, but only while the Mac is "active" for that tab
 * (local keyboard input or paste into it within the last 5 minutes). With no
 * visible browser viewer the PTY is the Mac's own size, as without the
 * feature. So a small, idle Mac window no longer cripples the browser view;
 * the moment someone types on the Mac, its size counts again.
 *
 * When the PTY differs from the Mac's own size, `onCap` tells the Mac's
 * renderer to draw exactly the PTY grid (padded when smaller, font scaled
 * down when larger), so the Mac's screen never garbles.
 *
 * Pure bookkeeping: `apply` is called only when the effective size actually
 * changes, and is the single place a resize reaches the PTY while the remote
 * host is running. Only constructed while the feature is ON — with it off the
 * renderer's `pty:resize` goes straight to the PTY as before.
 */
export class SizeArbiter {
    private entries = new Map<string, Entry>()

    private readonly now: () => number
    private readonly activeMs: number

    constructor (private apply: (id: string, size: Size, mini: Size) => void, private opts: ArbiterOptions = {}) {
        this.now = opts.now ?? Date.now
        this.activeMs = opts.activeMs ?? MINI_ACTIVE_MS
    }

    private newEntry (mini: Size, applied: Size | null): Entry {
        return { mini, viewers: new Map(), applied, miniActiveUntil: 0, miniTimer: null, cap: null }
    }

    /**
     * Local keyboard input / paste into this PTY's tab on the Mac: its view
     * votes for the next `activeMs` (restarted by each input). Programmatic
     * writes must not call this.
     */
    noteMiniInput (id: string): void {
        const e = this.entries.get(id)
        if (!e) {
            return
        }
        e.miniActiveUntil = this.now() + this.activeMs
        if (e.miniTimer) {
            clearTimeout(e.miniTimer)
        }
        e.miniTimer = setTimeout(() => {
            e.miniTimer = null
            this.recompute(id)
        }, this.activeMs + 10)
        this.recompute(id)
    }

    miniActive (id: string): boolean {
        const e = this.entries.get(id)
        return !!e && e.miniActiveUntil > this.now()
    }

    /** Start tracking a PTY whose CURRENT actual size is `cols × rows`
     *  (spawn size, or the last size the mini applied). No resize happens. */
    track (id: string, cols: number, rows: number): void {
        if (this.entries.has(id)) {
            return
        }
        const size = { cols: sane(cols, 80), rows: sane(rows, 24) }
        this.entries.set(id, this.newEntry(size, { ...size }))
    }

    /** The mini reported its own size for a PTY (renderer `pty:resize`). */
    setMini (id: string, cols: number, rows: number): void {
        const size = { cols: sane(cols, 80), rows: sane(rows, 24) }
        const e = this.entries.get(id)
        if (!e) {
            // Unknown actual size → applied=null forces the first apply.
            this.entries.set(id, this.newEntry(size, null))
        } else {
            e.mini = size
        }
        this.recompute(id)
    }

    setViewer (id: string, viewerId: string, cols: number, rows: number, visible: boolean): void {
        const e = this.entries.get(id)
        if (!e) {
            return
        }
        e.viewers.set(viewerId, {
            cols: Math.max(MIN_VIEWER_COLS, sane(cols, MIN_VIEWER_COLS)),
            rows: Math.max(MIN_VIEWER_ROWS, sane(rows, MIN_VIEWER_ROWS)),
            visible,
        })
        this.recompute(id)
    }

    setViewerVisible (viewerId: string, visible: boolean): void {
        for (const [id, e] of this.entries) {
            const v = e.viewers.get(viewerId)
            if (v && v.visible !== visible) {
                v.visible = visible
                this.recompute(id)
            }
        }
    }

    removeViewer (viewerId: string): void {
        for (const [id, e] of this.entries) {
            if (e.viewers.delete(viewerId)) {
                this.recompute(id)
            }
        }
    }

    has (id: string): boolean {
        return this.entries.has(id)
    }

    /** Forget a PTY (it exited). No resize is applied. */
    remove (id: string): void {
        const e = this.entries.get(id)
        if (e?.miniTimer) {
            clearTimeout(e.miniTimer)
        }
        this.entries.delete(id)
    }

    effective (id: string): Size | null {
        const e = this.entries.get(id)
        if (!e) {
            return null
        }
        const visible = [...e.viewers.values()].filter(v => v.visible)
        if (!visible.length) {
            return { ...e.mini }
        }
        let cols = Math.min(...visible.map(v => v.cols))
        let rows = Math.min(...visible.map(v => v.rows))
        if (e.miniActiveUntil > this.now()) {
            cols = Math.min(cols, e.mini.cols)
            rows = Math.min(rows, e.mini.rows)
        }
        return { cols, rows }
    }

    /** Feature turning off: every PTY goes back to the mini's own size and
     *  the arbiter forgets everything. */
    releaseAll (): void {
        for (const [id, e] of this.entries) {
            if (e.miniTimer) {
                clearTimeout(e.miniTimer)
            }
            if (!e.applied || e.applied.cols !== e.mini.cols || e.applied.rows !== e.mini.rows) {
                this.apply(id, { ...e.mini }, { ...e.mini })
            }
            if (e.cap) {
                this.opts.onCap?.(id, null)
            }
        }
        this.entries.clear()
    }

    private recompute (id: string): void {
        const e = this.entries.get(id)
        const eff = this.effective(id)
        if (!e || !eff) {
            return
        }
        if (!e.applied || e.applied.cols !== eff.cols || e.applied.rows !== eff.rows) {
            e.applied = eff
            this.apply(id, { ...eff }, { ...e.mini })
        }
        // The Mac's grid follows the PTY whenever they differ — also when
        // only the Mac's own size changed.
        const cap = eff.cols === e.mini.cols && eff.rows === e.mini.rows ? null : eff
        if (cap?.cols !== e.cap?.cols || cap?.rows !== e.cap?.rows) {
            e.cap = cap ? { ...cap } : null
            this.opts.onCap?.(id, cap ? { ...cap } : null)
        }
    }
}
