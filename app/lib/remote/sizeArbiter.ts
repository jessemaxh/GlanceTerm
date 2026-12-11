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
}

/** Smallest size a browser viewer may impose — a mis-measured or tiny
 *  window must not collapse the mini's terminal to nothing. */
export const MIN_VIEWER_COLS = 20
export const MIN_VIEWER_ROWS = 5

function sane (n: unknown, fallback: number): number {
    return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 2000) : fallback
}

/**
 * Decision 4 (tmux `window-size smallest`): a PTY's effective size is
 * min(cols) × min(rows) over the mini's own view and every browser viewer of
 * that PTY whose page is currently visible. Hidden viewers drop out; with no
 * visible viewer the PTY goes back to the mini's own size.
 *
 * Pure bookkeeping: `apply` is called only when the effective size actually
 * changes, and is the single place a resize reaches the PTY while the remote
 * host is running. Only constructed while the feature is ON — with it off the
 * renderer's `pty:resize` goes straight to the PTY as before.
 */
export class SizeArbiter {
    private entries = new Map<string, Entry>()

    constructor (private apply: (id: string, size: Size, mini: Size) => void) { }

    /** Start tracking a PTY whose CURRENT actual size is `cols × rows`
     *  (spawn size, or the last size the mini applied). No resize happens. */
    track (id: string, cols: number, rows: number): void {
        if (this.entries.has(id)) {
            return
        }
        const size = { cols: sane(cols, 80), rows: sane(rows, 24) }
        this.entries.set(id, { mini: size, viewers: new Map(), applied: { ...size } })
    }

    /** The mini reported its own size for a PTY (renderer `pty:resize`). */
    setMini (id: string, cols: number, rows: number): void {
        const size = { cols: sane(cols, 80), rows: sane(rows, 24) }
        const e = this.entries.get(id)
        if (!e) {
            // Unknown actual size → applied=null forces the first apply.
            this.entries.set(id, { mini: size, viewers: new Map(), applied: null })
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
        this.entries.delete(id)
    }

    effective (id: string): Size | null {
        const e = this.entries.get(id)
        if (!e) {
            return null
        }
        let { cols, rows } = e.mini
        for (const v of e.viewers.values()) {
            if (!v.visible) {
                continue
            }
            cols = Math.min(cols, v.cols)
            rows = Math.min(rows, v.rows)
        }
        return { cols, rows }
    }

    /** Feature turning off: every PTY goes back to the mini's own size and
     *  the arbiter forgets everything. */
    releaseAll (): void {
        for (const [id, e] of this.entries) {
            if (!e.applied || e.applied.cols !== e.mini.cols || e.applied.rows !== e.mini.rows) {
                this.apply(id, { ...e.mini }, { ...e.mini })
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
        if (e.applied && e.applied.cols === eff.cols && e.applied.rows === eff.rows) {
            return
        }
        e.applied = eff
        this.apply(id, { ...eff }, { ...e.mini })
    }
}
