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
    /** Running neither the staged version nor the one that staged it (e.g. an
     *  older dmg installed by hand): not evidence of a failed install. */
    | { kind: 'unknown', record: PendingInstallRecord }

/** What happened to the update the previous run staged. Only "still exactly
 *  on the version that staged it" counts as a failed install. */
export function classifyStartup (record: PendingInstallRecord | null, runningVersion: string): StartupOutcome {
    if (!record) {
        return { kind: 'none' }
    }
    if (compareVersions(runningVersion, record.version) >= 0) {
        return { kind: 'installed', record }
    }
    if (compareVersions(runningVersion, record.fromVersion) === 0) {
        return { kind: 'failed', record }
    }
    return { kind: 'unknown', record }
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

/** Last `maxLines` non-empty lines of a text file (reads at most the final
 *  `maxBytes`). Diagnostics only; [] if unreadable. Never throws. */
export function readLogTail (file: string, maxLines: number, maxBytes = 16_384): string[] {
    let fd: number | null = null
    try {
        fd = fs.openSync(file, 'r')
        const size = fs.fstatSync(fd).size
        const len = Math.min(size, maxBytes)
        const buf = Buffer.alloc(len)
        fs.readSync(fd, buf, 0, len, size - len)
        const lines = buf.toString('utf8').split('\n').filter(l => l.trim() !== '')
        // Drop a first line cut in half by the byte window.
        if (size > len && lines.length > 0) {
            lines.shift()
        }
        return lines.slice(-maxLines)
    } catch {
        return []
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd)
            } catch { /* ignore */ }
        }
    }
}

/** Shape of electron-updater's checkForUpdates() result we rely on. */
export interface CheckResultLike {
    isUpdateAvailable?: boolean
    updateInfo: { version: string }
}

export interface CoordinatorDeps {
    /** electron-updater checkForUpdates(), with autoDownload OFF. */
    checkForUpdates: () => Promise<CheckResultLike | null>
    /** electron-updater downloadUpdate() (dedupes an in-flight download). */
    downloadUpdate: () => Promise<unknown>
    currentVersion: () => string
    writeRecord: (record: PendingInstallRecord) => void
    log: (msg: string, level?: 'INFO' | 'WARN') => void
    /** Send to the single active window. */
    notifyRenderer: (event: 'updater:update-available' | 'updater:update-downloaded') => void
    now?: () => Date
}

export type CheckOutcome =
    | { kind: 'none' }
    /** An update for `version` is (being) handed to Squirrel. */
    | { kind: 'update', version: string }

/**
 * The main-process update flow, free of Electron so it can be unit-tested.
 * window.ts forwards electron-updater / native autoUpdater events and IPC
 * here; app.ts's menu uses check() / waitUntilReady().
 *
 * Re-staging is prevented at three points:
 *  1. check() never starts while one is in flight (callers join it) and never
 *     starts once the gate is closed;
 *  2. autoDownload is off, and the download is started only if the gate is
 *     STILL open when the version check returns — a check that began before
 *     another one's hand-off can't start a second stage. (While a download is
 *     in flight electron-updater's downloadUpdate() returns the same promise,
 *     and it resets only after `update-downloaded` closed the gate.)
 *  3. Restart is offered / performed only once Squirrel itself is ready
 *     (native `update-downloaded`), never on electron-updater's earlier event.
 */
export class UpdateCoordinator {
    readonly gate = new UpdateGate()
    /** A menu check waiting on this stage shows its own dialog. */
    menuWaiting = false
    private inFlight: Promise<CheckOutcome> | null = null
    private readyWaiters: { version: string, resolve: () => void, reject: (e: Error) => void }[] = []

    constructor (private deps: CoordinatorDeps) { }

    get stagedVersion (): string | null {
        return this.gate.stagedVersion
    }

    /** True when `version` (or anything, if omitted) is staged AND Squirrel is ready. */
    isReady (version?: string): boolean {
        return this.gate.squirrelReady && (version === undefined || this.gate.stagedVersion === version)
    }

    check (): Promise<CheckOutcome> {
        const staged = this.gate.stagedVersion
        if (staged !== null) {
            this.deps.log(`check skipped: ${staged} already handed to Squirrel, installs on quit`)
            return Promise.resolve({ kind: 'update', version: staged })
        }
        if (this.inFlight) {
            return this.inFlight
        }
        const run = (async (): Promise<CheckOutcome> => {
            const result = await this.deps.checkForUpdates()
            const version = result?.updateInfo.version
            if (!result || result.isUpdateAvailable === false || !version) {
                return { kind: 'none' }
            }
            // Re-read the gate AFTER the network round-trip: another stage
            // may have been handed off meanwhile.
            const nowStaged = this.gate.stagedVersion
            if (nowStaged !== null) {
                this.deps.log(`download skipped: ${nowStaged} was handed to Squirrel during the check`)
                return { kind: 'update', version: nowStaged }
            }
            // Errors surface through the updater 'error' event.
            this.deps.downloadUpdate().catch(() => null)
            return { kind: 'update', version }
        })()
        this.inFlight = run
        const clear = () => {
            if (this.inFlight === run) {
                this.inFlight = null
            }
        }
        run.then(clear, clear)
        return run
    }

    /** `updater:check-for-updates` from a renderer. */
    rendererCheck (): void {
        if (this.gate.stagedVersion !== null) {
            // Replay what electron-updater used to re-emit on every check,
            // but only announce "downloaded" once Squirrel is really ready
            // (onSquirrelReady announces it otherwise).
            this.deps.log(`check skipped: ${this.gate.stagedVersion} already handed to Squirrel, installs on quit`)
            this.deps.notifyRenderer('updater:update-available')
            if (this.gate.squirrelReady && !this.menuWaiting) {
                this.deps.notifyRenderer('updater:update-downloaded')
            }
            return
        }
        this.check().catch(() => { /* surfaced via the 'error' event */ })
    }

    /** electron-updater `update-downloaded`: about to hand to Squirrel. */
    onUpdateDownloaded (version: string): void {
        this.gate.onUpdateDownloaded(version)
        this.deps.log(`update ${this.gate.stagedVersion} downloaded, handing to Squirrel`)
    }

    /** Electron native `update-downloaded`: ShipIt is waiting for the quit. */
    onSquirrelReady (): void {
        const version = this.gate.stagedVersion
        if (version === null) {
            return
        }
        this.gate.onSquirrelReady()
        this.deps.writeRecord({
            version,
            fromVersion: this.deps.currentVersion(),
            stagedAt: (this.deps.now?.() ?? new Date()).toISOString(),
        })
        this.deps.log(`update ${version} staged by Squirrel, installs on quit`)
        const waiters = this.readyWaiters.filter(w => w.version === version)
        this.readyWaiters = this.readyWaiters.filter(w => w.version !== version)
        waiters.forEach(w => w.resolve())
        if (!this.menuWaiting) {
            this.deps.notifyRenderer('updater:update-downloaded')
        }
    }

    /** electron-updater `error` (includes native Squirrel errors). */
    onError (message: string): void {
        if (this.gate.onError()) {
            this.deps.log(`staging failed, next check will retry: ${message}`, 'WARN')
        }
        if (!this.gate.squirrelReady) {
            // Nothing is ready to install (download or stage failed): don't
            // leave a menu dialog waiting for a stage that won't come.
            const waiters = this.readyWaiters
            this.readyWaiters = []
            waiters.forEach(w => w.reject(new Error(message)))
        }
    }

    /** Resolves once Squirrel is ready with `version`; rejects if that stage
     *  fails or after `timeoutMs`. */
    waitUntilReady (version: string, timeoutMs: number): Promise<void> {
        if (this.isReady(version)) {
            return Promise.resolve()
        }
        return new Promise((resolve, reject) => {
            const timer: { id?: ReturnType<typeof setTimeout> } = {}
            const waiter = {
                version,
                resolve: () => {
                    clearTimeout(timer.id)
                    resolve()
                },
                reject: (e: Error) => {
                    clearTimeout(timer.id)
                    reject(e)
                },
            }
            timer.id = setTimeout(() => {
                this.readyWaiters = this.readyWaiters.filter(w => w !== waiter)
                reject(new Error('The download is taking longer than expected. It will keep going in the background and install the next time you quit GlanceTerm.'))
            }, timeoutMs)
            this.readyWaiters.push(waiter)
        })
    }
}
