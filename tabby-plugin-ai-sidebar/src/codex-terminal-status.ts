/**
 * Codex status read from the codex TUI's own terminal output — no hooks, no
 * config. Two structured signals, both written by the TUI into ITS OWN pty
 * (so they always belong to the tab they arrive in, whatever process hosts
 * the session):
 *
 *  1. OSC 7501 program status (codex-rs `tui/src/terminal_program_status.rs`,
 *     state logic `chatwidget/status_surfaces.rs desired_program_status`,
 *     rust-v0.179.0 / 0.180.0): `ESC ] 7501 ; state=<s>:app=codex[:kind=<k>][:id=<id>] ST`
 *     and `ESC ] 7501 ; state=clear[:id=<id>] ST`.
 *       - idle / working / done / error / blocked(kind permission|question|auth)
 *         of the thread the TUI DISPLAYS. `done` = a turn finished and the user
 *         has not pressed a key since; `error` = the turn failed or was
 *         interrupted; both turn into `idle` on the next key/paste/click.
 *       - codex de-duplicates: a report is written only when it changes (and
 *         once more after a terminal hand-off: external editor, ^Z).
 *       - the record without `id` is the chat root; records WITH an id are
 *         startup dialogs (trust folder, hook review, update) that sit on top
 *         of it and clear themselves. A root `clear` is written on exit, on
 *         suspend and before handing the terminal to an editor.
 *       - gated only on stdout being a tty (and not an old VTE) — independent
 *         of the shared app-server daemon.
 *  2. The opt-in `thread-id` (alias `session-id`) item of `[tui] terminal_title`
 *     (`bottom_pane/title_setup.rs`, `status_surfaces.rs`): the thread UUID cut
 *     to 29 chars + "..." in the OSC 0 title, items joined by " | " (a single
 *     space next to the `activity` spinner item). Only present if the user configured it.
 *
 * Everything here parses fields structurally (key=value, UUID shape) — never
 * prose.
 */

export type CodexProgramState = 'idle' | 'working' | 'blocked' | 'done' | 'error'
export type CodexBlockedKind = 'permission' | 'question' | 'auth'

export type Osc7501Report =
    | { op: 'set', state: CodexProgramState, kind: CodexBlockedKind | null, id: string | null }
    | { op: 'clear', id: string | null }

const STATES: ReadonlySet<string> = new Set(['idle', 'working', 'blocked', 'done', 'error'])
const KINDS: ReadonlySet<string> = new Set(['permission', 'question', 'auth'])
/** Dialog ids are short static strings in codex (`startup/trust`, …). */
const ID_RE = /^[A-Za-z0-9_./-]{1,64}$/

/**
 * Parse the payload of an OSC 7501 sequence (everything after `7501;`).
 * Fields are `key=value` split on ':'; unknown keys are ignored, the first
 * occurrence of a key wins. A `set` must carry `app=codex`; a `clear` may
 * omit `app` (codex writes none) but must not name another app. Null for
 * anything malformed or not codex's.
 */
export function parseOsc7501 (payload: string): Osc7501Report | null {
    if (typeof payload !== 'string' || payload.length > 512) {
        return null
    }
    const fields = new Map<string, string>()
    for (const part of payload.split(':')) {
        const eq = part.indexOf('=')
        if (eq <= 0) {
            continue
        }
        const key = part.slice(0, eq)
        if (!fields.has(key)) {
            fields.set(key, part.slice(eq + 1))
        }
    }
    const state = fields.get('state')
    const app = fields.get('app')
    const rawId = fields.get('id')
    const id = rawId !== undefined && ID_RE.test(rawId) ? rawId : null
    if (rawId !== undefined && id === null) {
        return null
    }
    if (state === 'clear') {
        if (app !== undefined && app !== 'codex') {
            return null
        }
        return { op: 'clear', id }
    }
    if (app !== 'codex' || !state || !STATES.has(state)) {
        return null
    }
    const rawKind = fields.get('kind')
    const kind = state === 'blocked' && rawKind && KINDS.has(rawKind) ? rawKind as CodexBlockedKind : null
    return { op: 'set', state: state as CodexProgramState, kind, id }
}

export interface CodexTerminalRecord {
    state: CodexProgramState
    kind: CodexBlockedKind | null
    /** ms epoch when it arrived. */
    at: number
}

/** Startup dialogs are few; bound the map against a misbehaving program. */
const MAX_DIALOG_RECORDS = 8

/**
 * One terminal's OSC 7501 state: the chat root plus dialog records keyed by
 * id. A root `clear` drops the dialog records too — codex writes it only on
 * exit / suspend / editor hand-off, when no startup dialog is up, and it means
 * a crashed dialog's record cannot outlive the process.
 */
export class CodexTerminalState {
    private root: CodexTerminalRecord | null = null
    private readonly dialogs = new Map<string, CodexTerminalRecord>()

    /** Apply one report. Returns true if the effective state may have changed. */
    apply (r: Osc7501Report, now: number): boolean {
        if (r.op === 'clear') {
            if (r.id === null) {
                const had = this.root !== null || this.dialogs.size > 0
                this.root = null
                this.dialogs.clear()
                return had
            }
            return this.dialogs.delete(r.id)
        }
        const rec: CodexTerminalRecord = { state: r.state, kind: r.kind, at: now }
        if (r.id === null) {
            const prev = this.root
            this.root = rec
            return !prev || prev.state !== rec.state || prev.kind !== rec.kind
        }
        this.dialogs.delete(r.id)
        this.dialogs.set(r.id, rec)
        while (this.dialogs.size > MAX_DIALOG_RECORDS) {
            this.dialogs.delete(this.dialogs.keys().next().value as string)
        }
        return true
    }

    /**
     * What the terminal shows now, counting only records that arrived at or
     * after `since` (ms; the current codex process's start, see
     * CodexProcessGen — older records are a previous codex's). A blocked
     * dialog record wins over the root (the dialog is on top); otherwise the
     * root. Null when nothing applies.
     */
    effective (since: number): CodexTerminalRecord | null {
        let dialog: CodexTerminalRecord | null = null
        for (const rec of this.dialogs.values()) {
            if (rec.at >= since && rec.state === 'blocked' && (!dialog || rec.at >= dialog.at)) {
                dialog = rec
            }
        }
        if (dialog) {
            return dialog
        }
        return this.root && this.root.at >= since ? this.root : null
    }

    clear (): void {
        this.root = null
        this.dialogs.clear()
    }

    /** Drop records that arrived before `t` (ms). */
    dropBefore (t: number): void {
        if (this.root && this.root.at < t) {
            this.root = null
        }
        for (const [id, rec] of [...this.dialogs]) {
            if (rec.at < t) {
                this.dialogs.delete(id)
            }
        }
    }
}

// ── Terminal title: opt-in thread-id item ──────────────────────────────────

/** Characters of the thread id codex shows (its title items are cut to 32
 *  graphemes: 29 + "..."). */
export const CODEX_TITLE_THREAD_PREFIX_LEN = 29

const UUID_PREFIX = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{5}'
/** The item as codex's `thread-id` title item writes it: a 29-char UUID
 *  prefix + "...", bounded by start / end / a space. Only this shape is
 *  accepted. A whole UUID is NOT: codex's default `thread-name` item can be a
 *  bare UUID (a model-written thread title, or the first prompt as fallback),
 *  so it is not evidence of which thread is shown. */
const TRUNCATED_RE = new RegExp(`(?:^|(?<= ))(${UUID_PREFIX})\\.\\.\\.(?= |$)`, 'g')

/** The single thread-id item in `title`, or null when there is none or more
 *  than one (other items — git branch, directory — are cut to the same
 *  32-char shape, so two candidates are ambiguous and neither is trusted). */
function findThreadIdItem (title: string | null | undefined): { prefix: string, index: number, length: number } | null {
    if (!title || title.length > 1024) {
        return null
    }
    const matches = [...title.matchAll(TRUNCATED_RE)]
    if (matches.length !== 1) {
        return null
    }
    const m = matches[0]
    return { prefix: m[1], index: m.index ?? 0, length: m[0].length }
}

/**
 * The 29-char thread-id prefix in a codex terminal title (`<29 chars>...`),
 * or null — also null when more than one segment has that shape.
 */
export function parseCodexTitleThreadPrefix (title: string | null | undefined): string | null {
    return findThreadIdItem(title)?.prefix ?? null
}

/** Join the text around a removed item, dropping one separator next to it. */
function joinAround (before: string, after: string): string {
    if (before.endsWith(' | ')) {
        return before.slice(0, -3) + after
    }
    if (after.startsWith(' | ')) {
        return before + after.slice(3)
    }
    if (before.endsWith(' ')) {
        return before.slice(0, -1) + after
    }
    if (after.startsWith(' ')) {
        return before + after.slice(1)
    }
    return before + after
}

/**
 * The title without codex's thread-id item and the separator next to it
 * (" | ", or the single space codex uses beside the `activity` spinner).
 * Unchanged when there is no such item or more than one candidate. A title
 * that was only the item becomes "codex". Callers apply it only while the
 * tab runs codex.
 */
export function stripCodexTitleThreadId (title: string): string {
    const m = findThreadIdItem(title)
    if (!m) {
        return title
    }
    return joinAround(title.slice(0, m.index), title.slice(m.index + m.length)) || 'codex'
}

// ── Merge with hook-derived state ──────────────────────────────────────────

/** Status values this module produces (mirrors TabStatus in tab-monitor). */
export type MergedStatus = 'working' | 'idle' | 'needs_permission'

export interface HookStatusInput {
    /** Raw hook status after subagent/workflow resolution, before the idle gate. */
    status: 'working' | 'idle' | 'needs_permission' | 'done' | 'no_ai'
    eventAt: number
    /** Codex question badge state from hooks (async questions), if any. */
    questionState: 'pending' | 'unanswered' | null
}

export interface MergedCodexStatus {
    status: MergedStatus | HookStatusInput['status']
    /** For the idle-stability gate. */
    eventAt: number
    /** needs_permission because codex shows a question (wording). */
    questionBlocking: boolean
    /** needs_permission because codex wants the user to sign in. */
    authBlocking: boolean
    /** The terminal report decided the status (rather than hooks). */
    fromTerminal: boolean
}

/**
 * Combine a codex tab's hook status (null = no usable hook snapshot, e.g. a
 * plain `codex` attached to the shared server, whose hooks cannot be routed)
 * with its OSC 7501 report (null = none).
 *
 * Hooks carry detail the terminal report does not (question badge, tool
 * names, session id, model), and their working/needs-permission states are
 * kept as they are. The terminal report describes the thread the tab
 * DISPLAYS, live, so it may only RAISE attention over hooks:
 *   - hook needs_permission → kept (finer: blocking-question wording, etc.);
 *   - terminal blocked → needs_permission, except blocked:question while the
 *     hooks already show an async-question badge: that is the "unanswered
 *     questions" case, which by design changes neither status nor sort order;
 *   - terminal working → working (hooks may lag, or not follow a `/new`);
 *   - otherwise the hook status (a terminal idle/done/error never lowers a
 *     hook working — a subagent or an in-flight hook stream may hold it).
 * With no hook status the terminal report alone decides: blocked →
 * needs_permission, working → working, idle / done / error → idle (`done` is
 * drawn by the sidebar from unread state, as for hooks).
 */
export function mergeCodexTerminalStatus (
    hook: HookStatusInput | null,
    term: CodexTerminalRecord | null,
): MergedCodexStatus | null {
    if (!term) {
        return hook ? { status: hook.status, eventAt: hook.eventAt, questionBlocking: false, authBlocking: false, fromTerminal: false } : null
    }
    const blocked = (): MergedCodexStatus => ({
        status: 'needs_permission',
        eventAt: term.at,
        questionBlocking: term.kind === 'question',
        authBlocking: term.kind === 'auth',
        fromTerminal: true,
    })
    if (!hook) {
        if (term.state === 'blocked') {
            return blocked()
        }
        return {
            status: term.state === 'working' ? 'working' : 'idle',
            eventAt: term.at,
            questionBlocking: false,
            authBlocking: false,
            fromTerminal: true,
        }
    }
    const keepHook: MergedCodexStatus = {
        status: hook.status,
        eventAt: Math.max(hook.eventAt, term.at),
        questionBlocking: false,
        authBlocking: false,
        fromTerminal: false,
    }
    if (hook.status === 'needs_permission') {
        return { ...keepHook, eventAt: hook.eventAt }
    }
    if (term.state === 'blocked') {
        if (term.kind === 'question' && hook.questionState !== null) {
            return keepHook
        }
        return blocked()
    }
    if (term.state === 'working') {
        return { status: 'working', eventAt: Math.max(hook.eventAt, term.at), questionBlocking: false, authBlocking: false, fromTerminal: true }
    }
    return keepHook
}

// ── Per-session capture ────────────────────────────────────────────────────

interface Subscribable<T> { subscribe: (fn: (v: T) => void) => unknown }
interface OscProcessorLike {
    programStatusReported$?: Subscribable<string>
    titleReported$?: Subscribable<string>
    titleFilter?: ((title: string) => string) | null
}
interface SessionLike {
    oscProcessor?: OscProcessorLike
    closed$?: Subscribable<void>
}

interface SessionSignals {
    status: CodexTerminalState
    /** `at` = last title carrying this prefix (refreshed on every one). */
    title: { prefix: string, at: number } | null
    /** Codex wrote a root `clear` (exit, ^Z, editor hand-off) and has not
     *  reported since: titles without the item (the editor's, the shell's)
     *  do not drop the prefix — codex does not rewrite an unchanged title
     *  when it takes the screen back. Dropped for good on codex exit
     *  ({@link CodexTerminalSignals.codexLeft}). */
    handedOff: boolean
    /** The tab runs codex now (set by TabMonitor) — the title filter strips
     *  only then. */
    codexActive: boolean
}

/**
 * Captures both signals per terminal session (TabMonitor attaches each tab's
 * session on its tick; attaching twice is a no-op). State is keyed by the
 * session object, so it goes with the tab when the tab closes; a closed
 * session's state is dropped at once. `onChange` fires when the effective
 * status or the title thread prefix changed (not on every redraw / spinner
 * frame of the title).
 */
export class CodexTerminalSignals {
    private readonly sessions = new WeakMap<object, SessionSignals>()

    constructor (private readonly onChange: () => void, private readonly now: () => number = Date.now) { }

    attach (session: unknown): void {
        const s = session as SessionLike | null | undefined
        const osc = s?.oscProcessor
        if (!s || !osc || this.sessions.has(s as object)) {
            return
        }
        if (!osc.programStatusReported$ && !osc.titleReported$) {
            return
        }
        const sig: SessionSignals = { status: new CodexTerminalState(), title: null, handedOff: false, codexActive: false }
        this.sessions.set(s as object, sig)
        osc.programStatusReported$?.subscribe(payload => {
            const r = parseOsc7501(payload)
            if (!r) {
                return
            }
            if (r.id === null) {
                sig.handedOff = r.op === 'clear'
            }
            if (sig.status.apply(r, this.now())) {
                this.onChange()
            }
        })
        osc.titleReported$?.subscribe(title => {
            const prefix = parseCodexTitleThreadPrefix(title)
            if (!prefix && sig.handedOff) {
                return
            }
            const changed = (prefix ?? null) !== (sig.title?.prefix ?? null)
            sig.title = prefix ? { prefix, at: this.now() } : null
            if (changed) {
                this.onChange()
            }
        })
        if (osc.titleReported$) {
            osc.titleFilter = (title: string) => sig.codexActive ? stripCodexTitleThreadId(title) : title
        }
        s.closed$?.subscribe(() => {
            sig.status.clear()
            sig.title = null
            sig.handedOff = false
        })
    }

    /**
     * TabMonitor's per-tick view of whether the tab runs codex. Strips the
     * item only while it does. Returns true when codex just became active
     * (the caller may then strip a title codex wrote before detection).
     */
    setCodexActive (session: unknown, active: boolean): boolean {
        const sig = session ? this.sessions.get(session as object) : undefined
        if (!sig || sig.codexActive === active) {
            return false
        }
        sig.codexActive = active
        return active
    }

    /** The codex process seen in the tab is gone (as of the process scan at
     *  `scannedAt`, ms): forget its title prefix and status — only what
     *  arrived before the scan, so a codex started right after it keeps its
     *  first reports. Also ends a hand-off hold. */
    codexLeft (session: unknown, scannedAt: number): void {
        const sig = session ? this.sessions.get(session as object) : undefined
        if (!sig) {
            return
        }
        if (sig.title && sig.title.at < scannedAt) {
            sig.title = null
        }
        sig.handedOff = false
        sig.status.dropBefore(scannedAt)
    }

    /** The terminal's current codex status record (see CodexTerminalState.effective). */
    statusFor (session: unknown, since: number): CodexTerminalRecord | null {
        const sig = session ? this.sessions.get(session as object) : undefined
        return sig ? sig.status.effective(since) : null
    }

    /** The thread-id prefix in the terminal's current title, if a title
     *  carrying it arrived at or after `since`. */
    titlePrefixFor (session: unknown, since: number): string | null {
        const sig = session ? this.sessions.get(session as object) : undefined
        return sig?.title && sig.title.at >= since ? sig.title.prefix : null
    }
}
