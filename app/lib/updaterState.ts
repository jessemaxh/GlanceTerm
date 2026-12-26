import { UpdateCoordinator, PendingInstallRecord } from './updateGate'

/**
 * Main-process updater state shared by the window wiring (window.ts
 * `setupUpdater`) and the "Check for Updates…" menu (app.ts).
 */
export const updaterState = {
    /** The update flow (see updateGate.ts). Created by window.ts
     *  `setupUpdater`; stays null where the updater is off (non-macOS). */
    coordinator: null as UpdateCoordinator | null,
    /** Set at startup when the previous run staged an update that did not get
     *  installed (still running the version that staged it). Surfaced by the
     *  menu check. */
    previousInstallFailure: null as PendingInstallRecord | null,
}
