import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

import { CODEX_SESSION_ID_RE } from './codex-routing'

/**
 * Read-only views of codex's own files under its home dir, used where codex
 * gives us nothing through hooks:
 *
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
 * a reverted thread gets further files `…-<thread id>_<rollout id>.jsonl`,
 * dated the day of the revert, and codex uses the newest. So instead of
 * walking every session we list just the id's own day and the days either
 * side (time zone / midnight slack) plus today and yesterday (a recent
 * revert), at most five directories, and take
 * the newest matching name (names sort by their timestamp, then rollout id —
 * codex's own order). `.jsonl.zst` (compressed, idle) rollouts are ignored:
 * codex decompresses a rollout before it writes to it again.
 */
export async function findCodexRolloutPath (threadId: string, home: string = codexHomeDir(), now: number = Date.now()): Promise<string | null> {
    const ms = uuidV7Millis(threadId)
    if (ms === null) {
        return null
    }
    const id = threadId.toLowerCase()
    const day = 24 * 3600 * 1000
    const dirs = new Set<string>()
    // The id's day ±1, plus today and yesterday: a revert names its new
    // segment with the REVERT's local date (thread-store revert_thread.rs).
    for (const t of [ms - day, ms, ms + day, now - day, now]) {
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
