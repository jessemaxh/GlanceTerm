import * as fs from 'fs'

/**
 * Pure update-gating logic for the macOS auto-updater (no Electron import, so
 * it is unit-testable). Wired up in window.ts `setupUpdater` and app.ts.
 *
 * WHY THIS EXISTS — a silent failed install (2026-12-26, 0.3.25 → 0.3.27):
 *
 * electron-updater's MacUpdater hands every finished download to Squirrel.Mac
 * through a local proxy: `updateDownloaded()` calls `nativeUpdater.setFeedURL`
 * and then `nativeUpdater.checkForUpdates()`. It does that on EVERY
 * `checkForUpdates()`, including when the zip is already cached
 * (`executeDownload` → `validateDownloadedPath` → `done`). So each 6-hourly
 * check while an update was waiting re-ran a full Squirrel stage.
 *
 * Electron's `SetFeedURL` throws away the old SQRLUpdater and makes a fresh one
 * (state Idle), and SQRLUpdater's check starts with `performHousekeeping` →
 * `pruneUpdateDirectories`, whose only guard is "state == AwaitingRelaunch".
 * A fresh updater is never in that state, so the re-stage first DELETES every
 * `update.XXXXXXX` dir — including the one ShipItState.plist (and the waiting
 * ShipIt) points at — and only rewrites the plist once the new stage
 * completes. If the app quits inside that window (e.g. "Restart now" right
 * after a check, while Electron's `g_update_available` is still true from the
 * previous stage), `relaunchToInstallUpdate` rewrites the OLD plist with
 * launchAfterInstallation and ShipIt fails three times with "no such file",
 * then relaunches the old version.
 *
 * Squirrel cannot re-stage without that window, so the rule here is: once a
 * version has been handed to Squirrel, never call checkForUpdates() again in
 * this process. A newer release that appears meanwhile is picked up after the
 * restart (the staged one installs on quit, the next launch checks again).
 */

/** Compare dotted numeric versions ("0.3.27"). A pre-release suffix
 *  ("1.2.0-beta.1") sorts before the plain release. Returns <0, 0, >0. */
export function compareVersions (a: string, b: string): number {
    const parse = (v: string): { nums: number[], pre: boolean } => {
        const [core, ...rest] = v.trim().replace(/^v/, '').split('-')
        return { nums: core.split('.').map(n => parseInt(n, 10) || 0), pre: rest.length > 0 }
    }
    const pa = parse(a)
    const pb = parse(b)
    const len = Math.max(pa.nums.length, pb.nums.length)
    for (let i = 0; i < len; i++) {
        const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0)
        if (d !== 0) {
            return d
        }
    }
    if (pa.pre !== pb.pre) {
        return pa.pre ? -1 : 1
    }
    return 0
}

export type CheckDecision =
    /** Nothing handed to Squirrel yet: run a real check (may download/stage). */
    | { kind: 'check' }
    /** `version` is already handed to Squirrel: do NOT check (it would re-stage). */
    | { kind: 'staged', version: string }

/**
 * Tracks the update handed to Squirrel in this process.
 *
 *  - `onUpdateDownloaded` — electron-updater's `update-downloaded`. It fires
 *    right before MacUpdater starts the native Squirrel stage, so from here on
 *    another check would re-stage: the gate closes.
 *  - `onSquirrelReady` — Electron's native `update-downloaded`: Squirrel wrote
 *    ShipItState.plist and launched the waiting ShipIt.
 *  - `onError` — an error after hand-off but before Squirrel was ready means
 *    the stage failed, so nothing is waiting to install; reopen the gate so the
 *    next check can retry. After Squirrel is ready, errors don't reopen it.
 */
export class UpdateGate {
    private handedOff: string | null = null
    private ready = false

    get stagedVersion (): string | null {
        return this.handedOff
    }

    get squirrelReady (): boolean {
        return this.ready
    }

    decideCheck (): CheckDecision {
        return this.handedOff !== null ? { kind: 'staged', version: this.handedOff } : { kind: 'check' }
    }

    onUpdateDownloaded (version: string): void {
        this.handedOff = version || 'unknown'
        this.ready = false
    }

    onSquirrelReady (): void {
        if (this.handedOff !== null) {
            this.ready = true
        }
    }

    /** Returns true when the error aborted a stage and the gate reopened. */
    onError (): boolean {
        if (this.handedOff !== null && !this.ready) {
            this.handedOff = null
            return true
        }
        return false
    }
}

/** Persisted when Squirrel is ready, so the NEXT launch can tell whether the
 *  install on quit actually happened. Structured data, not ShipIt log text. */
export interface PendingInstallRecord {
    /** Version handed to Squirrel. */
    version: string
    /** Version that was running when it was staged. */
    fromVersion: string
    /** ISO timestamp of the hand-off. */
    stagedAt: string
}

export type StartupOutcome =
    | { kind: 'none' }
    | { kind: 'installed', record: PendingInstallRecord }
    | { kind: 'failed', record: PendingInstallRecord }

/** What happened to the update the previous run staged. */
export function classifyStartup (record: PendingInstallRecord | null, runningVersion: string): StartupOutcome {
    if (!record) {
        return { kind: 'none' }
    }
    return compareVersions(runningVersion, record.version) >= 0
        ? { kind: 'installed', record }
        : { kind: 'failed', record }
}

function isRecord (v: any): v is PendingInstallRecord {
    return !!v && typeof v.version === 'string' && v.version.length > 0
        && typeof v.fromVersion === 'string' && typeof v.stagedAt === 'string'
}

/** Read the record; null if missing or malformed. Never throws. */
export function readPendingInstall (file: string): PendingInstallRecord | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
        return isRecord(parsed) ? parsed : null
    } catch {
        return null
    }
}

/** Best-effort write; never throws. */
export function writePendingInstall (file: string, record: PendingInstallRecord): void {
    try {
        fs.writeFileSync(file, JSON.stringify(record))
    } catch { /* diagnostic only */ }
}

/** Best-effort delete; never throws. */
export function clearPendingInstall (file: string): void {
    try {
        fs.unlinkSync(file)
    } catch { /* missing is fine */ }
}
