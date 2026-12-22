import { Injectable } from '@angular/core'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

import { makeReadBudget, MAX_WHOLE_FILE_BYTES, scanFileLines, scanFileLinesBackward, type ReadBudget } from './chunked-reader'
import { codexHomeDir, findCodexRolloutPath } from './codex-files'
import type { AiTool } from './tab-monitor'

/**
 * Cumulative per-tab token usage (input / output), surfaced to the sidebar.
 *
 * No agent's hook payload carries session token totals (verified against each
 * agent's source), so usage is read from the agent's TRANSCRIPT:
 *
 *   - Claude (implemented): each `type:"assistant"` JSONL record carries
 *     `message.usage.{input_tokens, cache_creation_input_tokens,
 *     cache_read_input_tokens, output_tokens}` for THAT turn. We sum across
 *     the session. The transcript path arrives in every hook payload
 *     (HookSnapshot.transcriptPath). `inTok` counts what the model processed
 *     as NEW this turn — fresh `input_tokens` + cache CREATION. Cache READ is
 *     tracked separately as `cacheReadTok`: the same growing context re-read
 *     from cache every turn (cheap, billed ~0.1x), so its cumulative total
 *     reaches the hundreds of millions and would dwarf the real input (in > out
 *     by 100x+) if folded in. The sidebar shows it as its own dim "cache"
 *     figure so in/out stay comparable; k/m suffixes keep it legible.
 *
 *   - Codex (implemented): rollout JSONL `event_msg` records periodically
 *     carry `payload.type:"token_count"` with
 *     `payload.info.total_token_usage.{input_tokens,output_tokens}`. That is
 *     already a running total, so we keep the newest complete token_count
 *     record seen in the transcript.
 *
 *   - Gemini (implemented): `~/.gemini/tmp/<project_hash>/chats/*.json`
 *     stores the complete session, and assistant messages carry
 *     `tokens.{input,output,cached,thoughts}`. We locate by `session_id` and
 *     sum `input` / `output` across messages with token blocks.
 *
 *   - opencode (implemented): our shipped plugin copies assistant
 *     `message.updated` `info.tokens.{input,output}` into the per-tab hook log
 *     as running `tokens_in` / `tokens_out` totals. We read the newest complete
 *     totals from `~/.glanceterm/hooks/<tab_id>.log`.
 *
 * SUBAGENT coverage differs per agent, because their storage does. Verified
 * 2026-09-02 against local data and upstream behaviour:
 *   - Claude   — subagent turns go to SEPARATE files (`<session>/subagents/
 *     agent-*.jsonl`), so summing the session transcript alone missed them:
 *     66% of input and 44% of output on a real session. computeClaude now folds
 *     those in.
 *   - Codex    — subagent turns stay in the SAME rollout, and the figure we use
 *     is Codex's own cumulative `total_token_usage`, reported as one number
 *     with no per-agent breakdown (a 110-spawn session reports a single
 *     164M-input total). Nothing separate exists to miss; no change needed.
 *   - Gemini / opencode — both grew subagents in 2026 and both are expected to
 *     under-report here for the same reason as Claude (Gemini documents a
 *     separate context loop; opencode keeps subagent sessions under
 *     storage/message and has an open upstream issue for its own TUI counter).
 *     NOT implemented: there is no local data for either — no post-2026-04
 *     Gemini chats and no opencode message storage on this machine — and
 *     writing a parser against release notes rather than observed records is
 *     how you ship a plausible-looking miscount. Left until a real session
 *     exists to verify against.
 *
 * Efficiency: the Claude transcript can be many MB. We read INCREMENTALLY —
 * track a byte offset per tab and only parse the bytes appended since the last
 * read, keeping running sums. A path change or file shrink (new session /
 * truncation) resets the offset and sums. Throttled so a busy poll loop
 * doesn't stat/read every tick.
 */

interface ClaudeUsageState {
    /** Transcript path these sums belong to — reset everything if it changes. */
    path: string
    /** Next unread byte offset (advances only past complete lines). */
    offset: number
    /** Per-file next-unread offset for this session's SUBAGENT transcripts.
     *  Claude writes each subagent's turns to its own file under
     *  `<session>/subagents/`, so their usage is invisible in the main
     *  transcript — see computeClaude. Keyed by absolute path. */
    subOffsets: Map<string, number>
    inTok: number
    /** Cumulative cache-read tokens — tracked apart from inTok (the headline
     *  input) so the UI can show it as its own dim figure; see
     *  sumClaudeAssistantUsage for why. */
    cacheReadTok: number
    outTok: number
    /** Last non-empty `message.model` seen in the transcript. Claude's hook
     *  events carry the model ONLY on a `startup`/`compact` SessionStart — a
     *  `resume` SessionStart sends an empty model — so a resumed tab never gets
     *  the model via hooks. The transcript records it on every assistant message,
     *  so we surface it here as the fallback that keeps the model chip alive
     *  across resume / auto-resume. Sticky (kept across model-less chunks).
     *  NOTE: tab-monitor uses this ONLY when the hook snapshot's model is empty
     *  (`model = snap.model || usage.model`), so on a live tab whose SessionStart
     *  model is present it does NOT override that — a mid-session `/model` switch
     *  is therefore reflected after a resume, not on the still-running tab. */
    model: string | null
    /** ms of the last read — throttle gate. */
    lastReadAt: number
}

interface CodexUsageState {
    /** Transcript path these totals belong to — reset everything if it changes. */
    path: string
    /** Next unread byte offset (advances only past complete lines). */
    offset: number
    inTok: number
    /** Cumulative cached-input tokens (Codex's cache-read equivalent), tracked
     *  apart from inTok like Claude's cacheReadTok so the sidebar shows it as its
     *  own "cache" figure. */
    cacheReadTok: number
    outTok: number
    /** Whether at least one token_count record has been observed. */
    seen: boolean
    /** ms of the last read — throttle gate. */
    lastReadAt: number
}

/** Rollout figures for one codex session, shared by every tab resumed on it
 *  (see computeCodexResumed). */
interface CodexResumedState {
    /** Rollout path; re-looked-up every CODEX_ROLLOUT_PATH_TTL_MS so a newer
     *  segment (revert) is picked up. */
    path: string | null
    pathAt: number
    size: number
    mtimeMs: number
    summary: CodexRolloutSummary | null
    lastReadAt: number
}

interface JsonUsageState {
    path: string
    inTok: number
    /** Gemini cached-input tokens, tracked apart from inTok (Gemini's `input`
     *  INCLUDES the cached portion) so the sidebar shows it as its own figure. */
    cacheReadTok: number
    outTok: number
    seen: boolean
    size: number
    mtimeMs: number
    lastReadAt: number
}

interface GeminiUsageState extends JsonUsageState {
    /** Last `messages[].model` seen in the saved chat. Gemini's hooks never
     *  carry the model (it's nested under `llm_request` on an event we don't
     *  subscribe to — see feature-matrix), so the chat file is the ONLY source.
     *  Sticky; tracks a `/model` switch. */
    model: string | null
    sessionId: string
}

interface LogUsageState {
    path: string
    offset: number
    inTok: number
    /** opencode cache-read tokens (info.tokens.cache.read), when the adapter
     *  reports them — its own figure like Claude/Codex. */
    cacheReadTok: number
    outTok: number
    seen: boolean
    lastReadAt: number
}

export interface UsageSource {
    transcriptPath?: string | null
    sessionId?: string | null
    tabId?: string | null
}

/** Minimum gap between transcript reads per tab. Usage changes at most once
 *  per turn (seconds-to-minutes apart); 6 s keeps the sidebar fresh without
 *  re-statting (and, for Gemini, re-parsing) the transcript every poll. */
const USAGE_READ_INTERVAL_MS = 6_000
/** How long a rollout lookup (hit or miss) for a codex session id is trusted
 *  before the (≤5-directory) lookup runs again. */
const CODEX_ROLLOUT_PATH_TTL_MS = 30_000
const CODEX_RESUMED_SESSIONS_MAX = 64


@Injectable({ providedIn: 'root' })
export class UsageTrackerService {
    private claude = new WeakMap<object, ClaudeUsageState>()
    private codex = new WeakMap<object, CodexUsageState>()
    private gemini = new WeakMap<object, GeminiUsageState>()
    private opencode = new WeakMap<object, LogUsageState>()
    /** Per codex SESSION id (not per tab): N tabs resumed on one session
     *  share one lookup and one scan. Bounded, oldest first. */
    private codexResumed = new Map<string, CodexResumedState>()

    /**
     * Cumulative {inTok, outTok} for this tab, or null if unavailable
     * (unsupported agent, no transcript yet, throttled-with-no-prior-value).
     * `key` is any stable per-tab object (the inner tab component).
     */
    async compute (
        key: object,
        tool: AiTool | null,
        source: string | null | UsageSource,
    ): Promise<{ inTok: number; outTok: number; cacheReadTok?: number; model?: string | null } | null> {
        const src = normalizeUsageSource(source)
        if (tool === 'claude' && src.transcriptPath) {
            return this.computeClaude(key, src.transcriptPath)
        }
        if (tool === 'codex' && src.transcriptPath) {
            return this.computeCodex(key, src.transcriptPath)
        }
        if (tool === 'gemini' && src.sessionId) {
            return this.computeGemini(key, src.sessionId)
        }
        if (tool === 'opencode' && src.tabId) {
            return this.computeOpencode(key, src.tabId)
        }
        return null
    }

    /** Drop a tab's state (e.g. on close) so it can't leak — WeakMap already
     *  collects closed tabs, but callers may clear eagerly. */
    forget (key: object): void {
        this.claude.delete(key)
        this.codex.delete(key)
        this.gemini.delete(key)
        this.opencode.delete(key)
    }

    /**
     * Model and token totals for a codex tab that has NO hook snapshot yet but
     * whose TUI argv names the session (`codex resume <id>`). Codex sends its
     * first hook only with the first turn, so without this a resumed tab shows
     * neither until the user types something. Read from the session's rollout:
     * the newest `turn_context` model and the newest `token_count` total, tail
     * first (see readCodexRolloutSummary). The path is looked up once per
     * session id (findCodexRolloutPath lists at most three day dirs), and the
     * file is re-read only when its size or mtime changes, at most every
     * USAGE_READ_INTERVAL_MS. Once hooks arrive, TabMonitor uses the snapshot
     * (compute) instead and this is no longer called.
     */
    async computeCodexResumed (
        sessionId: string,
        budget?: ReadBudget,
    ): Promise<{ inTok: number | null; cacheReadTok: number | null; outTok: number | null; model: string | null } | null> {
        const now = Date.now()
        let st = this.codexResumed.get(sessionId)
        if (!st) {
            st = { path: null, pathAt: 0, size: -1, mtimeMs: -1, summary: null, lastReadAt: 0 }
            this.codexResumed.set(sessionId, st)
            while (this.codexResumed.size > CODEX_RESUMED_SESSIONS_MAX) {
                this.codexResumed.delete(this.codexResumed.keys().next().value!)
            }
        }
        const result = (s: CodexResumedState) => {
            const sum = s.summary
            if (!sum || (!sum.model && !sum.usage)) {
                return null
            }
            return {
                inTok: sum.usage?.inTok ?? null,
                cacheReadTok: sum.usage?.cacheReadTok ?? null,
                outTok: sum.usage?.outTok ?? null,
                model: sum.model,
            }
        }
        if (now - st.lastReadAt < USAGE_READ_INTERVAL_MS) {
            return result(st)
        }
        st.lastReadAt = now

        if (!st.pathAt || now - st.pathAt >= CODEX_ROLLOUT_PATH_TTL_MS) {
            st.pathAt = now
            const found = await findCodexRolloutPath(sessionId, codexHomeDir(), now)
            if (found !== st.path) {
                st.path = found
                st.size = -1
                st.mtimeMs = -1
                st.summary = null
            }
        }
        if (!st.path) {
            return result(st)
        }
        let stat
        try {
            stat = await fs.stat(st.path)
        } catch {
            // Moved (compressed, archived) or deleted: look it up again next time.
            st.path = null
            st.pathAt = 0
            st.summary = null
            return result(st)
        }
        if (stat.size === st.size && stat.mtimeMs === st.mtimeMs) {
            return result(st)
        }
        st.summary = await readCodexRolloutSummary(st.path, stat.size, budget)
        st.size = stat.size
        st.mtimeMs = stat.mtimeMs
        return result(st)
    }

    private async computeClaude (
        key: object,
        path: string,
    ): Promise<{ inTok: number; cacheReadTok: number; outTok: number; model: string | null } | null> {
        let st = this.claude.get(key)
        const now = Date.now()

        // New tab, or the session's transcript changed → start fresh.
        if (!st || st.path !== path) {
            st = { path, offset: 0, subOffsets: new Map(), inTok: 0, cacheReadTok: 0, outTok: 0, model: null, lastReadAt: 0 }
            this.claude.set(key, st)
        }

        // Throttle: return the last computed value between reads.
        if (now - st.lastReadAt < USAGE_READ_INTERVAL_MS) {
            return st.offset > 0 || st.lastReadAt > 0
                ? { inTok: st.inTok, cacheReadTok: st.cacheReadTok, outTok: st.outTok, model: st.model }
                : null
        }
        st.lastReadAt = now

        let size: number
        try {
            size = (await fs.stat(path)).size
        } catch {
            return null   // transcript not present (yet)
        }

        // File shrank (truncated / replaced) → re-read from the top. Reset the
        // model too: a replaced transcript may belong to a different model, and
        // the re-read below restores it from the new content.
        if (size < st.offset) {
            st.offset = 0; st.inTok = 0; st.cacheReadTok = 0; st.outTok = 0; st.model = null
            st.subOffsets.clear()
        }
        // One allowance for this tab's whole poll — main transcript AND every
        // subagent file. Per-file it was meaningless: a 906-file session burned
        // 969 MB and 3.2 s of renderer time in a single tick.
        const budget = makeReadBudget()

        if (size > st.offset) {
            const r = await this.readUsageDelta(path, st.offset, size, budget)
            if (r) {
                st.inTok += r.delta.inTok
                st.cacheReadTok += r.delta.cacheReadTok
                st.outTok += r.delta.outTok
                // Model rides the same assistant records we just summed (one
                // pass). Keep the prior value if this chunk had no assistant
                // line so the chip never blanks mid-session.
                if (r.delta.model) st.model = r.delta.model
                st.offset = r.offset
            }
        }

        // SUBAGENT transcripts. Claude does NOT write a subagent's turns into
        // the session transcript — each gets its own file under
        // `<session-id>/subagents/agent-<id>.jsonl`, carrying `isSidechain:
        // true` and its own `usage` records. Summing only the main transcript
        // therefore under-reports heavily: measured on a real session, 66% of
        // input and 44% of output tokens lived in those files.
        //
        // The layout is derivable, not guessed: the main transcript is
        // `<dir>/<session-id>.jsonl`, so the subagents live in
        // `<dir>/<session-id>/subagents/`. Each record also carries the parent
        // `sessionId`, so the path can be cross-checked if that ever changes.
        //
        // Cost is small and bounded: entries are read incrementally with their
        // own offsets, exactly like the main file, and the per-poll directory
        // scan is a few ms even for the largest session observed here (732
        // files → ~3 ms). A read that fails is simply retried next interval.
        //
        // NOTE this is a Claude-specific layout — see the class doc for why the
        // other agents need nothing here (Codex keeps subagent turns in the same
        // rollout and reports one combined total).
        await this.addClaudeSubagentUsage(path, st, budget)

        return { inTok: st.inTok, cacheReadTok: st.cacheReadTok, outTok: st.outTok, model: st.model }
    }

    /** Sum usage over the complete lines in `[offset, size)`. Chunked via
     *  {@link scanLines}, so a transcript past V8's string cap still reads.
     *  Returns null only when nothing new was consumed. */
    private async readUsageDelta (
        filePath: string,
        offset: number,
        size: number,
        budget: ReadBudget,
    ): Promise<{ delta: ReturnType<typeof sumClaudeAssistantUsage>; offset: number } | null> {
        const delta = { inTok: 0, cacheReadTok: 0, outTok: 0, model: null as string | null }
        const next = await scanFileLines(filePath, offset, size, text => {
            const d = sumClaudeAssistantUsage(text)
            delta.inTok += d.inTok
            delta.cacheReadTok += d.cacheReadTok
            delta.outTok += d.outTok
            // Slices arrive in file order, so last non-empty model wins —
            // the same rule sumClaudeAssistantUsage applies within one slice.
            if (d.model) {
                delta.model = d.model
            }
        }, budget)
        return next > offset ? { delta, offset: next } : null
    }

    /** Fold this session's subagent transcripts into `st`. Deliberately does
     *  NOT touch `st.model`: a subagent can run a different model than the main
     *  agent, and the sidebar's model chip describes the tab's agent. */
    private async addClaudeSubagentUsage (transcriptPath: string, st: ClaudeUsageState, budget: ReadBudget): Promise<void> {
        const dir = transcriptPath.replace(/\.jsonl$/, '') + '/subagents'
        let entries: string[] = []
        try {
            entries = (await fs.readdir(dir)).filter(n => n.startsWith('agent-') && n.endsWith('.jsonl'))
        } catch {
            return   // no subagents for this session (the common case)
        }
        for (const name of entries) {
            const p = `${dir}/${name}`
            const prev = st.subOffsets.get(p) ?? 0
            let size = -1
            try {
                size = (await fs.stat(p)).size
            } catch {
                continue
            }
            // Truncated/replaced → re-read from the top. Its prior contribution
            // cannot be subtracted (the sums are cumulative), so reset the whole
            // session's totals and let the next poll rebuild them.
            if (size < prev) {
                st.offset = 0; st.inTok = 0; st.cacheReadTok = 0; st.outTok = 0
                st.subOffsets.clear()
                return
            }
            if (size === prev) {
                continue
            }
            if (budget.left <= 0) {
                // Out of allowance for this poll. Stop cleanly: every file's
                // own offset is already persisted, so the next tick resumes
                // exactly where this one stopped.
                return
            }
            const r = await this.readUsageDelta(p, prev, size, budget)
            if (!r) {
                continue
            }
            st.inTok += r.delta.inTok
            st.cacheReadTok += r.delta.cacheReadTok
            st.outTok += r.delta.outTok
            st.subOffsets.set(p, r.offset)
        }
    }

    private async computeCodex (
        key: object,
        path: string,
    ): Promise<{ inTok: number; cacheReadTok: number; outTok: number } | null> {
        // NOTE: no transcript model here, unlike Claude/Gemini. Codex stamps
        // `.model` on every hook event, so whenever a snapshot exists (the only
        // time compute() runs) snap.model already has it. The one blank case —
        // a resumed codex tab before its first hook (codex's SessionStart is
        // lazy: it fires with the first turn) — has no snapshot and so no
        // transcript path; TabMonitor covers it with computeCodexResumed, which
        // finds the rollout from the session id in the TUI argv.
        let st = this.codex.get(key)
        const now = Date.now()

        // New tab, or the session's transcript changed → start fresh.
        if (!st || st.path !== path) {
            st = { path, offset: 0, inTok: 0, cacheReadTok: 0, outTok: 0, seen: false, lastReadAt: 0 }
            this.codex.set(key, st)
        }

        // Throttle: return the last computed value between reads.
        if (now - st.lastReadAt < USAGE_READ_INTERVAL_MS) {
            return st.seen ? { inTok: st.inTok, cacheReadTok: st.cacheReadTok, outTok: st.outTok } : null
        }
        st.lastReadAt = now

        let size: number
        try {
            size = (await fs.stat(path)).size
        } catch {
            return null   // transcript not present (yet)
        }

        // File shrank (truncated / replaced) → re-read from the top.
        if (size < st.offset) {
            st.offset = 0; st.inTok = 0; st.cacheReadTok = 0; st.outTok = 0; st.seen = false
        }
        if (size > st.offset) {
            // Chunked (see scanLines): a rollout past V8's ~512 MB string cap
            // would otherwise throw into the catch below and drop this tab's
            // figures for good.
            // Held on an object, not a bare `let`: TS's flow analysis does not
            // see writes made inside the callback and would narrow a local to
            // `never` at the check below.
            const acc: { latest: ReturnType<typeof latestCodexTokenUsage> } = { latest: null }
            const next = await scanFileLines(path, st.offset, size, text => {
                // Slices arrive in file order, so the last one carrying a total
                // is the newest — the same "latest wins" rule as a single read.
                acc.latest = latestCodexTokenUsage(text) ?? acc.latest
            }, makeReadBudget())
            if (acc.latest) {
                st.inTok = acc.latest.inTok
                st.cacheReadTok = acc.latest.cacheReadTok
                st.outTok = acc.latest.outTok
                st.seen = true
            }
            // scanLines never throws and returns the offset it actually
            // reached, so a partial read keeps its progress instead of being
            // retried from the top.
            st.offset = next
        }
        return st.seen ? { inTok: st.inTok, cacheReadTok: st.cacheReadTok, outTok: st.outTok } : null
    }

    private async computeGemini (
        key: object,
        sessionId: string,
    ): Promise<{ inTok: number; cacheReadTok: number; outTok: number; model: string | null } | null> {
        let st = this.gemini.get(key)
        const now = Date.now()

        if (!st || st.sessionId !== sessionId) {
            const chatPath = await findGeminiChatPath(sessionId)
            if (!chatPath) return null
            st = { sessionId, path: chatPath, inTok: 0, cacheReadTok: 0, outTok: 0, model: null, seen: false, size: -1, mtimeMs: -1, lastReadAt: 0 }
            this.gemini.set(key, st)
        }

        if (now - st.lastReadAt < USAGE_READ_INTERVAL_MS) {
            return (st.seen || st.model) ? { inTok: st.inTok, cacheReadTok: st.cacheReadTok, outTok: st.outTok, model: st.model } : null
        }
        st.lastReadAt = now

        let stat
        try {
            stat = await fs.stat(st.path)
        } catch {
            this.gemini.delete(key)
            return null
        }

        if (stat.size === st.size && stat.mtimeMs === st.mtimeMs) {
            return (st.seen || st.model) ? { inTok: st.inTok, cacheReadTok: st.cacheReadTok, outTok: st.outTok, model: st.model } : null
        }

        // Gemini chats are ONE JSON document, so the chunked line reader used
        // for the JSONL agents does not apply — a partial parse is meaningless.
        // Refuse anything past V8's string cap rather than let readFile throw
        // into the catch below, where it would look like a missing file.
        if (stat.size > MAX_WHOLE_FILE_BYTES) {
            return st.seen || st.model ? { inTok: st.inTok, cacheReadTok: st.cacheReadTok, outTok: st.outTok, model: st.model } : null
        }
        try {
            const raw = await fs.readFile(st.path, 'utf8')
            // One JSON.parse / one message loop yields both tokens and model.
            const usage = sumGeminiMessageUsage(raw)
            st.inTok = usage.inTok
            st.cacheReadTok = usage.cacheReadTok
            st.outTok = usage.outTok
            st.seen = usage.inTok > 0 || usage.cacheReadTok > 0 || usage.outTok > 0
            // Whole-file read → the parse result IS the complete truth, so assign
            // (not "keep prior if non-null"): if a rewrite drops the model, the
            // chip clears rather than showing a slug no longer in the file. Unlike
            // the incremental Claude reader, there's no earlier chunk to preserve.
            st.model = usage.model
            st.size = stat.size
            st.mtimeMs = stat.mtimeMs
        } catch {
            /* Gemini may be rewriting the JSON; keep prior totals, retry later. */
        }

        return (st.seen || st.model) ? { inTok: st.inTok, cacheReadTok: st.cacheReadTok, outTok: st.outTok, model: st.model } : null
    }

    private async computeOpencode (
        key: object,
        tabId: string,
    ): Promise<{ inTok: number; cacheReadTok: number; outTok: number } | null> {
        const logPath = path.join(homeDir(), '.glanceterm', 'hooks', `${tabId}.log`)
        let st = this.opencode.get(key)
        const now = Date.now()

        if (!st || st.path !== logPath) {
            st = { path: logPath, offset: 0, inTok: 0, cacheReadTok: 0, outTok: 0, seen: false, lastReadAt: 0 }
            this.opencode.set(key, st)
        }

        if (now - st.lastReadAt < USAGE_READ_INTERVAL_MS) {
            return st.seen ? { inTok: st.inTok, cacheReadTok: st.cacheReadTok, outTok: st.outTok } : null
        }
        st.lastReadAt = now

        let size: number
        try {
            size = (await fs.stat(logPath)).size
        } catch {
            return null
        }

        if (size < st.offset) {
            st.offset = 0; st.inTok = 0; st.cacheReadTok = 0; st.outTok = 0; st.seen = false
        }
        if (size > st.offset) {
            // Chunked (see scanLines) so a long-lived log past V8's ~512 MB
            // string cap keeps reporting instead of silently going blank.
            // Held on an object because TS's flow analysis cannot see writes
            // made inside the callback.
            const acc: { latest: ReturnType<typeof latestOpencodeTokenUsage> } = { latest: null }
            const next = await scanFileLines(logPath, st.offset, size, text => {
                // File order → the last slice carrying a total is the newest.
                acc.latest = latestOpencodeTokenUsage(text, acc.latest) ?? acc.latest
            }, makeReadBudget())
            if (acc.latest) {
                st.inTok = acc.latest.inTok
                st.cacheReadTok = acc.latest.cacheReadTok
                st.outTok = acc.latest.outTok
                st.seen = true
            }
            st.offset = next
        }

        return st.seen ? { inTok: st.inTok, cacheReadTok: st.cacheReadTok, outTok: st.outTok } : null
    }
}

/**
 * Sum the per-turn usage across the `type:"assistant"` records in a chunk of
 * Claude transcript NDJSON, into three buckets: `inTok` (`input_tokens` +
 * `cache_creation_input_tokens`), `cacheReadTok` (`cache_read_input_tokens`,
 * kept apart — see UsageTrackerService doc), and `outTok` (`output_tokens`).
 * Also returns `model` — the newest `message.model` across the assistant records
 * in the chunk (last-wins; the `<synthetic>` sentinel and empty values skipped),
 * captured in the SAME pass since it rides the same record as `usage`. Claude's
 * hooks carry the model only on a `startup`/`compact` SessionStart (a `resume`
 * one sends an empty model), so this is the source that keeps the chip alive
 * across resume. Pure; exported for tests. Non-assistant / malformed / usage-less
 * lines are skipped.
 */
export function sumClaudeAssistantUsage (text: string): { inTok: number; cacheReadTok: number; outTok: number; model: string | null } {
    let inTok = 0
    let cacheReadTok = 0
    let outTok = 0
    let model: string | null = null
    for (const line of text.split('\n')) {
        if (!line) continue
        // Cheap pre-filter to skip the many non-assistant lines without a parse.
        // Assistant records carry both `usage` and `model`, so one filter serves both.
        if (!line.includes('"usage"')) continue
        let rec: any
        try { rec = JSON.parse(line) } catch { continue }
        if (rec?.type !== 'assistant') continue
        const mdl = rec?.message?.model
        if (typeof mdl === 'string' && mdl && mdl !== '<synthetic>') model = mdl
        const u = rec?.message?.usage
        if (!u) continue
        // `inTok` = the input the model actually had to PROCESS as new content
        // this turn: fresh uncached input + cache CREATION. cache READ is summed
        // separately into `cacheReadTok` — it's the same growing context re-read
        // from cache every turn (cheap, billed at ~0.1x), so over a long agentic
        // session its cumulative total dwarfs everything (e.g. 360m read vs ~6m
        // real input). Folding it into `inTok` made the headline meaningless
        // (in ≫ out by 100x+); the sidebar now shows it as its own dim "cache"
        // figure so `in`/`out` stay comparable while the cache volume is visible.
        if (typeof u.input_tokens === 'number') inTok += u.input_tokens
        if (typeof u.cache_creation_input_tokens === 'number') inTok += u.cache_creation_input_tokens
        if (typeof u.cache_read_input_tokens === 'number') cacheReadTok += u.cache_read_input_tokens
        if (typeof u.output_tokens === 'number') outTok += u.output_tokens
    }
    return { inTok, cacheReadTok, outTok, model }
}

/**
 * Return the newest Codex `token_count` running total in a chunk of rollout
 * JSONL, or null if none. Pure; exported for tests. Malformed lines and
 * partial/non-token records are skipped. (No model is read here — see
 * computeCodex; readCodexRolloutSummary reads it for a tab with no hooks yet.)
 */
export function latestCodexTokenUsage (text: string): { inTok: number; cacheReadTok: number; outTok: number } | null {
    let latest: { inTok: number; cacheReadTok: number; outTok: number } | null = null
    for (const line of text.split('\n')) {
        if (!line) continue
        if (!line.includes('"token_count"')) continue
        let rec: any
        try { rec = JSON.parse(line) } catch { continue }
        if (rec?.type !== 'event_msg' || rec?.payload?.type !== 'token_count') continue
        const u = rec?.payload?.info?.total_token_usage
        if (!u) continue
        if (typeof u.input_tokens !== 'number' || typeof u.output_tokens !== 'number') continue
        // `input_tokens` INCLUDES the cached portion; split it out so `in` is the
        // fresh input and `cache` is the cache-read (matches Claude + the Token
        // Usage page). `output_tokens` excludes reasoning — fold it into `out`.
        const cache = typeof u.cached_input_tokens === 'number' ? u.cached_input_tokens : 0
        const reasoning = typeof u.reasoning_output_tokens === 'number' ? u.reasoning_output_tokens : 0
        latest = {
            inTok: Math.max(0, u.input_tokens - cache),
            cacheReadTok: cache,
            outTok: u.output_tokens + reasoning,
        }
    }
    return latest
}

/** Most bytes one rollout tail read may consume, on top of whatever budget
 *  the caller passes. A single long turn can push the newest `turn_context`
 *  several MB from the end (6 MB observed in a real 126 MB rollout). */
export const ROLLOUT_TAIL_BUDGET_BYTES = 32 * 1024 * 1024

export interface CodexRolloutSummary {
    /** `payload.model` of the newest `turn_context` record. */
    model: string | null
    /** Newest `token_count` running total (see latestCodexTokenUsage). */
    usage: { inTok: number, cacheReadTok: number, outTok: number } | null
}

/**
 * Newest model and token totals in a codex rollout, read backwards from
 * `size` and stopping as soon as both are found. Structured fields only:
 * `{"type":"turn_context","payload":{"model":…}}` and the `event_msg` /
 * `token_count` records the live usage reader already parses.
 */
export async function readCodexRolloutSummary (
    filePath: string,
    size: number,
    /** The caller's allowance; drawn from, never exceeded, and capped at
     *  ROLLOUT_TAIL_BUDGET_BYTES for this one read. */
    budget?: ReadBudget,
    chunkBytes?: number,
): Promise<CodexRolloutSummary> {
    const out: CodexRolloutSummary = { model: null, usage: null }
    const local = makeReadBudget(Math.max(0, Math.min(ROLLOUT_TAIL_BUDGET_BYTES, budget ? budget.left : ROLLOUT_TAIL_BUDGET_BYTES)))
    const granted = local.left
    try {
        await scanFileLinesBackward(filePath, size, line => {
            if (out.model === null && line.includes('"turn_context"')) {
                let rec: any
                try { rec = JSON.parse(line) } catch { rec = null }
                if (rec?.type === 'turn_context' && typeof rec?.payload?.model === 'string' && rec.payload.model) {
                    out.model = rec.payload.model
                }
            }
            if (out.usage === null && line.includes('"token_count"')) {
                out.usage = latestCodexTokenUsage(line)
            }
            return out.model !== null && out.usage !== null
        }, local, chunkBytes)
    } finally {
        if (budget) {
            budget.left -= granted - local.left
        }
    }
    return out
}

/**
 * Sum Gemini CLI saved-chat `message.tokens.{input,output}` values and return
 * the newest `messages[].model` (last-wins) in the SAME pass. Gemini's hooks
 * never carry the model (it's nested under `llm_request` on an unsubscribed
 * event — see feature-matrix), so the saved chat is the ONLY model source, which
 * means `/model` IS tracked here. Gemini's saved JSON also carries `cached` and
 * `thoughts`; those are kept separate by Gemini, so the sidebar's in/out display
 * follows the explicit in/out fields.
 */
export function sumGeminiMessageUsage (text: string): { inTok: number; cacheReadTok: number; outTok: number; model: string | null } {
    let parsed: any
    try { parsed = JSON.parse(text) } catch { return { inTok: 0, cacheReadTok: 0, outTok: 0, model: null } }
    const messages = Array.isArray(parsed?.messages) ? parsed.messages : []
    let inTok = 0, cacheReadTok = 0, outTok = 0
    let model: string | null = null
    for (const msg of messages) {
        if (typeof msg?.model === 'string' && msg.model) model = msg.model
        const t = msg?.tokens
        if (!t) continue
        // Gemini's `input` INCLUDES `cached` → split it out so `in` is fresh and
        // `cache` is the cache-read (matches Claude/Codex + the Token Usage page);
        // `thoughts` (reasoning) and `tool` are generated output → fold into `out`.
        const cached = typeof t.cached === 'number' ? t.cached : 0
        if (typeof t.input === 'number') inTok += Math.max(0, t.input - cached)
        cacheReadTok += cached
        if (typeof t.output === 'number') outTok += t.output
        if (typeof t.thoughts === 'number') outTok += t.thoughts
        if (typeof t.tool === 'number') outTok += t.tool
    }
    return { inTok, cacheReadTok, outTok, model }
}

/**
 * Return the newest opencode token total emitted by our plugin into the per-tab
 * hook log. The plugin writes running totals, so the latest complete record is
 * authoritative.
 */
export function latestOpencodeTokenUsage (
    text: string,
    /** Totals carried in from an earlier slice of the SAME log. A record may
     *  omit a field (`opencode.ts` emits `tokens_cache` only when non-zero) and
     *  is then filled from the previous record — a carry that used to reset at
     *  every chunk boundary, so a log read in slices reported cacheReadTok 0
     *  where a single read reported the real figure. */
    seed: { inTok: number; cacheReadTok: number; outTok: number } | null = null,
): { inTok: number; cacheReadTok: number; outTok: number } | null {
    let latest: { inTok: number; cacheReadTok: number; outTok: number } | null = seed
    let found = false
    for (const line of text.split('\n')) {
        if (!line) continue
        if (!line.includes('"tokens_in"') && !line.includes('"tokens_out"')) continue
        let rec: any
        try { rec = JSON.parse(line) } catch { continue }
        if (rec?.agent !== 'opencode') continue
        const inTok = typeof rec.tokens_in === 'number' ? rec.tokens_in : null
        const outTok = typeof rec.tokens_out === 'number' ? rec.tokens_out : null
        if (inTok === null && outTok === null) continue
        const cacheTok = typeof rec.tokens_cache === 'number' ? rec.tokens_cache : null
        const prev = latest
        latest = {
            inTok: inTok !== null ? inTok : (prev ? prev.inTok : 0),
            cacheReadTok: cacheTok !== null ? cacheTok : (prev ? prev.cacheReadTok : 0),
            outTok: outTok !== null ? outTok : (prev ? prev.outTok : 0),
        }
        found = true
    }
    // A seeded slice with no records of its own must still read as "nothing
    // here", so the caller can tell it apart from one that carried totals.
    return found ? latest : null
}

function normalizeUsageSource (source: string | null | UsageSource): UsageSource {
    if (typeof source === 'string' || source === null) return { transcriptPath: source }
    return source
}

async function findGeminiChatPath (sessionId: string): Promise<string | null> {
    const short = sessionId.split('-')[0]
    const tmpRoot = path.join(homeDir(), '.gemini', 'tmp')
    let projects: string[]
    try {
        projects = await fs.readdir(tmpRoot)
    } catch {
        return null
    }

    for (const project of projects) {
        const chatsDir = path.join(tmpRoot, project, 'chats')
        let entries: string[]
        try {
            entries = await fs.readdir(chatsDir)
        } catch {
            continue
        }
        for (const entry of entries) {
            if (!entry.endsWith('.json')) continue
            if (short && !entry.includes(short)) continue
            const candidate = path.join(chatsDir, entry)
            try {
                // Guard BEFORE the read, not after: an oversized chat threw
                // here, the catch skipped the candidate, the session resolved
                // to null and `computeGemini` returned before arming its
                // throttle — so this directory walk plus a doomed full-size
                // allocation repeated on every 2.5 s tick, inside the mutex
                // that serialises every tab's status update.
                if ((await fs.stat(candidate)).size > MAX_WHOLE_FILE_BYTES) {
                    continue
                }
                const raw = await fs.readFile(candidate, 'utf8')
                const parsed = JSON.parse(raw)
                if (parsed?.sessionId === sessionId) return candidate
            } catch {
                continue
            }
        }
    }
    return null
}

function homeDir (): string {
    return process.env.HOME ?? process.env.USERPROFILE ?? os.homedir()
}
