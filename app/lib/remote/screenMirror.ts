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

    /** Whatever the ring still holds after `seq` (possibly with a gap). */
    eventsAfter (seq: number): StreamEvent[] {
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
    /** Created for a PTY that already had output: the headless terminal
     *  stays untouched until `seed` (events only go into the ring). */
    cold?: boolean
}

/**
 * Host-side screen state for one PTY: an `@xterm/headless` terminal fed the
 * same bytes the renderer gets, so a new browser viewer can be handed a
 * serialized snapshot and then the live stream.
 *
 * `epoch` is random per mirror: a client resuming with a seq from a previous
 * mirror (host restart, mirrors torn down after the last viewer left) always
 * gets a snapshot.
 *
 * Ordering: xterm parses writes asynchronously but in order, invoking each
 * write's callback right after that chunk is parsed. Resizes and snapshot
 * reads are therefore queued behind pending writes via `write('', cb)` so the
 * headless state at a snapshot matches exactly the events up to its seq.
 *
 * Cold mirrors (seeding): a mirror created for a PTY that already had output
 * starts empty. `markSeed()` records the ring position at the moment the
 * renderer is asked for its serialized screen; `seed(data)` then builds the
 * headless screen as that serialization followed by every event recorded
 * after the mark. The renderer's screen covers exactly the bytes before the
 * mark (see RemoteHost.requestSeed for why), so nothing is lost or doubled.
 * No client is ever live on a cold mirror (RemoteHost.open waits for
 * `seeded`), so the seed needs no stream event of its own.
 */
export class PtyMirror {
    readonly epoch = crypto.randomBytes(6).toString('hex')
    readonly ring: StreamRing
    /** Resolves once the mirror is warm (seeded, or disposed). */
    readonly seeded: Promise<void>
    private term: Terminal
    private serializer = new SerializeAddon()
    private disposed = false
    private resolveSeeded!: () => void
    /** Ring seq / size when the current seed was requested. */
    private seedFrom = 0
    private seedCols: number
    private seedRows: number
    /** True until seeded — see MirrorOptions.cold. */
    cold: boolean

    constructor (public cols: number, public rows: number, opts: MirrorOptions = {}) {
        this.ring = new StreamRing(opts.ringBytes)
        this.cold = !!opts.cold
        this.seedCols = cols
        this.seedRows = rows
        this.seeded = new Promise(resolve => {
            this.resolveSeeded = resolve
        })
        if (!this.cold) {
            this.resolveSeeded()
        }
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
        if (!this.disposed && !this.cold) {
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
        if (!this.disposed && !this.cold) {
            this.queueResize(cols, rows)
        }
        return this.ring.pushResize(cols, rows)
    }

    private queueResize (cols: number, rows: number): void {
        this.term.write('', () => {
            if (!this.disposed) {
                this.term.resize(cols, rows)
            }
        })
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

    /** The renderer is being asked for its screen right now: a seed answers
     *  for the stream up to here. Re-marking (a newer request) moves it. */
    markSeed (): void {
        if (this.cold) {
            this.seedFrom = this.ring.lastSeq
            this.seedCols = this.cols
            this.seedRows = this.rows
        }
    }

    /**
     * Warm a cold mirror: the renderer's serialized screen (taken at the
     * last `markSeed`), then every event recorded since. `''` = no seed
     * (renderer never answered): just the events since the mark. If the ring
     * already evicted part of that window (huge output while seeding), what
     * it still holds is replayed — a gap a full-screen redraw heals. Returns
     * false for a warm or disposed mirror.
     */
    seed (data: string): boolean {
        if (!this.cold || this.disposed) {
            return false
        }
        this.cold = false
        if (this.term.cols !== this.seedCols || this.term.rows !== this.seedRows) {
            this.term.resize(this.seedCols, this.seedRows)
        }
        if (data) {
            this.term.write(data)
        }
        for (const ev of this.ring.eventsAfter(this.seedFrom)) {
            if (ev.kind === 'data') {
                this.term.write(ev.data)
            } else {
                this.queueResize(ev.cols, ev.rows)
            }
        }
        this.resolveSeeded()
        return true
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
        this.resolveSeeded()
        this.term.dispose()
    }
}
