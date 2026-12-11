import * as os from 'os'

import { ConnectedClient, RemoteHost, WebAsset } from './remoteHost'
import { DeviceStore, FailureLimiter, PairingManager, PublicDevice } from './pairing'
import { endpointsFor, findServableAddresses, loadTls, RemoteEndpoint, sameAddressSet, ServableAddress, TlsLookup, TlsMaterial } from './network'
import { RemoteTab } from './protocol'
import { PtyObserver } from './resizeRouting'

export interface RemoteConfig {
    enabled: boolean
    port: number
    tlsCertPath: string
    tlsKeyPath: string
}

export type RemoteState = 'off' | 'starting' | 'listening' | 'no-lan-address' | 'error'

export interface RemoteStatus {
    enabled: boolean
    state: RemoteState
    message: string
    port: number
    /** Every URL a browser can use: one per LAN address (HTTP), and for
     *  Tailscale either the IP (HTTP) or, with a tailnet certificate, its
     *  DNS name (HTTPS). */
    endpoints: RemoteEndpoint[]
    secure: boolean
    tlsNames: string[]
    tlsValidTo: number | null
    tlsProblem: string | null
    pairing: { code: string, expiresAt: number } | null
    pairingLockedUntil: number | null
    /** True while PTY output is being mirrored (≥ 1 paired device). */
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
    assets: () => Record<string, WebAsset>
    findAddresses?: () => ServableAddress[]
    loadTls?: (certPath: string, keyPath: string) => TlsLookup
    hostName?: string
    retryMs?: number
    /** Tests: bind loopback addresses and accept `localhost`. */
    allowLoopback?: boolean
}

export function sanitizeConfig (raw: unknown): RemoteConfig {
    const r = (raw ?? {}) as Record<string, unknown>
    const port = Number(r.port)
    return {
        enabled: r.enabled === true,
        port: Number.isInteger(port) && (port === 0 || port >= 1024 && port <= 65535) ? port : 7681,
        tlsCertPath: typeof r.tlsCertPath === 'string' ? r.tlsCertPath.trim() : '',
        tlsKeyPath: typeof r.tlsKeyPath === 'string' ? r.tlsKeyPath.trim() : '',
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
 * Lifetimes, deliberately decoupled:
 *   - host (HTTP server + pairing + mirrors): exists while the setting is on.
 *   - listeners: follow the Mac's private addresses; a Wi-Fi drop closes
 *     them but keeps the host, so screen state survives sleep/wake (M4).
 *   - mirrors + resize arbitration (the PTY observer): only while at least
 *     one device is paired (M5). With nothing paired nobody can view a PTY,
 *     so no byte is parsed on the main thread. When the first device pairs,
 *     mirrors are created for the existing PTYs and the renderers are asked
 *     to seed them with their own (complete) screen, so the first browser
 *     never sees a blank terminal.
 */
export class RemoteService {
    private config: RemoteConfig = sanitizeConfig({})
    private host: RemoteHost | null = null
    private state: RemoteState = 'off'
    private message = ''
    private addresses: ServableAddress[] = []
    private bindErrors: string[] = []
    private tlsProblem: string | null = null
    private tls: TlsMaterial | null = null
    private timer: ReturnType<typeof setTimeout> | null = null
    private generation = 0
    private tabCache = new Map<number, RemoteTab[]>()
    private pairing = new PairingManager()
    private limiter = new FailureLimiter()
    private statusTimer: ReturnType<typeof setTimeout> | null = null
    private mirroring = false
    private busy: Promise<void> = Promise.resolve()

    constructor (private deps: RemoteServiceDeps) { }

    // ─── commands (from IPC) ──────────────────────────────────────────────

    configure (raw: unknown): Promise<void> {
        const cfg = sanitizeConfig(raw)
        const prev = this.config
        this.config = cfg
        if (JSON.stringify(prev) === JSON.stringify(cfg) && (cfg.enabled ? this.state !== 'off' : this.state === 'off')) {
            return this.busy
        }
        return this.restart()
    }

    newCode (): RemoteStatus {
        this.pairing.generate()
        this.changed()
        return this.status()
    }

    cancelCode (): RemoteStatus {
        this.pairing.cancel()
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

    /** Test hook: run the 30 s address recheck now. */
    recheckNow (): Promise<void> {
        return this.checkAddresses(this.generation)
    }

    get hostForTests (): RemoteHost | null {
        return this.host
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

    private findAddresses (): ServableAddress[] {
        return (this.deps.findAddresses ?? findServableAddresses)()
    }

    private async start (gen: number): Promise<void> {
        const addresses = this.findAddresses()
        const { tls, problem } = (this.deps.loadTls ?? loadTls)(this.config.tlsCertPath, this.config.tlsKeyPath)
        this.tlsProblem = problem
        const host = new RemoteHost({
            backend: {
                exists: id => this.deps.ptys.exists(id),
                write: (id, data) => this.deps.ptys.write(id, data),
                resize: (id, cols, rows) => this.deps.ptys.applySize(id, cols, rows),
            },
            devices: this.deps.devices(),
            pairing: this.pairing,
            limiter: this.limiter,
            assets: this.deps.assets(),
            addresses,
            port: this.config.port,
            tls,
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
        this.tls = tls
        for (const [source, tabs] of this.tabCache) {
            host.setTabs(source, tabs)
        }
        this.applyListenResult(addresses, failed)
        this.updateMirroring()
        // Wi-Fi switch, DHCP renew, Tailscale up/down: follow the addresses.
        this.schedule(gen)
    }

    private applyListenResult (addresses: ServableAddress[], failed: { address: string, error: Error }[]): void {
        const host = this.host
        if (!host) {
            return
        }
        this.addresses = addresses
        this.bindErrors = failed.map(f => describeBindError(f.address, this.config.port, f.error))
        if (host.listening().length) {
            this.setState('listening', '')
        } else if (!addresses.length) {
            this.setState('no-lan-address', 'No private network address on this Mac (Wi-Fi / Ethernet / Tailscale) — waiting for one')
        } else {
            this.setState('error', `Could not listen: ${this.bindErrors.join('; ')} — retrying every 30 s`)
        }
    }

    private async checkAddresses (gen: number): Promise<void> {
        const host = this.host
        if (gen !== this.generation || !host) {
            return
        }
        const next = this.findAddresses()
        if (!sameAddressSet(next, this.addresses) || this.bindErrors.length) {
            // Listeners only: the host, its mirrors and every paired
            // device's state survive an address change or a total outage.
            const failed = await host.setAddresses(next)
            if (gen !== this.generation || this.host !== host) {
                return
            }
            this.applyListenResult(next, failed)
        }
        this.schedule(gen)
    }

    /** Mirror PTYs iff at least one device is paired (see class doc). */
    private updateMirroring (): void {
        const host = this.host
        const want = !!host && this.deps.devices().list().length > 0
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
        this.addresses = []
        this.bindErrors = []
        this.tls = null
        if (host) {
            await host.stop()
        }
    }

    private schedule (gen: number): void {
        this.clearTimer()
        this.timer = setTimeout(() => {
            if (gen === this.generation) {
                void this.checkAddresses(gen)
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
        const tls = host ? this.tls : null
        const port = host?.port ? host.port : this.config.port
        const message = this.state === 'listening' && this.bindErrors.length
            ? `Not listening on: ${this.bindErrors.join('; ')} — retrying`
            : this.message
        return {
            enabled: this.config.enabled,
            state: this.state,
            message,
            port,
            endpoints: host ? endpointsFor(host.listening(), tls) : [],
            secure: !!host?.secure,
            tlsNames: tls?.names ?? [],
            tlsValidTo: tls?.validTo ?? null,
            tlsProblem: this.tlsProblem,
            pairing: this.config.enabled ? this.pairing.current() : null,
            pairingLockedUntil: this.pairing.lockedUntilMs(),
            mirroring: this.mirroring,
            devices: this.deps.devices().list(),
            connected: host?.connectedClients() ?? [],
        }
    }
}
