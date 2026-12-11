import * as crypto from 'crypto'
import * as http from 'http'
import * as https from 'https'
import type { Duplex } from 'stream'
import { WebSocketServer, WebSocket } from 'ws'

import { CloseCode, ClientMessage, HostMessage, RemoteTab, RemoteTabWithWindow } from './protocol'
import { DeviceStore, FailureLimiter, PairingManager, PublicDevice } from './pairing'
import { MirrorOptions, PtyMirror, StreamEvent } from './screenMirror'
import { SizeArbiter } from './sizeArbiter'
import type { TlsMaterial } from './network'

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
    pairing: PairingManager
    limiter?: FailureLimiter
    assets: Record<string, WebAsset>
    /** Address to bind. Production passes the Tailscale IPv4 only. */
    bindAddress: string
    port: number
    tls?: TlsMaterial | null
    /** Tests only: accept `localhost` / `127.0.0.1` Host headers. */
    allowLoopback?: boolean
    /** Display name of this machine (shown in the web app). */
    hostName?: string
    mirror?: MirrorOptions
    /** Something user-visible changed (clients, devices) — refresh settings. */
    onChange?: () => void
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

export class RemoteHost {
    private server: http.Server | https.Server | null = null
    private wss: WebSocketServer | null = null
    private clients = new Map<string, Client>()
    private mirrors = new Map<string, PtyMirror>()
    private arbiter: SizeArbiter
    private tabSources = new Map<number, RemoteTab[]>()
    private tabsJson = '[]'
    private pingTimer: ReturnType<typeof setInterval> | null = null
    private limiter: FailureLimiter
    private boundPort = 0

    constructor (private opts: RemoteHostOptions) {
        this.limiter = opts.limiter ?? new FailureLimiter()
        this.arbiter = new SizeArbiter((id, size) => this.applySize(id, size.cols, size.rows))
    }

    get port (): number {
        return this.boundPort
    }

    get secure (): boolean {
        return !!this.opts.tls
    }

    // ─── lifecycle ────────────────────────────────────────────────────────

    start (): Promise<void> {
        const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
            this.handleRequest(req, res).catch(() => {
                if (!res.headersSent) {
                    this.json(res, 500, { error: 'internal error' })
                }
            })
        }
        const server = this.opts.tls
            ? https.createServer({ cert: this.opts.tls.cert, key: this.opts.tls.key }, handler)
            : http.createServer(handler)
        server.headersTimeout = 15_000
        server.requestTimeout = 30_000
        this.server = server
        this.wss = new WebSocketServer({
            noServer: true,
            maxPayload: 256 * 1024,
            handleProtocols: (protocols: Set<string>) => protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false,
        })
        server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))
        this.pingTimer = setInterval(() => this.pingAll(), 20_000)
        return new Promise((resolve, reject) => {
            const onError = (err: Error) => {
                void this.stop()
                reject(err)
            }
            server.once('error', onError)
            server.listen(this.opts.port, this.opts.bindAddress, () => {
                server.off('error', onError)
                const addr = server.address()
                this.boundPort = typeof addr === 'object' && addr ? addr.port : this.opts.port
                resolve()
            })
        })
    }

    async stop (): Promise<void> {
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
        // Every PTY back to the mini's own size.
        this.arbiter.releaseAll()
        for (const m of this.mirrors.values()) {
            m.dispose()
        }
        this.mirrors.clear()
        this.wss?.close()
        this.wss = null
        const server = this.server
        this.server = null
        if (server) {
            await new Promise<void>(resolve => {
                server.close(() => resolve())
                ;(server as any).closeAllConnections?.()
            })
        }
    }

    // ─── PTY side (called by PTYManager) ─────────────────────────────────

    /** A PTY exists with this actual size. Creates its mirror. */
    trackPty (id: string, cols: number, rows: number): void {
        if (!this.mirrors.has(id)) {
            this.mirrors.set(id, new PtyMirror(cols, rows, this.opts.mirror))
        }
        this.arbiter.track(id, cols, rows)
    }

    onPtyData (id: string, data: Buffer | string): void {
        const m = this.mirrors.get(id)
        if (!m) {
            return
        }
        const ev = m.feed(typeof data === 'string' ? data : data.toString('utf8'))
        this.fanOut(id, ev)
    }

    onPtyExit (id: string): void {
        this.arbiter.remove(id)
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
        if (!this.mirrors.has(id)) {
            this.mirrors.set(id, new PtyMirror(cols, rows, this.opts.mirror))
        }
        this.arbiter.setMini(id, cols, rows)
    }

    effectiveSize (id: string): { cols: number, rows: number } | null {
        return this.arbiter.effective(id)
    }

    private applySize (id: string, cols: number, rows: number): void {
        this.opts.backend.resize(id, cols, rows)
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

    connectedClients (): ConnectedClient[] {
        return [...this.clients.values()].map(c => ({ deviceId: c.device.id, name: c.device.name, visible: c.visible, pty: c.pty }))
    }

    // ─── HTTP ─────────────────────────────────────────────────────────────

    private hostAllowed (hostHeader: string | undefined): boolean {
        if (!hostHeader) {
            return false
        }
        let u: URL | null = null
        try {
            u = new URL(`http://${hostHeader}`)
        } catch {
            return false
        }
        const hostname = u.hostname.toLowerCase()
        const port = u.port
        if (port && Number(port) !== this.boundPort) {
            return false
        }
        if (hostname === this.opts.bindAddress) {
            return true
        }
        if (this.opts.tls?.names.includes(hostname)) {
            return true
        }
        // MagicDNS: full `<machine>.<tailnet>.ts.net` or the bare short name.
        // Anything else (an attacker's domain re-pointed at our IP — DNS
        // rebinding) is refused before any handler runs.
        if (hostname.endsWith('.ts.net') || /^[a-z0-9-]+$/.test(hostname) && hostname !== 'localhost') {
            return true
        }
        if (this.opts.allowLoopback && (hostname === '127.0.0.1' || hostname === 'localhost')) {
            return true
        }
        return false
    }

    /** Origin must be exactly this server (scheme + host:port). */
    private originOk (req: http.IncomingMessage, required: boolean): boolean {
        const origin = req.headers.origin
        if (!origin) {
            return !required
        }
        try {
            const o = new URL(origin)
            const scheme = this.opts.tls ? 'https:' : 'http:'
            return o.protocol === scheme && o.host.toLowerCase() === String(req.headers.host ?? '').toLowerCase()
        } catch {
            return false
        }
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

    private authenticate (req: http.IncomingMessage): PublicDevice | null {
        const h = req.headers.authorization ?? ''
        const m = /^Bearer\s+(\S+)$/i.exec(h)
        return m ? this.opts.devices.verify(m[1]) : null
    }

    private async handleRequest (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (!this.hostAllowed(req.headers.host)) {
            res.writeHead(421, { 'Content-Type': 'text/plain' })
            res.end('Misdirected request')
            return
        }
        const url = new URL(req.url ?? '/', 'http://local')
        const pathname = url.pathname

        if (!pathname.startsWith('/api/')) {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                res.writeHead(405)
                res.end()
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
        if (this.limiter.isBlocked(ip)) {
            this.json(res, 429, { error: 'Too many failed attempts — try again in a minute' }, req)
            return
        }
        // Cross-site requests are never legitimate here.
        if (!this.originOk(req, false)) {
            this.json(res, 403, { error: 'Bad origin' }, req)
            return
        }

        if (pathname === '/api/pair' && req.method === 'POST') {
            const body: any = await this.readBody(req).catch(() => null)
            if (body === null) {
                this.json(res, 413, { error: 'Request too large' }, req)
                return
            }
            const result = this.opts.pairing.attempt(String(body?.code ?? ''))
            if (result === 'ok') {
                const name = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : 'Browser'
                const { device, token } = this.opts.devices.create(name, String(req.headers['user-agent'] ?? ''))
                this.opts.onChange?.()
                this.json(res, 200, { token, device, host: this.opts.hostName ?? '' }, req)
                return
            }
            this.limiter.fail(ip)
            this.opts.onChange?.()
            const message = {
                invalid: 'Wrong code',
                expired: 'Code expired — generate a new one on the Mac',
                none: 'No pairing code is active — generate one in GlanceTerm settings',
                locked: 'Too many wrong codes — pairing is locked for a few minutes',
            }[result]
            this.json(res, result === 'locked' ? 423 : 401, { error: message }, req)
            return
        }

        const device = this.authenticate(req)
        if (!device) {
            this.limiter.fail(ip)
            this.json(res, 401, { error: 'Not paired' }, req)
            return
        }
        this.opts.devices.touch(device.id)

        if (pathname === '/api/session' && req.method === 'GET') {
            this.json(res, 200, { device, host: this.opts.hostName ?? '' }, req)
            return
        }
        if (pathname === '/api/devices' && req.method === 'GET') {
            this.json(res, 200, { self: device.id, devices: this.opts.devices.list() }, req)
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

    // ─── WebSocket ────────────────────────────────────────────────────────

    private handleUpgrade (req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
        const reject = (code: number, text: string) => {
            try {
                socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
            } catch { /* ignore */ }
            socket.destroy()
        }
        const url = new URL(req.url ?? '/', 'http://local')
        if (url.pathname !== '/ws' || !this.wss) {
            reject(404, 'Not Found')
            return
        }
        if (!this.hostAllowed(req.headers.host)) {
            reject(421, 'Misdirected Request')
            return
        }
        if (!this.originOk(req, true)) {
            reject(403, 'Forbidden')
            return
        }
        const ip = this.ipOf(req)
        if (this.limiter.isBlocked(ip)) {
            reject(429, 'Too Many Requests')
            return
        }
        // Browsers can't set headers on a WebSocket, so the device token
        // rides in Sec-WebSocket-Protocol as `auth.<token>` next to the real
        // subprotocol, and is verified BEFORE the upgrade completes.
        const protos = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(s => s.trim())
        const token = protos.find(p => p.startsWith(AUTH_PREFIX))?.slice(AUTH_PREFIX.length)
        const device = protos.includes(SUBPROTOCOL) ? this.opts.devices.verify(token) : null
        if (!device) {
            this.limiter.fail(ip)
            reject(401, 'Unauthorized')
            return
        }
        this.wss.handleUpgrade(req, socket, head, ws => this.onConnection(ws, device, ip))
    }

    private onConnection (ws: WebSocket, device: PublicDevice, ip: string): void {
        const client: Client = {
            id: crypto.randomBytes(8).toString('hex'),
            ws,
            device,
            ip,
            visible: false,
            pty: null,
            openGen: 0,
            live: false,
            alive: true,
        }
        this.clients.set(client.id, client)
        this.opts.devices.touch(device.id)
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
            this.handleMessage(client, msg)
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
        this.opts.onChange?.()
    }

    private pingAll (): void {
        for (const c of [...this.clients.values()]) {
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
                void this.open(c, msg)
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
            case 'input':
                if (c.pty && msg.pty === c.pty && typeof msg.data === 'string' && msg.data.length <= MAX_INPUT && this.opts.backend.exists(c.pty)) {
                    this.opts.backend.write(c.pty, Buffer.from(msg.data, 'utf8'))
                }
                return
            default:
        }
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
