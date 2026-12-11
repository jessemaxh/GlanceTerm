import * as os from 'os'
import * as path from 'path'
import { ipcMain, WebContents } from 'electron'

import { PTYManager } from '../pty'
import { ConnectedClient, RemoteHost } from './remoteHost'
import { DeviceStore, FailureLimiter, PairingManager, PublicDevice } from './pairing'
import { fetchTailscaleCert, findTailscaleAddress, loadTls, TlsMaterial } from './network'
import { RemoteTab } from './protocol'
import { webAssets } from './webAssets'

export interface RemoteConfig {
    enabled: boolean
    port: number
    tlsCertPath: string
    tlsKeyPath: string
}

export type RemoteState = 'off' | 'starting' | 'listening' | 'no-tailscale' | 'error'

export interface RemoteStatus {
    enabled: boolean
    state: RemoteState
    message: string
    address: string | null
    port: number
    urls: string[]
    secure: boolean
    tlsNames: string[]
    tlsValidTo: number | null
    tlsProblem: string | null
    pairing: { code: string, expiresAt: number } | null
    pairingLockedUntil: number | null
    devices: PublicDevice[]
    connected: ConnectedClient[]
}

const RETRY_MS = 30_000

function sanitizeConfig (raw: any): RemoteConfig {
    const port = Number(raw?.port)
    return {
        enabled: raw?.enabled === true,
        port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 7681,
        tlsCertPath: typeof raw?.tlsCertPath === 'string' ? raw.tlsCertPath.trim() : '',
        tlsKeyPath: typeof raw?.tlsKeyPath === 'string' ? raw.tlsKeyPath.trim() : '',
    }
}

/**
 * Main-process owner of remote access. Inert until a renderer sends
 * `remote:configure` with `enabled: true` (the setting is off by default):
 * until then there is no server, no headless terminal and the PTY layer's
 * observer stays null, so resizes go straight to the PTY as before.
 */
export class RemoteController {
    private config: RemoteConfig = sanitizeConfig({})
    private host: RemoteHost | null = null
    private state: RemoteState = 'off'
    private message = ''
    private address: string | null = null
    private tlsProblem: string | null = null
    private tls: TlsMaterial | null = null
    private timer: ReturnType<typeof setTimeout> | null = null
    private generation = 0
    private tabCache = new Map<number, RemoteTab[]>()
    private trackedSenders = new Set<number>()
    private devices: DeviceStore | null = null
    private pairing = new PairingManager()
    private limiter = new FailureLimiter()
    private statusTimer: ReturnType<typeof setTimeout> | null = null

    constructor (private ptys: PTYManager, private broadcast: (event: string, ...args: any[]) => void) {
        ipcMain.on('remote:configure', (_e, raw) => this.configure(sanitizeConfig(raw)))
        ipcMain.on('remote:tabs', (e, tabs) => this.onTabs(e.sender, tabs))
        ipcMain.handle('remote:status', () => this.status())
        ipcMain.handle('remote:new-code', () => {
            this.pairing.generate()
            this.changed()
            return this.status()
        })
        ipcMain.handle('remote:cancel-code', () => {
            this.pairing.cancel()
            this.changed()
            return this.status()
        })
        ipcMain.handle('remote:revoke', (_e, id: string) => {
            if (this.host) {
                this.host.revokeDevice(String(id))
            } else {
                this.deviceStore().revoke(String(id))
            }
            this.changed()
            return this.status()
        })
        ipcMain.handle('remote:fetch-cert', async () => {
            const result = await fetchTailscaleCert()
            if (result.ok && this.config.enabled) {
                await this.restart()
            }
            return { ...result, status: this.status() }
        })
    }

    private deviceStore (): DeviceStore {
        // Respects HOME (os.homedir), alongside the other ~/.glanceterm state.
        this.devices ??= new DeviceStore(path.join(os.homedir(), '.glanceterm', 'remote-devices.json'))
        return this.devices
    }

    private configure (cfg: RemoteConfig): void {
        const prev = this.config
        this.config = cfg
        if (JSON.stringify(prev) === JSON.stringify(cfg) && (cfg.enabled ? this.state !== 'off' : this.state === 'off')) {
            return
        }
        void this.restart()
    }

    private async restart (): Promise<void> {
        const gen = ++this.generation
        await this.stopHost()
        if (gen !== this.generation) {
            return
        }
        if (!this.config.enabled) {
            this.setState('off', '')
            return
        }
        await this.tryStart(gen)
    }

    private async tryStart (gen: number): Promise<void> {
        this.clearTimer()
        const address = findTailscaleAddress()
        if (!address) {
            this.setState('no-tailscale', 'No Tailscale address found on this Mac — start Tailscale; retrying every 30 s')
            this.schedule(gen, () => this.tryStart(gen))
            return
        }
        const { tls, problem } = loadTls(this.config.tlsCertPath, this.config.tlsKeyPath)
        this.tlsProblem = problem
        const host = new RemoteHost({
            backend: {
                exists: id => this.ptys.exists(id),
                write: (id, data) => this.ptys.write(id, data),
                resize: (id, cols, rows) => this.ptys.applySize(id, cols, rows),
            },
            devices: this.deviceStore(),
            pairing: this.pairing,
            limiter: this.limiter,
            assets: webAssets(),
            bindAddress: address,
            port: this.config.port,
            tls,
            hostName: os.hostname().replace(/\.local$/, ''),
            onChange: () => this.changed(),
        })
        this.setState('starting', '')
        try {
            await host.start()
        } catch (e: any) {
            if (gen !== this.generation) {
                return
            }
            const msg = e?.code === 'EADDRINUSE' ? `Port ${this.config.port} is already in use` : `Could not start: ${e?.message ?? e}`
            this.setState('error', `${msg} — retrying every 30 s`)
            this.schedule(gen, () => this.tryStart(gen))
            return
        }
        if (gen !== this.generation) {
            await host.stop()
            return
        }
        this.host = host
        this.address = address
        this.tls = tls
        for (const p of this.ptys.list()) {
            host.trackPty(p.id, p.cols, p.rows)
        }
        for (const [source, tabs] of this.tabCache) {
            host.setTabs(source, tabs)
        }
        this.ptys.setObserver({
            onPtySpawn: (id, cols, rows) => host.trackPty(id, cols, rows),
            onPtyData: (id, data) => host.onPtyData(id, data),
            onPtyExit: id => host.onPtyExit(id),
            reportMiniSize: (id, cols, rows) => host.reportMiniSize(id, cols, rows),
        })
        this.setState('listening', '')
        // Tailscale may go down / change address; follow it.
        this.schedule(gen, () => this.checkAddress(gen))
    }

    private async checkAddress (gen: number): Promise<void> {
        if (gen !== this.generation) {
            return
        }
        if (findTailscaleAddress() !== this.address) {
            await this.restart()
            return
        }
        this.schedule(gen, () => this.checkAddress(gen))
    }

    private async stopHost (): Promise<void> {
        this.clearTimer()
        // Observer off FIRST: from here on renderer resizes go straight to
        // the PTY again; host.stop() then restores every PTY to the mini size.
        this.ptys.setObserver(null)
        const host = this.host
        this.host = null
        this.address = null
        this.tls = null
        if (host) {
            await host.stop()
        }
    }

    private schedule (gen: number, fn: () => Promise<void>): void {
        this.clearTimer()
        this.timer = setTimeout(() => {
            if (gen === this.generation) {
                void fn()
            }
        }, RETRY_MS)
    }

    private clearTimer (): void {
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
    }

    private onTabs (sender: WebContents, tabs: RemoteTab[]): void {
        const id = sender.id
        if (!Array.isArray(tabs)) {
            return
        }
        this.tabCache.set(id, tabs)
        this.host?.setTabs(id, tabs)
        if (!this.trackedSenders.has(id)) {
            this.trackedSenders.add(id)
            sender.once('destroyed', () => {
                this.trackedSenders.delete(id)
                this.tabCache.delete(id)
                this.host?.removeTabSource(id)
            })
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
            this.broadcast('remote:status-changed', this.status())
        }, 100)
    }

    status (): RemoteStatus {
        const host = this.host
        const tls = host ? this.tls : null
        const port = host?.port ?? this.config.port
        const urls = !host || !this.address ? [] : tls?.names.length
            ? tls.names.filter(n => !n.startsWith('*')).map(n => `https://${n}:${port}/`)
            : [`http://${this.address}:${port}/`]
        return {
            enabled: this.config.enabled,
            state: this.state,
            message: this.message,
            address: this.address,
            port,
            urls,
            secure: !!host?.secure,
            tlsNames: tls?.names ?? [],
            tlsValidTo: tls?.validTo ?? null,
            tlsProblem: this.tlsProblem,
            pairing: this.config.enabled ? this.pairing.current() : null,
            pairingLockedUntil: this.pairing.lockedUntilMs(),
            devices: this.deviceStore().list(),
            connected: host?.connectedClients() ?? [],
        }
    }
}
