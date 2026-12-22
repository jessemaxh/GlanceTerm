import { Injectable, OnDestroy } from '@angular/core'
import { Subscription } from 'rxjs'
import { execFile, spawn } from 'child_process'
import * as fsSync from 'fs'
import * as os from 'os'
import * as path from 'path'

import { AppService, ConfigService, BaseTabComponent } from 'tabby-core'

import { TabMonitor, TabState, AiTool, withTimeout } from './tab-monitor'
import { debugLog } from './debug-log.service'
import { canAddNoDaemon, codexArgvSessionId, codexSupportsNoDaemon, parseCodexVersion, withCodexNoDaemon } from './codex-routing'
import { CodexWriterLockProbe, LSOF_TIMEOUT_MS, probeCodexWriterLock } from './codex-files'

/**
 * Auto-resume diagnostic trace. Routed through the unified, always-on,
 * size-rotated debug log (`~/.glanceterm/debug.log` via {@link debugLog}) —
 * this replaces the old toggle-gated, separate `~/.glanceterm/auto-resume.log`.
 * Every call site stays the same; lines now land in the shared file under the
 * `auto-resume` area, always on but capped/rotated so it's safe to leave on.
 * The logger is best-effort and never throws.
 */
function diag (msg: string): void {
    debugLog.log('info', 'auto-resume', msg)
}

/**
 * "When I restart GlanceTerm, the tab comes back but my Claude session is
 *  gone — re-run it for me, with the same flags I had."
 *
 * Per-tab, keyed off Tabby's own recovery token
 * ─────────────────────────────────────────────
 * The agent command is stored ON THE TAB, not in a global cwd map. Tabby
 * already serializes every terminal tab to disk via `getRecoveryToken()`
 * and rebuilds each one from its own token on restart — that token IS a
 * stable per-tab identity across an app restart (it's how the tab's cwd,
 * scrollback, and profile survive). We piggyback on it: tabby-local's
 * `TerminalTabComponent.glancetermResumeCommand` field is written here on
 * capture, persisted inside the token (gated on `includeState`), and
 * restored onto the recovered instance by `RecoveryProvider.recover`.
 *
 * Why per-tab instead of the old `cwd → { command, count }` map:
 * cwd is NOT a unique key. Two tabs open in the same directory running
 * different agents (one `claude`, one `codex`), or the same agent with
 * different flags (`claude --resume A` vs `--resume B`), collapsed onto a
 * single cwd entry — last write won the command, a count tried to track
 * "how many", and on restart every restored tab at that cwd got the SAME
 * single command. The reported bug: same path, two tabs, two different
 * agents → both came back as one. Keying on the tab's own recovery token
 * removes the collision entirely; each tab carries its own command (or
 * none) and replays exactly that.
 *
 * Three-phase loop driven by TabMonitor.states$:
 *
 *   1. CAPTURE — every tick, for each tab with (aiTool, aiCommandLine)
 *      known, distil the raw `ps` command line into a re-runnable
 *      invocation (via toRunnableCommand) and stash it on the inner
 *      terminal tab as `glancetermResumeCommand`. Refreshed every tick so
 *      it tracks flag changes; whatever it holds at quit time is what the
 *      recovery token serializes.
 *
 *   2. CLEANUP — a tab that earlier had an agent and now doesn't (user
 *      typed exit / quit / Ctrl-D) clears its own `glancetermResumeCommand`.
 *      That's the user signalling "next time, don't auto-launch here" for
 *      THIS tab — and only this tab. If the user instead quits the whole
 *      app without exiting the agent, the command is still on the tab and
 *      rides the token to next launch's replay path.
 *
 *   3. REPLAY — for any restored tab (present at construction OR opened via
 *      tabOpened$ within RESTORED_CAPTURE_MS of startup) that has been
 *      focused at least once this lifetime, the first tick we see with
 *      (cwd known, no aiTool, a restored `glancetermResumeCommand`) is the
 *      moment the lazy-initialized shell came alive and is ready for input.
 *      We sendInput(`${command}\r`) after RESUME_DELAY_MS. Each inner tab
 *      is resumed at most once per service lifetime (the `attempted`
 *      WeakSet), so a later agent-quit-then-reappear doesn't re-fire.
 *
 *      Why focus-gated AND restored-gated:
 *      - restored gate: a fresh shell the user opens after boot — or a
 *        reopened-closed-tab whose token happens to carry a command — must
 *        NOT auto-launch. Only tabs Tabby recovered on this launch are
 *        eligible.
 *      - focus gate: Tabby lazy-initializes terminal sessions on first
 *        focus (terminalTab `onFrontendReady` → `initializeSession`, gated
 *        on `frontend.attach` which only runs on first focus). cwd usually
 *        becomes known only after focus. We gate on `app.activeTabChange$`
 *        having fired for the outer tab, seeded with `app.activeTab` at
 *        construction so the originally-active restored tab is eligible
 *        immediately (Tabby's recoverTabs() selectTab()'d it before this
 *        service existed).
 *
 *      Fresh-shell gates (never type into a live agent):
 *      - primary: the inner session's `ptyOrigin` must be `'spawned'`. A
 *        window reload (or a tab moved to another window) re-attaches the
 *        tab to its EXISTING pty through `restoreFromPTYID`; the shell and
 *        any agent in it kept running, so that is not a restart. Such a tab
 *        is marked attempted and never replays. `'pending'` waits.
 *      - secondary, right before typing: the shell must still own the
 *        terminal's foreground process group (`ps` pgid/tpgid; a known
 *        shell under a `login`/`script` wrapper also counts). A busy or
 *        unreadable foreground is retried a few times, a second apart (prompt
 *        hooks briefly own the foreground); if it never clears, nothing is
 *        typed.
 *      The 2026-12-12 incident: a DevTools Cmd+R reload replayed into 7
 *      tabs running claude, so the command was submitted as a prompt.
 *
 *      Startup warm-up (the "restore all my agents on launch" path):
 *      Users expect EVERY recovered tab to get its agent back at startup,
 *      not just the focused one. The constructor synthesises a focus+blur
 *      pair on each non-active restored tab after WARMUP_DELAY_MS —
 *      `emitFocused()` triggers the lazy `frontend.attach` (session starts
 *      → cwd lands), `emitBlurred()` immediately reverts `hasFocus` so the
 *      user's visible focus and split-tab hotkey routing are unchanged.
 *
 * Keying convention
 * ─────────────────
 *   - The command and per-tab agent-lifecycle state (`attempted`,
 *     `hadAgentThisSession`, `warnedUnsafeCapture`, `pendingTimers`) are
 *     keyed by the INNER terminal tab — so a split with two panes each
 *     running an agent resumes both panes independently.
 *   - Restore/focus/warm-up state (`restoredOuterTabs`, `focusedOuterTabs`,
 *     `warmedUp`) is keyed by the OUTER tab — a split is recovered and
 *     focused as one unit.
 *
 * Master toggle: `ai.autoResumeAgents` (default true). When off, no capture,
 * no replay, no cleanup, no warm-up.
 *
 * Why we persist the COMMAND and not just the tool name:
 *   capturing the cmdline that TabMonitor already runs through `ps` is
 *   essentially free and preserves the user's flags (`claude --resume`,
 *   `codex --model gpt-5`). toRunnableCommand handles the node-launched
 *   case (`node /…/@anthropic-ai/claude-code/cli.js --resume foo` →
 *   `claude --resume foo`).
 *
 * Known limitations:
 *   - Args with spaces / special chars get re-quoted as plain
 *     space-separated tokens because `ps` already lost the quoting after
 *     argv-joining. AI CLIs rarely take such args.
 *   - "Restored tab" is tagged at tabOpened$ time within RESTORED_CAPTURE_MS
 *     of construction. A tab the user hand-opens INSIDE that window (rare —
 *     boot is busy) would also be tagged; but it would only auto-launch if
 *     its recovered token actually carried a command, which a brand-new
 *     tab never does.
 *   - The command is captured into the recovery token by Tabby's own save
 *     path (debounced after recovery hints + on app close), same as cwd /
 *     scrollback. A hard crash with no save since the agent started loses
 *     it — no worse than Tabby's native tab recovery.
 *   - If the user is actively typing in the just-restored tab during the
 *     2-second delay window, our `command\r` appends to their input.
 *     Narrow race; flagged for a future fix if anyone notices.
 */
@Injectable()
export class AutoResumeService implements OnDestroy {
    /** Window during which a tabOpened$ emission counts as "this was a
     *  session-restore tab, not a tab the user just opened". The restore
     *  path (AppService.recoverTabs → openNewTabRaw → tabOpened.next) walks
     *  every recovered tab on boot; anything that fires inside this window
     *  is tagged as restored and stays eligible for auto-resume regardless
     *  of how long the user takes to focus it. After this window, new tabs
     *  the user opens manually are NOT eligible. */
    private static readonly RESTORED_CAPTURE_MS = 30_000
    /** Delay between detecting a restorable tab and actually typing the
     *  launch command, so the shell has time to render its prompt and the
     *  echoed command doesn't appear before the `$ `. */
    private static readonly RESUME_DELAY_MS = 2_000
    /** Delay before firing the startup warm-up `emitFocused()` on each
     *  non-active restored tab. Long enough that each tab's `ngOnInit` has
     *  fired (and queued the lazy `frontend.attach` subscription on
     *  `focused$.pipe(first())`) — otherwise the focus event we emit lands
     *  before there's any subscriber to handle it and the session never
     *  inits. 250 ms is conservative for Angular CD + the inner
     *  `setImmediate` chain to settle. */
    private static readonly WARMUP_DELAY_MS = 250
    /** Foreground checks before giving up on typing (see
     *  sendWhenShellForeground), and the pause between them. */
    private static readonly FOREGROUND_ATTEMPTS = 5
    private static readonly FOREGROUND_RETRY_MS = 1_000

    private readonly startupTs = Date.now()
    /** Inner terminal tabs we've already auto-resumed this service lifetime.
     *  WeakSet so closed tabs drop out automatically. Keyed by inner tab so
     *  each pane of a split resumes independently. */
    private readonly attempted = new WeakSet<BaseTabComponent>()
    /** Outer tabs Tabby recovered from disk this launch — already in
     *  app.tabs at construction OR opened via tabOpened$ within the
     *  RESTORED_CAPTURE_MS startup window. A restored tab stays eligible for
     *  the lifetime of the service (Tabby lazy-initializes sessions, so a
     *  non-focused recovered tab has no live shell — and no cwd — until
     *  clicked, possibly minutes after boot). */
    private readonly restoredOuterTabs = new WeakSet<BaseTabComponent>()
    /** Outer tabs that have been the active tab at least once since this
     *  service started. Drives the REPLAY focus gate. Seeded with
     *  `app.activeTab` at construction so the originally-active restored tab
     *  (already selectTab()'d by recoverTabs() before this service existed)
     *  is eligible immediately. */
    private readonly focusedOuterTabs = new WeakSet<BaseTabComponent>()
    /** Per inner tab: "we observed an agent running here at some point this
     *  service lifetime" — the gate for the CLEANUP path. Without it, a
     *  freshly-restored bare shell (no agent yet) would itself look like
     *  "user just quit the agent" and we'd wipe the command before the
     *  replay timer fired. */
    private readonly hadAgentThisSession = new WeakMap<BaseTabComponent, AiTool>()
    /** Per inner tab "we already warned about an unsafe-looking cmdline here
     *  this service lifetime" — prevents the shell-safety reject path from
     *  re-logging on every poll for the same offending process. */
    private readonly warnedUnsafeCapture = new WeakSet<BaseTabComponent>()
    /** Pending replay timers, keyed by inner tab so we can cancel cleanly on
     *  tab close and so split panes don't clobber each other's timers. */
    private readonly pendingTimers = new WeakMap<BaseTabComponent, ReturnType<typeof setTimeout>>()
    /** Every live resume / foreground-retry timer, so ngOnDestroy can cancel
     *  them all (the WeakMap above can't be enumerated). */
    private readonly sendTimers = new Set<ReturnType<typeof setTimeout>>()
    private destroyed = false
    /** Outer tabs we've already kicked through the startup warm-up dance
     *  (`emitFocused()` → `emitBlurred()` to force Tabby's lazy
     *  `frontend.attach` to fire on a non-active recovered tab). WeakSet so
     *  closed tabs drop out. Idempotency guard: we never want to emit a
     *  second synthetic focus/blur pair on a tab the user has since actually
     *  focused, since that would briefly flip `hasFocus` off under their
     *  feet. */
    private readonly warmedUp = new WeakSet<BaseTabComponent>()

    /** Diag dedup: last CAPTUREd command logged per inner tab, and last
     *  REPLAY gate-state string logged per inner tab. Prevents the per-1.5 s
     *  poll from flooding the debug log with identical lines — we only
     *  emit when something actually changed. */
    private readonly lastCaptureLog = new WeakMap<BaseTabComponent, string>()
    private readonly lastGateLog = new WeakMap<BaseTabComponent, string>()

    private sub: Subscription | null = null

    /** Secondary gate, run right before typing. A field so tests can swap
     *  in a fake; production uses {@link probeShellForeground}. */
    shellForegroundProbe: (inner: BaseTabComponent) => Promise<ForegroundCheck> = probeShellForeground

    /** Runs `codex --version` the way the user's shell would resolve it, in
     *  `cwd` (version managers can pick a different codex per directory).
     *  Replaced in tests. */
    codexVersionProbe: (cwd: string | null) => Promise<CodexProbeResult> = cwd => probeCodexVersionOutput(cwd)

    /** Whether some process holds codex's writer lock for a session right
     *  now (see probeCodexWriterLock). Replaced in tests. */
    codexWriterLockProbe: (sessionId: string) => Promise<CodexWriterLockProbe> = id => probeCodexWriterLock(id)

    /** Per cwd for this app run: whether the installed codex accepts
     *  `--no-daemon`. A probe that completed is cached (an unparseable answer,
     *  e.g. "command not found", counts as "no"); one that timed out or failed
     *  to start is not, so a later replay retries — at most
     *  CODEX_PROBE_MAX_ATTEMPTS per cwd. */
    private readonly codexNoDaemon = new Map<string, Promise<boolean>>()
    private readonly codexProbeAttempts = new Map<string, number>()
    private static readonly CODEX_PROBE_MAX_ATTEMPTS = 3
    private static readonly CODEX_PROBE_CWDS_MAX = 32

    private codexSupportsNoDaemon (cwd: string | null): Promise<boolean> {
        const key = cwd ?? ''
        const cached = this.codexNoDaemon.get(key)
        if (cached) {
            return cached
        }
        const attempts = (this.codexProbeAttempts.get(key) ?? 0) + 1
        if (attempts > AutoResumeService.CODEX_PROBE_MAX_ATTEMPTS) {
            return Promise.resolve(false)
        }
        this.codexProbeAttempts.set(key, attempts)
        const failed: CodexProbeResult = { output: null, failed: true }
        const p = withTimeout(this.codexVersionProbe(cwd).catch(() => failed), CODEX_PROBE_TIMEOUT_MS + 2000, failed)
            .then(r => {
                if (r.failed) {
                    this.codexNoDaemon.delete(key)   // not cached: retry next time
                    diag(`codex version probe in ${JSON.stringify(key)} failed (attempt ${attempts}) → no --no-daemon this time`)
                    return false
                }
                const v = parseCodexVersion(r.output)
                const ok = codexSupportsNoDaemon(v)
                diag(`codex version in ${JSON.stringify(key)}: ${v ? `${v.major}.${v.minor}.${v.patch}${v.prerelease ? `-${v.prerelease}` : ''}` : 'unknown'} → ${ok ? 'adds' : 'no'} --no-daemon on auto-resume`)
                return ok
            })
        this.codexNoDaemon.set(key, p)
        while (this.codexNoDaemon.size > AutoResumeService.CODEX_PROBE_CWDS_MAX) {
            this.codexNoDaemon.delete(this.codexNoDaemon.keys().next().value!)
        }
        return p
    }

    /**
     * Our own auto-resume of codex runs it with `--no-daemon` when the
     * installed codex knows the flag, so the session is hosted in this tab's
     * codex process and its hooks carry this tab's GLANCETERM_TAB_ID (a codex
     * attached to the shared background server reports the tab id of whoever
     * started that server). Only this replay path does it — a codex the user
     * types is never altered.
     *
     * Except when the session is still hosted elsewhere: a session started by
     * a plain `codex` lives in codex's shared background server, which keeps
     * running (and keeps the session's writer lock) after GlanceTerm and the
     * TUI are gone. An in-process `--no-daemon` resume of it cannot take the
     * lock and opens read-only ("open in another app — press R"). So when the
     * session's writer lock is held — or we cannot tell — the command is left
     * as `codex resume <id>`: it attaches to the shared server, which resumes
     * a thread it already hosts in place. Its hooks then reach this tab through
     * the shared-log routing by the session id in the TUI argv, and the
     * codex-bound grant file keeps auto-approve working for it.
     *
     * A holder that is NOT the shared server (the ChatGPT app's app-server, a
     * TUI in another terminal, `codex exec`) cannot be attached to: the resume
     * opens read-only either way. We still type it — codex's read-only view
     * tells the user where the session is open and lets them retry — and log
     * which kind of process holds it.
     *
     * Known gap (from #171, now reached by more tabs): a TUI attached to the
     * shared server that switches session (`/new`, `/resume`) is not
     * followed. Codex's hook payload has no client field (codex-rs
     * hooks/src/schema.rs at rust-v0.179.0: session, turn, cwd, model, tool …)
     * and the hook process gets the SERVER's environment, so nothing ties the
     * new session's lines to this tab; they stay unrouted rather than guessed.
     */
    private async finalizeReplayCommand (command: string, cwd: string | null): Promise<string> {
        if (!canAddNoDaemon(command)) {
            return command
        }
        if (!await this.codexSupportsNoDaemon(cwd)) {
            return command
        }
        const sessionId = codexArgvSessionId(command)
        if (sessionId) {
            const unknown: CodexWriterLockProbe = { state: 'unknown', detail: 'probe failed' }
            const lock = await withTimeout(
                this.codexWriterLockProbe(sessionId).catch(() => unknown),
                // lsof, then ps for the holders' argv, then a rollout lookup.
                LSOF_TIMEOUT_MS + 5000,
                { state: 'unknown', detail: 'probe timed out' },
            )
            if (lock.state === 'held') {
                const kinds = new Set((lock.holders ?? []).map(h => h.kind))
                const note = kinds.size === 1 && kinds.has('daemon')
                    ? 'the shared server hosts it: the resume attaches to it'
                    : 'not (only) the shared server: the resume will likely open read-only until the user closes it there and presses R'
                diag(`codex session ${sessionId} writer lock ${lock.detail} → no --no-daemon; ${note}`)
                return command
            }
            if (lock.state !== 'free') {
                diag(`codex session ${sessionId} writer lock unknown (${lock.detail}) → no --no-daemon`)
                return command
            }
            diag(`codex session ${sessionId} writer lock free (${lock.detail}) → --no-daemon`)
        }
        return withCodexNoDaemon(command, true)
    }

    /** Per inner tab: bumped by every scheduleResume, so a send still waiting
     *  on the codex probe when a newer schedule replaced it does not type too. */
    private readonly resumeGen = new Map<BaseTabComponent, number>()

    /** DIAG-only: short human label for a tab in the trace. */
    private label (tab: BaseTabComponent | null | undefined): string {
        const t = tab as unknown as { title?: string, customTitle?: string }
        return (t && (t.customTitle || t.title)) ? String(t.customTitle || t.title) : '(untitled)'
    }

    /** DIAG-only: log the REPLAY gate evaluation for a restored tab, but only
     *  when the gate string differs from the last one logged for this tab. */
    private logReplayGate (inner: BaseTabComponent, label: string, gate: string): void {
        if (this.lastGateLog.get(inner) === gate) {
            return
        }
        this.lastGateLog.set(inner, gate)
        diag(`replay-gate ${label}: ${gate}`)
    }

    constructor (
        private config: ConfigService,
        app: AppService,
        monitor: TabMonitor,
    ) {
        // Tag every tab Tabby restored from disk on this launch. Two paths:
        //   1. Tabs already in app.tabs at construction — covers the race
        //      where recoverTabs() finished before our singleton instantiated.
        //   2. Tabs that open via tabOpened$ within RESTORED_CAPTURE_MS —
        //      AppService.recoverTabs walks the persisted list and calls
        //      openNewTabRaw for each, so all restored tabs flow through here.
        // After the capture window closes, new tabs the user opens manually
        // are NOT tagged, so a fresh shell (or a reopened-closed-tab whose
        // token happens to carry a command) does not auto-launch unexpectedly.
        diag(`═══════ AutoResumeService construct ═══════ enabled=${this.enabled} tabsAtConstruct=${app.tabs.length} activeTab=${app.activeTab ? this.label(app.activeTab) : 'none'}`)
        for (const tab of app.tabs) this.restoredOuterTabs.add(tab)
        diag(`restored-tagged@construct: [${app.tabs.map(t => this.label(t)).join(' | ')}]`)
        const captureUntil = this.startupTs + AutoResumeService.RESTORED_CAPTURE_MS
        const openedSub = app.tabOpened$.subscribe(tab => {
            if (Date.now() < captureUntil) {
                this.restoredOuterTabs.add(tab)
                diag(`restored-tag(tabOpened): ${this.label(tab)}`)
                this.scheduleWarmup(tab, app, monitor)
            }
        })

        // Startup warm-up. Tabby lazy-initializes terminal sessions on first
        // focus, so every recovered tab other than the originally-active one
        // sits dormant — no shell, no cwd, no REPLAY — until clicked. We
        // synthesise the first-focus event ourselves on every non-active
        // restored tab so all of them kick their sessions in parallel.
        // `emitFocused()` fires `focused$` (lazy attach runs → session
        // starts); `emitBlurred()` reverts `hasFocus` so the user's visible
        // focus state and split-tab hotkey routing are unchanged.
        for (const tab of app.tabs) this.scheduleWarmup(tab, app, monitor)

        // Seed the focus tracker with whichever tab is active right now —
        // recoverTabs() selectTab()'d the originally-active restored tab
        // BEFORE this constructor ran, so its activeTabChange$ event predates
        // our subscription. Without this seed the user's "active when I quit"
        // tab — the most important one — would never auto-resume.
        if (app.activeTab) this.focusedOuterTabs.add(app.activeTab)
        const focusSub = app.activeTabChange$.subscribe(tab => {
            if (!tab) return
            const firstFocus = !this.focusedOuterTabs.has(tab)
            this.focusedOuterTabs.add(tab)
            // First focus for a previously-unfocused tab — re-evaluate states
            // immediately so REPLAY can fire without waiting for the next
            // 1.5 s poll. Idempotent: a no-op if cwd isn't yet known or the
            // tab carries no command.
            if (firstFocus) {
                diag(`focus(first): ${this.label(tab)}`)
                this.onStates(monitor.current)
            }
        })

        // States stream fires on every TabMonitor tick AND when a hook event
        // arrives. It catches the moment cwd lands (for restored non-focused
        // tabs the shell hasn't even spawned until first focus), whenever
        // that is — a dedicated tabOpened$ wouldn't help because cwd isn't
        // known at open time.
        const statesSub = monitor.states$.subscribe(states => this.onStates(states))

        this.sub = new Subscription()
        this.sub.add(openedSub)
        this.sub.add(focusSub)
        this.sub.add(statesSub)
    }

    ngOnDestroy (): void {
        this.destroyed = true
        this.sub?.unsubscribe()
        for (const t of this.sendTimers) {
            clearTimeout(t)
        }
        this.sendTimers.clear()
    }

    private get enabled (): boolean {
        return this.config.store?.ai?.autoResumeAgents !== false
    }

    /** Sub-toggle: resume the agent's exact prior session via `--resume <id>`
     *  rather than re-launching a fresh conversation. Default on. */
    private get resumeSession (): boolean {
        return this.config.store?.ai?.autoResumeSession !== false
    }

    /** The pending resume command stashed on an inner terminal tab, or null
     *  if absent / not a non-empty string. */
    private getResumeCommand (inner: BaseTabComponent): string | null {
        const v = (inner as unknown as { glancetermResumeCommand?: unknown }).glancetermResumeCommand
        return typeof v === 'string' && v.length > 0 ? v : null
    }

    private setResumeCommand (inner: BaseTabComponent, command: string): void {
        (inner as unknown as { glancetermResumeCommand?: string }).glancetermResumeCommand = command
    }

    private clearResumeCommand (inner: BaseTabComponent): void {
        (inner as unknown as { glancetermResumeCommand?: string }).glancetermResumeCommand = undefined
    }

    private onStates (states: TabState[]): void {
        if (!this.enabled) return

        for (const s of states) {
            // CAPTURE: an agent is alive here — stash the re-runnable command
            // on the inner tab so the recovery token carries it to next
            // launch, and arm the cleanup gate for this tab.
            //
            // Shell-safety gate: if the reduced command contains shell
            // metacharacters (`;`, backtick, `$(`, redirections, quotes, …)
            // we refuse to stash it. See `isShellSafe` for the threat model —
            // short version, a process whose argv passes AI_PATTERNS but
            // contains shell metacharacters would otherwise get typed verbatim
            // into a fresh shell on next launch and execute the payload.
            // Falling through to "no auto-resume for this tab" is strictly
            // safer. The cleanup gate STILL arms — the agent is observably
            // alive here regardless of the cmdline's shape.
            if (s.aiTool && s.aiCommandLine) {
                let command = toRunnableCommand(s.aiCommandLine, s.aiTool)
                // Upgrade a fresh-launch command into one that RESUMES this
                // tab's exact prior session, when enabled and we know the
                // session id. Per-tab id (not cwd) means two tabs in the same
                // directory each resume their OWN conversation. Agents without
                // resume-by-id (Gemini) or without a captured id yet return
                // null here and keep the fresh command. The result still goes
                // through isShellSafe below.
                if (this.resumeSession && s.sessionId) {
                    const resumeCmd = buildResumeCommand(s.aiTool, s.sessionId, command)
                    if (resumeCmd) command = resumeCmd
                }
                if (isShellSafe(command)) {
                    this.setResumeCommand(s.innerTab, command)
                    if (this.lastCaptureLog.get(s.innerTab) !== command) {
                        this.lastCaptureLog.set(s.innerTab, command)
                        diag(`CAPTURE ${this.label(s.outerTab)}: ${JSON.stringify(command)}`)
                    }
                } else if (!this.warnedUnsafeCapture.has(s.innerTab)) {
                    this.warnedUnsafeCapture.add(s.innerTab)
                    // eslint-disable-next-line no-console
                    console.warn('[glanceterm] auto-resume: refusing to persist cmdline containing shell metacharacters for tab', s.title)
                }
                this.hadAgentThisSession.set(s.innerTab, s.aiTool)
                continue
            }

            // CLEANUP: tab had an agent earlier this session and now doesn't
            // (shell still alive — cwd known) → user typed exit/quit/Ctrl-D.
            // Clear the command so this tab won't auto-launch next restart,
            // and disarm the gate so we don't re-clear on every later tick.
            // Gated on hadAgentThisSession so a freshly-restored bare shell
            // (which legitimately carries a restored command but has not yet
            // run its agent THIS session) keeps its command for REPLAY.
            if (s.cwd && !s.aiTool && this.hadAgentThisSession.has(s.innerTab)) {
                this.clearResumeCommand(s.innerTab)
                this.hadAgentThisSession.delete(s.innerTab)
                diag(`CLEANUP ${this.label(s.outerTab)}: agent exited this session → command cleared (won't auto-resume)`)
                continue
            }

            // REPLAY: a Tabby-restored tab whose shell has just become live
            // (cwd known, no agent yet, never attempted), the user has
            // focused at least once this lifetime, and the recovered token
            // gave it a command — type it in after the settle delay. Each
            // inner tab fires at most once (the `attempted` guard), so an
            // agent that quits and reappears doesn't re-trigger.
            if (this.restoredOuterTabs.has(s.outerTab) && !this.attempted.has(s.innerTab)) {
                const command = this.getResumeCommand(s.innerTab)
                // DIAG: log exactly which gate is (un)satisfied, deduped so a
                // tab that's simply waiting doesn't flood the log. This is the
                // line that tells us WHY a restored tab didn't auto-resume.
                const origin = ptyOriginOf(s.innerTab)
                this.logReplayGate(
                    s.innerTab,
                    this.label(s.outerTab),
                    `restored=1 focused=${this.focusedOuterTabs.has(s.outerTab) ? 1 : 0} cwd=${s.cwd ? 1 : 0} noAgent=${!s.aiTool ? 1 : 0} pty=${origin} cmd=${command ? JSON.stringify(command) : '∅'}`,
                )
                // Primary fresh-shell gate. A re-attached pty (window reload,
                // tab move) is NOT a restart: its shell, and any agent in it,
                // kept running. Never replay there — and mark attempted so a
                // later "no agent" tick can't fire it either. A session with
                // no origin at all is not a local shell we spawned: skip too.
                if (command && origin !== 'spawned' && origin !== 'pending') {
                    this.attempted.add(s.innerTab)
                    diag(`REPLAY skip ${this.label(s.outerTab)}: ${origin === 'restored'
                        ? 're-attached to an existing PTY (window reload / tab move), shell is not fresh'
                        : 'session has no PTY origin (not a freshly spawned local shell)'}`)
                    continue
                }
                if (
                    this.focusedOuterTabs.has(s.outerTab)
                    && s.cwd && !s.aiTool
                    && origin === 'spawned'
                    && command
                ) {
                    this.attempted.add(s.innerTab)
                    diag(`REPLAY fire ${this.label(s.outerTab)}: ${JSON.stringify(command)}`)
                    this.scheduleResume(s, command)
                }
            }
        }
    }

    /** Force Tabby's lazy `frontend.attach` to fire on a non-active restored
     *  tab so its terminal session starts (and its cwd becomes observable)
     *  without waiting for the user to click it. See the block comment in the
     *  constructor for the full rationale; this is the bottom-half that runs
     *  after WARMUP_DELAY_MS has let ngOnInit set up the focus subscription.
     *
     *  Skip cases:
     *    - master toggle off — honour `ai.autoResumeAgents`
     *    - tab no longer in app.tabs (closed during the delay)
     *    - tab is the active tab — Tabby already focused it during restore
     *    - tab not restored (user opened a fresh shell after the 30 s window)
     *    - already warmed up — idempotent guard
     *
     *  Side effect: marks `focusedOuterTabs` so the REPLAY focus gate accepts
     *  this tab — for restored tabs we treat "we synthetically focused it on
     *  the user's behalf" as satisfying the same intent (the user told us
     *  once, at quit time, that they wanted this agent here).
     */
    private scheduleWarmup (tab: BaseTabComponent, app: AppService, monitor: TabMonitor): void {
        setTimeout(() => {
            if (!this.enabled) { diag(`warmup skip ${this.label(tab)}: feature disabled`); return }
            if (!app.tabs.includes(tab)) { diag(`warmup skip ${this.label(tab)}: tab closed during delay`); return }
            if (tab === app.activeTab) return
            if (!this.restoredOuterTabs.has(tab)) { diag(`warmup skip ${this.label(tab)}: not a restored tab`); return }
            if (this.warmedUp.has(tab)) return
            this.warmedUp.add(tab)
            this.focusedOuterTabs.add(tab)
            diag(`warmup fire ${this.label(tab)}: emitFocused/emitBlurred → kick lazy session`)
            // Best-effort: in production these trigger Tabby's lazy
            // `frontend.attach` on a non-active recovered tab (focus) and then
            // revert `hasFocus` (blur). In unit tests the FakeTab's stubs are
            // no-ops; we still want to fire `onStates` below, so we swallow
            // rather than bail.
            try { tab.emitFocused() } catch (e: any) {
                // eslint-disable-next-line no-console
                console.warn('[glanceterm] auto-resume warmup emitFocused threw:', e?.message ?? e)
            }
            try { tab.emitBlurred() } catch (e: any) {
                // eslint-disable-next-line no-console
                console.warn('[glanceterm] auto-resume warmup emitBlurred threw:', e?.message ?? e)
            }
            // Re-evaluate REPLAY against the current snapshot so a tab whose
            // cwd was ALREADY known by the time warmup runs doesn't wait for
            // the next 1.5 s poll. When cwd ISN'T known yet (the common case —
            // `frontend.attach` only just started the session), this is a
            // no-op and the next `states$` tick handles REPLAY.
            this.onStates(monitor.current)
        }, AutoResumeService.WARMUP_DELAY_MS)
    }

    private scheduleResume (s: TabState, command: string): void {
        // Defense in depth: capture-side already rejects unsafe commands
        // before stashing, and a token from a clean install can't hold one.
        // But a token hand-edited in localStorage (or written by a pre-fix
        // build that lacked this gate) could, so re-check here. Lossless
        // skip — worst case is a missed auto-resume until the user relaunches.
        if (!isShellSafe(command)) {
            // eslint-disable-next-line no-console
            console.error('[glanceterm] auto-resume: refusing to send cmdline containing shell metacharacters')
            return
        }

        // Stale-session guard: a `claude --resume <id>` whose session Claude has
        // pruned (too old) fails with "No conversation found" and leaves the tab
        // dead at a shell prompt. If the transcript is gone, demote to a fresh
        // launch (other flags kept) so the tab comes up instead of erroring.
        const demoted = demoteStaleClaudeResume(command, os.homedir())
        if (demoted.demoted) {
            diag(`RESUME-DEMOTE ${this.label(s.outerTab)}: session gone → fresh launch ${JSON.stringify(demoted.command)}`)
            command = demoted.command
        }

        // Cancel any previous pending timer for the same inner tab.
        const existing = this.pendingTimers.get(s.innerTab)
        if (existing) {
            clearTimeout(existing)
            this.sendTimers.delete(existing)
        }

        const label = this.label(s.outerTab)
        diag(`scheduleResume ${label}: will type ${JSON.stringify(command)} in ${AutoResumeService.RESUME_DELAY_MS}ms`)
        // Start the (cached) codex version probe now so it has usually
        // finished by the time the delay is up.
        const finalCommand = this.finalizeReplayCommand(command, s.cwd ?? null)
        const gen = (this.resumeGen.get(s.innerTab) ?? 0) + 1
        this.resumeGen.set(s.innerTab, gen)
        const t = setTimeout(() => {
            this.pendingTimers.delete(s.innerTab)
            this.sendTimers.delete(t)
            void finalCommand.then(cmd => {
                if (this.destroyed || this.resumeGen.get(s.innerTab) !== gen) {
                    return
                }
                if (cmd !== command) {
                    diag(`scheduleResume ${label}: codex supports it → ${JSON.stringify(cmd)}`)
                }
                return this.sendWhenShellForeground(s.innerTab, cmd, label, 1)
            })
        }, AutoResumeService.RESUME_DELAY_MS)
        this.pendingTimers.set(s.innerTab, t)
        this.sendTimers.add(t)
    }

    /**
     * Secondary gate: type the command only once the shell itself is the
     * terminal's foreground job. A genuinely fresh shell can briefly fail this
     * — zsh `precmd` / bash `PROMPT_COMMAND` hooks (git status in a big repo,
     * brew, keychain) and `.zshrc` commands run in their own foreground
     * process group, and `ps` can be slow under load — so a failed check is
     * retried up to FOREGROUND_ATTEMPTS times, FOREGROUND_RETRY_MS apart, and
     * the send is dropped only if the foreground never becomes the shell. A
     * `fatal` failure (the PTY is not a freshly spawned one) stops at once.
     * Every probe re-checks the PTY origin. Fails closed throughout.
     */
    private async sendWhenShellForeground (
        inner: BaseTabComponent,
        command: string,
        label: string,
        attempt: number,
    ): Promise<void> {
        const max = AutoResumeService.FOREGROUND_ATTEMPTS
        const check: ForegroundCheck = await this.shellForegroundProbe(inner)
            .catch((e: any) => ({ ok: false, reason: `foreground probe threw: ${e?.message ?? e}` }))
        if (this.destroyed) {
            return
        }
        if (!check.ok) {
            if (check.fatal) {
                diag(`SEND skip ${label}: ${check.reason}`)
                return
            }
            if (attempt >= max) {
                diag(`SEND skip ${label}: shell never reached the foreground after ${max} checks (last: ${check.reason})`)
                return
            }
            diag(`SEND retry ${label} (${attempt}/${max}): ${check.reason}`)
            const t = setTimeout(() => {
                this.pendingTimers.delete(inner)
                this.sendTimers.delete(t)
                void this.sendWhenShellForeground(inner, command, label, attempt + 1)
            }, AutoResumeService.FOREGROUND_RETRY_MS)
            this.pendingTimers.set(inner, t)
            this.sendTimers.add(t)
            return
        }
        const tab = inner as unknown as { sendInput?: (s: string) => void }
        try {
            tab.sendInput?.(`${command}\r`)
            diag(`SENT ${label}: typed ${JSON.stringify(command)}\\r into the shell`)
        } catch (e: any) {
            diag(`SENT-FAIL ${label}: ${e?.message ?? e}`)
            // eslint-disable-next-line no-console
            console.error('[glanceterm] auto-resume sendInput failed:', e?.message ?? e)
        }
    }
}

export type PtyOrigin = 'spawned' | 'restored' | 'pending' | 'unknown'

/** Where the inner tab's PTY came from — tabby-local `Session.ptyOrigin`.
 *  `'pending'` while there is no session yet (Tabby starts sessions lazily on
 *  first focus) or `start()` hasn't decided; `'unknown'` when the session has
 *  no such field (not a local shell). Exported for tests. */
export function ptyOriginOf (inner: BaseTabComponent): PtyOrigin {
    const sess = (inner as unknown as { session?: { ptyOrigin?: unknown } | null }).session
    if (!sess) {
        return 'pending'
    }
    const o = sess.ptyOrigin
    return o === 'spawned' || o === 'restored' || o === 'pending' ? o : 'unknown'
}

/** Result of the secondary gate. `fatal` marks a failure retrying can't fix
 *  (the PTY is not a freshly spawned one). */
export interface ForegroundCheck { ok: boolean, reason: string, fatal?: boolean }

/** Interactive shells we accept as "the shell at its prompt", and wrappers
 *  that may sit between the PTY's own process and that shell
 *  (`/usr/bin/login -fp user zsh`, `script`). */
const SHELL_NAMES = new Set(['zsh', 'bash', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh'])
const WRAPPER_NAMES = new Set(['login'])
/** Commands that run the real shell on a pty of their OWN: they stay in the
 *  foreground of ours no matter what runs inside, so our pty tells us nothing. */
const MULTIPLEXER_NAMES = new Set(['script', 'tmux', 'screen'])

export interface PsRow { pid: number, ppid: number, pgid: number, tpgid: number, comm: string }

/** Parse `ps -A -o pid=,ppid=,pgid=,tpgid=,comm=` output. Exported for tests. */
export function parsePsTable (out: string): Map<number, PsRow> {
    const rows = new Map<number, PsRow>()
    for (const line of out.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(.+?)\s*$/.exec(line)
        if (m) {
            const pid = parseInt(m[1], 10)
            rows.set(pid, { pid, ppid: parseInt(m[2], 10), pgid: parseInt(m[3], 10), tpgid: parseInt(m[4], 10), comm: m[5] })
        }
    }
    return rows
}

/** `/bin/zsh` → `zsh`, login-shell `-zsh` → `zsh`. */
function procName (comm: string): string {
    return (comm.split('/').pop() ?? '').replace(/^-/, '')
}

/**
 * Does the tab's shell own the terminal's foreground process group? `tpgid` is
 * the controlling terminal's foreground group. Accepted:
 *   - `tpgid` is the PTY process's own group: it sits at its prompt. Background
 *     helpers (gitstatusd) don't take the foreground, so they don't block.
 *   - ONLY when the PTY process itself is `login` that forked rather than
 *     exec'd the shell: the foreground group's leader is a known shell binary
 *     descending from the wrapper through only shells / wrappers, and the
 *     group holds no other process.
 *   - Never when the PTY process is `script` / `tmux` / `screen`: those keep
 *     the foreground of our pty while the real shell runs on their own pty. A plain shell whose foreground is ANOTHER shell (`bash -c …`,
 *     a non-exec `cc` script running claude, a shell job) is rejected — that
 *     shell is running something, not sitting at a prompt.
 * Anything else (an agent, an editor, a prompt hook, an unreadable table) is a
 * failure. Pure; exported for tests.
 */
export function analyzeForeground (table: Map<number, PsRow>, shellPid: number): ForegroundCheck {
    const shell = table.get(shellPid)
    if (!shell) {
        return { ok: false, reason: `shell ${shellPid} not in the process table` }
    }
    if (!(shell.pgid > 0) || !(shell.tpgid > 0)) {
        return { ok: false, reason: `shell ${shellPid} has no terminal foreground group (pgid=${shell.pgid} tpgid=${shell.tpgid})` }
    }
    const tabProc = procName(shell.comm)
    if (MULTIPLEXER_NAMES.has(tabProc)) {
        return { ok: false, reason: `the tab runs ${tabProc}, whose inner shell's state can't be read from this pty` }
    }
    if (shell.tpgid === shell.pgid) {
        return { ok: true, reason: `shell ${shellPid} is in the foreground` }
    }
    if (!WRAPPER_NAMES.has(tabProc)) {
        const fg = table.get(shell.tpgid)
        const what = fg ? `${procName(fg.comm) || '?'} (pid ${fg.pid})` : `group ${shell.tpgid}`
        return { ok: false, reason: `foreground is ${what}, not the shell ${shellPid}; something is running in the tab` }
    }
    const leader = table.get(shell.tpgid)
    if (!leader) {
        return { ok: false, reason: `foreground group ${shell.tpgid} has no live leader` }
    }
    const leaderName = procName(leader.comm)
    if (!SHELL_NAMES.has(leaderName)) {
        return { ok: false, reason: `foreground is ${leaderName || '?'} (pid ${leader.pid}), not the shell` }
    }
    for (const row of table.values()) {
        // Anything the shell runs in the foreground joins this group; background
        // helpers (gitstatusd) live in their own group and don't count.
        if (row.pid !== leader.pid && row.pgid === shell.tpgid) {
            return { ok: false, reason: `foreground group ${shell.tpgid} also runs ${procName(row.comm) || '?'} (pid ${row.pid})` }
        }
    }
    let cur = leader.ppid
    for (let depth = 0; cur !== shellPid; depth++) {
        const row = table.get(cur)
        if (!row || depth >= 8 || cur <= 1) {
            return { ok: false, reason: `foreground shell ${leader.pid} does not descend from the tab's process ${shellPid}` }
        }
        const name = procName(row.comm)
        if (!SHELL_NAMES.has(name) && !WRAPPER_NAMES.has(name)) {
            return { ok: false, reason: `foreground shell ${leader.pid} runs under ${name} (pid ${row.pid}), not directly under the tab's shell` }
        }
        cur = row.ppid
    }
    return { ok: true, reason: `shell ${leaderName} ${leader.pid} (under wrapper ${tabProc} ${shellPid}) is in the foreground` }
}

function psTable (): Promise<string> {
    return new Promise(resolve => {
        execFile('ps', ['-A', '-o', 'pid=,ppid=,pgid=,tpgid=,comm='], { encoding: 'utf8', timeout: 1500, windowsHide: true },
            (err, stdout) => resolve(err ? '' : String(stdout)))
    })
}

/** Direct children of `pid` via `@tabby-gang/windows-process-tree` (the same
 *  module tabby-electron uses), or null when it can't be read. */
function windowsChildren (pid: number): Promise<number[] | null> {
    let tree: any = null
    try {
        tree = require('@tabby-gang/windows-process-tree')  // eslint-disable-line @typescript-eslint/no-var-requires
    } catch {
        return Promise.resolve(null)
    }
    return withTimeout(new Promise<number[] | null>(resolve => {
        try {
            tree.getProcessTree(pid, (t: any) => resolve(t ? (t.children ?? []).map((c: any) => c.pid) : null))
        } catch {
            resolve(null)
        }
    }), 1500, null)
}

export interface ForegroundProbeDeps {
    platform: string
    psTable: () => Promise<string>
    windowsChildren: (pid: number) => Promise<number[] | null>
}

/** Production deps for {@link probeShellForeground}. Exported for tests. */
export const defaultProbeDeps: ForegroundProbeDeps = { platform: process.platform, psTable, windowsChildren }

/**
 * Secondary auto-resume gate, run right before typing: is the tab's shell a
 * fresh, idle, foreground process? Re-checks the PTY origin (must be
 * `'spawned'`, else a `fatal` failure), then on POSIX the terminal's
 * foreground group ({@link analyzeForeground}); on Windows, where there is no
 * such notion, that the shell process has no children (read from the shell
 * pid itself, not tabby's latched truePID). Every uncertain outcome returns
 * `ok: false`.
 */
export async function probeShellForeground (
    inner: BaseTabComponent,
    deps: ForegroundProbeDeps = defaultProbeDeps,
): Promise<ForegroundCheck> {
    const origin = ptyOriginOf(inner)
    if (origin !== 'spawned') {
        return { ok: false, fatal: true, reason: `PTY origin is ${origin}, not a freshly spawned shell` }
    }
    const sess = (inner as unknown as { session?: any }).session
    let shellPid: number | null = null
    try {
        const pid = sess?.pty?.getPID ? await withTimeout(Promise.resolve(sess.pty.getPID()), 1000, null) : null
        if (typeof pid === 'number' && pid > 0) {
            shellPid = pid
        }
    } catch { /* fall through */ }
    if (shellPid === null) {
        return { ok: false, reason: 'shell pid unknown' }
    }
    if (deps.platform === 'win32') {
        const children = await deps.windowsChildren(shellPid).catch(() => null)
        if (!Array.isArray(children)) {
            return { ok: false, reason: `could not list children of shell ${shellPid}` }
        }
        return children.length === 0
            ? { ok: true, reason: `shell ${shellPid} has no children` }
            : { ok: false, reason: `shell ${shellPid} has ${children.length} child process(es) running` }
    }
    const out = await deps.psTable().catch(() => '')
    if (!out.trim()) {
        return { ok: false, reason: 'process table unreadable (ps failed or timed out)' }
    }
    return analyzeForeground(parsePsTable(out), shellPid)
}

/**
 * Conservative shell-safety check for the `aiCommandLine` we're about to
 * stash (and later type verbatim, with a trailing `\r`, into a freshly-
 * restored shell).
 *
 * Threat model
 * ------------
 * `aiCommandLine` is captured from a raw `ps -p <pid> -o command=` read in
 * TabMonitor — i.e. the literal argv of whatever process matched our
 * AI_PATTERNS regex. An attacker who can briefly run a process whose argv
 * looks like `claude '; rm -rf ~ #'` (the basename matches, the regex
 * fires) gets that string captured, stashed on the tab, serialized into the
 * recovery token, and typed verbatim into the user's shell on the NEXT app
 * launch. That converts an ephemeral exec into a persistent remote-code-
 * execution trigger on every subsequent restart.
 *
 * The check
 * ---------
 * Reject anything containing characters that would let the shell
 * re-interpret the captured cmdline as more than a single program
 * invocation — command separators, redirections, substitutions, quotes,
 * escapes, the comment introducer, control characters. A tight denylist of
 * known-dangerous metacharacters is the pragmatic balance (an allowlist
 * spans too widely — Unicode paths, locale identifiers, version strings).
 *
 * Reject set:
 *   ; & | `   command separators / pipes / backtick-substitution
 *   $         variable / `$()` substitution
 *   < >       redirection
 *   ' "       quoting (could close an outer quote and break out)
 *   \         escape introducer
 *   #         comment introducer (would let attacker hide tail of payload)
 *   \x00-\x1f control chars including \n \r \t \0 — \n / \r are the real
 *             concern (line separator could end input early)
 *   \x7f      DEL
 *
 * Legitimate cmdlines that pass: `claude`, `claude --resume foo`,
 * `node /Users/me/.../@anthropic-ai/claude-code/cli.js --resume foo`,
 * `claude --model=claude-opus-4-7 --max-tokens 4096`, `codex -m gpt-5`.
 *
 * Exported alongside `toRunnableCommand` for unit-testability.
 */
const SHELL_UNSAFE_RE = /[;&|`$<>'"\\#\x00-\x1f\x7f]/
export function isShellSafe (s: string): boolean {
    return !SHELL_UNSAFE_RE.test(s)
}

/**
 * Reduce a raw `ps`-observed command line to a re-runnable invocation by
 * stripping interpreter prefixes and absolute paths down to the bare tool
 * name, while preserving every argument that came after it.
 *
 * Two-pass match against the cmdline tokens:
 *
 *   Pass 1: exact basename match. `claude`, `/usr/local/bin/claude`,
 *           `node /path/to/claude.js` all surface a token whose basename is
 *           `claude` or starts with `claude.` — easy win.
 *   Pass 2: path-segment match. The node-launched Claude CLI shows up as
 *           `node /Users/me/.../@anthropic-ai/claude-code/cli.js …` — none
 *           of the tokens have `claude` as their basename, but one contains
 *           `/claude-` or `/claude/` as a path segment. Codex's `/codex-cli/`
 *           shape matches the same way.
 *
 * Args after the matched token are joined back with single spaces. This
 * loses quoting on args that originally contained whitespace (`ps` already
 * lost them), but AI CLI flags are almost always `--key value` or
 * `--key=value` shapes that survive the round-trip.
 *
 * Fallback: no token recognised → return the bare tool name. The user loses
 * their original flags but a fresh launch still happens.
 *
 * Exported for unit-testability.
 */
export function toRunnableCommand (cmdline: string, tool: string): string {
    const tokens = cmdline.split(/\s+/).filter(Boolean)
    const argsFrom = (i: number): string => {
        const args = tokens.slice(i + 1).join(' ')
        return args ? `${tool} ${args}` : tool
    }
    // Pass 1: exact basename match (claude / claude.js / claude.mjs / …).
    for (let i = 0; i < tokens.length; i++) {
        const basename = tokens[i].split('/').pop() ?? ''
        if (basename === tool || basename.startsWith(`${tool}.`)) {
            return argsFrom(i)
        }
    }
    // Pass 2: token whose absolute path contains the tool name as a segment —
    // `/path/to/claude-code/cli.js`, `/path/to/codex-cli/...`.
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].includes(`/${tool}-`) || tokens[i].includes(`/${tool}/`)) {
            return argsFrom(i)
        }
    }
    return tool
}

/**
 * Session id shapes we accept before splicing one into a shell command. The id
 * is whitelisted PER TOOL (their formats differ) so a malformed/hostile hook
 * payload can't smuggle shell tokens through the `--resume <id>` splice:
 *
 *   claude / codex → UUID (8-4-4-4-12 hex). Covers Claude's UUIDv4 AND Codex's
 *     UUIDv7-style id (`019eba31-ac54-7311-…`); both are hyphenated hex.
 *   opencode       → `ses_<base62>` (e.g. `ses_3cf7dd8d4ffeUPfENpVxfFojZ2`):
 *     the literal `ses_` prefix + mixed-case alphanumerics, no hyphens. A UUID
 *     regex would (and did, pre-fix) reject every real opencode id, silently
 *     disabling opencode resume.
 *
 * Both shapes are shell-safe by construction (hex+hyphen / alnum+underscore),
 * and the caller still runs the spliced result through isShellSafe.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OPENCODE_SESSION_RE = /^ses_[0-9a-zA-Z]+$/

/** Whether `id` is a valid session id for `tool` (see the regex doc above). */
function isValidSessionId (tool: string, id: string): boolean {
    if (tool === 'opencode') return OPENCODE_SESSION_RE.test(id)
    return UUID_RE.test(id)   // claude, codex
}

/**
 * Rewrite a fresh-launch invocation into one that RESUMES a specific agent
 * session, per that agent's CLI. Returns null when the tool can't resume by id
 * (caller keeps the fresh command):
 *
 *   claude    → `claude --resume <id> [other flags]`   — drops any prior
 *               `--resume`/`-r`/`--resume=…` and `--continue`/`-c` so we don't
 *               double-resume; keeps the rest (`--model`, `--permission-mode`…).
 *   codex     → `codex resume <id>`                     — `resume` is a
 *               subcommand and the resumed session restores its own
 *               model/config, so we don't thread the original flags through.
 *   opencode  → `opencode --session <id> [other flags]` — drops prior
 *               `--session`/`-s`/`--session=…` and `--continue`/`-c`.
 *   gemini    → null                                    — the Gemini CLI has no
 *               launch-time resume-by-id flag.
 *
 * `runnable` is the output of toRunnableCommand ("claude", "claude --model
 * opus", …); its first token is always the bare tool name. The session id is
 * validated per tool (bad id → null). The caller still runs the result through
 * isShellSafe.
 *
 * Exported for unit-testability.
 */
export function buildResumeCommand (tool: string, sessionId: string, runnable: string): string | null {
    if (!isValidSessionId(tool, sessionId)) return null

    // Tokens after the leading tool name (toRunnableCommand always emits the
    // bare tool first).
    const args = runnable.split(/\s+/).filter(Boolean).slice(1)

    // Drop occurrences of value-taking flags (the flag AND its following value,
    // plus the `--flag=value` single-token form) and bare boolean flags.
    const strip = (xs: string[], valueFlags: string[], bareFlags: string[]): string[] => {
        const out: string[] = []
        for (let i = 0; i < xs.length; i++) {
            const x = xs[i]
            if (valueFlags.includes(x)) { i++; continue }                 // flag + value
            if (valueFlags.some(f => x.startsWith(`${f}=`))) continue      // --flag=value
            if (bareFlags.includes(x)) continue
            out.push(x)
        }
        return out
    }

    if (tool === 'claude') {
        const rest = strip(args, ['--resume', '-r'], ['--continue', '-c'])
        return ['claude', '--resume', sessionId, ...rest].join(' ')
    }
    if (tool === 'codex') {
        return `codex resume ${sessionId}`
    }
    if (tool === 'opencode') {
        const rest = strip(args, ['--session', '-s'], ['--continue', '-c'])
        return ['opencode', '--session', sessionId, ...rest].join(' ')
    }
    return null   // gemini & anything unknown — no resume-by-id
}

/**
 * Does Claude still have the transcript for `sessionId`? Claude stores each
 * session at `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`; an old
 * session it has pruned is gone. The id is globally unique, so a match in ANY
 * project dir means it's resumable (and, since auto-resume restores the tab in
 * its original cwd, that dir is the one `--resume` will look in). Synchronous
 * + best-effort: any fs error reads as "gone" so we fall back to a fresh
 * launch rather than risk a failing resume. Exported for tests.
 */
export function claudeSessionTranscriptExists (sessionId: string, home: string): boolean {
    const base = path.join(home, '.claude', 'projects')
    let dirs: string[]
    try {
        dirs = fsSync.readdirSync(base)
    } catch {
        return false
    }
    for (const d of dirs) {
        try {
            if (fsSync.existsSync(path.join(base, d, `${sessionId}.jsonl`))) return true
        } catch { /* unreadable dir — keep scanning */ }
    }
    return false
}

/**
 * Guard against replaying `claude --resume <id>` for a session Claude has since
 * pruned — it fails with "No conversation found with session ID: …" and leaves
 * the restored tab dead at a shell prompt. If the command is a Claude resume
 * whose transcript no longer exists, demote it to the SAME command minus the
 * resume flag (a fresh session), preserving every other flag. Everything else
 * (non-Claude tools, non-resume commands, sessions that still exist) passes
 * through unchanged. Codex/opencode resume store sessions elsewhere and are
 * experimental, so we don't second-guess them. Exported for tests.
 */
export function demoteStaleClaudeResume (command: string, home: string): { command: string; demoted: boolean } {
    const toks = command.split(/\s+/).filter(Boolean)
    if (toks[0] !== 'claude') return { command, demoted: false }
    let id: string | null = null
    for (let i = 1; i < toks.length; i++) {
        if ((toks[i] === '--resume' || toks[i] === '-r') && toks[i + 1]) { id = toks[i + 1]; break }
        if (toks[i].startsWith('--resume=')) { id = toks[i].slice('--resume='.length); break }
    }
    if (!id || !UUID_RE.test(id)) return { command, demoted: false }
    if (claudeSessionTranscriptExists(id, home)) return { command, demoted: false }
    const out: string[] = [toks[0]]
    for (let i = 1; i < toks.length; i++) {
        if (toks[i] === '--resume' || toks[i] === '-r') { i++; continue }   // drop flag + its id
        if (toks[i].startsWith('--resume=')) continue                        // drop --resume=<id>
        out.push(toks[i])
    }
    return { command: out.join(' '), demoted: true }
}

/** Result of one `codex --version` probe. `failed` = timed out or could not
 *  start (not cached); otherwise `output` is whatever it printed. */
export interface CodexProbeResult { output: string | null, failed: boolean }

export const CODEX_PROBE_TIMEOUT_MS = 8000

/**
 * `codex --version` as the user's own shell resolves `codex` — the replay
 * types the command into that shell, and the app's own PATH (a Finder launch
 * gets only the system dirs) often cannot find codex or its node at all. An
 * interactive login shell reads the same rc files a terminal does; it runs in
 * the tab's cwd (per-directory version managers). Output is returned raw (the
 * version line is picked out by parseCodexVersion, so rc noise is ignored).
 *
 * Can't hang: the shell runs in its own process group, the result is taken
 * when the shell EXITS (an rc file may leave a background grandchild holding
 * stdout open, so 'close' might never come), and on timeout the whole group
 * is killed. Exported for tests.
 */
export function probeCodexVersionOutput (cwd: string | null, timeoutMs = CODEX_PROBE_TIMEOUT_MS): Promise<CodexProbeResult> {
    return new Promise(resolve => {
        const isWin = process.platform === 'win32'
        const file = isWin ? (process.env.ComSpec || 'cmd.exe') : (process.env.SHELL || '/bin/sh')
        const args = isWin ? ['/d', '/s', '/c', 'codex --version'] : ['-ilc', 'codex --version']
        const env: NodeJS.ProcessEnv = { ...process.env, TERM: 'dumb' }
        delete env.GLANCETERM_TAB_ID
        let useCwd: string | undefined
        try {
            if (cwd && fsSync.statSync(cwd).isDirectory()) useCwd = cwd
        } catch { /* gone — run in the app's cwd */ }
        let out = ''
        let settled = false
        let timer: NodeJS.Timeout | null = null
        let child: ReturnType<typeof spawn>
        const finish = (r: CodexProbeResult): void => {
            if (settled) return
            settled = true
            if (timer) clearTimeout(timer)
            child?.stdout?.destroy()
            resolve(r)
        }
        try {
            child = spawn(file, args, {
                cwd: useCwd,
                env,
                detached: !isWin,
                stdio: ['ignore', 'pipe', 'ignore'],
                windowsHide: true,
            })
        } catch {
            resolve({ output: null, failed: true })
            return
        }
        child.stdout?.setEncoding('utf8')
        child.stdout?.on('data', (c: string) => {
            if (out.length < 64 * 1024) out += c
        })
        child.on('error', () => finish({ output: null, failed: true }))
        child.on('close', () => finish({ output: out || null, failed: false }))
        // The shell exited but something it started may still hold stdout:
        // give the pipe a moment to drain, then answer anyway.
        child.on('exit', () => { setTimeout(() => finish({ output: out || null, failed: false }), 300) })
        timer = setTimeout(() => {
            try {
                if (!isWin && child.pid) process.kill(-child.pid, 'SIGKILL')
                else child.kill()
            } catch { /* already gone */ }
            finish({ output: null, failed: true })
        }, timeoutMs)
    })
}
