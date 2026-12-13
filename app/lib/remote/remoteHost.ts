import * as crypto from 'crypto'
import * as http from 'http'
import * as https from 'https'
import type { Duplex } from 'stream'
import { WebSocketServer, WebSocket } from 'ws'

import { CloseCode, ClientMessage, HostMessage, RemoteTab, RemoteTabWithWindow } from './protocol'
import { ApprovalPrompt, LoginApprovals } from './approvals'
import { DeviceStore, FailureLimiter, PublicDevice } from './devices'
import { peerAllowed } from './network'
import { normalizeIp, resolvePeerName } from './peerName'
import { TabActions, TabCreationGuard } from './tabActions'
import { MirrorOptions, PtyMirror, StreamEvent } from './screenMirror'
import { SizeArbiter } from './sizeArbiter'

/** What the host needs from the PTY layer (PTYManager in production, a fake
 *  in tests). */
export interface PtyBackend {
    exists: (id: string) => boolean
    write: (id: string, data: Buffer) => void
    /** Apply an actual PTY size (bypassing the mini's report). */
    resize: (id: string, cols: number, rows: number) => void
}

export interface WebAsset {
    type: string
    body: string | Buffer
}

export interface RemoteHostOptions {
    backend: PtyBackend
    devices: DeviceStore
    /** Username + password check with brute-force protection (LoginGate). */
    login: { attempt: (ip: string, username: unknown, password: unknown) => Promise<'ok' | 'fail'> }
    /** Ask the owner on the Mac about a device that isn't on file yet. */
    approve: ApprovalPrompt
    limiter?: FailureLimiter
    assets: Record<string, WebAsset>
    /** Addresses to listen on — one listener each, never a wildcard.
     *  Production passes the owner-approved networks' addresses (see
     *  network.servableFrom); tests pass loopback. Change later with
     *  `setAddresses`. */
    addresses: ListenAddress[]
    /** Same port on every address. 0 = ephemeral (tests): the first
     *  listener picks one and the rest reuse it. */
    port: number
    /** Certificate for a listener (local-CA leaf, or the tailnet cert on
     *  the Tailscale listener). null = plain HTTP — only tests do that;
     *  production always returns one. Re-read by `refreshTls()`. */
    tlsFor?: (a: ListenAddress) => ListenerTls | null
    /** PEM of the local CA (public part), served at /ca.crt for install. */
    caCertPem?: () => string | null
    /** Also open a plain-HTTP setup listener on this port per address. It
     *  serves ONLY the setup page and /ca.crt — never the app or API. */
    setupPort?: number
    /** Tests only: also accept a `localhost` Host header. */
    allowLoopback?: boolean
    /** Display name of this machine (shown in the web app). */
    hostName?: string
    /** Computer-name lookup for a device's IP (default: mDNS / MagicDNS,
     *  see peerName.ts). Tests stub it. */
    peerName?: (ip: string) => Promise<string | null>
    mirror?: MirrorOptions
    /** Something user-visible changed (clients, devices) — refresh settings. */
    onChange?: () => void
    /** The grid the Mac's renderer must draw for a PTY (its actual size
     *  whenever that differs from the Mac's own size), or null. */
    onEffectiveSize?: (id: string, size: { cols: number, rows: number } | null) => void
    /** A browser sent a bare ESC to this PTY — the sidebar can't see remote
     *  input otherwise. Only the PTY id, never what was typed. */
    onEscInput?: (id: string) => void
    /** Clock (tests). */
    now?: () => number
    /** New / close tab from the browser (renderer round-trip). Absent →
     *  those requests are refused. */
    tabActions?: TabActions
    /** Override the runaway guard (tests). */
    tabGuard?: TabCreationGuard
    /** Ask the Mac's renderers for their serialized screens (cold mirrors);
     *  they answer through `seedPty(…, seedId)`. */
    requestSeed?: (seedId: number) => void
    /** A cold mirror nobody seeded by then is served without history. */
    seedTimeoutMs?: number
    /** How long mirrors outlive the last connected client (see
     *  MIRROR_GRACE_MS). */
    mirrorGraceMs?: number
}

/**
 * Mirrors (headless xterm per PTY) exist only while a client is connected:
 * with remote access on but nobody connected, PTY output costs nothing
 * beyond a map lookup. After the last client leaves they are kept this long
 * so a reconnect after a network blip, a tab switch on the phone or a short
 * sleep resumes from its seq instead of re-seeding; a sleeping laptop is
 * noticed by the 20 s ping (≤ 40 s), so 60 s covers that too.
 */
export const MIRROR_GRACE_MS = 60_000
/** Renderers answer a seed request within milliseconds; this only bounds
 *  how long a browser waits when a window can't answer at all. */
export const SEED_TIMEOUT_MS = 3_000

/** Request path without query/fragment, parsed without `new URL` (which
 *  throws on inputs like `//%`). Non-origin-form targets → ''. */
export function requestPath (url: string | undefined): string {
    if (typeof url !== 'string' || !url.startsWith('/')) {
        return ''
    }
    const end = url.search(/[?#]/)
    return end === -1 ? url : url.slice(0, end)
}

export interface ListenAddress {
    address: string
    kind: 'lan' | 'tailscale' | 'loopback'
    iface?: string
    label?: string
    networkKey?: string
    /** CIDRs a connection's source must be in (network.peerAllowed).
     *  Undefined = no filter — loopback tests only. */
    peers?: string[]
}

export interface ListenerTls {
    cert: string | Buffer
    key: string | Buffer
    /** DNS names in the cert (tailnet cert) the Host header may use. */
    names?: string[]
}

export interface ListenerInfo extends ListenAddress {
    port: number
    secure: boolean
    /** Port of the plain-HTTP setup page, if it is open. */
    setupPort: number | null
}

interface Listener extends ListenerInfo {
    server: http.Server | https.Server
    names: string[]
    setup: http.Server | null
    /** Every raw TCP socket, including ones handed off by an upgrade —
     *  `closeAllConnections` doesn't cover those, and an open one would keep
     *  `server.close()` from ever completing. */
    sockets: Set<import('net').Socket>
}

export interface ConnectedClient {
    deviceId: string
    name: string
    visible: boolean
    pty: string | null
}

interface Client {
    id: string
    ws: WebSocket
    device: PublicDevice
    ip: string
    /** Local address of the listener this socket came in on. */
    listener: string
    visible: boolean
    pty: string | null
    /** Bumped on every open/close so a slow snapshot for an old open is dropped. */
    openGen: number
    /** True once this client has its snapshot and receives live events. */
    live: boolean
    alive: boolean
}

const SUBPROTOCOL = 'glanceterm.v1'
const AUTH_PREFIX = 'auth.'
const MAX_INPUT = 64 * 1024
const MAX_BUFFERED = 8 * 1024 * 1024
const MAX_BODY = 4 * 1024
/** Per listener (net.Server.maxConnections). */
export const MAX_CONNECTIONS = 128
/** Per source address, across all listeners. */
export const MAX_PER_IP = 16
export const LOGIN_FAILED = 'Login failed. Check the username and password set in GlanceTerm → Remote Access on the Mac. After repeated failures logins pause for a while.'
/** Right password, but the Mac won't ask again right now. */
const NOT_ASKED = 'This Mac is not accepting new devices from this address right now (a request was just refused, or there were too many). Try again in a few minutes.'

function bearerToken (req: http.IncomingMessage): string | null {
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))
    return m ? m[1] : null
}

interface DeviceLogin { device: PublicDevice, token: string }

export class RemoteHost {
    private listeners = new Map<string, Listener>()
    private wss: WebSocketServer | null = null
    private clients = new Map<string, Client>()
    private mirrors = new Map<string, PtyMirror>()
    private arbiter: SizeArbiter
    private tabSources = new Map<number, RemoteTab[]>()
    private tabsJson = '[]'
    private pingTimer: ReturnType<typeof setInterval> | null = null
    private limiter: FailureLimiter
    private boundPort = 0
    private running = false
    private perIpSockets = new Map<string, number>()
    private tabGuard: TabCreationGuard
    private approvals: LoginApprovals<DeviceLogin>
    /** Actual size of every known PTY (mirrors are created from it). */
    private ptySizes = new Map<string, { cols: number, rows: number }>()
    /** True while mirrors run (a client is connected, or within the grace). */
    private mirrorsOn = false
    /** Current seed request; replies to an older one are ignored. */
    private seedId = 0
    private seedTimer: ReturnType<typeof setTimeout> | null = null
    private idleTimer: ReturnType<typeof setTimeout> | null = null

    constructor (private opts: RemoteHostOptions) {
        this.limiter = opts.limiter ?? new FailureLimiter()
        this.tabGuard = opts.tabGuard ?? new TabCreationGuard(20, 1000, opts.now)
        this.approvals = new LoginApprovals(opts.approve, opts.peerName ?? resolvePeerName, opts.now)
        this.arbiter = new SizeArbiter((id, size) => this.applySize(id, size.cols, size.rows), {
            now: opts.now,
            onCap: (id, cap) => {
                try {
                    this.opts.onEffectiveSize?.(id, cap)
                } catch { /* never let the renderer notification break arbitration */ }
            },
        })
    }

    get port (): number {
        return this.boundPort
    }

    /** True if at least one listener serves HTTPS. */
    get secure (): boolean {
        return [...this.listeners.values()].some(l => l.secure)
    }

    listening (): ListenerInfo[] {
        return [...this.listeners.values()].map(({ server: _s, sockets: _k, names: _n, setup: _u, ...info }) => info)
    }

    // ─── lifecycle ────────────────────────────────────────────────────────

    /**
     * Start the host. Listener failures (no address right now, port taken)
     * are returned, not thrown: the host — and with it the PTY mirrors —
     * stays alive and `setAddresses` is retried later, so a Wi-Fi drop never
     * throws away screen state (M4).
     */
    async start (): Promise<{ address: string, error: Error }[]> {
        this.running = true
        this.wss = new WebSocketServer({
            noServer: true,
            maxPayload: 256 * 1024,
            handleProtocols: (protocols: Set<string>) => protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false,
        })
        this.pingTimer = setInterval(() => this.pingAll(), 20_000)
        return this.setAddresses(this.opts.addresses)
    }

    /**
     * Converge the listeners on `addresses`: close the ones that vanished
     * (dropping their sockets) and open new ones. Returns the addresses that
     * could not be bound.
     */
    async setAddresses (addresses: ListenAddress[]): Promise<{ address: string, error: Error }[]> {
        const wanted = new Map(addresses.map(a => [a.address, a]))
        for (const [address, l] of [...this.listeners]) {
            const w = wanted.get(address)
            if (!w || w.kind !== l.kind) {
                await this.closeListener(l)
            }
        }
        const failed: { address: string, error: Error }[] = []
        for (const a of addresses) {
            if (this.listeners.has(a.address) || !this.running) {
                continue
            }
            try {
                await this.openListener(a)
            } catch (error: any) {
                failed.push({ address: a.address, error })
            }
        }
        this.opts.onChange?.()
        return failed
    }

    private openListener (a: ListenAddress): Promise<void> {
        const tls = this.opts.tlsFor?.(a) ?? null
        const secure = !!tls
        const port = this.opts.port || this.boundPort
        let listener: Listener | null = null
        const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
            if (!listener) {
                res.destroy()
                return
            }
            const fail = () => {
                try {
                    if (!res.headersSent) {
                        this.json(res, 500, { error: 'internal error' })
                    } else {
                        res.destroy()
                    }
                } catch {
                    res.destroy()
                }
            }
            try {
                this.handleRequest(listener, req, res).catch(fail)
            } catch {
                fail()
            }
        }
        const server = tls
            ? https.createServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' }, handler)
            : http.createServer(handler)
        this.limitServer(server)
        const sockets = new Set<import('net').Socket>()
        server.on('connection', (sock: import('net').Socket) => this.admit(sock, a, sockets))
        server.on('clientError', (_err, sock) => sock.destroy())
        server.on('upgrade', (req, socket: Duplex, head) => {
            // A raw socket no longer has the HTTP server's error handler.
            socket.on('error', () => socket.destroy())
            try {
                if (!listener) {
                    throw new Error('listener not ready')
                }
                this.handleUpgrade(listener, req, socket, head)
            } catch {
                socket.destroy()
            }
        })
        return new Promise((resolve, reject) => {
            server.once('error', reject)
            server.listen(port, a.address, () => {
                server.off('error', reject)
                // Never let a late socket error (address yanked by the OS)
                // become an uncaught exception in the main process; the
                // controller's address recheck closes the listener.
                server.on('error', () => { /* ignore */ })
                const addr = server.address()
                const bound = typeof addr === 'object' && addr ? addr.port : port
                this.boundPort ||= bound
                listener = { ...a, port: bound, secure, server, sockets, names: (tls?.names ?? []).map(n => n.toLowerCase()), setup: null, setupPort: null }
                this.listeners.set(a.address, listener)
                const l = listener
                this.openSetup(l).finally(() => resolve())
            })
        })
    }

    /** Connection limits shared by every listener (setup included). */
    private limitServer (server: http.Server | https.Server): void {
        server.maxConnections = MAX_CONNECTIONS
        server.headersTimeout = 10_000
        server.requestTimeout = 15_000
        server.keepAliveTimeout = 5_000
        server.timeout = 120_000
    }

    /**
     * Gate every raw TCP connection before TLS / HTTP: the source must be in
     * the listener's approved subnet(s), and one address may hold at most
     * MAX_PER_IP sockets across all listeners.
     */
    private admit (sock: import('net').Socket, a: ListenAddress, sockets: Set<import('net').Socket>): void {
        const remote = sock.remoteAddress ?? ''
        if (!peerAllowed(remote, a.peers)) {
            sock.destroy()
            return
        }
        const n = this.perIpSockets.get(remote) ?? 0
        if (n >= MAX_PER_IP) {
            sock.destroy()
            return
        }
        this.perIpSockets.set(remote, n + 1)
        sockets.add(sock)
        sock.once('close', () => {
            sockets.delete(sock)
            const left = (this.perIpSockets.get(remote) ?? 1) - 1
            if (left <= 0) {
                this.perIpSockets.delete(remote)
            } else {
                this.perIpSockets.set(remote, left)
            }
        })
    }

    /**
     * Plain-HTTP setup page next to an HTTPS listener: explains to use
     * https:// and offers the CA certificate. Never the app or the API. A
     * bind failure here is not fatal (the HTTPS page has the same download).
     */
    private openSetup (l: Listener): Promise<void> {
        const port = this.opts.setupPort
        if (!port || !l.secure) {
            return Promise.resolve()
        }
        const server = http.createServer((req, res) => {
            try {
                this.handleSetup(l, req, res)
            } catch {
                res.destroy()
            }
        })
        this.limitServer(server)
        server.on('connection', (sock: import('net').Socket) => this.admit(sock, l, l.sockets))
        server.on('clientError', (_err, sock) => sock.destroy())
        server.on('upgrade', (_req, socket: Duplex) => socket.destroy())
        return new Promise(resolve => {
            server.once('error', () => resolve())
            server.listen(port, l.address, () => {
                server.on('error', () => { /* ignore */ })
                const addr = server.address()
                l.setup = server
                l.setupPort = typeof addr === 'object' && addr ? addr.port : port
                resolve()
            })
        })
    }

    private handleSetup (l: Listener, req: http.IncomingMessage, res: http.ServerResponse): void {
        const port = l.setupPort ?? 0
        if (!this.hostAllowed(l, req.headers.host, port, false)) {
            res.writeHead(421, { 'Content-Type': 'text/plain' })
            res.end('Misdirected request')
            return
        }
        const p = requestPath(req.url)
        const headers = { ...this.securityHeaders(req), 'Cache-Control': 'no-store' }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, headers)
            res.end()
            return
        }
        if (p === '/ca.crt') {
            this.sendCa(req, res)
            return
        }
        if (p === '/' || p === '/index.html') {
            const page = this.opts.assets['/setup.html'] as WebAsset | undefined
            const body = String(page?.body ?? 'Use https://').replace(/__HTTPS_URL__/g, `https://${l.address}:${l.port}/`)
            res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' })
            res.end(req.method === 'HEAD' ? undefined : body)
            return
        }
        if (p === '/setup.css') {
            const css = this.opts.assets['/style.css'] as WebAsset | undefined
            res.writeHead(css ? 200 : 404, { ...headers, 'Content-Type': 'text/css; charset=utf-8' })
            res.end(css?.body ?? '')
            return
        }
        res.writeHead(404, { ...headers, 'Content-Type': 'text/plain' })
        res.end('Not found')
    }

    private sendCa (req: http.IncomingMessage, res: http.ServerResponse): void {
        const pem = this.opts.caCertPem?.() ?? null
        if (!pem) {
            res.writeHead(404, { 'Content-Type': 'text/plain' })
            res.end('No local CA')
            return
        }
        res.writeHead(200, {
            ...this.securityHeaders(req),
            'Content-Type': 'application/x-x509-ca-cert',
            'Content-Disposition': 'attachment; filename="GlanceTerm-Local-CA.crt"',
        })
        res.end(req.method === 'HEAD' ? undefined : pem)
    }

    /** Re-read every listener's certificate (leaf re-issued) without closing
     *  anything: new handshakes use the new cert. */
    refreshTls (): void {
        for (const l of this.listeners.values()) {
            if (!l.secure) {
                continue
            }
            const tls = this.opts.tlsFor?.(l)
            if (tls) {
                try {
                    const server = l.server as https.Server
                    server.setSecureContext({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' })
                    l.names = (tls.names ?? []).map(n => n.toLowerCase())
                } catch { /* keep the old context */ }
            }
        }
    }

    private async closeListener (l: Listener): Promise<void> {
        this.listeners.delete(l.address)
        const setup = l.setup
        if (setup) {
            await new Promise<void>(resolve => {
                setup.close(() => resolve())
                ;(setup as any).closeAllConnections?.()
            })
        }
        for (const c of [...this.clients.values()]) {
            if (c.listener === l.address) {
                try {
                    c.ws.close(CloseCode.ShuttingDown, 'address gone')
                } catch { /* ignore */ }
                c.ws.terminate()
                this.dropClient(c)
            }
        }
        await new Promise<void>(resolve => {
            l.server.close(() => resolve())
            ;(l.server as any).closeAllConnections?.()
            for (const sock of l.sockets) {
                sock.destroy()
            }
            l.sockets.clear()
        })
    }

    async stop (): Promise<void> {
        this.approvals.cancelAll()
        if (this.pingTimer) {
            clearInterval(this.pingTimer)
            this.pingTimer = null
        }
        for (const c of this.clients.values()) {
            try {
                c.ws.close(CloseCode.ShuttingDown, 'host stopping')
                c.ws.terminate()
            } catch { /* ignore */ }
        }
        this.clients.clear()
        this.stopMirroring()
        this.running = false
        this.wss?.close()
        this.wss = null
        for (const l of [...this.listeners.values()]) {
            await this.closeListener(l)
        }
    }

    // ─── PTY side (called by PTYManager) ─────────────────────────────────

    /**
     * A PTY exists with this actual size. While mirrors run it gets one at
     * once: warm for a PTY just spawned, or `cold` = it already had output,
     * so the mirror is seeded from the renderer's screen (`seedPty`).
     */
    trackPty (id: string, cols: number, rows: number, cold = false): void {
        if (!this.ptySizes.has(id)) {
            this.ptySizes.set(id, { cols, rows })
        }
        this.arbiter.track(id, cols, rows)
        if (this.mirrorsOn && !this.mirrors.has(id)) {
            this.addMirror(id, cold)
            if (cold) {
                this.requestSeed()
            }
        }
    }

    private addMirror (id: string, cold: boolean): PtyMirror {
        const size = this.ptySizes.get(id) ?? { cols: 80, rows: 24 }
        const m = new PtyMirror(size.cols, size.rows, { ...this.opts.mirror, cold })
        this.mirrors.set(id, m)
        return m
    }

    /** True while mirrors run (connected client or grace period). */
    get mirrorsActive (): boolean {
        return this.mirrorsOn
    }

    /** First client connected: mirror every known PTY, seeded from the
     *  renderers (all cold — they had output we never saw). */
    private startMirrors (): void {
        if (this.mirrorsOn) {
            return
        }
        this.mirrorsOn = true
        for (const id of this.ptySizes.keys()) {
            if (!this.mirrors.has(id)) {
                this.addMirror(id, true)
            }
        }
        this.requestSeed()
        this.opts.onChange?.()
    }

    /**
     * Ask the renderers for the screens of every cold mirror.
     *
     * Race-free seeding: each cold mirror marks its ring position NOW, and
     * the request goes out on `setImmediate`. PTYManager hands a chunk to
     * the mirror and sends it to the renderer on a later `setImmediate`, and
     * immediates run in order, so every chunk before the mark reaches the
     * renderer before the request, every chunk after it reaches it after.
     * The renderer serializes once the chunks it already received are
     * parsed; the mirror replays its ring after the mark on top of that.
     * A newer request re-marks and supersedes replies to older ones.
     */
    private requestSeed (): void {
        const id = ++this.seedId
        for (const m of this.mirrors.values()) {
            m.markSeed()
        }
        setImmediate(() => {
            if (id === this.seedId && this.mirrorsOn) {
                try {
                    this.opts.requestSeed?.(id)
                } catch { /* the timeout below still warms the mirrors */ }
            }
        })
        if (this.seedTimer) {
            clearTimeout(this.seedTimer)
        }
        this.seedTimer = setTimeout(() => {
            this.seedTimer = null
            for (const m of this.mirrors.values()) {
                m.seed('')
            }
        }, this.opts.seedTimeoutMs ?? SEED_TIMEOUT_MS)
    }

    /** Dispose every mirror (output stops being parsed); PTY sizes and the
     *  arbiter are untouched. A client that comes back later gets a fresh
     *  snapshot: new mirrors have a new epoch. */
    private stopMirrors (): void {
        this.clearMirrorTimers()
        this.seedId++
        const was = this.mirrorsOn
        this.mirrorsOn = false
        for (const m of this.mirrors.values()) {
            m.dispose()
        }
        this.mirrors.clear()
        if (was) {
            this.opts.onChange?.()
        }
    }

    private clearMirrorTimers (): void {
        if (this.seedTimer) {
            clearTimeout(this.seedTimer)
            this.seedTimer = null
        }
        if (this.idleTimer) {
            clearTimeout(this.idleTimer)
            this.idleTimer = null
        }
    }

    /** Seed a cold mirror with the Mac renderer's serialized buffer, if it
     *  answers the current request. No-op for a warm mirror. */
    seedPty (id: string, data: string, seedId: number): boolean {
        if (seedId !== this.seedId || typeof data !== 'string') {
            return false
        }
        return this.mirrors.get(id)?.seed(data) ?? false
    }

    /** Current seed request id (tests). */
    get currentSeedId (): number {
        return this.seedId
    }

    hasMirror (id: string): boolean {
        return this.mirrors.has(id)
    }

    /** Drop all mirrors and give every PTY back its Mac size. Used when the
     *  last device is revoked (nothing to serve) and on stop. */
    stopMirroring (): void {
        for (const c of this.clients.values()) {
            if (c.pty) {
                this.send(c, { t: 'exit', pty: c.pty })
                c.pty = null
                c.live = false
                c.openGen++
            }
        }
        // Every PTY back to the mini's own size.
        this.arbiter.releaseAll()
        this.ptySizes.clear()
        this.stopMirrors()
    }

    onPtyData (id: string, data: Buffer | string): void {
        if (!this.mirrors.size) {
            return
        }
        const m = this.mirrors.get(id)
        if (!m) {
            return
        }
        const ev = m.feed(typeof data === 'string' ? data : data.toString('utf8'))
        this.fanOut(id, ev)
    }

    onPtyExit (id: string): void {
        this.arbiter.remove(id)
        this.ptySizes.delete(id)
        const m = this.mirrors.get(id)
        if (m) {
            m.dispose()
            this.mirrors.delete(id)
        }
        for (const c of this.clients.values()) {
            if (c.pty === id) {
                c.pty = null
                c.live = false
                c.openGen++
                this.send(c, { t: 'exit', pty: id })
            }
        }
    }

    /** The mini's renderer resized its view of this PTY. */
    reportMiniSize (id: string, cols: number, rows: number): void {
        const known = this.ptySizes.has(id)
        this.arbiter.setMini(id, cols, rows)
        if (!known && this.mirrorsOn && !this.mirrors.has(id)) {
            // A PTY we never saw spawn: it may have output already.
            this.addMirror(id, true)
            this.requestSeed()
        }
    }

    /** Local keyboard input / paste on the Mac into this PTY's tab. */
    noteMiniInput (id: string): void {
        this.tabGuard.localInput()
        this.arbiter.noteMiniInput(id)
    }

    effectiveSize (id: string): { cols: number, rows: number } | null {
        return this.arbiter.effective(id)
    }

    private applySize (id: string, cols: number, rows: number): void {
        this.ptySizes.set(id, { cols, rows })
        try {
            this.opts.backend.resize(id, cols, rows)
        } catch { /* PTY exiting — the size no longer matters */ }
        const ev = this.mirrors.get(id)?.resize(cols, rows)
        if (ev) {
            this.fanOut(id, ev)
        }
    }

    // ─── tab list (called from renderer IPC) ─────────────────────────────

    setTabs (source: number, tabs: RemoteTab[]): void {
        this.tabSources.set(source, Array.isArray(tabs) ? tabs : [])
        this.publishTabs()
    }

    removeTabSource (source: number): void {
        if (this.tabSources.delete(source)) {
            this.publishTabs()
        }
    }

    tabs (): RemoteTabWithWindow[] {
        const out: RemoteTabWithWindow[] = []
        const sources = [...this.tabSources.keys()].sort((a, b) => a - b)
        for (const s of sources) {
            for (const t of this.tabSources.get(s) ?? []) {
                out.push({ ...t, window: s })
            }
        }
        return out
    }

    private publishTabs (): void {
        const tabs = this.tabs()
        const json = JSON.stringify(tabs)
        if (json === this.tabsJson) {
            return
        }
        this.tabsJson = json
        for (const c of this.clients.values()) {
            this.send(c, { t: 'tabs', tabs })
        }
    }

    // ─── devices ──────────────────────────────────────────────────────────

    /** Revoke a device and drop its live sockets. */
    revokeDevice (id: string): boolean {
        const ok = this.opts.devices.revoke(id)
        for (const c of [...this.clients.values()]) {
            if (c.device.id === id) {
                try {
                    c.ws.close(CloseCode.Revoked, 'revoked')
                } catch { /* ignore */ }
                c.ws.terminate()
                this.dropClient(c)
            }
        }
        this.opts.onChange?.()
        return ok
    }

    /** Revoke every device (password change) and drop all sockets. */
    revokeAll (): void {
        this.approvals.cancelAll()
        this.opts.devices.revokeAll()
        for (const c of [...this.clients.values()]) {
            try {
                c.ws.close(CloseCode.Revoked, 'revoked')
            } catch { /* ignore */ }
            c.ws.terminate()
            this.dropClient(c)
        }
        this.opts.onChange?.()
    }

    connectedClients (): ConnectedClient[] {
        return [...this.clients.values()].map(c => ({ deviceId: c.device.id, name: c.device.name, visible: c.visible, pty: c.pty }))
    }

    // ─── HTTP ─────────────────────────────────────────────────────────────

    /**
     * The Host header must name exactly the listener the request arrived on:
     * its IP literal (with its port), or — on an HTTPS tailnet listener — a
     * DNS name from the certificate. Anything else (an attacker's domain
     * re-pointed at our IP — DNS rebinding — or another interface's address)
     * is refused before any handler runs.
     */
    private hostAllowed (l: Listener, hostHeader: string | undefined, port = l.port, secure = l.secure): boolean {
        if (!hostHeader) {
            return false
        }
        let u: URL | null = null
        try {
            u = new URL(`http://${hostHeader}`)
        } catch {
            return false
        }
        const hostname = u.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1')
        if (Number(u.port || (secure ? 443 : 80)) !== port) {
            return false
        }
        if (hostname === l.address.toLowerCase()) {
            return true
        }
        if (secure && l.names.includes(hostname)) {
            return true
        }
        return !!this.opts.allowLoopback && hostname === 'localhost'
    }

    /** Origin must be exactly this listener's origin (scheme + Host). */
    private originOk (l: Listener, req: http.IncomingMessage, required: boolean): boolean {
        const origin = req.headers.origin
        if (!origin) {
            return !required
        }
        try {
            const o = new URL(origin)
            const scheme = l.secure ? 'https:' : 'http:'
            return o.protocol === scheme && o.host.toLowerCase() === String(req.headers.host ?? '').toLowerCase()
        } catch {
            return false
        }
    }

    /** Last-seen + last IP; looks up the computer name when missing. */
    private seen (deviceId: string, rawIp: string): void {
        const ip = normalizeIp(rawIp)
        const before = this.opts.devices.get(deviceId)?.lastIp
        if (this.opts.devices.touch(deviceId, ip)) {
            this.lookUpPeerName(deviceId, ip)
        }
        if (before !== ip) {
            // At most one settings refresh per device every 5 s for IP changes.
            const now = Date.now()
            if ((this.ipChangeNotified.get(deviceId) ?? 0) <= now - 5_000) {
                this.ipChangeNotified.set(deviceId, now)
                this.opts.onChange?.()
            }
        }
    }

    private ipChangeNotified = new Map<string, number>()

    /** At most one lookup per device+IP every 10 min (a failed mDNS query
     *  costs 1.5 s of an idle UDP socket, nothing else). */
    private peerLookups = new Map<string, number>()
    private lookUpPeerName (deviceId: string, ip: string): void {
        const key = `${deviceId}|${ip}`
        const now = Date.now()
        if ((this.peerLookups.get(key) ?? 0) > now - 10 * 60_000) {
            return
        }
        this.peerLookups.set(key, now)
        if (this.peerLookups.size > 200) {
            this.peerLookups.clear()
        }
        void (this.opts.peerName ?? resolvePeerName)(ip).then(name => {
            if (name && this.opts.devices.setPeerName(deviceId, ip, name)) {
                this.opts.onChange?.()
            }
        }).catch(() => undefined)
    }

    private ipOf (req: http.IncomingMessage): string {
        return req.socket.remoteAddress ?? 'unknown'
    }

    private securityHeaders (req: http.IncomingMessage): Record<string, string> {
        const host = String(req.headers.host ?? '')
        return {
            'Content-Security-Policy': [
                'default-src \'self\'',
                'script-src \'self\'',
                'style-src \'self\' \'unsafe-inline\'',
                'img-src \'self\' data:',
                `connect-src 'self' ws://${host} wss://${host}`,
                'manifest-src \'self\'',
                'worker-src \'self\'',
                'frame-ancestors \'none\'',
                'base-uri \'none\'',
                'form-action \'none\'',
            ].join('; '),
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Cache-Control': 'no-store',
        }
    }

    private json (res: http.ServerResponse, status: number, body: unknown, req?: http.IncomingMessage): void {
        res.writeHead(status, {
            ...req ? this.securityHeaders(req) : {},
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
        })
        res.end(JSON.stringify(body))
    }

    private readBody (req: http.IncomingMessage): Promise<any> {
        return new Promise((resolve, reject) => {
            let size = 0
            const chunks: Buffer[] = []
            req.on('data', (c: Buffer) => {
                size += c.length
                if (size > MAX_BODY) {
                    reject(new Error('body too large'))
                    req.destroy()
                    return
                }
                chunks.push(c)
            })
            req.on('end', () => {
                try {
                    resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
                } catch {
                    resolve({})
                }
            })
            req.on('error', reject)
        })
    }

    private async handleRequest (l: Listener, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (!this.hostAllowed(l, req.headers.host)) {
            res.writeHead(421, { 'Content-Type': 'text/plain' })
            res.end('Misdirected request')
            return
        }
        const pathname = requestPath(req.url)

        if (!pathname.startsWith('/api/')) {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                res.writeHead(405)
                res.end()
                return
            }
            if (pathname === '/ca.crt') {
                this.sendCa(req, res)
                return
            }
            const asset = this.opts.assets[pathname === '/' ? '/index.html' : pathname] as WebAsset | undefined
            if (!asset) {
                res.writeHead(404, { 'Content-Type': 'text/plain' })
                res.end('Not found')
                return
            }
            const headers: Record<string, string> = { ...this.securityHeaders(req), 'Content-Type': asset.type }
            if (pathname === '/sw.js') {
                headers['Service-Worker-Allowed'] = '/'
            }
            res.writeHead(200, headers)
            res.end(req.method === 'HEAD' ? undefined : asset.body)
            return
        }

        const ip = this.ipOf(req)
        // Cross-site requests are never legitimate here, and must not be
        // able to cost the real device anything (no limiter accounting): a
        // hostile page in the paired browser could otherwise lock it out.
        const site = String(req.headers['sec-fetch-site'] ?? '')
        if (site && site !== 'same-origin' && site !== 'none') {
            this.json(res, 403, { error: 'Cross-site request refused' }, req)
            return
        }
        if (!this.originOk(l, req, false)) {
            this.json(res, 403, { error: 'Bad origin' }, req)
            return
        }

        // What protects this connection — the login page shows it.
        if (pathname === '/api/info' && req.method === 'GET') {
            this.json(res, 200, {
                https: l.secure,
                tailscale: l.kind === 'tailscale',
                localCa: l.secure && !l.names.length && !!this.opts.caCertPem?.(),
            }, req)
            return
        }

        if (pathname.startsWith('/api/login') && req.method === 'POST' && await this.handleLogin(l, req, res, pathname, ip)) {
            return
        }

        // A valid token always works, even from a rate-limited address; only
        // a token that was actually presented and is wrong counts as a
        // failure (H4). No token at all is just "not paired".
        const token = bearerToken(req)
        const device = token ? this.opts.devices.verify(token) : null
        if (!device) {
            if (token) {
                if (this.limiter.isBlocked(ip)) {
                    this.json(res, 429, { error: 'Too many failed attempts — try again in a minute' }, req)
                    return
                }
                this.limiter.fail(ip)
            }
            this.json(res, 401, { error: 'Not logged in' }, req)
            return
        }
        this.seen(device.id, ip)

        if (pathname === '/api/session' && req.method === 'GET') {
            this.json(res, 200, { device, host: this.opts.hostName ?? '' }, req)
            return
        }
        if (pathname === '/api/devices' && req.method === 'GET') {
            // IPs and computer names are for the Mac's settings only.
            const devices = this.opts.devices.list().map(({ lastIp: _ip, peerName: _name, ...d }) => d)
            this.json(res, 200, { self: device.id, devices }, req)
            return
        }
        const del = /^\/api\/devices\/([0-9a-f]{1,64})$/.exec(pathname)
        if (del && req.method === 'DELETE') {
            const ok = this.revokeDevice(del[1])
            this.json(res, ok ? 200 : 404, { ok }, req)
            return
        }
        this.json(res, 404, { error: 'Not found' }, req)
    }

    /** Password login, then — for a device not on file — the wait for the
     *  owner's "Allow" on the Mac. False if `pathname` is neither. */
    private async handleLogin (l: Listener, req: http.IncomingMessage, res: http.ServerResponse, pathname: string, ip: string): Promise<boolean> {
        if (pathname === '/api/login') {
            const body: any = await this.readBody(req).catch(() => null)
            if (body === null) {
                this.json(res, 413, { error: 'Request too large' }, req)
                return true
            }
            const epoch = this.approvals.epoch
            const result = await this.opts.login.attempt(ip, body?.username, body?.password)
            // The password changed, or the host stopped, while this one was
            // being checked: it no longer counts.
            if (result === 'ok' && epoch === this.approvals.epoch) {
                const name = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : 'Browser'
                const userAgent = String(req.headers['user-agent'] ?? '')
                // Allowed on the Mac before (its login merely expired): the
                // password is enough.
                const known = this.opts.devices.renew(body?.known, name, userAgent, normalizeIp(ip))
                if (known) {
                    this.loggedIn(res, req, known)
                    return true
                }
                const pending = this.approvals.request({ name, userAgent, ip: normalizeIp(ip), tailscale: l.kind === 'tailscale' })
                if (!pending) {
                    this.json(res, 403, { error: NOT_ASKED }, req)
                    return true
                }
                this.json(res, 202, {
                    request: pending.secret,
                    code: pending.code,
                    expiresInMs: pending.expiresAt - (this.opts.now ?? Date.now)(),
                    host: this.opts.hostName ?? '',
                }, req)
                return true
            }
            this.opts.onChange?.()
            // One uniform answer for wrong user / wrong password / backoff /
            // lockout, so a guesser learns nothing.
            this.json(res, 401, { error: LOGIN_FAILED }, req)
            return true
        }

        // A new device waiting for "Allow" on the Mac. The request secret is
        // 32 random bytes, so guessing is hopeless and needs no accounting.
        if (pathname === '/api/login/wait' || pathname === '/api/login/cancel') {
            const body: any = await this.readBody(req).catch(() => null)
            if (pathname === '/api/login/cancel') {
                this.approvals.cancel(body?.request)
                this.json(res, 200, { ok: true }, req)
                return true
            }
            const r = this.approvals.poll(body?.request, c => this.opts.devices.create(c.name, c.userAgent, normalizeIp(ip)))
            if (r.state === 'approved') {
                this.loggedIn(res, req, r.login)
                return true
            }
            if (r.state === 'waiting') {
                this.json(res, 202, { waiting: true }, req)
                return true
            }
            this.json(res, 403, { error: r.state === 'denied' ? 'This device was not allowed on the Mac.' : 'Nobody allowed this login on the Mac in time. Log in again to ask once more.' }, req)
            return true
        }
        return false
    }

    private loggedIn (res: http.ServerResponse, req: http.IncomingMessage, login: DeviceLogin): void {
        const { device, token } = login
        this.lookUpPeerName(device.id, normalizeIp(this.ipOf(req)))
        this.opts.onChange?.()
        this.json(res, 200, { token, device, host: this.opts.hostName ?? '' }, req)
    }

    // ─── WebSocket ────────────────────────────────────────────────────────

    private handleUpgrade (l: Listener, req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
        const reject = (code: number, text: string) => {
            try {
                socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
            } catch { /* ignore */ }
            socket.destroy()
        }
        if (requestPath(req.url) !== '/ws' || !this.wss) {
            reject(404, 'Not Found')
            return
        }
        if (!this.hostAllowed(l, req.headers.host)) {
            reject(421, 'Misdirected Request')
            return
        }
        if (!this.originOk(l, req, true)) {
            reject(403, 'Forbidden')
            return
        }
        const ip = this.ipOf(req)
        // Browsers can't set headers on a WebSocket, so the device token
        // rides in Sec-WebSocket-Protocol as `auth.<token>` next to the real
        // subprotocol, and is verified BEFORE the upgrade completes — and
        // before the limiter, so a blocked address can't lock out a valid
        // device (H4).
        const protos = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(s => s.trim())
        const token = protos.find(p => p.startsWith(AUTH_PREFIX))?.slice(AUTH_PREFIX.length)
        const device = token && protos.includes(SUBPROTOCOL) ? this.opts.devices.verify(token) : null
        if (!device) {
            if (token) {
                if (this.limiter.isBlocked(ip)) {
                    reject(429, 'Too Many Requests')
                    return
                }
                this.limiter.fail(ip)
            }
            reject(401, 'Unauthorized')
            return
        }
        this.wss.handleUpgrade(req, socket, head, ws => this.onConnection(ws, device, ip, l.address))
    }

    private onConnection (ws: WebSocket, device: PublicDevice, ip: string, listener: string): void {
        const client: Client = {
            id: crypto.randomBytes(8).toString('hex'),
            ws,
            device,
            ip,
            listener,
            visible: false,
            pty: null,
            openGen: 0,
            live: false,
            alive: true,
        }
        this.clients.set(client.id, client)
        this.seen(device.id, ip)
        if (this.idleTimer) {
            clearTimeout(this.idleTimer)
            this.idleTimer = null
        }
        this.startMirrors()
        ws.on('pong', () => {
            client.alive = true
        })
        ws.on('message', (raw, isBinary) => {
            if (isBinary) {
                return
            }
            let msg: ClientMessage | null = null
            try {
                msg = JSON.parse((raw as Buffer).toString('utf8'))
            } catch {
                return
            }
            if (!msg || typeof msg !== 'object') {
                return
            }
            client.alive = true
            try {
                this.handleMessage(client, msg)
            } catch {
                // A malformed message must never become an uncaught
                // exception in the main process.
            }
        })
        ws.on('close', () => this.dropClient(client))
        ws.on('error', () => this.dropClient(client))
        this.send(client, { t: 'hello', device: { id: device.id, name: device.name }, host: this.opts.hostName ?? '', tabs: this.tabs() })
        this.opts.onChange?.()
    }

    private dropClient (c: Client): void {
        if (!this.clients.delete(c.id)) {
            return
        }
        this.arbiter.removeViewer(c.id)
        if (!this.clients.size && this.mirrorsOn && !this.idleTimer) {
            this.idleTimer = setTimeout(() => {
                this.idleTimer = null
                if (!this.clients.size) {
                    this.stopMirrors()
                }
            }, this.opts.mirrorGraceMs ?? MIRROR_GRACE_MS)
        }
        this.opts.onChange?.()
    }

    private pingAll (): void {
        if (this.opts.devices.pruneExpired().length) {
            this.opts.onChange?.()
        }
        for (const c of [...this.clients.values()]) {
            if (!this.opts.devices.get(c.device.id)) {
                // Revoked or past its 30-day expiry: end the session.
                try {
                    c.ws.close(CloseCode.Revoked, 'expired')
                } catch { /* ignore */ }
                c.ws.terminate()
                this.dropClient(c)
                continue
            }
            if (!c.alive) {
                // A sleeping laptop never says goodbye; without this its
                // viewer would keep the mini's PTY shrunk indefinitely.
                c.ws.terminate()
                this.dropClient(c)
                continue
            }
            c.alive = false
            try {
                c.ws.ping()
            } catch { /* ignore */ }
        }
    }

    private handleMessage (c: Client, msg: ClientMessage): void {
        // A revoked device's token stops working at once even if a close
        // frame got lost.
        if (!this.opts.devices.get(c.device.id)) {
            c.ws.terminate()
            this.dropClient(c)
            return
        }
        switch (msg.t) {
            case 'ping':
                this.send(c, { t: 'pong' })
                return
            case 'visible':
                c.visible = !!msg.visible
                this.arbiter.setViewerVisible(c.id, c.visible)
                this.opts.onChange?.()
                return
            case 'open':
                this.open(c, msg).catch(() => {
                    this.send(c, { t: 'error', message: 'Could not open this tab' })
                })
                return
            case 'size':
                if (c.pty) {
                    this.arbiter.setViewer(c.pty, c.id, Number(msg.cols), Number(msg.rows), c.visible)
                }
                return
            case 'close':
                c.openGen++
                c.pty = null
                c.live = false
                this.arbiter.removeViewer(c.id)
                return
            case 'new-tab':
                this.newTab(c, msg).catch(() => undefined)
                return
            case 'close-tab':
                this.closeTab(c, msg).catch(() => undefined)
                return
            case 'input':
                if (c.pty && msg.pty === c.pty && typeof msg.data === 'string' && msg.data.length <= MAX_INPUT && this.opts.backend.exists(c.pty)) {
                    this.opts.backend.write(c.pty, Buffer.from(msg.data, 'utf8'))
                    if (msg.data === '\x1b') {
                        this.opts.onEscInput?.(c.pty)
                    }
                }
                return
            default:
        }
    }

    private async newTab (c: Client, msg: Extract<ClientMessage, { t: 'new-tab' }>): Promise<void> {
        const reqId = Number(msg.reqId) || 0
        const reply = (r: { ok: boolean, pty?: string, cwd?: string, message?: string }) => this.send(c, { t: 'new-tab-result', reqId, ...r })
        if (!this.opts.tabActions) {
            reply({ ok: false, message: 'Not available' })
            return
        }
        const refused = this.tabGuard.check(c.device.id)
        if (refused) {
            reply({ ok: false, message: refused })
            return
        }
        let r: { ok: boolean, pty?: string, cwd?: string, message?: string } = { ok: false, message: 'Could not open a tab' }
        try {
            r = await this.opts.tabActions.newTab(msg.cwd, { id: c.device.id, name: c.device.name })
        } catch (e: any) {
            r = { ok: false, message: String(e?.message ?? e) }
        }
        if (r.ok) {
            this.tabGuard.created()
        }
        reply(r)
    }

    private async closeTab (c: Client, msg: Extract<ClientMessage, { t: 'close-tab' }>): Promise<void> {
        const reqId = Number(msg.reqId) || 0
        const reply = (r: { ok: boolean, needsConfirm?: boolean, processes?: string[], message?: string }) => this.send(c, { t: 'close-tab-result', reqId, ...r })
        const pty = typeof msg.pty === 'string' ? msg.pty : ''
        // Only a local terminal tab we know (listed with this PTY id, PTY
        // alive) can be closed — never anything else.
        const tab = this.tabs().find(t => t.ptyId === pty)
        if (!pty || !tab || !this.opts.backend.exists(pty) || !this.opts.tabActions) {
            reply({ ok: false, message: 'Not a local terminal tab' })
            return
        }
        let r: { ok: boolean, needsConfirm?: boolean, processes?: string[], message?: string } = { ok: false, message: 'Could not close the tab' }
        try {
            r = await this.opts.tabActions.closeTab(pty, msg.confirmed === true, { id: c.device.id, name: c.device.name }, tab.window)
        } catch (e: any) {
            r = { ok: false, message: String(e?.message ?? e) }
        }
        reply(r)
    }

    private async open (c: Client, msg: Extract<ClientMessage, { t: 'open' }>): Promise<void> {
        const id = typeof msg.pty === 'string' ? msg.pty : ''
        const gen = ++c.openGen
        this.arbiter.removeViewer(c.id)
        c.live = false
        const mirror = this.mirrors.get(id)
        if (!mirror || !this.opts.backend.exists(id)) {
            c.pty = null
            this.send(c, { t: 'exit', pty: id })
            return
        }
        c.pty = id
        this.arbiter.setViewer(id, c.id, Number(msg.cols), Number(msg.rows), c.visible)
        if (mirror.cold) {
            // Never serve (or resume against) a mirror without its history.
            await mirror.seeded
            if (c.openGen !== gen || !this.clients.has(c.id) || this.mirrors.get(id) !== mirror) {
                return
            }
        }

        const missed = mirror.resume(msg.epoch, msg.seq)
        if (missed) {
            for (const ev of missed) {
                this.sendEvent(c, id, ev)
            }
            c.live = true
            return
        }
        for (let attempt = 0; attempt < 3; attempt++) {
            const snap = await mirror.snapshot()
            if (c.openGen !== gen || !this.clients.has(c.id) || this.mirrors.get(id) !== mirror) {
                return
            }
            // Events fed while the snapshot was being taken.
            const after = mirror.ring.since(snap.seq)
            if (!after) {
                continue
            }
            this.send(c, { t: 'snapshot', pty: id, ...snap })
            for (const ev of after) {
                this.sendEvent(c, id, ev)
            }
            c.live = true
            return
        }
        this.send(c, { t: 'error', message: 'Could not snapshot this tab (too much output) — retrying' })
        c.ws.close(CloseCode.TooSlow, 'snapshot failed')
    }

    private fanOut (id: string, ev: StreamEvent): void {
        for (const c of this.clients.values()) {
            if (c.live && c.pty === id) {
                this.sendEvent(c, id, ev)
            }
        }
    }

    private sendEvent (c: Client, pty: string, ev: StreamEvent): void {
        if (ev.kind === 'data') {
            this.send(c, { t: 'data', pty, seq: ev.seq, data: ev.data })
        } else {
            this.send(c, { t: 'resize', pty, seq: ev.seq, cols: ev.cols, rows: ev.rows })
        }
    }

    private send (c: Client, msg: HostMessage): void {
        if (c.ws.readyState !== WebSocket.OPEN) {
            return
        }
        if (c.ws.bufferedAmount > MAX_BUFFERED) {
            // Slow link: cut it; the client reconnects and resumes from its
            // last seq (or gets a fresh snapshot).
            c.ws.close(CloseCode.TooSlow, 'too slow')
            this.dropClient(c)
            return
        }
        c.ws.send(JSON.stringify(msg))
    }
}
