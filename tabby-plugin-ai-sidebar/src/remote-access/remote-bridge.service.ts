import { Injectable, NgZone, OnDestroy } from '@angular/core'
import { BehaviorSubject, Subscription, combineLatest, firstValueFrom } from 'rxjs'
import { debounceTime } from 'rxjs/operators'
import { AppService, ConfigService } from 'tabby-core'

import { TabMonitor } from '../tab-monitor'
import { UnreadService } from '../unread.service'
import { applyGridCap, collectSeeds, toRemoteTabs } from './remote-tabs'

/** Mirrors app/lib/remote/controller.ts `RemoteStatus`. */
export interface RemoteStatus {
    enabled: boolean
    state: 'off' | 'starting' | 'listening' | 'no-lan-address' | 'error'
    message: string
    port: number
    endpoints: { url: string, kind: 'lan' | 'tailscale', iface: string, secure: boolean }[]
    secure: boolean
    tlsNames: string[]
    tlsValidTo: number | null
    tlsProblem: string | null
    pairing: { code: string, expiresAt: number } | null
    pairingLockedUntil: number | null
    mirroring: boolean
    devices: { id: string, name: string, userAgent: string, createdAt: number, lastSeenAt: number }[]
    connected: { deviceId: string, name: string, visible: boolean, pty: string | null }[]
}

export interface RemoteAccessConfig {
    enabled: boolean
    port: number
    tlsCertPath: string
    tlsKeyPath: string
}

/**
 * Renderer half of Remote Access (the server lives in the main process, see
 * app/lib/remote). Forwards the `remoteAccess` config to main and — only
 * while the feature is enabled — pushes this window's tab list (debounced)
 * so main can fan it out to paired browsers.
 */
@Injectable({ providedIn: 'root' })
export class RemoteBridgeService implements OnDestroy {
    readonly status$ = new BehaviorSubject<RemoteStatus | null>(null)
    private ipc: any | null = null
    private configSub?: Subscription
    private tabsSub?: Subscription
    private lastConfig = ''
    private lastTabs = ''

    constructor (
        private config: ConfigService,
        private monitor: TabMonitor,
        private unread: UnreadService,
        private app: AppService,
        private zone: NgZone,
    ) {
        try {
            this.ipc = require('electron').ipcRenderer
        } catch {
            return
        }
        this.ipc.on('remote:status-changed', (_e: unknown, s: RemoteStatus) => this.zone.run(() => this.status$.next(s)))
        // Main only sends these while remote access is on and a device is
        // paired; with the feature off nothing here ever runs.
        this.ipc.on('remote:grid-cap', (_e: unknown, ptyId: string, cap: { cols: number, rows: number } | null) => {
            applyGridCap(this.innerTabs(), ptyId, cap)
        })
        this.ipc.on('remote:request-seed', () => {
            const seeds = collectSeeds(this.innerTabs())
            if (seeds.length) {
                this.ipc.send('remote:seed', seeds)
            }
        })
        void firstValueFrom(this.config.ready$).then(() => {
            this.sync()
            this.configSub = this.config.changed$.subscribe(() => this.sync())
            // Off → don't even ask main (it would read the device file);
            // the settings panel fetches status when opened.
            if (this.settings.enabled) {
                void this.refreshStatus()
            }
        })
    }

    get available (): boolean {
        return !!this.ipc
    }

    get settings (): RemoteAccessConfig {
        const raw = this.config.store.remoteAccess ?? {}
        return {
            enabled: raw.enabled === true,
            port: Number(raw.port) || 7681,
            tlsCertPath: String(raw.tlsCertPath ?? ''),
            tlsKeyPath: String(raw.tlsKeyPath ?? ''),
        }
    }

    async update (patch: Partial<RemoteAccessConfig>): Promise<void> {
        Object.assign(this.config.store.remoteAccess, patch)
        await this.config.save()
        this.sync()
    }

    async refreshStatus (): Promise<RemoteStatus | null> {
        return this.invoke('remote:status')
    }

    newCode (): Promise<RemoteStatus | null> { return this.invoke('remote:new-code') }
    cancelCode (): Promise<RemoteStatus | null> { return this.invoke('remote:cancel-code') }
    revoke (id: string): Promise<RemoteStatus | null> { return this.invoke('remote:revoke', id) }

    async fetchCert (): Promise<{ ok: boolean, message: string } | null> {
        if (!this.ipc) {
            return null
        }
        const r = await this.ipc.invoke('remote:fetch-cert')
        this.zone.run(() => this.status$.next(r.status))
        return { ok: r.ok, message: r.message }
    }

    private async invoke (channel: string, ...args: unknown[]): Promise<RemoteStatus | null> {
        if (!this.ipc) {
            return null
        }
        const s: RemoteStatus = await this.ipc.invoke(channel, ...args)
        this.zone.run(() => this.status$.next(s))
        return s
    }

    private sync (): void {
        if (!this.ipc) {
            return
        }
        const cfg = this.settings
        const json = JSON.stringify(cfg)
        if (json !== this.lastConfig) {
            this.lastConfig = json
            this.ipc.send('remote:configure', cfg)
        }
        if (cfg.enabled && !this.tabsSub) {
            this.lastTabs = ''
            this.tabsSub = combineLatest([this.monitor.states$, this.unread.count$])
                .pipe(debounceTime(250))
                .subscribe(([states]) => this.pushTabs(states))
        } else if (!cfg.enabled && this.tabsSub) {
            this.tabsSub.unsubscribe()
            this.tabsSub = undefined
        }
    }

    private innerTabs (): unknown[] {
        return this.monitor.current.map(s => s.innerTab)
    }

    private pushTabs (states: Parameters<typeof toRemoteTabs>[0]): void {
        const tabs = toRemoteTabs(states, t => this.unread.isUnread(t as any), this.app.activeTab)
        const json = JSON.stringify(tabs)
        if (json === this.lastTabs) {
            return
        }
        this.lastTabs = json
        this.ipc.send('remote:tabs', tabs)
    }

    ngOnDestroy (): void {
        this.configSub?.unsubscribe()
        this.tabsSub?.unsubscribe()
    }
}
