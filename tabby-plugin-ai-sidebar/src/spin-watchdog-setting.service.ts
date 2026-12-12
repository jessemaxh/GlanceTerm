import { Injectable, OnDestroy } from '@angular/core'
import { Subscription } from 'rxjs'
import { ConfigService } from 'tabby-core'

/** Must match SET_ENABLED_CHANNEL in app/lib/spinWatchdog.ts. */
export const SPIN_WATCHDOG_SET_ENABLED = 'spin-watchdog:set-enabled'

/** The toggle as the renderer sees it. Default on: only an explicit `false` disables it. */
export function spinWatchdogEnabled (store: { ai?: { gpuSpinWatchdog?: unknown } } | null | undefined): boolean {
    return store?.ai?.gpuSpinWatchdog !== false
}

/**
 * Tells the main-process compositor-spin watchdog (app/lib/spinWatchdog.ts)
 * the `ai.gpuSpinWatchdog` setting. Main can read it from config.yaml
 * itself, except when the config is encrypted: then the file only holds the
 * vault, and only the renderer has the decrypted value. So send it once the
 * config is ready and again whenever it changes; main prefers this value.
 */
@Injectable({ providedIn: 'root' })
export class SpinWatchdogSettingService implements OnDestroy {
    private ipc: { send: (channel: string, ...args: unknown[]) => void } | null = null
    private last: boolean | null = null
    private sub: Subscription | null = null

    constructor (private config: ConfigService) {
        try {
            // Externalised by webpack, so a runtime require (see AutoUpdateService).
            this.ipc = require('electron').ipcRenderer
        } catch {
            return // not under Electron: there is no main-process watchdog
        }
        this.config.ready$.subscribe(() => {
            this.report()
            this.sub = this.config.changed$.subscribe(() => this.report())
        })
    }

    private report (): void {
        const value = spinWatchdogEnabled(this.config.store)
        if (value === this.last) {
            return
        }
        this.last = value
        this.ipc?.send(SPIN_WATCHDOG_SET_ENABLED, value)
    }

    ngOnDestroy (): void {
        this.sub?.unsubscribe()
    }
}
