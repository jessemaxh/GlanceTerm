import * as crypto from 'crypto'
import { Terminal } from '@xterm/headless'
import { SerializeAddon } from '@xterm/addon-serialize'

export type StreamEvent =
    | { seq: number, kind: 'data', data: string }
    | { seq: number, kind: 'resize', cols: number, rows: number }

/**
 * Per-PTY ring of recent stream events, bounded by total payload bytes.
 * `since(seq)` answers "what did a client that saw up to `seq` miss?" —
 * the events after it, or null when the gap has already been evicted (or
 * the seq is from the future, e.g. a different host run) and the client
 * needs a fresh snapshot instead.
 */
export class StreamRing {
    private events: StreamEvent[] = []
    private bytes = 0
    private seq = 0

    constructor (private maxBytes = 256 * 1024) { }

    get lastSeq (): number {
        return this.seq
    }

    pushData (data: string): StreamEvent {
        const ev: StreamEvent = { seq: ++this.seq, kind: 'data', data }
        this.add(ev, data.length)
        return ev
    }

    pushResize (cols: number, rows: number): StreamEvent {
        const ev: StreamEvent = { seq: ++this.seq, kind: 'resize', cols, rows }
        this.add(ev, 16)
        return ev
    }

    since (seq: number): StreamEvent[] | null {
        if (!Number.isInteger(seq) || seq < 0 || seq > this.seq) {
            return null
        }
        if (seq === this.seq) {
            return []
        }
        const first = this.events.length ? this.events[0].seq : this.seq + 1
        if (seq < first - 1) {
            return null
        }
        return this.events.filter(e => e.seq > seq)
    }

    private add (ev: StreamEvent, size: number): void {
        this.events.push(ev)
        this.bytes += size
        while (this.bytes > this.maxBytes && this.events.length > 1) {
            const old = this.events.shift()!
            this.bytes -= old.kind === 'data' ? old.data.length : 16
        }
    }
}

export interface Snapshot {
    epoch: string
    seq: number
    cols: number
    rows: number
    data: string
}

export interface MirrorOptions {
    scrollback?: number
    ringBytes?: number
}

/**
 * Host-side screen state for one PTY: an `@xterm/headless` terminal fed the
 * same bytes the renderer gets, so a new browser viewer can be handed a
 * serialized snapshot and then the live stream.
 *
 * `epoch` is random per mirror: a client resuming with a seq from a previous
 * mirror (host restart, feature toggled) always gets a snapshot.
 *
 * Ordering: xterm parses writes asynchronously but in order, invoking each
 * write's callback right after that chunk is parsed. Resizes and snapshot
 * reads are therefore queued behind pending writes via `write('', cb)` so the
 * headless state at a snapshot matches exactly the events up to its seq.
 */
export class PtyMirror {
    readonly epoch = crypto.randomBytes(6).toString('hex')
    readonly ring: StreamRing
    private term: Terminal
    private serializer = new SerializeAddon()
    private disposed = false

    constructor (public cols: number, public rows: number, opts: MirrorOptions = {}) {
        this.ring = new StreamRing(opts.ringBytes)
        this.term = new Terminal({
            cols,
            rows,
            scrollback: opts.scrollback ?? 1000,
            allowProposedApi: true,
        })
        this.term.loadAddon(this.serializer as any)
    }

    get seq (): number {
        return this.ring.lastSeq
    }

    feed (data: string): StreamEvent {
        if (!this.disposed) {
            this.term.write(data)
        }
        return this.ring.pushData(data)
    }

    /** Returns the stream event, or null if the size didn't change. */
    resize (cols: number, rows: number): StreamEvent | null {
        if (cols === this.cols && rows === this.rows) {
            return null
        }
        this.cols = cols
        this.rows = rows
        if (!this.disposed) {
            this.term.write('', () => {
                if (!this.disposed) {
                    this.term.resize(cols, rows)
                }
            })
        }
        return this.ring.pushResize(cols, rows)
    }

    snapshot (): Promise<Snapshot> {
        const seq = this.seq
        return new Promise(resolve => {
            if (this.disposed) {
                resolve({ epoch: this.epoch, seq, cols: this.cols, rows: this.rows, data: '' })
                return
            }
            this.term.write('', () => {
                let data = ''
                try {
                    data = this.disposed ? '' : this.serializer.serialize()
                } catch {
                    data = ''
                }
                resolve({ epoch: this.epoch, seq, cols: this.term.cols, rows: this.term.rows, data })
            })
        })
    }

    /** Events after (epoch, seq), or null → client needs a snapshot. */
    resume (epoch: string | undefined, seq: number | undefined): StreamEvent[] | null {
        if (epoch !== this.epoch || typeof seq !== 'number') {
            return null
        }
        return this.ring.since(seq)
    }

    dispose (): void {
        if (this.disposed) {
            return
        }
        this.disposed = true
        this.term.dispose()
    }
}
