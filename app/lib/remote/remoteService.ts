import * as os from 'os'
import * as path from 'path'

import { ConnectedClient, ListenAddress, ListenerTls, RemoteHost, WebAsset } from './remoteHost'
import { ApprovalPrompt, ApprovalRequest } from './approvals'
import { DeviceStore, FailureLimiter, PublicDevice } from './devices'
import { CredentialStore, LoginGate, LoginGateOptions } from './credentials'
import {
    detectLocalNetworks, endpointsFor, loadTls, NetworkCandidate, RemoteEndpoint, sameAddressSet,
    servableFrom, ServableAddress, TlsLookup, TlsMaterial,
} from './network'
import { fingerprint, IssuedCert, issueLeaf, LEAF_RENEW_MS, LocalCaFiles, loadOrCreateCa } from './localCa'
import { RemoteTab } from './protocol'
import { PtyObserver } from './resizeRouting'
import { CloseTabResult, NewTabResult, TabActions, validateCwd } from './tabActions'

export interface RemoteConfig {
    enabled: boolean
    port: number
    tlsCertPath: string
    tlsKeyPath: string
    /** Approved network keys (see network.NetworkCandidate.key). Only these
     *  get a listener. */
    approvedNetworks: string[]
}

export type RemoteState = 'off' | 'starting' | 'listening' | 'no-password' | 'no-network' | 'error'

export interface CandidateView extends NetworkCandidate {
    approved: boolean
}

export interface RemoteStatus {
    enabled: boolean
    state: RemoteState
    message: string
    port: number
    /** Plain-HTTP setup page port (https instructions + CA download). */
    setupPort: number | null
    /** Every URL a browser can use (all HTTPS). */
    endpoints: RemoteEndpoint[]
    /** This Mac's candidate networks with their approval. */
    networks: CandidateView[]
    account: { username: string | null, set: boolean, changedAt: number | null }
    loginLockedUntil: number | null
    ca: { fingerprint: string, path: string } | null
    /** Set when the CA was replaced automatically — devices must re-trust. */
    caNotice: string | null
    tlsNames: string[]
    tlsValidTo: number | null
    tlsProblem: string | null
    /** True while PTY output is being mirrored (a browser is connected, or
     *  just left — see remoteHost.MIRROR_GRACE_MS). */
    mirroring: boolean
    devices: PublicDevice[]
    connected: ConnectedClient[]
}

/** What the service needs from the PTY layer (PTYManager in production). */
export interface PtyLayer {
    list: () => { id: string, cols: number, rows: number }[]
    exists: (id: string) => boolean
    write: (id: string, data: Buffer) => void
    applySize: (id: string, cols: number, rows: number) => void
    setObserver: (observer: PtyObserver | null) => void
}

export interface RemoteServiceDeps {
    ptys: PtyLayer
    /** Push an event to every renderer window. */
    broadcast: (event: string, ...args: any[]) => void
    devices: () => DeviceStore
    credentials: () => CredentialStore
    assets: () => Record<string, WebAsset>
    /** Directory of the local CA (ca.crt / ca.key). */
    caDir: string
    detectNetworks?: () => Promise<NetworkCandidate[]>
    loadTls?: (certPath: string, keyPath: string) => TlsLookup
    loginGate?: LoginGateOptions
    hostName?: string
    retryMs?: number
    /** Tests: accept `localhost` Host headers. */
    allowLoopback?: boolean
    /** Tests: map a candidate to the address actually bound (e.g. loopback). */
    bindAddressFor?: (a: ServableAddress) => string
    /** Tests: override the peer filter (undefined = no filter). */
    peersFor?: (a: ServableAddress) => string[] | undefined
    /** Show a system notification on the Mac (login lockout). */
    notify?: (title: string, body: string) => void
    /** Ask the owner, on this Mac's screen, to allow a new device. Absent →
     *  new devices are refused. */
    approveDevice?: ApprovalPrompt
    /** Send to one renderer window: a specific one (webContents id), or
     *  null = the most recently focused (else the first). False if none. */
    sendToWindow?: (windowId: number | null, event: string, ...args: any[]) => boolean
    /** Home directory (new-tab fallback). */
    home?: string
    /** Renderer round-trip timeout for tab actions. */
    tabActionTimeoutMs?: number
    now?: () => number
}

export function sanitizeConfig (raw: unknown): RemoteConfig {
    const r = (raw ?? {}) as Record<string, unknown>
    const port = Number(r.port)
    return {
        enabled: r.enabled === true,
        port: Number.isInteger(port) && (port === 0 || port >= 1024 && port <= 65534) ? port : 7681,
        tlsCertPath: typeof r.tlsCertPath === 'string' ? r.tlsCertPath.trim() : '',
        tlsKeyPath: typeof r.tlsKeyPath === 'string' ? r.tlsKeyPath.trim() : '',
        approvedNetworks: Array.isArray(r.approvedNetworks) ? r.approvedNetworks.filter((k): k is string => typeof k === 'string').slice(0, 64) : [],
    }
}

function describeBindError (address: string, port: number, e: any): string {
    return e?.code === 'EADDRINUSE'
        ? `port ${port} is already in use on ${address}`
        : `${address}: ${e?.message ?? e}`
}

/**
 * Electron-free owner of remote access (the IPC shim is controller.ts).
 *
 *   - Account: one username + scrypt-hashed password. The feature does not
 *     start until it is set; changing it revokes every device.
 *   - New devices: the password alone is not enough, the owner must also
 *     allow the device on this Mac (approvals.ts). Once allowed it stays
 *     known until revoked, signed out, or the password changes.
 *   - Networks: only owner-approved networks get a listener; new networks
 *     are listed but not served until approved. Re-checked every 30 s.
 *   - TLS: every listener is HTTPS. A name-constrained local CA (created on
 *     first enable) issues one leaf for the served IPs; the leaf is
 *     re-issued when that set changes or nears expiry, the CA stays. The
 *     Tailscale listener uses the tailnet certificate instead, if present.
 *   - Lifetimes: the host lives while the setting is on; address changes
 *     only open/close listeners (M4). The PTY observer + resize
 *     arbitration run while at least one device is logged in (M5); the
 *     headless mirrors only while a browser is actually connected (plus a
 *     grace period, see remoteHost.MIRROR_GRACE_MS).
 */
export class RemoteService {
    private config: RemoteConfig = sanitizeConfig({})
    private host: RemoteHost | null = null
    /** Already listening, not yet `host` (see start). */
    private startingHost: RemoteHost | null = null
    private state: RemoteState = 'off'
    private message = ''
    private candidates: NetworkCandidate[] = []
    private served: ServableAddress[] = []
    private bindErrors: string[] = []
    private tlsProblem: string | null = null
    private tailnetTls: TlsMaterial | null = null
    private ca: LocalCaFiles | null = null
    private leaf: (IssuedCert & { ips: string }) | null = null
    private timer: ReturnType<typeof setTimeout> | null = null
    private generation = 0
    private tabCache = new Map<number, RemoteTab[]>()
    private limiter = new FailureLimiter()
    private gate: LoginGate | null = null
    private statusTimer: ReturnType<typeof setTimeout> | null = null
    /** PTY observer installed (≥ 1 logged-in device). */
    private observing = false
    private busy: Promise<void> = Promise.resolve()
    private caNotice: string | null = null
    private pendingActions = new Map<number, { resolve: (r: any) => void, timer: ReturnType<typeof setTimeout> }>()
    private nextActionId = 1

    constructor (private deps: RemoteServiceDeps) { }

    private now (): number {
        return (this.deps.now ?? Date.now)()
    }

    /** Run lifecycle work strictly in order. The chain never stays
     *  rejected: a failure becomes an 'error' state (and a retry), never a
     *  poisoned queue or an unhandled rejection. */
    private enqueue (fn: () => Promise<void>): Promise<void> {
        this.busy = this.busy.catch(() => undefined).then(fn).catch((e: any) => {
            this.setState('error', `Remote access failed: ${e?.message ?? e} — retrying every 30 s`)
            this.scheduleRestart(this.generation)
        })
        return this.busy
    }

    private onLoginLocked (until: number): void {
        const time = new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        try {
            this.deps.notify?.('GlanceTerm Remote Access: logins paused',
                `Too many wrong passwords. Remote logins are paused until ${time}. Signed-in devices keep working; you can allow logins again in Remote Access settings.`)
        } catch { /* notification only */ }
        this.changed()
    }

    private approveDevice (request: ApprovalRequest, signal: AbortSignal): Promise<boolean> {
        if (!this.deps.approveDevice) {
            return Promise.resolve(false)
        }
        try {
            this.deps.notify?.('GlanceTerm: a new device wants to connect', 'Allow or refuse it in the window that just opened on this Mac.')
        } catch { /* notification only */ }
        return this.deps.approveDevice(request, signal)
    }

    private loadCa (regenerate: boolean): LocalCaFiles {
        const ca = loadOrCreateCa(this.deps.caDir, regenerate, this.now())
        if (ca.replacedReason) {
            this.caNotice = ca.replacedReason
        } else if (regenerate) {
            this.caNotice = null
        }
        return ca
    }

    private loginGate (): LoginGate {
        this.gate ??= new LoginGate(this.deps.credentials(), {
            ...this.deps.loginGate,
            onLock: until => {
                this.deps.loginGate?.onLock?.(until)
                this.onLoginLocked(until)
            },
        })
        return this.gate
    }

    // ─── commands (from IPC) ──────────────────────────────────────────────

    configure (raw: unknown): Promise<void> {
        const cfg = sanitizeConfig(raw)
        const prev = this.config
        this.config = cfg
        const sameExceptNetworks = JSON.stringify({ ...prev, approvedNetworks: [] }) === JSON.stringify({ ...cfg, approvedNetworks: [] })
        if (sameExceptNetworks && (cfg.enabled ? this.state !== 'off' : this.state === 'off')) {
            // Only the approvals changed: converge listeners, no restart.
            if (this.host && JSON.stringify(prev.approvedNetworks) !== JSON.stringify(cfg.approvedNetworks)) {
                const gen = this.generation
                return this.enqueue(() => this.checkAddresses(gen, false))
            }
            return this.busy.catch(() => undefined)
        }
        return this.restart()
    }

    /**
     * Throws only if the password could NOT be changed. Once it is changed,
     * follow-up problems are reported in `warning` (and the state), never as
     * a failure of the change itself.
     */
    async setPassword (username: string, password: string): Promise<{ status: RemoteStatus, warning: string | null }> {
        await this.deps.credentials().set(username, password)
        let warning: string | null = null
        // A new password signs out every device and lifts any lockout.
        try {
            const host = this.host ?? this.startingHost
            if (host) {
                host.revokeAll()
            } else {
                this.deps.devices().revokeAll()
            }
        } catch (e: any) {
            warning = `Password changed, but signing devices out failed: ${e?.message ?? e}`
        }
        this.loginGate().unlock()
        this.updateMirroring()
        if (this.config.enabled && this.state === 'no-password') {
            await this.restart()
        }
        this.changed()
        return { status: this.status(), warning }
    }

    unlockLogin (): RemoteStatus {
        this.loginGate().unlock()
        this.changed()
        return this.status()
    }

    async regenerateCa (): Promise<RemoteStatus> {
        try {
            this.ca = this.loadCa(true)
            this.leaf = null
            if (this.host) {
                this.ensureLeaf()
                this.host.refreshTls()
            }
        } catch (e: any) {
            this.setState('error', `Could not create a new certificate authority: ${e?.message ?? e}`)
        }
        this.changed()
        return this.status()
    }

    revoke (id: string): RemoteStatus {
        if (this.host) {
            this.host.revokeDevice(String(id))
        } else {
            this.deps.devices().revoke(String(id))
        }
        this.updateMirroring()
        this.changed()
        return this.status()
    }

    // ─── new / close tab (renderer round-trip) ─────────────────────────────

    private rendererRequest<T> (windowId: number | null, event: string, payload: Record<string, unknown>, timeoutFallback: T): Promise<T> {
        const reqId = this.nextActionId++
        return new Promise<T>(resolve => {
            const timer = setTimeout(() => {
                this.pendingActions.delete(reqId)
                resolve(timeoutFallback)
            }, this.deps.tabActionTimeoutMs ?? 15_000)
            this.pendingActions.set(reqId, { resolve, timer })
            const sent = this.deps.sendToWindow?.(windowId, event, { ...payload, reqId }) ?? false
            if (!sent) {
                clearTimeout(timer)
                this.pendingActions.delete(reqId)
                resolve(timeoutFallback)
            }
        })
    }

    /** IPC reply from a renderer (`remote:tab-action-result`). */
    tabActionResult (raw: unknown): void {
        const r = raw as { reqId?: unknown } | null
        const reqId = Number(r?.reqId)
        const p = this.pendingActions.get(reqId)
        if (!p) {
            return
        }
        clearTimeout(p.timer)
        this.pendingActions.delete(reqId)
        p.resolve(r)
    }

    private tabActions (): TabActions {
        return {
            newTab: async (cwdIn, device): Promise<NewTabResult> => {
                const { cwd, fellBack } = validateCwd(cwdIn, this.deps.home ?? os.homedir())
                const r: any = await this.rendererRequest(null, 'remote:open-tab', { cwd, device: device.name }, { ok: false, message: 'GlanceTerm did not open the tab (no window answered)' })
                const ok = r?.ok === true && typeof r.pty === 'string'
                return {
                    ok,
                    pty: ok ? r.pty : undefined,
                    cwd,
                    message: ok
                        ? fellBack ? `Opened in your home folder instead (${fellBack})` : undefined
                        : String(r?.message ?? 'Could not open a tab'),
                }
            },
            closeTab: async (pty, confirmed, device, window): Promise<CloseTabResult> => {
                const r: any = await this.rendererRequest(window, 'remote:close-tab', { pty, confirmed, device: device.name }, { ok: false, message: 'GlanceTerm did not close the tab (no window answered)' })
                return {
                    ok: r?.ok === true,
                    needsConfirm: r?.needsConfirm === true ? true : undefined,
                    processes: Array.isArray(r?.processes) ? r.processes.map(String).slice(0, 10) : undefined,
                    message: typeof r?.message === 'string' ? r.message : undefined,
                }
            },
        }
    }

    /** Local keyboard input / paste on the Mac into this PTY's tab. */
    localInput (ptyId: unknown): void {
        if (typeof ptyId === 'string' && ptyId.length < 100) {
            this.host?.noteMiniInput(ptyId)
        }
    }

    setTabs (source: number, tabs: RemoteTab[]): void {
        if (!Array.isArray(tabs)) {
            return
        }
        this.tabCache.set(source, tabs)
        this.host?.setTabs(source, tabs)
    }

    removeTabSource (source: number): void {
        this.tabCache.delete(source)
        this.host?.removeTabSource(source)
    }

    /** A renderer's answer to `remote:request-seed` (`seedId` echoed). */
    seed (items: unknown, seedId: unknown): void {
        if (!Array.isArray(items) || !this.host || typeof seedId !== 'number') {
            return
        }
        for (const it of items) {
            if (typeof it?.ptyId === 'string' && typeof it.data === 'string' && it.data.length < 8 * 1024 * 1024) {
                this.host.seedPty(it.ptyId, it.data, seedId)
            }
        }
    }

    /**
     * Settings "Refresh": re-detect networks now instead of waiting for the
     * 30 s recheck (e.g. right after Tailscale connects or disconnects).
     * While serving, this goes through the same queue as the timer, so the
     * listeners are converged too; while off, it only refreshes the list.
     */
    async refreshNetworks (): Promise<RemoteStatus> {
        if (this.host) {
            const gen = this.generation
            await this.enqueue(() => this.checkAddresses(gen, false))
        } else {
            await this.detect()
        }
        return this.status()
    }

    /** Test hook: run the 30 s recheck now. */
    recheckNow (): Promise<void> {
        return this.checkAddresses(this.generation, false)
    }

    get hostForTests (): RemoteHost | null {
        return this.host
    }

    get leafForTests (): (IssuedCert & { ips: string }) | null {
        return this.leaf
    }

    caPem (): string | null {
        return this.ca?.certPem ?? null
    }

    // ─── lifecycle ────────────────────────────────────────────────────────

    restart (): Promise<void> {
        const gen = ++this.generation
        return this.enqueue(async () => {
            await this.stopHost()
            if (gen !== this.generation) {
                return
            }
            if (!this.config.enabled) {
                this.setState('off', '')
                return
            }
            if (!this.deps.credentials().isSet()) {
                this.setState('no-password', 'Set a username and password first')
                return
            }
            await this.start(gen)
        })
    }

    /** Retry a failed start later (e.g. the CA folder wasn't writable). */
    private scheduleRestart (gen: number): void {
        this.clearTimer()
        this.timer = setTimeout(() => {
            if (gen === this.generation && this.config.enabled) {
                void this.restart()
            }
        }, this.deps.retryMs ?? 30_000)
    }

    async shutdown (): Promise<void> {
        this.generation++
        this.clearTimer()
        await this.busy.catch(() => undefined)
        await this.stopHost().catch(() => undefined)
        if (this.statusTimer) {
            clearTimeout(this.statusTimer)
            this.statusTimer = null
        }
    }

    /** Candidate networks right now (also used while off, for settings). */
    async detect (): Promise<NetworkCandidate[]> {
        try {
            this.candidates = await (this.deps.detectNetworks ?? detectLocalNetworks)()
        } catch {
            this.candidates = []
        }
        return this.candidates
    }

    private toListen (served: ServableAddress[]): ListenAddress[] {
        return served.map(a => ({
            address: this.deps.bindAddressFor ? this.deps.bindAddressFor(a) : a.address,
            kind: a.kind,
            iface: a.iface,
            label: a.label,
            networkKey: a.networkKey,
            peers: this.deps.peersFor ? this.deps.peersFor(a) : a.peers,
        }))
    }

    /** (Re)issue the local-CA leaf if the served IP set changed or it is
     *  within LEAF_RENEW_MS of expiry. Returns true if it changed. */
    private ensureLeaf (): boolean {
        // SANs are the real network addresses (tests may bind elsewhere).
        const ips = [...new Set(this.served.map(a => a.address))].sort()
        const key = ips.join(',')
        if (!ips.length) {
            return false
        }
        if (this.leaf && this.leaf.ips === key && this.leaf.notAfter - this.now() > LEAF_RENEW_MS) {
            return false
        }
        this.ca ??= loadOrCreateCa(this.deps.caDir, false, this.now())
        this.leaf = { ...issueLeaf(this.ca, ips, this.now()), ips: key }
        return true
    }

    private tlsFor (a: ListenAddress): ListenerTls | null {
        if (a.kind === 'tailscale' && this.tailnetTls) {
            return { cert: this.tailnetTls.cert, key: this.tailnetTls.key, names: this.tailnetTls.names }
        }
        return this.leaf ? { cert: this.leaf.certPem, key: this.leaf.keyPem } : null
    }

    private async start (gen: number): Promise<void> {
        const candidates = await this.detect()
        this.served = servableFrom(candidates, this.config.approvedNetworks)
        const { tls, problem } = (this.deps.loadTls ?? loadTls)(this.config.tlsCertPath, this.config.tlsKeyPath)
        this.tlsProblem = problem
        this.tailnetTls = tls
        this.ca = this.loadCa(false)
        this.ensureLeaf()
        const host = new RemoteHost({
            backend: {
                exists: id => this.deps.ptys.exists(id),
                write: (id, data) => this.deps.ptys.write(id, data),
                resize: (id, cols, rows) => this.deps.ptys.applySize(id, cols, rows),
            },
            devices: this.deps.devices(),
            login: this.loginGate(),
            approve: (request, signal) => this.approveDevice(request, signal),
            limiter: this.limiter,
            assets: this.deps.assets(),
            addresses: this.toListen(this.served),
            port: this.config.port,
            setupPort: this.config.port ? this.config.port + 1 : 0,
            tlsFor: a => this.tlsFor(a),
            caCertPem: () => this.caPem(),
            allowLoopback: this.deps.allowLoopback,
            hostName: this.deps.hostName ?? os.hostname().replace(/\.local$/, ''),
            onChange: () => {
                this.updateMirroring()
                this.changed()
            },
            onEffectiveSize: (id, size) => this.deps.broadcast('remote:grid-cap', id, size),
            onEscInput: id => this.deps.broadcast('remote:esc', id),
            // Renderers answer with `remote:seed` (their serialized screens).
            requestSeed: seedId => this.deps.broadcast('remote:request-seed', seedId),
            tabActions: this.tabActions(),
        })
        this.setState('starting', '')
        this.startingHost = host
        const failed = await host.start().finally(() => {
            this.startingHost = null
        })
        if (gen !== this.generation) {
            await host.stop()
            return
        }
        this.host = host
        for (const [source, tabs] of this.tabCache) {
            host.setTabs(source, tabs)
        }
        this.applyListenResult(failed)
        this.updateMirroring()
        this.schedule(gen)
    }

    private applyListenResult (failed: { address: string, error: Error }[]): void {
        const host = this.host
        if (!host) {
            return
        }
        this.bindErrors = failed.map(f => describeBindError(f.address, this.config.port, f.error))
        if (host.listening().length) {
            this.setState('listening', '')
        } else if (!this.served.length) {
            const pending = this.candidates.length
            this.setState('no-network', pending
                ? 'No approved network is available — approve one below'
                : 'No private network on this Mac right now (Wi-Fi / Ethernet / Tailscale) — waiting for one')
        } else {
            this.setState('error', `Could not listen: ${this.bindErrors.join('; ')} — retrying every 30 s`)
        }
    }

    private async checkAddresses (gen: number, reschedule = true): Promise<void> {
        try {
            await this.checkAddressesInner(gen)
        } catch (e: any) {
            // Keep the host (and its mirrors); report and try again later.
            this.setState('error', `Could not update listeners: ${e?.message ?? e} — retrying every 30 s`)
        }
        if (reschedule || this.state === 'error') {
            if (gen === this.generation && this.host) {
                this.schedule(gen)
            }
        }
    }

    private async checkAddressesInner (gen: number): Promise<void> {
        const host = this.host
        if (gen !== this.generation || !host) {
            return
        }
        const candidates = await this.detect()
        const next = servableFrom(candidates, this.config.approvedNetworks)
        if (gen !== this.generation || this.host !== host) {
            return
        }
        const setChanged = !sameAddressSet(next, this.served)
        this.served = next
        // New served IPs (or a leaf close to expiry) → re-issue the leaf
        // from the same CA; live listeners switch certificate in place.
        if (this.ensureLeaf()) {
            host.refreshTls()
        }
        if (setChanged || this.bindErrors.length) {
            // Listeners only: the host, its mirrors and every device's
            // state survive an address change or a total outage.
            const failed = await host.setAddresses(this.toListen(next))
            if (gen !== this.generation || this.host !== host) {
                return
            }
            this.applyListenResult(failed)
        } else if (this.state === 'no-network') {
            this.applyListenResult([])
        }
        this.changed()
    }

    /** Observe PTYs iff at least one device is logged in (see class doc).
     *  The host creates mirrors only once a browser connects. */
    private updateMirroring (): void {
        const host = this.host
        const want = !!host && this.deps.devices().active().length > 0
        if (want === this.observing || !host) {
            if (!host) {
                this.observing = false
            }
            return
        }
        this.observing = want
        if (want) {
            for (const p of this.deps.ptys.list()) {
                host.trackPty(p.id, p.cols, p.rows, true)
            }
            this.deps.ptys.setObserver({
                onPtySpawn: (id, cols, rows) => host.trackPty(id, cols, rows),
                onPtyData: (id, data) => host.onPtyData(id, data),
                onPtyExit: id => host.onPtyExit(id),
                reportMiniSize: (id, cols, rows) => host.reportMiniSize(id, cols, rows),
            })
        } else {
            // Observer off FIRST: from here on renderer resizes go straight
            // to the PTY; stopMirroring() then restores every PTY's size.
            this.deps.ptys.setObserver(null)
            host.stopMirroring()
        }
    }

    private async stopHost (): Promise<void> {
        this.clearTimer()
        this.deps.ptys.setObserver(null)
        this.observing = false
        const host = this.host
        this.host = null
        this.served = []
        this.bindErrors = []
        this.tailnetTls = null
        if (host) {
            await host.stop()
        }
    }

    private schedule (gen: number): void {
        this.clearTimer()
        this.timer = setTimeout(() => {
            if (gen === this.generation) {
                void this.enqueue(() => this.checkAddresses(gen))
            }
        }, this.deps.retryMs ?? 30_000)
    }

    private clearTimer (): void {
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
    }

    private setState (state: RemoteState, message: string): void {
        this.state = state
        this.message = message
        this.changed()
    }

    /** Coalesced push of the status to every window's settings panel. */
    private changed (): void {
        if (this.statusTimer) {
            return
        }
        this.statusTimer = setTimeout(() => {
            this.statusTimer = null
            this.deps.broadcast('remote:status-changed', this.status())
        }, 100)
    }

    status (): RemoteStatus {
        const host = this.host
        const listeners = host?.listening() ?? []
        const port = host?.port ? host.port : this.config.port
        const message = this.state === 'listening' && this.bindErrors.length
            ? `Not listening on: ${this.bindErrors.join('; ')} — retrying`
            : this.message
        const approved = new Set(this.config.approvedNetworks)
        const creds = this.deps.credentials()
        return {
            enabled: this.config.enabled,
            state: this.state,
            message,
            port,
            setupPort: listeners.find(l => l.setupPort)?.setupPort ?? null,
            endpoints: endpointsFor(listeners, this.tailnetTls),
            networks: this.candidates.map(c => ({ ...c, approved: approved.has(c.key) })),
            account: { username: creds.username(), set: creds.isSet(), changedAt: creds.changedAt() },
            loginLockedUntil: this.gate?.globalLockedUntil() ?? null,
            caNotice: this.caNotice,
            ca: this.ca ? { fingerprint: fingerprint(this.ca.certPem), path: this.ca.certPath } : null,
            tlsNames: this.tailnetTls?.names ?? [],
            tlsValidTo: this.tailnetTls?.validTo ?? null,
            tlsProblem: this.tlsProblem,
            mirroring: !!host?.mirrorsActive,
            devices: this.deps.devices().list(),
            connected: host?.connectedClients() ?? [],
        }
    }

    /** Status including a fresh network scan (settings panel open). */
    async statusFresh (): Promise<RemoteStatus> {
        if (!this.host) {
            await this.detect()
        }
        if (!this.ca && this.config.enabled) {
            try {
                this.ca = this.loadCa(false)
            } catch { /* reported when starting */ }
        }
        return this.status()
    }
}

export function defaultCaDir (home = os.homedir()): string {
    return path.join(home, '.glanceterm', 'remote-ca')
}
