import { execFile } from 'child_process'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

import { CODEX_SESSION_ID_RE } from './codex-routing'

/**
 * Read-only views of codex's own files under its home dir, used where codex
 * gives us nothing through hooks:
 *
 *   - whether a session's writer lock is held right now (auto-resume decides
 *     between `--no-daemon` and attaching to codex's shared background server);
 *   - the model / token totals recorded in a session's rollout (the sidebar
 *     row of a resumed codex tab before its first hook event).
 *
 * Nothing here writes to, locks, or holds open any codex file beyond the read
 * itself. Source references are codex-rs at rust-v0.179.0.
 */

/** Codex's home dir: `$CODEX_HOME` when set and non-empty, else `~/.codex`
 *  (codex-rs utils/home-dir; same rule as the hook adapter's config dir). */
export function codexHomeDir (env: NodeJS.ProcessEnv = process.env): string {
    const override = env.CODEX_HOME
    if (override && override.trim()) {
        return override
    }
    return path.join(env.HOME ?? env.USERPROFILE ?? os.homedir(), '.codex')
}

// ── Writer lock ─────────────────────────────────────────────────────────────

/**
 * How codex owns a session (rollout/src/writer_lock.rs): the process that
 * hosts a thread opens `<home>/thread-writer-locks/<thread id>.lock` (an empty
 * file — no pid or other content) and takes an exclusive, non-blocking
 * advisory lock on it (`File::try_lock`, i.e. `flock(LOCK_EX | LOCK_NB)` on
 * unix). It keeps that file open — and so the lock held — for as long as it
 * hosts the thread; a second process's `try_lock` gets WouldBlock and its
 * resume fails with "thread <id> already has an active writer", which the TUI
 * shows as the read-only "open in another app — press R" view. The file is
 * deleted on release only when that can be done without waiting, and a stale
 * one (no holder) is swept by the next writer — so a file can exist unheld.
 *
 * Probing with a lock of our own (even a shared one, released at once) would
 * make a codex `try_lock` that lands in that window fail with exactly the
 * error above, so we never lock. A flock lives on an open file description,
 * so the holder always has the file open: `lsof` naming any process with the
 * file open is a read-only, structured "held". The only false positives are
 * codex processes that open the file for a moment to try the lock or sweep
 * stale ones — those read as held, which only makes the caller conservative.
 */
export type CodexWriterLockState = 'held' | 'free' | 'unknown'

export const CODEX_WRITER_LOCK_DIR = 'thread-writer-locks'

export function codexWriterLockPath (home: string, threadId: string): string {
    return path.join(home, CODEX_WRITER_LOCK_DIR, `${threadId}.lock`)
}

export interface LsofResult {
    /** Exit code; null when killed or it never ran. */
    code: number | null
    stdout: string
    stderr: string
    /** Set when lsof could not be started at all (ENOENT …) or timed out. */
    failed: boolean
}

export const LSOF_TIMEOUT_MS = 5_000

/** `lsof -w -t -- <file>`: pids that have `file` open, one per line. */
export function runLsof (file: string, timeoutMs = LSOF_TIMEOUT_MS): Promise<LsofResult> {
    // macOS ships it in /usr/sbin, which a Finder-launched app's PATH may lack
    // on some setups; elsewhere it is usually /usr/bin or /usr/sbin.
    const bin = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof'
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        LC_ALL: 'C',
        PATH: `${process.env.PATH ?? ''}:/usr/sbin:/usr/bin:/sbin:/bin`,
    }
    return new Promise(resolve => {
        try {
            execFile(bin, ['-w', '-t', '--', file], { env, timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true }, (err, stdout, stderr) => {
                // A non-zero exit puts the exit code (a number) in err.code; a
                // spawn failure puts a string there (ENOENT …).
                const e = err as unknown as { code?: unknown, killed?: boolean, signal?: string | null } | null
                const code = e ? e.code : 0
                if (typeof code !== 'number' || e?.killed || e?.signal) {
                    resolve({ code: null, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), failed: true })
                    return
                }
                resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), failed: false })
            })
        } catch {
            resolve({ code: null, stdout: '', stderr: '', failed: true })
        }
    })
}

export interface WriterLockProbeOptions {
    home?: string
    lsof?: (file: string) => Promise<LsofResult>
    platform?: NodeJS.Platform
    /** Our own pid, never counted as a holder. */
    selfPid?: number
}

/**
 * Whether some process currently holds codex's writer lock for `threadId`.
 * `free` when the lock file does not exist or no process has it open;
 * `unknown` whenever that cannot be established (Windows — codex locks with
 * LockFileEx there and we have no lsof — an id that is not session-shaped, a
 * stat or lsof error, a timeout, or lsof output we do not understand).
 */
export async function probeCodexWriterLock (threadId: string, opts: WriterLockProbeOptions = {}): Promise<{ state: CodexWriterLockState, detail: string }> {
    if ((opts.platform ?? process.platform) === 'win32') {
        return { state: 'unknown', detail: 'windows' }
    }
    if (!CODEX_SESSION_ID_RE.test(threadId)) {
        return { state: 'unknown', detail: 'not a session id' }
    }
    const file = codexWriterLockPath(opts.home ?? codexHomeDir(), threadId)
    try {
        const st = await fs.lstat(file)
        if (!st.isFile()) {
            return { state: 'unknown', detail: 'lock path is not a file' }
        }
    } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { state: 'free', detail: 'no lock file' }
        }
        return { state: 'unknown', detail: `stat ${code ?? 'error'}` }
    }
    let r: LsofResult
    try {
        r = await (opts.lsof ?? runLsof)(file)
    } catch {
        return { state: 'unknown', detail: 'lsof threw' }
    }
    if (r.failed) {
        return { state: 'unknown', detail: 'lsof failed or timed out' }
    }
    const words = r.stdout.split(/\s+/).filter(Boolean)
    if (words.some(w => !/^\d+$/.test(w))) {
        return { state: 'unknown', detail: 'unexpected lsof output' }
    }
    const self = opts.selfPid ?? process.pid
    const holders = words.map(Number).filter(p => p > 0 && p !== self)
    if (r.code === 0 && holders.length) {
        return { state: 'held', detail: `open in pid ${holders.join(',')}` }
    }
    // lsof exits 1 with no output when nothing has the file open; anything on
    // stderr (the file vanished between stat and lsof, a usage error …) is
    // not that answer.
    if (r.code === 1 && !words.length && !r.stderr.trim()) {
        return { state: 'free', detail: 'not open in any process' }
    }
    if (r.code === 0 && !holders.length && words.length) {
        return { state: 'free', detail: 'open only in this process' }
    }
    return { state: 'unknown', detail: `lsof exit ${r.code}` }
}

// ── Rollout ─────────────────────────────────────────────────────────────────

/**
 * Creation time encoded in a UUIDv7 thread id (codex `ThreadId::new` uses
 * `Uuid::now_v7()`), or null for any other id.
 */
export function uuidV7Millis (id: string): number | null {
    if (!CODEX_SESSION_ID_RE.test(id) || id[14] !== '7') {
        return null
    }
    const ms = parseInt(id.slice(0, 8) + id.slice(9, 13), 16)
    return Number.isFinite(ms) && ms > 0 ? ms : null
}

function localDateDir (ms: number): string[] {
    const d = new Date(ms)
    return [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')]
}

/**
 * Path of the live (uncompressed) rollout of codex session `threadId`, or null.
 *
 * Codex names it `<home>/sessions/YYYY/MM/DD/rollout-<local time>-<thread id>.jsonl`
 * (rollout/src/recorder.rs precompute_new_rollout_path: local date of the
 * moment the thread was created, i.e. the moment its UUIDv7 id was minted);
 * a reverted thread gets further files `…-<thread id>_<rollout id>.jsonl` and
 * codex uses the newest. So instead of walking every session we list just the
 * id's own day and the days either side (time zone / midnight slack), and take
 * the newest matching name (names sort by their timestamp, then rollout id —
 * codex's own order). `.jsonl.zst` (compressed, idle) rollouts are ignored:
 * codex decompresses a rollout before it writes to it again.
 */
export async function findCodexRolloutPath (threadId: string, home: string = codexHomeDir()): Promise<string | null> {
    const ms = uuidV7Millis(threadId)
    if (ms === null) {
        return null
    }
    const id = threadId.toLowerCase()
    const day = 24 * 3600 * 1000
    const dirs = new Set<string>()
    for (const t of [ms - day, ms, ms + day]) {
        dirs.add(path.join(home, 'sessions', ...localDateDir(t)))
    }
    let best: { name: string, full: string } | null = null
    for (const dir of dirs) {
        let names: string[]
        try {
            names = await fs.readdir(dir)
        } catch {
            continue
        }
        for (const name of names) {
            const lower = name.toLowerCase()
            if (!lower.startsWith('rollout-') || !lower.endsWith('.jsonl')) {
                continue
            }
            if (!lower.endsWith(`-${id}.jsonl`) && !lower.includes(`-${id}_`)) {
                continue
            }
            if (!best || name > best.name) {
                best = { name, full: path.join(dir, name) }
            }
        }
    }
    return best?.full ?? null
}
