import { Injectable, NgZone, OnDestroy } from '@angular/core'
import { BehaviorSubject, Subscription, combineLatest, firstValueFrom } from 'rxjs'
import { debounceTime } from 'rxjs/operators'
import { AppService, BaseTabComponent, ConfigService } from 'tabby-core'
import { TerminalService } from 'tabby-local'

import { TabMonitor } from '../tab-monitor'
import { UnreadService } from '../unread.service'
import { applyGridCap, collectSeeds, findTabByPty, LocalInputWatcher, runningProcesses, toRemoteTabs, waitForPty } from './remote-tabs'
import { DebugLogService } from '../debug-log.service'
import { EscInterruptService } from '../esc-interrupt.service'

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
    endpoints: { url: string, kind: 'lan' | 'tailscale', label: string, networkKey?: string, publicCert: boolean }[]
    networks: RemoteNetwork[]
    account: { username: string | null, set: boolean, changedAt: number | null }
    loginLockedUntil: number | null
    ca: { fingerprint: string, path: string } | null
    caNotice: string | null
    tlsNames: string[]
    tlsValidTo: number | null
    tlsProblem: string | null
    mirroring: boolean
    devices: { id: string, name: string, userAgent: string, createdAt: number, lastSeenAt: number, expiresAt: number, lastIp: string | null, peerName: string | null }[]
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
    private lastLocalInputAt = 0
    private inputWatcher = new LocalInputWatcher(ptyId => {
        this.lastLocalInputAt = Date.now()
        this.ipc?.send('remote:local-input', ptyId)
    })


    private lastConfig = ''
    private lastTabs = ''

    constructor (
        private config: ConfigService,
        private monitor: TabMonitor,
        private unread: UnreadService,
        private app: AppService,
        private zone: NgZone,
        private terminal: TerminalService,
        private debugLog: DebugLogService,
        private escInterrupt: EscInterruptService,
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
        // A browser sent a bare ESC to this PTY (its other input is never
        // forwarded). Every window gets it; only the owner has the tab.
        this.ipc.on('remote:esc', (_e: unknown, ptyId: string) => {
            this.zone.run(() => this.escInterrupt.onRemoteEsc(ptyId))
        })
        // New / close tab from a browser. Main sends these only while remote
        // access runs and a logged-in device asked (validated + rate limited
        // there); nothing here runs otherwise.
        this.ipc.on('remote:open-tab', (_e: unknown, req: { reqId: number, cwd: string, device: string }) => {
            this.zone.run(() => void this.openTabForRemote(req))
        })
        this.ipc.on('remote:close-tab', (_e: unknown, req: { reqId: number, pty: string, confirmed: boolean, device: string }) => {
            this.zone.run(() => void this.closeTabForRemote(req))
        })
        // Sent when the first browser connects; `seedId` is echoed so main
        // can drop a late answer to an older request.
        this.ipc.on('remote:request-seed', (_e: unknown, seedId: number) => {
            void collectSeeds(this.innerTabs()).then(seeds => {
                if (seeds.length) {
                    this.ipc?.send('remote:seed', seeds, seedId)
                }
            }).catch(() => undefined)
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

    /** Re-detect networks now (the main process otherwise rechecks every 30 s). */
    refreshNetworks (): Promise<RemoteStatus | null> { return this.invoke('remote:refresh-networks') }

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

    private replyTabAction (reqId: number, r: Record<string, unknown>): void {
        this.ipc?.send('remote:tab-action-result', { reqId, ...r })
    }

    /**
     * Open a local terminal tab with the default profile at `cwd` (already
     * validated + realpath'd in main) — like the "new tab" command, but
     * without raising or focusing the window. If someone is using the Mac
     * (local input in the last 5 min) their current tab stays selected so
     * their keystrokes don't land in the new tab.
     */
    private async openTabForRemote (req: { reqId: number, cwd: string, device: string }): Promise<void> {
        try {
            const prev = this.app.activeTab
            const macInUse = Date.now() - this.lastLocalInputAt < 5 * 60_000
            const tab = await this.terminal.openTab(null, req.cwd)
            if (!tab) {
                this.replyTabAction(req.reqId, { ok: false, message: 'Could not open a terminal tab' })
                return
            }
            if (macInUse && prev && this.app.tabs.includes(prev)) {
                this.app.selectTab(prev)
            }
            const pty = await waitForPty(tab)
            this.debugLog.log('info', 'remote', `new tab from "${req.device}" in ${req.cwd} → ${pty ?? 'no pty'}`)
            this.replyTabAction(req.reqId, pty ? { ok: true, pty } : { ok: false, message: 'The tab did not start a terminal' })
        } catch (e: any) {
            this.replyTabAction(req.reqId, { ok: false, message: String(e?.message ?? e) })
        }
    }

    /**
     * Close the local terminal tab owning `pty` without any dialog on the
     * Mac (the browser user confirmed). If it has a running foreground
     * process and the browser hasn't confirmed, answer needsConfirm instead.
     */
    private async closeTabForRemote (req: { reqId: number, pty: string, confirmed: boolean, device: string }): Promise<void> {
        try {
            const all: unknown[] = []
            for (const outer of this.app.tabs) {
                const leaves = (outer as { getAllTabs?: () => BaseTabComponent[] }).getAllTabs?.()
                all.push(...leaves?.length ? leaves : [outer])
            }
            const inner = findTabByPty(all, req.pty) as BaseTabComponent | null
            if (!inner) {
                this.replyTabAction(req.reqId, { ok: false, message: 'Not a local terminal tab' })
                return
            }
            if (!req.confirmed) {
                const processes = await runningProcesses(inner)
                if (processes.length) {
                    this.replyTabAction(req.reqId, { ok: false, needsConfirm: true, processes })
                    return
                }
            }
            const parent = this.app.getParentTab(inner)
            if (parent && parent.getAllTabs().length > 1) {
                inner.destroy()
            } else {
                // checkCanClose=false: no "process is running" dialog.
                await this.app.closeTab(parent ?? inner, false)
            }
            this.debugLog.log('info', 'remote', `closed tab ${req.pty} from "${req.device}"`)
            this.replyTabAction(req.reqId, { ok: true })
        } catch (e: any) {
            this.replyTabAction(req.reqId, { ok: false, message: String(e?.message ?? e) })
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
