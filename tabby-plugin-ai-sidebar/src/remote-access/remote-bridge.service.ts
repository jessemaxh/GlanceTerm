import { Injectable, NgZone, OnDestroy } from '@angular/core'
import { BehaviorSubject, Subscription, combineLatest, firstValueFrom } from 'rxjs'
import { debounceTime } from 'rxjs/operators'
import { AppService, ConfigService } from 'tabby-core'

import { TabMonitor } from '../tab-monitor'
import { UnreadService } from '../unread.service'
import { applyGridCap, collectSeeds, LocalInputWatcher, toRemoteTabs } from './remote-tabs'

export interface RemoteNetwork {
    key: string
    kind: 'tailscale' | 'lan' | 'vpn' | 'bridge' | 'cgnat' | 'other'
    iface: string
    address: string
    subnet: string
    label: string
    recommended: boolean
    approved: boolean
}

/** Mirrors app/lib/remote/remoteService.ts `RemoteStatus`. */
export interface RemoteStatus {
    enabled: boolean
    state: 'off' | 'starting' | 'listening' | 'no-password' | 'no-network' | 'error'
    message: string
    port: number
    setupPort: number | null
    endpoints: { url: string, kind: 'lan' | 'tailscale', label: string, publicCert: boolean }[]
    networks: RemoteNetwork[]
    account: { username: string | null, set: boolean, changedAt: number | null }
    loginLockedUntil: number | null
    ca: { fingerprint: string, path: string } | null
    caNotice: string | null
    tlsNames: string[]
    tlsValidTo: number | null
    tlsProblem: string | null
    mirroring: boolean
    devices: { id: string, name: string, userAgent: string, createdAt: number, lastSeenAt: number, expiresAt: number }[]
    connected: { deviceId: string, name: string, visible: boolean, pty: string | null }[]
}

export interface RemoteAccessConfig {
    enabled: boolean
    port: number
    tlsCertPath: string
    tlsKeyPath: string
    approvedNetworks: string[]
    knownNetworks: string[]
    networksReviewed: boolean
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
    /** Local keyboard/paste activity → main (only while enabled). */
    private inputWatcher = new LocalInputWatcher(ptyId => this.ipc?.send('remote:local-input', ptyId))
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
            approvedNetworks: Array.isArray(raw.approvedNetworks) ? [...raw.approvedNetworks].map(String) : [],
            knownNetworks: Array.isArray(raw.knownNetworks) ? [...raw.knownNetworks].map(String) : [],
            networksReviewed: raw.networksReviewed === true,
        }
    }

    /** Turn the feature on/off. The first time, pre-approve the recommended
     *  networks (primary Wi-Fi/Ethernet + Tailscale) the owner sees ticked;
     *  anything else stays unticked. */
    async setEnabled (enabled: boolean): Promise<void> {
        if (enabled) {
            const st0 = await this.refreshStatus()
            if (!st0?.account.set) {
                // Can't be enabled before a password exists (main refuses
                // too); re-emit so the switch flips back.
                this.status$.next(st0)
                return
            }
        }
        if (enabled && !this.settings.networksReviewed) {
            const st = await this.refreshStatus()
            const nets = st?.networks ?? []
            await this.update({
                enabled,
                approvedNetworks: nets.filter(n => n.recommended).map(n => n.key),
                knownNetworks: nets.map(n => n.key),
                networksReviewed: true,
            })
            return
        }
        await this.update({ enabled })
    }

    /** Approve / unapprove one network; every listed network becomes known. */
    async setNetworkApproved (key: string, approved: boolean, listed: string[]): Promise<void> {
        const cur = new Set(this.settings.approvedNetworks)
        if (approved) {
            cur.add(key)
        } else {
            cur.delete(key)
        }
        const known = new Set([...this.settings.knownNetworks, ...listed])
        await this.update({ approvedNetworks: [...cur], knownNetworks: [...known], networksReviewed: true })
    }

    async setPassword (username: string, password: string): Promise<{ ok: boolean, message?: string } | null> {
        if (!this.ipc) {
            return null
        }
        const r = await this.ipc.invoke('remote:set-password', username, password)
        this.zone.run(() => this.status$.next(r.status))
        return { ok: r.ok, message: r.message }
    }

    unlockLogin (): Promise<RemoteStatus | null> { return this.invoke('remote:unlock-login') }
    regenerateCa (): Promise<RemoteStatus | null> { return this.invoke('remote:regenerate-ca') }
    revealCa (): void {
        void this.ipc?.invoke('remote:reveal-ca')
    }

    async update (patch: Partial<RemoteAccessConfig>): Promise<void> {
        const store = this.config.store.remoteAccess
        for (const [k, v] of Object.entries(patch)) {
            store[k] = Array.isArray(v) ? [...v] : v
        }
        await this.config.save()
        this.sync()
    }

    async refreshStatus (): Promise<RemoteStatus | null> {
        return this.invoke('remote:status')
    }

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
                .subscribe(([states]) => {
                    this.pushTabs(states)
                    this.inputWatcher.update(states.map(st => st.innerTab))
                })
        } else if (!cfg.enabled && this.tabsSub) {
            this.tabsSub.unsubscribe()
            this.tabsSub = undefined
            this.inputWatcher.dispose()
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
        this.inputWatcher.dispose()
    }
}
