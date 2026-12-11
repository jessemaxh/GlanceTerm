import * as os from 'os'
import * as path from 'path'

import { ConnectedClient, ListenAddress, ListenerTls, RemoteHost, WebAsset } from './remoteHost'
import { DeviceStore, FailureLimiter, PublicDevice } from './devices'
import { CredentialStore, LoginGate, LoginGateOptions } from './credentials'
import {
    detectLocalNetworks, endpointsFor, loadTls, NetworkCandidate, RemoteEndpoint, sameAddressSet,
    servableFrom, ServableAddress, TlsLookup, TlsMaterial,
} from './network'
import { fingerprint, IssuedCert, issueLeaf, LEAF_RENEW_MS, LocalCaFiles, loadOrCreateCa } from './localCa'
import { RemoteTab } from './protocol'
import { PtyObserver } from './resizeRouting'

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
    tlsNames: string[]
    tlsValidTo: number | null
    tlsProblem: string | null
    /** True while PTY output is being mirrored (≥ 1 logged-in device). */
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
 *   - Networks: only owner-approved networks get a listener; new networks
 *     are listed but not served until approved. Re-checked every 30 s.
 *   - TLS: every listener is HTTPS. A name-constrained local CA (created on
 *     first enable) issues one leaf for the served IPs; the leaf is
 *     re-issued when that set changes or nears expiry, the CA stays. The
 *     Tailscale listener uses the tailnet certificate instead, if present.
 *   - Lifetimes: the host lives while the setting is on; address changes
 *     only open/close listeners (M4). Mirrors + resize arbitration run only
 *     while at least one device is logged in (M5).
 */
export class RemoteService {
    private config: RemoteConfig = sanitizeConfig({})
    private host: RemoteHost | null = null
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
    private mirroring = false
    private busy: Promise<void> = Promise.resolve()

    constructor (private deps: RemoteServiceDeps) { }

    private now (): number {
        return (this.deps.now ?? Date.now)()
    }

    private loginGate (): LoginGate {
        this.gate ??= new LoginGate(this.deps.credentials(), this.deps.loginGate)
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
                this.busy = this.busy.then(() => this.checkAddresses(this.generation, false))
            }
            return this.busy
        }
        return this.restart()
    }

    async setPassword (username: string, password: string): Promise<RemoteStatus> {
        await this.deps.credentials().set(username, password)
        // A new password signs out every device and lifts any lockout.
        if (this.host) {
            this.host.revokeAll()
        } else {
            this.deps.devices().revokeAll()
        }
        this.loginGate().unlock()
        this.updateMirroring()
        if (this.config.enabled && this.state === 'no-password') {
            await this.restart()
        }
        this.changed()
        return this.status()
    }

    unlockLogin (): RemoteStatus {
        this.loginGate().unlock()
        this.changed()
        return this.status()
    }

    async regenerateCa (): Promise<RemoteStatus> {
        this.ca = loadOrCreateCa(this.deps.caDir, true, this.now())
        this.leaf = null
        if (this.host) {
            this.ensureLeaf()
            this.host.refreshTls()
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

    seed (items: unknown): void {
        if (!Array.isArray(items) || !this.host) {
            return
        }
        for (const it of items) {
            if (typeof it?.ptyId === 'string' && typeof it.data === 'string' && it.data.length < 8 * 1024 * 1024) {
                this.host.seedPty(it.ptyId, it.data)
            }
        }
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
        this.busy = this.busy.then(async () => {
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
        return this.busy
    }

    async shutdown (): Promise<void> {
        this.generation++
        await this.busy
        await this.stopHost()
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
        this.ca = loadOrCreateCa(this.deps.caDir, false, this.now())
        this.ensureLeaf()
        const host = new RemoteHost({
            backend: {
                exists: id => this.deps.ptys.exists(id),
                write: (id, data) => this.deps.ptys.write(id, data),
                resize: (id, cols, rows) => this.deps.ptys.applySize(id, cols, rows),
            },
            devices: this.deps.devices(),
            login: this.loginGate(),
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
        })
        this.setState('starting', '')
        const failed = await host.start()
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
        if (reschedule) {
            this.schedule(gen)
        }
    }

    /** Mirror PTYs iff at least one device is logged in (see class doc). */
    private updateMirroring (): void {
        const host = this.host
        const want = !!host && this.deps.devices().active().length > 0
        if (want === this.mirroring || !host) {
            if (!host) {
                this.mirroring = false
            }
            return
        }
        this.mirroring = want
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
            // Renderers answer with `remote:seed` (their serialized screens).
            this.deps.broadcast('remote:request-seed')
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
        this.mirroring = false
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
                this.busy = this.busy.then(() => this.checkAddresses(gen))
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
            ca: this.ca ? { fingerprint: fingerprint(this.ca.certPem), path: this.ca.certPath } : null,
            tlsNames: this.tailnetTls?.names ?? [],
            tlsValidTo: this.tailnetTls?.validTo ?? null,
            tlsProblem: this.tlsProblem,
            mirroring: this.mirroring,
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
            this.ca = loadOrCreateCa(this.deps.caDir, false, this.now())
        }
        return this.status()
    }
}

export function defaultCaDir (home = os.homedir()): string {
    return path.join(home, '.glanceterm', 'remote-ca')
}
