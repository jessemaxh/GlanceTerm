import { autoUpdater } from 'electron-updater'

import { UpdateGate, PendingInstallRecord } from './updateGate'

/**
 * Main-process updater state shared by the window wiring (window.ts
 * `setupUpdater`) and the "Check for Updates…" menu (app.ts).
 */
export const updaterState = {
    /** What has been handed to Squirrel in this process (see updateGate.ts). */
    gate: new UpdateGate(),
    /** Version handed to Squirrel (`update-downloaded`), or null. Once set, no
     *  further checkForUpdates() runs in this process: it would re-stage and
     *  prune the update dir the waiting ShipIt installs from. */
    get stagedVersion (): string | null {
        return this.gate.stagedVersion
    },
    /** True while the menu check waits for a download it will announce itself;
     *  the renderer's own "update is ready" prompt is held back meanwhile so
     *  the user doesn't get two restart dialogs for one click. */
    menuWaiting: false,
    /** Set at startup when the previous run staged an update that did not get
     *  installed (still running an older version). Surfaced by the menu check. */
    previousInstallFailure: null as PendingInstallRecord | null,
}

/**
 * Resolves once `version` is staged and installable, rejects on an updater
 * error or after `timeoutMs`. Waits for the `update-downloaded` EVENT rather
 * than `downloadPromise`: on macOS the zip download finishing is not the same
 * as Squirrel having staged it, and only the latter makes quitAndInstall work.
 */
export function waitUntilStaged (version: string, timeoutMs: number): Promise<void> {
    if (updaterState.stagedVersion === version) {
        return Promise.resolve()
    }
    return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | null = null
        const listeners: { downloaded: () => void, error: (err: Error) => void } = {
            downloaded: () => undefined,
            error: () => undefined,
        }
        const cleanup = () => {
            if (timer) {
                clearTimeout(timer)
            }
            autoUpdater.removeListener('update-downloaded', listeners.downloaded)
            autoUpdater.removeListener('error', listeners.error)
        }
        listeners.downloaded = () => {
            // window.ts's listener (registered first) has already recorded it.
            if (updaterState.stagedVersion === version) {
                cleanup()
                resolve()
            }
        }
        listeners.error = (err: Error) => {
            cleanup()
            reject(err)
        }
        timer = setTimeout(() => {
            cleanup()
            reject(new Error('The download is taking longer than expected. It will keep going in the background and install the next time you quit GlanceTerm.'))
        }, timeoutMs)
        autoUpdater.on('update-downloaded', listeners.downloaded)
        autoUpdater.on('error', listeners.error)
    })
}
