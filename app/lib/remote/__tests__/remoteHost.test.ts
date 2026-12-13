import * as fs from 'fs'
import * as http from 'http'
import * as https from 'https'
import { execFileSync } from 'child_process'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { RemoteHost, RemoteHostOptions, PtyBackend, LOGIN_FAILED, MAX_PER_IP, requestPath } from '../remoteHost'
import * as net from 'net'
import { ApprovalRequest } from '../approvals'
import { DeviceStore, FailureLimiter } from '../devices'
import { CredentialStore, LoginGate, LoginGateOptions } from '../credentials'
import { RemoteTab } from '../protocol'
import { loadTls } from '../network'
import { TabActions, TabCreationGuard } from '../tabActions'

/**
 * In-process integration: a real RemoteHost on 127.0.0.1 (ephemeral port)
 * with a fake PTY backend, driven by real HTTP + WebSocket clients. Nothing
 * here touches the user's GlanceTerm or ~/.glanceterm.
 */

class FakeBackend implements PtyBackend {
    live = new Set<string>()
    writes: [string, string][] = []
    sizes = new Map<string, [number, number]>()
    exists (id: string) { return this.live.has(id) }
    write (id: string, data: Buffer) { this.writes.push([id, data.toString('utf8')]) }
    resize (id: string, cols: number, rows: number) { this.sizes.set(id, [cols, rows]) }
}

interface Ctx {
    host: RemoteHost
    backend: FakeBackend
    devices: DeviceStore
    gate: LoginGate
    base: string
    origin: string
    dir: string
    /** Seed request ids the host sent (`requestSeed`). */
    seedRequests: number[]
}

// eslint-disable-next-line @typescript-eslint/init-declarations
let ctx: Ctx

const USER = 'owner'
const PASSWORD = 'correct horse battery'

async function makeGate (dir: string, opts: LoginGateOptions = { baseDelayMs: 0 }): Promise<LoginGate> {
    const creds = new CredentialStore(path.join(dir, 'remote-account.json'))
    await creds.set(USER, PASSWORD)
    return new LoginGate(creds, opts)
}

async function makeHost (limiter?: FailureLimiter, gateOpts?: LoginGateOptions, extra: Partial<RemoteHostOptions> = {}): Promise<Ctx> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-host-'))
    const backend = new FakeBackend()
    const devices = new DeviceStore(path.join(dir, 'remote-devices.json'))
    const gate = await makeGate(dir, gateOpts)
    const seedRequests: number[] = []
    const host = new RemoteHost({
        backend,
        devices,
        login: gate,
        approve: () => Promise.resolve(true),
        peerName: () => Promise.resolve(null),
        limiter,
        assets: { '/index.html': { type: 'text/html', body: '<h1>hi</h1>' } },
        addresses: [{ address: '127.0.0.1', kind: 'loopback' }],
        port: 0,
        allowLoopback: true,
        hostName: 'mini',
        requestSeed: id => seedRequests.push(id),
        // No renderer here: cold mirrors go warm (without history) quickly.
        seedTimeoutMs: 20,
        ...extra,
    })
    await host.start()
    const base = `http://127.0.0.1:${host.port}`
    return { host, backend, devices, gate, base, origin: base, dir, seedRequests }
}

function request (method: string, url: string, opts: { headers?: Record<string, string>, body?: unknown } = {}): Promise<{ status: number, body: any, headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method, headers: { 'Content-Type': 'application/json', ...opts.headers } }, res => {
            const chunks: Buffer[] = []
            res.on('data', c => chunks.push(c))
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8')
                let body: any = text
                try {
                    body = JSON.parse(text)
                } catch { /* not json */ }
                resolve({ status: res.statusCode ?? 0, body, headers: res.headers })
            })
        })
        req.on('error', reject)
        if (opts.body !== undefined) {
            req.write(JSON.stringify(opts.body))
        }
        req.end()
    })
}

async function pair (c: Ctx, name = 'Air'): Promise<string> {
    const res = await request('POST', `${c.base}/api/login`, { body: { username: USER, password: PASSWORD, name }, headers: { Origin: c.origin } })
    expect(res.status).toBe(202)
    const done = await collect(c, res.body.request)
    expect(done.status).toBe(200)
    return done.body.token
}

/** Poll like the browser until the request is decided. */
async function collect (c: Ctx, secret: string): Promise<{ status: number, body: any }> {
    for (let i = 0; i < 100; i++) {
        const r = await request('POST', `${c.base}/api/login/wait`, { body: { request: secret } })
        if (r.status !== 202) {
            return r
        }
        await new Promise(x => setTimeout(x, 5))
    }
    throw new Error('still waiting')
}

/** Connect a WS client that queues every message for `next()`. */
function connect (c: Ctx, token: string | null, opts: { origin?: string | null } = {}) {
    const protocols = ['glanceterm.v1', ...token ? [`auth.${token}`] : []]
    const headers: Record<string, string> = {}
    const origin = opts.origin === undefined ? c.origin : opts.origin
    if (origin) {
        headers.Origin = origin
    }
    const ws = new WebSocket(`ws://127.0.0.1:${c.host.port}/ws`, protocols, { headers })
    const queue: any[] = []
    const waiters: ((m: any) => void)[] = []
    ws.on('message', raw => {
        const msg = JSON.parse((raw as Buffer).toString('utf8'))
        const w = waiters.shift()
        if (w) {
            w(msg)
        } else {
            queue.push(msg)
        }
    })
    return {
        ws,
        opened: () => new Promise<void>((resolve, reject) => {
            ws.once('open', () => resolve())
            ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)))
            ws.once('error', reject)
        }),
        rejected: () => new Promise<number>(resolve => {
            ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
            ws.once('open', () => resolve(101))
        }),
        next: (timeoutMs = 2000) => new Promise<any>((resolve, reject) => {
            const m = queue.shift()
            if (m) {
                resolve(m)
                return
            }
            const t = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs)
            waiters.push(msg => {
                clearTimeout(t)
                resolve(msg)
            })
        }),
        /** Next message of a given type, skipping others. */
        async nextOf (type: string) {
            for (;;) {
                const m = await this.next()
                if (m.t === type) {
                    return m
                }
            }
        },
        send: (msg: unknown) => ws.send(JSON.stringify(msg)),
        closed: () => new Promise<number>(resolve => ws.once('close', code => resolve(code))),
    }
}

const tick = (ms = 30) => new Promise(r => setTimeout(r, ms))

beforeEach(async () => {
    ctx = await makeHost()
})
afterEach(async () => {
    await ctx.host.stop()
    fs.rmSync(ctx.dir, { recursive: true, force: true })
})

describe('HTTP auth', () => {
    it('serves the static app without a token', async () => {
        const res = await request('GET', `${ctx.base}/`)
        expect(res.status).toBe(200)
        expect(res.body).toContain('<h1>hi</h1>')
        expect(res.headers['content-security-policy']).toContain('default-src \'self\'')
    })

    it('rejects API calls with no token or a bad token', async () => {
        expect((await request('GET', `${ctx.base}/api/session`)).status).toBe(401)
        expect((await request('GET', `${ctx.base}/api/session`, { headers: { Authorization: 'Bearer nope-nope-nope-nope-nope' } })).status).toBe(401)
    })

    it('pairs with the right code and the token then authenticates', async () => {
        const token = await pair(ctx)
        const res = await request('GET', `${ctx.base}/api/session`, { headers: { Authorization: `Bearer ${token}` } })
        expect(res.status).toBe(200)
        expect(res.body.device.name).toBe('Air')
        expect(res.body.device.tokenHash).toBeUndefined()
    })

    it('wrong username or password → uniform 401; the right ones log in', async () => {
        const login = (username: string, password: string) => request('POST', `${ctx.base}/api/login`, { body: { username, password } })
        const a = await login(USER, 'wrong password')
        const b = await login('someone', PASSWORD)
        const c = await login('', '')
        for (const r of [a, b, c]) {
            expect(r.status).toBe(401)
            expect(r.body).toEqual({ error: LOGIN_FAILED })
        }
        const asked = await login(USER, PASSWORD)
        expect(asked.status).toBe(202)
        expect(asked.body.token).toBeUndefined()
        const ok = await collect(ctx, asked.body.request)
        expect(ok.status).toBe(200)
        expect(ok.body.token).toMatch(/^[A-Za-z0-9_-]{40,}$/)
        expect(ok.body.device.expiresAt - ok.body.device.createdAt).toBe(30 * 24 * 3600_000)
    })

    it('there is no pairing endpoint any more', async () => {
        expect((await request('POST', `${ctx.base}/api/pair`, { body: { code: '123456' } })).status).toBe(401)
    })

    it('rejects a foreign Host header (DNS rebinding) and a cross-site Origin', async () => {
        const token = await pair(ctx)
        const res = await request('GET', `${ctx.base}/api/session`, { headers: { Host: 'evil.example.com', Authorization: `Bearer ${token}` } })
        expect(res.status).toBe(421)
        const res2 = await request('GET', `${ctx.base}/api/session`, { headers: { Origin: 'http://evil.example.com', Authorization: `Bearer ${token}` } })
        expect(res2.status).toBe(403)
    })

    it('rate-limits an address after repeated auth failures', async () => {
        await ctx.host.stop()
        ctx = await makeHost(new FailureLimiter(3, 60_000, 60_000))
        const bad = { Authorization: 'Bearer wrong-wrong-wrong-wrong-wrong' }
        for (let i = 0; i < 3; i++) {
            expect((await request('GET', `${ctx.base}/api/session`, { headers: bad })).status).toBe(401)
        }
        expect((await request('GET', `${ctx.base}/api/session`, { headers: bad })).status).toBe(429)
    })

    it('revoking via the API invalidates the token', async () => {
        const token = await pair(ctx)
        const auth = { Authorization: `Bearer ${token}` }
        const list = await request('GET', `${ctx.base}/api/devices`, { headers: auth })
        expect(list.body.devices).toHaveLength(1)
        const del = await request('DELETE', `${ctx.base}/api/devices/${list.body.self}`, { headers: auth })
        expect(del.status).toBe(200)
        expect((await request('GET', `${ctx.base}/api/session`, { headers: auth })).status).toBe(401)
    })
})

describe('WebSocket auth', () => {
    it('rejects no token, a bad token and a bad Origin before upgrading', async () => {
        const token = await pair(ctx)
        expect(await connect(ctx, null).rejected()).toBe(401)
        expect(await connect(ctx, 'x'.repeat(43)).rejected()).toBe(401)
        expect(await connect(ctx, token, { origin: 'http://evil.example.com' }).rejected()).toBe(403)
        expect(await connect(ctx, token, { origin: null }).rejected()).toBe(403)
        expect(await connect(ctx, token, { origin: `https://127.0.0.1:${ctx.host.port}` }).rejected()).toBe(403)
    })

    it('accepts a paired device and sends hello with the tab list', async () => {
        const tabs: RemoteTab[] = [{ ptyId: 'p1', title: 'claude', agent: 'claude', model: null, status: 'working', subagents: 1, tokensIn: 10, tokensOut: 2, cwd: '/x', index: 0, active: true }]
        ctx.host.setTabs(7, tabs)
        const token = await pair(ctx)
        const c = connect(ctx, token)
        await c.opened()
        expect(c.ws.protocol).toBe('glanceterm.v1')
        const hello = await c.next()
        expect(hello.t).toBe('hello')
        expect(hello.device.name).toBe('Air')
        expect(hello.tabs).toEqual([{ ...tabs[0], window: 7 }])
        ctx.host.setTabs(7, [{ ...tabs[0], status: 'done' }])
        expect((await c.nextOf('tabs')).tabs[0].status).toBe('done')
        c.ws.close()
    })

    it('revoke closes the live socket with 4001', async () => {
        const token = await pair(ctx)
        const c = connect(ctx, token)
        await c.opened()
        await c.next()
        const closed = c.closed()
        const id = ctx.devices.list()[0].id
        ctx.host.revokeDevice(id)
        expect(await closed).toBe(4001)
        expect(await connect(ctx, token).rejected()).toBe(401)
    })
})

describe('streaming', () => {
    async function viewer (token: string) {
        const c = connect(ctx, token)
        await c.opened()
        await c.nextOf('hello')
        return c
    }

    it('snapshot then live stream; input reaches the PTY', async () => {
        ctx.backend.live.add('p1')
        ctx.host.trackPty('p1', 100, 30)
        const token = await pair(ctx)
        const c = await viewer(token)
        // A PTY spawned while a client is connected is mirrored from byte 0.
        ctx.backend.live.add('p2')
        ctx.host.trackPty('p2', 100, 30)
        ctx.host.onPtyData('p2', Buffer.from('earlier output\r\n'))
        c.send({ t: 'visible', visible: true })
        c.send({ t: 'open', pty: 'p2', cols: 100, rows: 30 })
        const snap = await c.nextOf('snapshot')
        expect(snap.data).toContain('earlier output')
        expect(snap.seq).toBe(1)
        ctx.host.onPtyData('p2', 'live!')
        const d = await c.nextOf('data')
        expect(d).toMatchObject({ pty: 'p2', seq: 2, data: 'live!' })
        c.send({ t: 'open', pty: 'p1', cols: 100, rows: 30 })
        await c.nextOf('snapshot')
        c.send({ t: 'input', pty: 'p1', data: 'ls\r' })
        await tick()
        expect(ctx.backend.writes).toEqual([['p1', 'ls\r']])
        // Input for a PTY the client isn't viewing is dropped.
        c.send({ t: 'input', pty: 'other', data: 'x' })
        await tick()
        expect(ctx.backend.writes).toHaveLength(1)
        c.ws.close()
    })

    it('reports a lone ESC by PTY id, and no other input', async () => {
        ctx.backend.live.add('p1')
        ctx.host.trackPty('p1', 80, 24)
        const escs: unknown[][] = []
        ;(ctx.host as any).opts.onEscInput = (...args: unknown[]) => escs.push(args)
        const token = await pair(ctx)
        const c = await viewer(token)
        c.send({ t: 'open', pty: 'p1', cols: 80, rows: 24 })
        await c.nextOf('snapshot')
        for (const data of ['\x1b[A', '\x1b\x1b', 'a\x1b', 'secret']) {
            c.send({ t: 'input', pty: 'p1', data })
        }
        c.send({ t: 'input', pty: 'other', data: '\x1b' })
        await tick()
        expect(escs).toEqual([])
        c.send({ t: 'input', pty: 'p1', data: '\x1b' })
        await tick()
        expect(escs).toEqual([['p1']])
        expect(ctx.backend.writes[ctx.backend.writes.length - 1]).toEqual(['p1', '\x1b'])
        c.ws.close()
    })

    it('opening an unknown PTY answers exit', async () => {
        const token = await pair(ctx)
        const c = await viewer(token)
        c.send({ t: 'open', pty: 'ghost', cols: 80, rows: 24 })
        expect(await c.nextOf('exit')).toEqual({ t: 'exit', pty: 'ghost' })
        c.ws.close()
    })

    it('reconnect resumes from the last seq, or snapshots when too far behind', async () => {
        await ctx.host.stop()
        const dir = ctx.dir
        ctx = await makeHost()
        fs.rmSync(dir, { recursive: true, force: true })
        ;(ctx.host as any).opts.mirror = { ringBytes: 64 }
        ctx.backend.live.add('p1')
        ctx.host.trackPty('p1', 80, 24)
        const token = await pair(ctx)

        let c = await viewer(token)
        c.send({ t: 'visible', visible: true })
        c.send({ t: 'open', pty: 'p1', cols: 80, rows: 24 })
        const snap = await c.nextOf('snapshot')
        ctx.host.onPtyData('p1', 'one')
        const d1 = await c.nextOf('data')
        c.ws.close()
        await tick()

        // Missed a little → resume, no snapshot.
        ctx.host.onPtyData('p1', 'two')
        ctx.host.onPtyData('p1', 'three')
        c = await viewer(token)
        c.send({ t: 'visible', visible: true })
        c.send({ t: 'open', pty: 'p1', cols: 80, rows: 24, epoch: snap.epoch, seq: d1.seq })
        const r1 = await c.next()
        const r2 = await c.next()
        expect([r1.t, r1.data, r2.t, r2.data]).toEqual(['data', 'two', 'data', 'three'])
        const lastSeq = r2.seq
        c.ws.close()
        await tick()

        // Missed more than the ring holds → fresh snapshot.
        for (let i = 0; i < 40; i++) {
            ctx.host.onPtyData('p1', `chunk-${i} `)
        }
        c = await viewer(token)
        c.send({ t: 'visible', visible: true })
        c.send({ t: 'open', pty: 'p1', cols: 80, rows: 24, epoch: snap.epoch, seq: lastSeq })
        const again = await c.next()
        expect(again.t).toBe('snapshot')
        expect(again.data).toContain('chunk-39')
        c.ws.close()
    })

    it('size arbitration: smallest visible viewer wins; hidden / gone viewers release it', async () => {
        ctx.backend.live.add('p1')
        ctx.host.reportMiniSize('p1', 200, 50)
        expect(ctx.backend.sizes.get('p1')).toEqual([200, 50])
        const token = await pair(ctx)

        const a = await viewer(token)
        a.send({ t: 'visible', visible: true })
        a.send({ t: 'open', pty: 'p1', cols: 120, rows: 40 })
        await a.nextOf('snapshot')
        expect(ctx.backend.sizes.get('p1')).toEqual([120, 40])

        const b = await viewer(token)
        b.send({ t: 'visible', visible: false })
        b.send({ t: 'open', pty: 'p1', cols: 90, rows: 60 })
        await b.nextOf('snapshot')
        // b is hidden → ignored.
        expect(ctx.backend.sizes.get('p1')).toEqual([120, 40])
        b.send({ t: 'visible', visible: true })
        const rz = await a.nextOf('resize')
        expect(rz).toMatchObject({ cols: 90, rows: 40 })
        expect(ctx.backend.sizes.get('p1')).toEqual([90, 40])

        // The Mac's own size only counts while someone is typing on it.
        ctx.host.reportMiniSize('p1', 100, 30)
        expect(ctx.backend.sizes.get('p1')).toEqual([90, 40])
        ctx.host.noteMiniInput('p1')
        expect(ctx.backend.sizes.get('p1')).toEqual([90, 30])
        ctx.host.reportMiniSize('p1', 200, 50)
        expect(ctx.backend.sizes.get('p1')).toEqual([90, 40])

        a.send({ t: 'visible', visible: false })
        await tick()
        expect(ctx.backend.sizes.get('p1')).toEqual([90, 50])
        b.ws.close()
        await tick(80)
        // No visible viewer left → back to the mini's size.
        expect(ctx.backend.sizes.get('p1')).toEqual([200, 50])
        a.ws.close()
    })

    it('stop() restores the mini size and closes sockets', async () => {
        ctx.backend.live.add('p1')
        ctx.host.reportMiniSize('p1', 200, 50)
        const token = await pair(ctx)
        const a = await viewer(token)
        a.send({ t: 'visible', visible: true })
        a.send({ t: 'open', pty: 'p1', cols: 100, rows: 20 })
        await a.nextOf('snapshot')
        expect(ctx.backend.sizes.get('p1')).toEqual([100, 20])
        const closed = a.closed()
        await ctx.host.stop()
        expect(ctx.backend.sizes.get('p1')).toEqual([200, 50])
        expect(await closed).toBeGreaterThan(0)
        ctx = await makeHost()
    })

    it('PTY exit notifies the viewer', async () => {
        ctx.backend.live.add('p1')
        ctx.host.trackPty('p1', 80, 24)
        const token = await pair(ctx)
        const a = await viewer(token)
        a.send({ t: 'open', pty: 'p1', cols: 80, rows: 24 })
        await a.nextOf('snapshot')
        ctx.host.onPtyExit('p1')
        expect(await a.nextOf('exit')).toEqual({ t: 'exit', pty: 'p1' })
        a.ws.close()
    })
})

describe('mirrors only while a client is connected', () => {
    async function hostWith (extra: Partial<RemoteHostOptions>) {
        await ctx.host.stop()
        fs.rmSync(ctx.dir, { recursive: true, force: true })
        ctx = await makeHost(undefined, undefined, extra)
        ctx.backend.live.add('p1')
        ctx.host.trackPty('p1', 80, 24)
    }
    async function viewer (token: string) {
        const c = connect(ctx, token)
        await c.opened()
        await c.nextOf('hello')
        return c
    }

    it('no client → no mirror, PTY output is not parsed', async () => {
        await hostWith({})
        await pair(ctx)
        ctx.host.onPtyData('p1', 'nobody is watching')
        expect(ctx.host.mirrorsActive).toBe(false)
        expect(ctx.host.hasMirror('p1')).toBe(false)
        // A PTY spawned now isn't mirrored either; sizes still arbitrate.
        ctx.host.trackPty('p2', 80, 24)
        ctx.host.reportMiniSize('p2', 120, 40)
        expect(ctx.host.hasMirror('p2')).toBe(false)
        expect(ctx.backend.sizes.get('p2')).toEqual([120, 40])
        await tick()
        expect(ctx.seedRequests).toEqual([])
    })

    it('first connection seeds every PTY from the renderer; output during seeding is neither lost nor doubled', async () => {
        await hostWith({ seedTimeoutMs: 5000 })
        const token = await pair(ctx)
        const c = await viewer(token)
        expect(ctx.host.mirrorsActive).toBe(true)
        expect(ctx.host.hasMirror('p1')).toBe(true)
        await tick()
        expect(ctx.seedRequests).toHaveLength(1)
        // Arrives after the request went out: not in the renderer's screen.
        ctx.host.onPtyData('p1', ' +during')
        c.send({ t: 'visible', visible: true })
        c.send({ t: 'open', pty: 'p1', cols: 80, rows: 24 })
        await tick()
        // The client waits for the seed instead of getting an empty screen.
        expect(ctx.host.seedPty('p1', 'stale', ctx.seedRequests[0] - 1)).toBe(false)
        expect(ctx.host.seedPty('p1', 'HISTORY\r\n$', ctx.seedRequests[0])).toBe(true)
        const snap = await c.nextOf('snapshot')
        expect(snap.data).toContain('HISTORY')
        expect(snap.data).toContain('$ +during')
        expect(snap.data).not.toContain('stale')
        expect(snap.seq).toBe(1)
        // A second connection reuses the warm mirrors (no new request).
        const c2 = await viewer(token)
        await tick()
        expect(ctx.seedRequests).toHaveLength(1)
        c.ws.close()
        c2.ws.close()
    })

    it('mirrors survive the last disconnect for the grace period, then are torn down', async () => {
        await hostWith({ mirrorGraceMs: 150 })
        const token = await pair(ctx)
        let c = await viewer(token)
        c.ws.close()
        await tick(50)
        expect(ctx.host.mirrorsActive).toBe(true)
        // A reconnect inside the grace cancels the teardown.
        c = await viewer(token)
        await tick(200)
        expect(ctx.host.hasMirror('p1')).toBe(true)
        c.ws.close()
        await tick(250)
        expect(ctx.host.mirrorsActive).toBe(false)
        expect(ctx.host.hasMirror('p1')).toBe(false)
        ctx.host.onPtyData('p1', 'ignored')
        expect(ctx.host.hasMirror('p1')).toBe(false)
        // The arbiter still knows the PTY: the next connection mirrors it.
        c = await viewer(token)
        expect(ctx.host.hasMirror('p1')).toBe(true)
        c.ws.close()
    })

    it('resuming against a torn-down mirror yields a fresh snapshot, never a delta', async () => {
        await hostWith({ mirrorGraceMs: 50, seedTimeoutMs: 5000 })
        const token = await pair(ctx)
        let c = await viewer(token)
        await tick()
        ctx.host.seedPty('p1', '', ctx.host.currentSeedId)
        c.send({ t: 'visible', visible: true })
        c.send({ t: 'open', pty: 'p1', cols: 80, rows: 24 })
        const snap = await c.nextOf('snapshot')
        ctx.host.onPtyData('p1', 'one')
        const d1 = await c.nextOf('data')
        c.ws.close()
        await tick(150)
        expect(ctx.host.hasMirror('p1')).toBe(false)
        ctx.host.onPtyData('p1', 'while nobody watched')

        c = await viewer(token)
        await tick()
        const seedId = ctx.seedRequests[ctx.seedRequests.length - 1]
        expect(ctx.host.seedPty('p1', 'one / while nobody watched', seedId)).toBe(true)
        c.send({ t: 'visible', visible: true })
        c.send({ t: 'open', pty: 'p1', cols: 80, rows: 24, epoch: snap.epoch, seq: d1.seq })
        const again = await c.next()
        expect(again.t).toBe('snapshot')
        expect(again.epoch).not.toBe(snap.epoch)
        expect(again.data).toContain('while nobody watched')
        c.ws.close()
    })

    it('a seed answering a request from before a teardown is ignored', async () => {
        await hostWith({ mirrorGraceMs: 30, seedTimeoutMs: 5000 })
        const token = await pair(ctx)
        let c = await viewer(token)
        await tick()
        const old = ctx.seedRequests[0]
        c.ws.close()
        await tick(100)
        c = await viewer(token)
        expect(ctx.host.seedPty('p1', 'old screen', old)).toBe(false)
        await tick()
        expect(ctx.host.seedPty('p1', 'new screen', ctx.host.currentSeedId)).toBe(true)
        c.ws.close()
    })
})

describe('multiple listeners (one per served address)', () => {
    // 127.0.0.1 and ::1 stand in for two LAN interfaces.
    async function twoListeners () {
        await ctx.host.stop()
        const dir = ctx.dir
        ctx = await makeHost()
        fs.rmSync(dir, { recursive: true, force: true })
        await ctx.host.setAddresses([{ address: '127.0.0.1', kind: 'loopback' }, { address: '::1', kind: 'loopback' }])
        expect(ctx.host.listening().map(l => l.address).sort()).toEqual(['127.0.0.1', '::1'])
        return { v4: `http://127.0.0.1:${ctx.host.port}`, v6: `http://[::1]:${ctx.host.port}` }
    }

    it('serves every address on the same port; Host must name the address the request arrived on', async () => {
        const { v4, v6 } = await twoListeners()
        expect((await request('GET', `${v4}/`)).status).toBe(200)
        expect((await request('GET', `${v6}/`)).status).toBe(200)
        // Host naming the OTHER served address, or a wrong port, is refused.
        expect((await request('GET', `${v4}/`, { headers: { Host: `[::1]:${ctx.host.port}` } })).status).toBe(421)
        expect((await request('GET', `${v6}/`, { headers: { Host: `127.0.0.1:${ctx.host.port}` } })).status).toBe(421)
        expect((await request('GET', `${v4}/`, { headers: { Host: `127.0.0.1:${ctx.host.port + 1}` } })).status).toBe(421)
        // MagicDNS-looking / arbitrary names are not accepted without a cert.
        expect((await request('GET', `${v4}/`, { headers: { Host: `mini.tailnet.ts.net:${ctx.host.port}` } })).status).toBe(421)
        expect((await request('GET', `${v4}/`, { headers: { Host: `mini:${ctx.host.port}` } })).status).toBe(421)
    })

    it('WebSocket Origin must be the origin of the listener it connects to', async () => {
        const { v6 } = await twoListeners()
        const token = await pair(ctx)
        const ok = new WebSocket(`ws://[::1]:${ctx.host.port}/ws`, ['glanceterm.v1', `auth.${token}`], { headers: { Origin: v6 } })
        await new Promise((resolve, reject) => { ok.once('open', resolve); ok.once('error', reject) })
        ok.close()
        const bad = new WebSocket(`ws://[::1]:${ctx.host.port}/ws`, ['glanceterm.v1', `auth.${token}`], { headers: { Origin: `http://127.0.0.1:${ctx.host.port}` } })
        const status = await new Promise<number>(resolve => bad.once('unexpected-response', (_q, r) => resolve(r.statusCode ?? 0)))
        expect(status).toBe(403)
    })

    it('a vanished address stops being served and its sockets are dropped', async () => {
        const { v4, v6 } = await twoListeners()
        const token = await pair(ctx)
        const onV6 = new WebSocket(`ws://[::1]:${ctx.host.port}/ws`, ['glanceterm.v1', `auth.${token}`], { headers: { Origin: v6 } })
        await new Promise(resolve => onV6.once('open', resolve))
        const closed = new Promise<number>(resolve => onV6.once('close', code => resolve(code)))
        const onV4 = connect(ctx, token)
        await onV4.opened()
        await onV4.nextOf('hello')

        await ctx.host.setAddresses([{ address: '127.0.0.1', kind: 'loopback' }])
        expect(ctx.host.listening().map(l => l.address)).toEqual(['127.0.0.1'])
        expect(await closed).toBeGreaterThan(0)
        await expect(request('GET', `${v6}/`)).rejects.toThrow()
        // The surviving address keeps working, including its live socket.
        expect((await request('GET', `${v4}/`)).status).toBe(200)
        expect(onV4.ws.readyState).toBe(WebSocket.OPEN)
        ctx.host.setTabs(1, [])
        onV4.ws.close()
    })
})

describe('tailnet certificate', () => {
    function makeCert (dir: string): boolean {
        try {
            execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
                '-subj', '/CN=mini.tail1234.ts.net', '-addext', 'subjectAltName=DNS:mini.tail1234.ts.net',
                '-keyout', path.join(dir, 'mini.tail1234.ts.net.key'), '-out', path.join(dir, 'mini.tail1234.ts.net.crt')], { stdio: 'ignore' })
            return true
        } catch {
            return false
        }
    }

    it('the Tailscale listener can use the tailnet cert and accept its name; other listeners do not', async (t) => {
        const tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-tls-'))
        if (!makeCert(tlsDir)) {
            fs.rmSync(tlsDir, { recursive: true, force: true })
            t.skip()
            return
        }
        const { tls, problem } = loadTls('', '', tlsDir)
        expect(problem).toBeNull()
        expect(tls?.names).toEqual(['mini.tail1234.ts.net'])
        await ctx.host.stop()
        const devices = new DeviceStore(path.join(tlsDir, 'devices.json'))
        const host = new RemoteHost({
            approve: () => Promise.resolve(true),
            peerName: () => Promise.resolve(null),
            backend: new FakeBackend(), devices, login: await makeGate(tlsDir), assets: { '/index.html': { type: 'text/html', body: 'ok' } },
            // 127.0.0.1 plays the Tailscale address, ::1 a LAN address.
            addresses: [{ address: '127.0.0.1', kind: 'tailscale' }, { address: '::1', kind: 'lan' }],
            port: 0,
            tlsFor: a => a.kind === 'tailscale' ? { cert: tls!.cert, key: tls!.key, names: tls!.names } : { cert: tls!.cert, key: tls!.key },
        })
        await host.start()
        try {
            expect(host.listening().map(l => [l.address, l.secure]).sort()).toEqual([['127.0.0.1', true], ['::1', true]])
            const get = (url: string, hostHeader: string) => new Promise<number>((resolve, reject) => {
                const req = https.request(url, { headers: { Host: hostHeader }, rejectUnauthorized: false }, res => {
                    res.resume()
                    resolve(res.statusCode ?? 0)
                })
                req.on('error', reject)
                req.end()
            })
            const p = host.port
            expect(await get(`https://127.0.0.1:${p}/`, `mini.tail1234.ts.net:${p}`)).toBe(200)
            expect(await get(`https://127.0.0.1:${p}/`, `127.0.0.1:${p}`)).toBe(200)
            expect(await get(`https://127.0.0.1:${p}/`, `evil.ts.net:${p}`)).toBe(421)
            expect(await get(`https://[::1]:${p}/`, `[::1]:${p}`)).toBe(200)
            expect(await get(`https://[::1]:${p}/`, `mini.tail1234.ts.net:${p}`)).toBe(421)
        } finally {
            await host.stop()
            fs.rmSync(tlsDir, { recursive: true, force: true })
            ctx = await makeHost()
        }
    })
})

/** Send raw bytes on a new TCP connection; resolve when the server closes it. */
function rawRequest (port: number, text: string, timeoutMs = 2000): Promise<string> {
    return new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1')
        let out = ''
        const t = setTimeout(() => {
            sock.destroy()
            reject(new Error('server did not close the socket'))
        }, timeoutMs)
        sock.on('data', d => { out += d.toString() })
        sock.on('error', () => { /* reset is fine */ })
        sock.on('close', () => {
            clearTimeout(t)
            resolve(out)
        })
        sock.write(text)
    })
}

describe('H1: malformed upgrade requests', () => {
    it('requestPath never throws', () => {
        expect(requestPath('/ws')).toBe('/ws')
        expect(requestPath('/ws?x=1#y')).toBe('/ws')
        expect(requestPath('//%')).toBe('//%')
        expect(requestPath('http://evil/ws')).toBe('')
        expect(requestPath('*')).toBe('')
        expect(requestPath(undefined)).toBe('')
    })

    it('`//%`, `//[` and `//:99999` upgrade targets close the socket without an uncaught exception, and stop() still completes', async () => {
        const errors: unknown[] = []
        const onErr = (e: unknown) => errors.push(e)
        process.on('uncaughtException', onErr)
        try {
            const port = ctx.host.port
            for (const target of ['//%', '//[', '//:99999', '/%%', 'http://[/']) {
                await rawRequest(port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
                await rawRequest(port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
            }
            // A raw socket that never finishes its request must not block stop().
            const idle = net.connect(port, '127.0.0.1')
            idle.on('error', () => { /* destroyed by stop */ })
            await new Promise(r => idle.once('connect', r))
            idle.write('GET /ws HTTP/1.1\r\nHost: x\r\n')
            await tick(50)
            const stopped = await Promise.race([ctx.host.stop().then(() => true), new Promise(r => setTimeout(() => r(false), 3000))])
            expect(stopped).toBe(true)
            expect(errors).toEqual([])
        } finally {
            process.off('uncaughtException', onErr)
            ctx = await makeHost()
        }
    })

    it('a valid WebSocket is cut by stop() and stop() resolves', async () => {
        const token = await pair(ctx)
        const c = connect(ctx, token)
        await c.opened()
        const closed = c.closed()
        const stopped = await Promise.race([ctx.host.stop().then(() => true), new Promise(r => setTimeout(() => r(false), 3000))])
        expect(stopped).toBe(true)
        expect(await closed).toBeGreaterThan(0)
        ctx = await makeHost()
    })
})

describe('H4: a blocked address cannot lock out a valid device', () => {
    beforeEach(async () => {
        await ctx.host.stop()
        ctx = await makeHost(new FailureLimiter(3, 60_000, 60_000))
    })

    it('tokenless requests (e.g. <img src=/api/x>) are never counted', async () => {
        for (let i = 0; i < 10; i++) {
            expect((await request('GET', `${ctx.base}/api/x`)).status).toBe(401)
        }
        const token = await pair(ctx)
        expect((await request('GET', `${ctx.base}/api/session`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200)
    })

    it('a valid token works over HTTP and WS even while the address is blocked', async () => {
        const token = await pair(ctx)
        const bad = { Authorization: 'Bearer wrong-wrong-wrong-wrong-wrong' }
        for (let i = 0; i < 4; i++) {
            await request('GET', `${ctx.base}/api/session`, { headers: bad })
        }
        expect((await request('GET', `${ctx.base}/api/session`, { headers: bad })).status).toBe(429)
        expect((await request('GET', `${ctx.base}/api/session`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200)
        const c = connect(ctx, token)
        await c.opened()
        c.ws.close()
        // A wrong WS token from the blocked address is refused with 429.
        expect(await connect(ctx, 'y'.repeat(43)).rejected()).toBe(429)
    })

    it('Sec-Fetch-Site: cross-site is refused and not counted', async () => {
        const token = await pair(ctx)
        for (let i = 0; i < 5; i++) {
            const r = await request('GET', `${ctx.base}/api/session`, { headers: { 'Sec-Fetch-Site': 'cross-site', Authorization: 'Bearer wrong-wrong-wrong-wrong-wrong' } })
            expect(r.status).toBe(403)
        }
        const same = await request('GET', `${ctx.base}/api/session`, { headers: { 'Sec-Fetch-Site': 'same-origin', Authorization: `Bearer ${token}` } })
        expect(same.status).toBe(200)
        expect((await request('GET', `${ctx.base}/api/session`, { headers: { 'Sec-Fetch-Site': 'same-site', Authorization: `Bearer ${token}` } })).status).toBe(403)
    })
})

describe('login brute force: uniform answers, backoff, lockout', () => {
    it('backoff and global lockout answer exactly like a wrong password, and a valid token keeps working', async () => {
        await ctx.host.stop()
        ctx = await makeHost(new FailureLimiter(100, 60_000, 60_000), { baseDelayMs: 60_000, globalMax: 3, globalLockMs: 60_000 })
        const token = await pair(ctx)
        const login = (password: string) => request('POST', `${ctx.base}/api/login`, { body: { username: USER, password } })
        const wrong = await login('nope nope nope')
        // Inside the per-IP backoff even the right password is refused — same body.
        const backoff = await login(PASSWORD)
        for (const r of [wrong, backoff]) {
            expect(r.status).toBe(401)
            expect(r.body).toEqual({ error: LOGIN_FAILED })
        }
        ctx.gate.unlock()
        // Trip the global lockout (3 failures; each from a fresh backoff state).
        for (let i = 0; i < 3; i++) {
            const g: any = ctx.gate
            g.perIp.clear()
            await login('nope nope nope')
        }
        expect(ctx.gate.globalLockedUntil()).not.toBeNull()
        ;(ctx.gate as any).perIp.clear()
        const locked = await login(PASSWORD)
        expect(locked.status).toBe(401)
        expect(locked.body).toEqual({ error: LOGIN_FAILED })
        // An already logged-in device is never blocked.
        expect((await request('GET', `${ctx.base}/api/session`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200)
        const c = connect(ctx, token)
        await c.opened()
        c.ws.close()
        // The owner lifts it on the Mac.
        ctx.gate.unlock()
        expect((await login(PASSWORD)).status).toBe(202)
    })

    it('a hostile page (cross-site) cannot add login failures', async () => {
        await ctx.host.stop()
        ctx = await makeHost(undefined, { baseDelayMs: 60_000, globalMax: 2 })
        for (let i = 0; i < 5; i++) {
            const r = await request('POST', `${ctx.base}/api/login`, { body: { username: USER, password: 'x' }, headers: { 'Sec-Fetch-Site': 'cross-site' } })
            expect(r.status).toBe(403)
            const r2 = await request('POST', `${ctx.base}/api/login`, { body: { username: USER, password: 'x' }, headers: { Origin: 'http://evil.example' } })
            expect(r2.status).toBe(403)
        }
        expect(ctx.gate.globalLockedUntil()).toBeNull()
        expect((await request('POST', `${ctx.base}/api/login`, { body: { username: USER, password: PASSWORD } })).status).toBe(202)
    })
})

describe('M3: effective size is reported for the Mac renderer', () => {
    it('onEffectiveSize gets the cap while a browser is smaller, then null', async () => {
        await ctx.host.stop()
        const caps: [string, unknown][] = []
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-cap-'))
        const backend = new FakeBackend()
        backend.live.add('p1')
        const devices = new DeviceStore(path.join(dir, 'd.json'))
        const gate = await makeGate(dir)
        const host = new RemoteHost({
            approve: () => Promise.resolve(true),
            peerName: () => Promise.resolve(null),
            backend, devices, login: gate, assets: {}, addresses: [{ address: '127.0.0.1', kind: 'loopback' }], port: 0,
            onEffectiveSize: (id, size) => caps.push([id, size]),
            seedTimeoutMs: 20,
        })
        await host.start()
        try {
            ctx = { host, backend, devices, gate, base: `http://127.0.0.1:${host.port}`, origin: `http://127.0.0.1:${host.port}`, dir, seedRequests: [] }
            host.reportMiniSize('p1', 200, 50)
            caps.length = 0
            const token = await pair(ctx)
            const c = connect(ctx, token)
            await c.opened()
            await c.nextOf('hello')
            c.send({ t: 'visible', visible: true })
            c.send({ t: 'open', pty: 'p1', cols: 100, rows: 30 })
            await c.nextOf('snapshot')
            expect(caps).toEqual([['p1', { cols: 100, rows: 30 }]])
            c.send({ t: 'visible', visible: false })
            await tick()
            expect(caps[caps.length - 1]).toEqual(['p1', null])
            c.ws.close()
        } finally {
            await host.stop()
            fs.rmSync(dir, { recursive: true, force: true })
            ctx = await makeHost()
        }
    })
})

describe('plain-HTTP setup listener', () => {
    async function freePort (): Promise<number> {
        const srv = net.createServer()
        await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
        const port = (srv.address() as net.AddressInfo).port
        await new Promise(r => srv.close(r))
        return port
    }

    it('serves only the setup page and the CA — never the app or the API', async () => {
        const { createCa, issueLeaf } = await import('../localCa')
        const ca = createCa()
        const leaf = issueLeaf(ca, ['10.9.9.9'])
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-setup-'))
        let port = await freePort()
        let setupPort = await freePort()
        while (setupPort === port) {
            setupPort = await freePort()
        }
        const host = new RemoteHost({
            approve: () => Promise.resolve(true),
            peerName: () => Promise.resolve(null),
            backend: new FakeBackend(),
            devices: new DeviceStore(path.join(dir, 'd.json')),
            login: await makeGate(dir),
            assets: {
                '/index.html': { type: 'text/html', body: 'THE APP' },
                '/app.js': { type: 'text/javascript', body: 'APPJS' },
                '/setup.html': { type: 'text/html', body: 'SETUP __HTTPS_URL__' },
            },
            addresses: [{ address: '127.0.0.1', kind: 'lan' }],
            port,
            setupPort,
            tlsFor: () => ({ cert: leaf.certPem, key: leaf.keyPem }),
            caCertPem: () => ca.certPem,
        })
        await host.start()
        try {
            expect(host.listening()[0]).toMatchObject({ secure: true, setupPort })
            port = host.port
            const base = `http://127.0.0.1:${setupPort}`
            const page = await request('GET', `${base}/`)
            expect(page.status).toBe(200)
            expect(page.body).toBe(`SETUP https://127.0.0.1:${port}/`)
            const caRes = await request('GET', `${base}/ca.crt`)
            expect(caRes.status).toBe(200)
            expect(caRes.body).toBe(ca.certPem)
            for (const p of ['/app.js', '/index.html?x', '/api/session', '/api/info', '/ws', '/sw.js']) {
                const r = await request('GET', `${base}${p}`)
                expect(r.body).not.toContain('APP')
                expect(r.status === 404 || p.startsWith('/index.html')).toBe(true)
            }
            expect((await request('POST', `${base}/api/login`, { body: { username: USER, password: PASSWORD } })).status).toBe(405)
            expect((await request('GET', `${base}/`, { headers: { Host: 'evil.example' } })).status).toBe(421)
        } finally {
            await host.stop()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('peer filter and connection caps (review r2)', () => {
    async function hostWith (peers: string[] | undefined, setupPort?: number): Promise<{ host: RemoteHost, dir: string }> {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-peer-'))
        const host = new RemoteHost({
            approve: () => Promise.resolve(true),
            peerName: () => Promise.resolve(null),
            backend: new FakeBackend(),
            devices: new DeviceStore(path.join(dir, 'd.json')),
            login: await makeGate(dir),
            assets: { '/index.html': { type: 'text/html', body: 'hi' }, '/setup.html': { type: 'text/html', body: 'setup' } },
            addresses: [{ address: '127.0.0.1', kind: 'lan', peers }],
            port: 0,
            setupPort,
            allowLoopback: true,
        })
        await host.start()
        return { host, dir }
    }

    /** Resolves 'closed' if the server drops the TCP connection, else 'open'. */
    function probe (port: number): Promise<'open' | 'closed'> {
        return new Promise(resolve => {
            const sock = net.connect(port, '127.0.0.1')
            const t = setTimeout(() => {
                sock.destroy()
                resolve('open')
            }, 200)
            sock.on('error', () => undefined)
            sock.on('close', () => {
                clearTimeout(t)
                resolve('closed')
            })
        })
    }

    it('drops connections whose source is outside the listener\'s approved subnet (bound address alone is not enough)', async () => {
        const blocked = await hostWith(['10.0.0.0/8'])
        const allowed = await hostWith(['127.0.0.0/8'])
        try {
            expect(await probe(blocked.host.port)).toBe('closed')
            await expect(request('GET', `http://127.0.0.1:${blocked.host.port}/`)).rejects.toThrow()
            expect(await probe(allowed.host.port)).toBe('open')
            expect((await request('GET', `http://127.0.0.1:${allowed.host.port}/`)).status).toBe(200)
        } finally {
            for (const h of [blocked, allowed]) {
                await h.host.stop()
                fs.rmSync(h.dir, { recursive: true, force: true })
            }
        }
    })

    it('caps sockets per source address', async () => {
        const { host, dir } = await hostWith(undefined)
        const socks: net.Socket[] = []
        try {
            for (let i = 0; i < MAX_PER_IP + 6; i++) {
                const s = net.connect(host.port, '127.0.0.1')
                s.on('error', () => undefined)
                socks.push(s)
            }
            await tick(200)
            const open = socks.filter(s => !s.destroyed && s.readyState === 'open').length
            expect(open).toBe(MAX_PER_IP)
            // Closing some frees slots again.
            socks.slice(0, 4).forEach(s => s.destroy())
            await tick(100)
            expect(await probe(host.port)).toBe('open')
        } finally {
            socks.forEach(s => s.destroy())
            await host.stop()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('setup listener obeys the peer filter too', () => {
    it('drops out-of-subnet sources on the plain-HTTP setup port', async () => {
        const { createCa, issueLeaf } = await import('../localCa')
        const ca = createCa()
        const leaf = issueLeaf(ca, ['10.9.9.9'])
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-setup-peer-'))
        const srv = net.createServer()
        await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
        const setupPort = (srv.address() as net.AddressInfo).port
        await new Promise(r => srv.close(r))
        const host = new RemoteHost({
            approve: () => Promise.resolve(true),
            peerName: () => Promise.resolve(null),
            backend: new FakeBackend(), devices: new DeviceStore(path.join(dir, 'd.json')), login: await makeGate(dir),
            assets: { '/setup.html': { type: 'text/html', body: 'SETUP' } },
            addresses: [{ address: '127.0.0.1', kind: 'lan', peers: ['10.0.0.0/8'] }],
            port: 0, setupPort,
            tlsFor: () => ({ cert: leaf.certPem, key: leaf.keyPem }), caCertPem: () => ca.certPem,
        })
        await host.start()
        try {
            expect(host.listening()[0].setupPort).toBe(setupPort)
            await expect(request('GET', `http://127.0.0.1:${setupPort}/`)).rejects.toThrow()
        } finally {
            await host.stop()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('new / close tab over the WebSocket', () => {
    async function hostWithActions (guard?: TabCreationGuard) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-tabs-'))
        const backend = new FakeBackend()
        backend.live.add('p1')
        const calls: unknown[][] = []
        const tabActions: TabActions = {
            newTab: async (cwd, device) => {
                calls.push(['new', cwd, device.name])
                backend.live.add('p9')
                return { ok: true, pty: 'p9', cwd: '/w' }
            },
            closeTab: async (pty, confirmed, device, window) => {
                calls.push(['close', pty, confirmed, device.name, window])
                return confirmed ? { ok: true } : { ok: false, needsConfirm: true, processes: ['vim'] }
            },
        }
        const devices = new DeviceStore(path.join(dir, 'd.json'))
        const gate = await makeGate(dir)
        const host = new RemoteHost({
            approve: () => Promise.resolve(true),
            peerName: () => Promise.resolve(null),
            backend, devices, login: gate, assets: {}, addresses: [{ address: '127.0.0.1', kind: 'loopback' }], port: 0,
            tabActions, tabGuard: guard,
        })
        await host.start()
        ctx = { host, backend, devices, gate, base: `http://127.0.0.1:${host.port}`, origin: `http://127.0.0.1:${host.port}`, dir }
        host.setTabs(3, [
            { ptyId: 'p1', title: 'shell', agent: null, model: null, status: 'no_ai', subagents: 0, tokensIn: null, tokensOut: null, cwd: '/w', index: 0, active: true },
            { ptyId: null, title: 'ssh', agent: null, model: null, status: 'no_ai', subagents: 0, tokensIn: null, tokensOut: null, cwd: null, index: 1, active: false },
        ])
        const token = await pair(ctx)
        const c = connect(ctx, token)
        await c.opened()
        await c.nextOf('hello')
        return { c, calls }
    }

    it('new-tab: the renderer round-trip result comes back with the new PTY; rate limit and cap apply', async () => {
        await ctx.host.stop()
        let t = 0
        const { c, calls } = await hostWithActions(new TabCreationGuard(2, 1000, () => t))
        c.send({ t: 'new-tab', reqId: 1, cwd: '/w/x' })
        expect(await c.nextOf('new-tab-result')).toEqual({ t: 'new-tab-result', reqId: 1, ok: true, pty: 'p9', cwd: '/w' })
        expect(calls).toEqual([['new', '/w/x', 'Air']])
        c.send({ t: 'new-tab', reqId: 2 })
        expect(await c.nextOf('new-tab-result')).toMatchObject({ reqId: 2, ok: false, message: expect.stringMatching(/Too fast/) })
        t = 1000
        c.send({ t: 'new-tab', reqId: 3 })
        expect((await c.nextOf('new-tab-result')).ok).toBe(true)
        t = 2000
        c.send({ t: 'new-tab', reqId: 4 })
        expect(await c.nextOf('new-tab-result')).toMatchObject({ reqId: 4, ok: false, message: expect.stringMatching(/without anyone using the Mac/) })
        // Local input on the Mac lifts the cap.
        ctx.host.noteMiniInput('p1')
        c.send({ t: 'new-tab', reqId: 5 })
        expect((await c.nextOf('new-tab-result')).ok).toBe(true)
        expect(calls).toHaveLength(3)
        c.ws.close()
    })

    it('close-tab: unknown and non-local tabs are refused; a busy tab needs confirmation; the owning window is targeted', async () => {
        await ctx.host.stop()
        const { c, calls } = await hostWithActions()
        c.send({ t: 'close-tab', reqId: 1, pty: 'nope' })
        expect(await c.nextOf('close-tab-result')).toMatchObject({ reqId: 1, ok: false, message: 'Not a local terminal tab' })
        c.send({ t: 'close-tab', reqId: 2, pty: null })
        expect(await c.nextOf('close-tab-result')).toMatchObject({ reqId: 2, ok: false })
        expect(calls).toEqual([])
        c.send({ t: 'close-tab', reqId: 3, pty: 'p1' })
        expect(await c.nextOf('close-tab-result')).toEqual({ t: 'close-tab-result', reqId: 3, ok: false, needsConfirm: true, processes: ['vim'] })
        c.send({ t: 'close-tab', reqId: 4, pty: 'p1', confirmed: true })
        expect(await c.nextOf('close-tab-result')).toEqual({ t: 'close-tab-result', reqId: 4, ok: true })
        expect(calls).toEqual([['close', 'p1', false, 'Air', 3], ['close', 'p1', true, 'Air', 3]])
        // A PTY that exited is refused even if still listed.
        ctx.backend.live.delete('p1')
        c.send({ t: 'close-tab', reqId: 5, pty: 'p1', confirmed: true })
        expect(await c.nextOf('close-tab-result')).toMatchObject({ reqId: 5, ok: false })
        c.ws.close()
    })

    it('without a token or from a foreign origin nothing can be sent at all', async () => {
        await ctx.host.stop()
        await hostWithActions()
        expect(await connect(ctx, null).rejected()).toBe(401)
        const token = await pair(ctx, 'Other')
        expect(await connect(ctx, token, { origin: 'http://evil.example' }).rejected()).toBe(403)
    })

    it('a host without tab actions refuses both', async () => {
        const token = await pair(ctx)
        const c = connect(ctx, token)
        await c.opened()
        await c.nextOf('hello')
        c.send({ t: 'new-tab', reqId: 1 })
        expect((await c.nextOf('new-tab-result')).ok).toBe(false)
        c.ws.close()
    })
})

describe('a new device must be allowed on the Mac', () => {
    const login = (c: Ctx, extra: Record<string, unknown> = {}) => request('POST', `${c.base}/api/login`, { body: { username: USER, password: PASSWORD, name: 'Air', ...extra } })
    const session = (c: Ctx, token: string) => request('GET', `${c.base}/api/session`, { headers: { Authorization: `Bearer ${token}` } })
    const tick = () => new Promise(r => setTimeout(r, 10))

    /** A host whose owner answers through `answer`. */
    async function asking (): Promise<{ asked: { req: ApprovalRequest, signal: AbortSignal, answer: (ok: boolean) => void }[] }> {
        await ctx.host.stop()
        const asked: { req: ApprovalRequest, signal: AbortSignal, answer: (ok: boolean) => void }[] = []
        ctx = await makeHost(undefined, undefined, {
            approve: (req, signal) => new Promise(answer => asked.push({ req, signal, answer })),
            peerName: () => Promise.resolve('someones-laptop'),
        })
        return { asked }
    }

    it('nothing is handed out until the owner clicks Allow; then one device is signed in', async () => {
        const { asked } = await asking()
        const r = await login(ctx)
        expect(r.status).toBe(202)
        expect(r.body.token).toBeUndefined()
        await tick()
        expect(asked).toHaveLength(1)
        expect(asked[0].req).toMatchObject({ name: 'Air', ip: '127.0.0.1', peerName: 'someones-laptop', code: r.body.code })
        const wait = () => request('POST', `${ctx.base}/api/login/wait`, { body: { request: r.body.request } })
        expect((await wait()).status).toBe(202)
        expect(ctx.devices.list()).toEqual([])
        // The waiting secret is not a login.
        expect((await session(ctx, r.body.request)).status).toBe(401)
        asked[0].answer(true)
        await tick()
        const ok = await wait()
        expect(ok.status).toBe(200)
        expect((await session(ctx, ok.body.token)).status).toBe(200)
        expect((await wait()).body.token).toBe(ok.body.token)
        expect(ctx.devices.list()).toHaveLength(1)
    })

    it('a wrong password never reaches the owner', async () => {
        const { asked } = await asking()
        expect((await login(ctx, { password: 'wrong wrong' })).status).toBe(401)
        await tick()
        expect(asked).toEqual([])
    })

    it('"Don\'t allow" refuses, and that address cannot ask again right away', async () => {
        const { asked } = await asking()
        const r = await login(ctx)
        await tick()
        asked[0].answer(false)
        await tick()
        expect((await collect(ctx, r.body.request)).status).toBe(403)
        expect((await login(ctx)).status).toBe(403)
        await tick()
        expect(asked).toHaveLength(1)
        expect(ctx.devices.list()).toEqual([])
    })

    it('a guessed or missing request secret gets nothing', async () => {
        const { asked } = await asking()
        await login(ctx)
        await tick()
        asked[0].answer(true)
        await tick()
        for (const secret of [undefined, '', 'x'.repeat(43), 5, null]) {
            expect((await request('POST', `${ctx.base}/api/login/wait`, { body: { request: secret } })).status).toBe(403)
        }
        expect(ctx.devices.list()).toEqual([])
    })

    it('cancelling in the browser takes the question off the screen, and a late Allow is void', async () => {
        const { asked } = await asking()
        const r = await login(ctx)
        await tick()
        await request('POST', `${ctx.base}/api/login/cancel`, { body: { request: r.body.request } })
        expect(asked[0].signal.aborted).toBe(true)
        asked[0].answer(true)
        await tick()
        expect((await collect(ctx, r.body.request)).status).toBe(403)
    })

    it('a password change voids waiting requests, even allowed ones not picked up yet', async () => {
        const { asked } = await asking()
        const r = await login(ctx)
        await tick()
        asked[0].answer(true)
        await tick()
        ctx.host.revokeAll()
        expect((await collect(ctx, r.body.request)).status).toBe(403)
        expect(ctx.devices.list()).toEqual([])
    })

    it('a device allowed before logs in with its old token and the password, without a new question', async () => {
        const { asked } = await asking()
        const r = await login(ctx)
        await tick()
        asked[0].answer(true)
        await tick()
        const old = (await collect(ctx, r.body.request)).body.token
        const again = await login(ctx, { known: old })
        expect(again.status).toBe(200)
        expect(asked).toHaveLength(1)
        expect(ctx.devices.list()).toHaveLength(1)
        // The old token is replaced, and worthless without the password.
        expect((await session(ctx, old)).status).toBe(401)
        expect((await login(ctx, { known: again.body.token, password: 'wrong wrong' })).status).toBe(401)
    })

    it('a password check overtaken by a password change or a stop leads nowhere', async () => {
        for (const overtake of [() => ctx.host.revokeAll(), () => (ctx.host as any).approvals.cancelAll()]) {
            const { asked } = await asking()
            const { gate } = ctx
            const original = gate.attempt.bind(gate)
            gate.attempt = async (...args) => {
                const r = await original(...args)
                overtake()
                return r
            }
            const r = await login(ctx)
            expect(r.status).toBe(401)
            expect(r.body).toEqual({ error: LOGIN_FAILED })
            await tick()
            expect(asked).toEqual([])
        }
    })

    it('a revoked device has to be allowed again', async () => {
        const { asked } = await asking()
        const r = await login(ctx)
        await tick()
        asked[0].answer(true)
        await tick()
        const ok = await collect(ctx, r.body.request)
        ctx.host.revokeDevice(ok.body.device.id)
        expect((await login(ctx, { known: ok.body.token })).status).toBe(202)
        await tick()
        expect(asked).toHaveLength(2)
    })
})
