import { Injectable, OnDestroy } from '@angular/core'
import { Subscription } from 'rxjs'

import { AppService, BaseTabComponent } from 'tabby-core'

import { TabMonitor } from './tab-monitor'
import { HookWatcherService } from './hook-watcher.service'
import { findTabByPty } from './remote-access/remote-tabs'

/**
 * Fast path for the "ESC while LLM is thinking leaves the row stuck on
 * working" bug. The agent CLIs (claude, codex, gemini, opencode) all run on
 * raw-mode stdin and treat a bare ESC as their interrupt key. They abort
 * the in-flight LLM/SSE request and the running tool subprocess locally,
 * but during the LLM-thinking window they fire no hook event at all — so
 * HookWatcher never sees the transition back to idle.
 *
 * This service sits on the same byte stream the CLI reads (pty input, via
 * Tabby's `frontend.input$`) and synthesises an Idle snapshot when it sees
 * a real ESC press. Agent-agnostic because the signal source is terminal
 * convention, not agent protocol — one sniffer fixes every adapter.
 *
 * The disambiguator (`feedEscSniffer`) is a pure function exported for
 * unit tests covering bare ESC vs Alt/arrow/F-key escape sequences vs
 * pasted-content-containing-ESC.
 */

/** xterm-line-discipline ESC timeout: bytes after `\x1b` within this
 *  window mean we're inside a Meta/Alt/CSI sequence, not a bare ESC. 50 ms
 *  matches readline / xterm / ncurses default. */
export const ESC_TIMEOUT_MS = 50

/** The single-byte ESC code. */
export const ESC_BYTE = 0x1b

/**
 * Mutable state held per-stream by the sniffer. A field, not a closure,
 * because both the timer and the in-flight arm flag must be inspectable
 * (and clearable) from outside the byte handler — see attach/detach.
 */
export interface EscSnifferState {
    /** Active arm-timer for a possibly-bare ESC. Null when not armed. */
    timer: ReturnType<typeof setTimeout> | null
}

/**
 * Pure stream-event handler. Feed every chunk that arrives on the pty
 * input stream; `onConfirmed` fires after a bare ESC stays bare for
 * `timeoutMs`. Test-friendly: pass a mocked `setTimer` for synchronous
 * scheduling, or use the default (real timers).
 */
export function feedEscSniffer (
    state: EscSnifferState,
    chunk: Uint8Array,
    onConfirmed: () => void,
    timeoutMs: number = ESC_TIMEOUT_MS,
    setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h: ReturnType<typeof setTimeout>) => void = h => clearTimeout(h),
): void {
    // Any incoming bytes cancel a pending arm — the bytes after \x1b are
    // the tail of a Meta/CSI sequence, so the original \x1b was never a
    // bare ESC press.
    if (state.timer !== null) {
        clearTimer(state.timer)
        state.timer = null
    }
    // Bare ESC = exactly one byte and it is 0x1b. We deliberately do NOT
    // try to interpret multi-byte chunks containing 0x1b — e.g. a paste
    // of `\x1b[A` arrives as one chunk and must not be misread as ESC.
    if (chunk.length === 1 && chunk[0] === ESC_BYTE) {
        state.timer = setTimer(() => {
            state.timer = null
            onConfirmed()
        }, timeoutMs)
    }
}

interface InputStream { subscribe: (fn: (v: unknown) => void) => Subscription }

interface TabBinding {
    input$: InputStream
    sub: Subscription
    state: EscSnifferState
}

@Injectable({ providedIn: 'root' })
export class EscInterruptService implements OnDestroy {
    private bindings = new Map<BaseTabComponent, TabBinding>()
    private rootSubs: Subscription[] = []

    constructor (
        private app: AppService,
        private monitor: TabMonitor,
        private hooks: HookWatcherService,
    ) {
        this.rootSubs.push(this.app.tabsChanged$.subscribe(() => this.rebind()))
        // tabsChanged$ alone is not enough: a restored tab gets its pane and
        // frontend after the last tabsChanged$ of the restore, so it would
        // never be bound. The monitor emits on every poll.
        this.rootSubs.push(this.monitor.states$.subscribe(() => this.rebind()))
    }

    ngOnDestroy (): void {
        for (const s of this.rootSubs) { s.unsubscribe() }
        for (const tab of [...this.bindings.keys()]) { this.detachOne(tab) }
    }

    /** ESC sent from a remote browser, which writes to the PTY directly and
     *  never passes the tab's frontend. */
    onRemoteEsc (ptyId: string): void {
        const tab = findTabByPty(this.leafTabs(), ptyId) as BaseTabComponent | null
        if (tab) { this.onConfirmedEsc(tab, 'remote-esc') }
    }

    private leafTabs (): BaseTabComponent[] {
        // SplitTabComponent wraps multiple leaves — each has its own
        // frontend.input$. Duck-type via getAllTabs() to dodge the cross-
        // realm instanceof trap that bites tab-monitor for the same reason.
        return this.app.tabs.flatMap(tab => {
            const split = tab as unknown as { getAllTabs?: () => BaseTabComponent[] }
            return typeof split.getAllTabs === 'function' ? split.getAllTabs() : [tab]
        })
    }

    /** Bind every open tab's current input stream, drop the closed ones.
     *  Idempotent and cheap: already-bound tabs are skipped. */
    private rebind (): void {
        const leaves = new Set(this.leafTabs())
        for (const tab of [...this.bindings.keys()]) {
            if (!leaves.has(tab)) { this.detachOne(tab) }
        }
        for (const tab of leaves) { this.attachOne(tab) }
    }

    private attachOne (innerTab: BaseTabComponent): void {
        const input$ = (innerTab as unknown as { frontend?: { input$?: InputStream } }).frontend?.input$
        if (this.bindings.get(innerTab)?.input$ === input$) { return }
        // First sighting, or the frontend was replaced.
        this.detachOne(innerTab)
        if (!input$) { return }
        const state: EscSnifferState = { timer: null }
        const sub = input$.subscribe(raw => {
            const chunk = toBytes(raw)
            if (!chunk) { return }
            const at = Date.now()
            feedEscSniffer(state, chunk, () => this.onConfirmedEsc(innerTab, 'user-esc', at))
        })
        this.bindings.set(innerTab, { input$, sub, state })
    }

    private detachOne (innerTab: BaseTabComponent): void {
        const binding = this.bindings.get(innerTab)
        if (!binding) { return }
        if (binding.state.timer !== null) {
            clearTimeout(binding.state.timer)
            binding.state.timer = null
        }
        binding.sub.unsubscribe()
        this.bindings.delete(innerTab)
    }

    private onConfirmedEsc (innerTab: BaseTabComponent, reason: string, at = Date.now()): void {
        // Not conditional on the row's current status: the event that set it
        // working may not have been delivered yet (see HookWatcher.noteEsc).
        //
        // Working: ESC interrupts in-flight LLM/tool work (no hook fires).
        // NeedsPermission: ESC cancels the permission prompt → agent returns to
        // idle (also no clearing hook) — without this the row stuck on
        // `needs_permission`. Self-corrects if the agent continues.
        const tabId = this.monitor.current.find(s => s.innerTab === innerTab)?.tabId
            ?? (innerTab as unknown as { session?: { glancetermTabId?: string } }).session?.glancetermTabId
        if (tabId) { this.hooks.noteEsc(tabId, reason, at) }
    }
}

/**
 * Normalise whatever Tabby's `frontend.input$` emits to a byte view. Some
 * frontends emit Buffer, some emit string (xterm.js' onData). Anything
 * else (null, object) is ignored.
 */
function toBytes (raw: unknown): Uint8Array | null {
    if (raw instanceof Uint8Array) { return raw }
    if (typeof raw === 'string') { return Buffer.from(raw, 'utf8') }
    return null
}
