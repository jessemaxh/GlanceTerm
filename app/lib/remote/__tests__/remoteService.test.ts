import * as fs from 'fs'
import * as http from 'http'
import * as https from 'https'
import * as os from 'os'
import * as path from 'path'
import * as tls from 'tls'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { RemoteService, PtyLayer } from '../remoteService'
import { ApprovalPrompt } from '../approvals'
import { DeviceStore } from '../devices'
import { CredentialStore } from '../credentials'
import { PtyObserver } from '../resizeRouting'
import { NetworkCandidate } from '../network'
import { fingerprint } from '../localCa'

/**
 * RemoteService lifecycle without Electron: a fake PTY layer, fake network
 * candidates (bound to loopback in their place) and real HTTPS listeners.
 */
class FakePtys implements PtyLayer {
    observer: PtyObserver | null = null
    ptys = [{ id: 'old', cols: 100, rows: 30 }]
    list () { return this.ptys }
    exists (id: string) { return this.ptys.some(p => p.id === id) }
    write () { /* unused */ }
    applySize () { /* unused */ }
    setObserver (o: PtyObserver | null) { this.observer = o }
}

const USER = 'owner'
const PASSWORD = 'correct horse battery'

// Fake networks → the loopback address each is bound to in the test.
const LAN: NetworkCandidate = { key: 'en0|192.168.50.0/24', kind: 'lan', iface: 'en0', address: '192.168.50.10', subnet: '192.168.50.0/24', label: 'Wi-Fi / Ethernet en0 192.168.50.0/24', recommended: true }
const TS: NetworkCandidate = { key: 'tailscale', kind: 'tailscale', iface: 'utun4', address: '100.100.1.1', subnet: '100.100.1.1/32', label: 'Tailscale (utun4) 100.100.1.1', recommended: true }
const BRIDGE: NetworkCandidate = { key: 'bridge100|192.168.64.0/24', kind: 'bridge', iface: 'bridge100', address: '192.168.64.1', subnet: '192.168.64.0/24', label: 'Bridge', recommended: false }
const BIND: Record<string, string> = { '192.168.50.10': '127.0.0.1', '100.100.1.1': '::1', '192.168.64.1': '::1' }

let dir = ''
let ptys = new FakePtys()
let candidates: NetworkCandidate[] = []
let events: unknown[][] = []
let svc: RemoteService | null = null
let devices: DeviceStore | null = null
let creds: CredentialStore | null = null
let notes: [string, string][] = []
let approve: ApprovalPrompt = () => Promise.resolve(true)

function makeService (): RemoteService {
    devices = new DeviceStore(path.join(dir, 'devices.json'))
    creds = new CredentialStore(path.join(dir, 'account.json'))
    return new RemoteService({
        ptys,
        broadcast: (...args: unknown[]) => events.push(args),
        devices: () => devices!,
        credentials: () => creds!,
        caDir: path.join(dir, 'ca'),
        assets: () => ({ '/index.html': { type: 'text/html', body: 'ok' } }),
        detectNetworks: () => Promise.resolve(candidates),
        loadTls: () => ({ tls: null, problem: null }),
        loginGate: { baseDelayMs: 0 },
        hostName: 'test',
        retryMs: 60_000,
        bindAddressFor: a => a.address in BIND ? BIND[a.address] : a.address,
        // Loopback stands in for the networks, so the peer filter (tested in
        // remoteHost.test.ts) is off here.
        peersFor: () => undefined,
        notify: (title, body) => notes.push([title, body]),
        approveDevice: (request, signal) => approve(request, signal),
    })
}

async function start (approved: string[], withPassword = true): Promise<RemoteService> {
    svc = makeService()
    if (withPassword) {
        await creds!.set(USER, PASSWORD)
    }
    await svc.configure({ enabled: true, port: 0, approvedNetworks: approved })
    return svc
}

function caOpts (s: RemoteService, ip: string): https.RequestOptions {
    return { ca: s.caPem()!, agent: false, checkServerIdentity: (_h, cert) => tls.checkServerIdentity(ip, cert) }
}

function req (s: RemoteService, method: string, bindHost: string, ip: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number, body: any }> {
    const port = s.hostForTests!.port
    const hostHeader = bindHost.includes(':') ? `[${bindHost}]:${port}` : `${bindHost}:${port}`
    return new Promise((resolve, reject) => {
        const r = https.request({ host: bindHost, port, path: p, method, headers: { 'Content-Type': 'application/json', Host: hostHeader, ...headers }, ...caOpts(s, ip) }, res => {
            let b = ''
            res.on('data', d => { b += d })
            res.on('end', () => {
                let parsed: any = b
                try {
                    parsed = JSON.parse(b)
                } catch { /* text */ }
                resolve({ status: res.statusCode ?? 0, body: parsed })
            })
        })
        r.on('error', reject)
        if (body !== undefined) {
            r.write(JSON.stringify(body))
        }
        r.end()
    })
}

async function login (s: RemoteService, bindHost = '127.0.0.1', ip = LAN.address): Promise<string> {
    const r = await req(s, 'POST', bindHost, ip, '/api/login', { username: USER, password: PASSWORD, name: 'Air' })
    expect(r.status).toBe(202)
    for (let i = 0; i < 100; i++) {
        const w = await req(s, 'POST', bindHost, ip, '/api/login/wait', { request: r.body.request })
        if (w.status !== 202) {
            expect(w.status).toBe(200)
            return w.body.token
        }
        await new Promise(x => setTimeout(x, 5))
    }
    throw new Error('login was not approved')
}

async function openWs (s: RemoteService, token: string): Promise<WebSocket> {
    const port = s.hostForTests!.port
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, ['glanceterm.v1', `auth.${token}`], { headers: { Origin: `https://127.0.0.1:${port}` }, ...caOpts(s, LAN.address) } as any)
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    return ws
}

const flush = () => new Promise(r => setTimeout(r, 20))

function listening (s: RemoteService): string[] {
    return s.hostForTests!.listening().map(l => l.address).sort()
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-svc-'))
    ptys = new FakePtys()
    candidates = [LAN]
    events = []
    notes = []
})
afterEach(async () => {
    await svc?.shutdown()
    svc = null
    fs.rmSync(dir, { recursive: true, force: true })
})

describe('account', () => {
    it('cannot start without a password', async () => {
        const s = await start([LAN.key], false)
        expect(s.status().state).toBe('no-password')
        expect(s.hostForTests).toBeNull()
        await s.setPassword(USER, PASSWORD)
        expect(s.status().state).toBe('listening')
    })

    it('changing the password signs out every device (live sockets too)', async () => {
        const s = await start([LAN.key])
        const token = await login(s)
        const port = s.hostForTests!.port
        const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, ['glanceterm.v1', `auth.${token}`], { headers: { Origin: `https://127.0.0.1:${port}` }, ...caOpts(s, LAN.address) } as any)
        await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
        const closed = new Promise<number>(resolve => ws.once('close', c => resolve(c)))
        await s.setPassword(USER, 'a brand new password')
        expect(await closed).toBe(4001)
        expect(devices!.list()).toEqual([])
        expect((await req(s, 'GET', '127.0.0.1', LAN.address, '/api/session', undefined, { Authorization: `Bearer ${token}` })).status).toBe(401)
        expect((await req(s, 'POST', '127.0.0.1', LAN.address, '/api/login', { username: USER, password: PASSWORD })).status).toBe(401)
        expect((await req(s, 'POST', '127.0.0.1', LAN.address, '/api/login', { username: USER, password: 'a brand new password' })).status).toBe(202)
    })
})

describe('approved networks only', () => {
    it('unapproved networks get no listener; approving opens one on the next converge; unapproving closes it and its sockets', async () => {
        candidates = [LAN, TS]
        const s = await start([])
        expect(s.status().state).toBe('no-network')
        expect(listening(s)).toEqual([])
        expect(s.status().networks.map(n => [n.key, n.approved])).toEqual([[LAN.key, false], [TS.key, false]])

        await s.configure({ enabled: true, port: 0, approvedNetworks: [LAN.key] })
        expect(listening(s)).toEqual(['127.0.0.1'])
        expect(s.status().state).toBe('listening')
        const token = await login(s)

        await s.configure({ enabled: true, port: 0, approvedNetworks: [LAN.key, TS.key] })
        expect(listening(s)).toEqual(['127.0.0.1', '::1'])
        expect(s.hostForTests!.listening().every(l => l.secure)).toBe(true)

        const port = s.hostForTests!.port
        const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, ['glanceterm.v1', `auth.${token}`], { headers: { Origin: `https://127.0.0.1:${port}` }, ...caOpts(s, LAN.address) } as any)
        await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
        const closed = new Promise<number>(resolve => ws.once('close', c => resolve(c)))
        await s.configure({ enabled: true, port: 0, approvedNetworks: [TS.key] })
        expect(listening(s)).toEqual(['::1'])
        expect(await closed).toBeGreaterThan(0)
        await expect(req(s, 'GET', '127.0.0.1', LAN.address, '/')).rejects.toThrow()
    })

    it('a network that appears later is not served until approved (within one recheck)', async () => {
        const s = await start([LAN.key])
        expect(listening(s)).toEqual(['127.0.0.1'])
        candidates = [LAN, BRIDGE]
        await s.recheckNow()
        expect(listening(s)).toEqual(['127.0.0.1'])
        expect(s.status().networks.find(n => n.key === BRIDGE.key)).toMatchObject({ approved: false, recommended: false })
        await s.configure({ enabled: true, port: 0, approvedNetworks: [LAN.key, BRIDGE.key] })
        expect(listening(s)).toEqual(['127.0.0.1', '::1'])
    })
    it('Refresh: Tailscale going down/up updates the listeners and the status right away', async () => {
        candidates = [LAN, TS]
        const s = await start([LAN.key, TS.key])
        expect(listening(s)).toEqual(['127.0.0.1', '::1'])
        candidates = [LAN]
        const down = await s.refreshNetworks()
        expect(listening(s)).toEqual(['127.0.0.1'])
        expect(down.networks.map(n => n.key)).toEqual([LAN.key])
        expect(down.endpoints.length).toBe(1)
        candidates = [LAN, TS]
        const up = await s.refreshNetworks()
        expect(listening(s)).toEqual(['127.0.0.1', '::1'])
        expect(up.networks.map(n => n.key)).toEqual([LAN.key, TS.key])
        expect(up.endpoints.length).toBe(2)
    })

    it('Refresh while off only re-detects the list (no listener)', async () => {
        candidates = [LAN]
        svc = makeService()
        await creds!.set(USER, PASSWORD)
        await svc.configure({ enabled: false, port: 0, approvedNetworks: [LAN.key, TS.key] })
        candidates = [LAN, TS]
        const st = await svc.refreshNetworks()
        expect(st.state).toBe('off')
        expect(st.networks.map(n => n.key)).toEqual([LAN.key, TS.key])
        expect(svc.hostForTests).toBeNull()
    })
})

describe('signed-in devices show IP and computer name', () => {
    it('login records the IP; the computer name is looked up for it', async () => {
        candidates = [LAN]
        const s = await start([LAN.key])
        await login(s)
        const d = s.status().devices[0]
        expect(d.lastIp).toBe('127.0.0.1')
        await new Promise(resolve => setTimeout(resolve, 50))
        expect(s.status().devices[0].peerName).toBeTruthy()
    })
})

describe('HTTPS on every listener with the local CA', () => {
    it('leaf covers the served IPs; a new served address re-issues the leaf but keeps the CA', async () => {
        const s = await start([LAN.key])
        const ca1 = fingerprint(s.caPem()!)
        expect(s.leafForTests!.ips).toBe('192.168.50.10')
        expect(await req(s, 'GET', '127.0.0.1', LAN.address, '/')).toMatchObject({ status: 200 })

        candidates = [LAN, TS]
        await s.configure({ enabled: true, port: 0, approvedNetworks: [LAN.key, TS.key] })
        expect(s.leafForTests!.ips).toBe('100.100.1.1,192.168.50.10')
        expect(fingerprint(s.caPem()!)).toBe(ca1)
        // Both listeners present the new leaf (the old one would fail the identity check for 100.100.1.1).
        expect(await req(s, 'GET', '127.0.0.1', TS.address, '/')).toMatchObject({ status: 200 })
        expect(await req(s, 'GET', '::1', TS.address, '/')).toMatchObject({ status: 200 })
        expect(s.status().ca?.fingerprint).toBe(ca1)
        expect(s.status().endpoints.map(e => e.url)).toEqual([`https://127.0.0.1:${s.hostForTests!.port}/`, `https://[::1]:${s.hostForTests!.port}/`])
    })

    it('the CA (public part only) is downloadable without auth', async () => {
        const s = await start([LAN.key])
        const r = await req(s, 'GET', '127.0.0.1', LAN.address, '/ca.crt')
        expect(r.status).toBe(200)
        expect(r.body).toBe(s.caPem())
        expect(String(r.body)).not.toMatch(/PRIVATE KEY/)
    })

    it('regenerating the CA changes the fingerprint and the served chain', async () => {
        const s = await start([LAN.key])
        const old = s.caPem()!
        await s.regenerateCa()
        expect(fingerprint(s.caPem()!)).not.toBe(fingerprint(old))
        // A client still trusting the old CA is now refused.
        const port = s.hostForTests!.port
        await expect(new Promise((resolve, reject) => {
            const r = https.request({ host: '127.0.0.1', port, path: '/', agent: false, ca: old, checkServerIdentity: (_h, cert) => tls.checkServerIdentity(LAN.address, cert) }, resolve)
            r.on('error', reject)
            r.end()
        })).rejects.toThrow()
        expect(await req(s, 'GET', '127.0.0.1', LAN.address, '/')).toMatchObject({ status: 200 })
    })
})

describe('M5: observer while a device is logged in, mirrors while a browser is connected', () => {
    it('no observer with nobody logged in; login installs it but mirrors nothing; a connection mirrors (and asks for seeds); revoking the last device turns it all off', async () => {
        const s = await start([LAN.key])
        expect(s.status().mirroring).toBe(false)
        expect(ptys.observer).toBeNull()
        const token = await login(s)
        expect(ptys.observer).not.toBeNull()
        // Logged in, nobody connected: output is not parsed anywhere.
        ptys.observer!.onPtyData('old', Buffer.from('unseen'))
        expect(s.status().mirroring).toBe(false)
        expect(s.hostForTests!.hasMirror('old')).toBe(false)
        await flush()
        expect(events.some(e => e[0] === 'remote:request-seed')).toBe(false)

        await openWs(s, token)
        await flush()
        expect(s.status().mirroring).toBe(true)
        expect(s.hostForTests!.hasMirror('old')).toBe(true)
        const seedReq = events.find(e => e[0] === 'remote:request-seed')!
        expect(typeof seedReq[1]).toBe('number')
        ptys.observer!.onPtyData('old', Buffer.from(' +after'))
        s.seed([{ ptyId: 'old', data: 'HISTORY' }], (seedReq[1] as number) - 1) // stale → ignored
        expect((s.hostForTests as any).mirrors.get('old').cold).toBe(true)
        s.seed([{ ptyId: 'old', data: 'HISTORY' }], seedReq[1])
        expect((await (s.hostForTests as any).mirrors.get('old').snapshot()).data).toContain('HISTORY +after')
        s.revoke(devices!.list()[0].id)
        expect(s.status().mirroring).toBe(false)
        expect(s.hostForTests!.hasMirror('old')).toBe(false)
        expect(ptys.observer).toBeNull()
    })
})

describe('M4: losing every network keeps the host and its mirrors', () => {
    it('listeners close, mirrors survive (within the grace period), serving resumes', async () => {
        const s = await start([LAN.key])
        const token = await login(s)
        await openWs(s, token)
        await flush()
        const host = s.hostForTests!
        const seedId = events.find(e => e[0] === 'remote:request-seed')![1]
        s.seed([{ ptyId: 'old', data: '' }], seedId)
        ptys.observer!.onPtyData('old', Buffer.from('before sleep'))
        candidates = []
        await s.recheckNow()
        expect(s.status().state).toBe('no-network')
        expect(host.listening()).toEqual([])
        expect(s.hostForTests).toBe(host)
        ptys.observer!.onPtyData('old', Buffer.from(' / during sleep'))
        candidates = [LAN]
        await s.recheckNow()
        expect(s.status().state).toBe('listening')
        expect((await (host as any).mirrors.get('old').snapshot()).data).toContain('before sleep / during sleep')
    })
})

describe('L3: bind failures are reported precisely', () => {
    it('a taken port is named with its address', async () => {
        const blocker = http.createServer()
        await new Promise<void>(r => blocker.listen(0, '127.0.0.1', () => r()))
        const port = (blocker.address() as any).port
        try {
            svc = makeService()
            await creds!.set(USER, PASSWORD)
            await svc.configure({ enabled: true, port, approvedNetworks: [LAN.key] })
            const st = svc.status()
            expect(st.state).toBe('error')
            expect(st.message).toContain(`port ${port} is already in use on 127.0.0.1`)
        } finally {
            await svc?.shutdown()
            svc = null
            await new Promise(r => blocker.close(r))
        }
    })
})

describe('busy chain recovers from failures (review r2)', () => {
    it('a CA write error becomes an error state, later configures work, shutdown resolves, nothing rejects', async () => {
        const ro = path.join(dir, 'ro')
        fs.mkdirSync(ro)
        fs.chmodSync(ro, 0o500)
        const unhandled: unknown[] = []
        const onUnhandled = (e: unknown) => unhandled.push(e)
        process.on('unhandledRejection', onUnhandled)
        try {
            devices = new DeviceStore(path.join(dir, 'devices.json'))
            creds = new CredentialStore(path.join(dir, 'account.json'))
            await creds.set(USER, PASSWORD)
            svc = new RemoteService({
                ptys, broadcast: () => undefined, devices: () => devices!, credentials: () => creds!,
                caDir: path.join(ro, 'ca'), assets: () => ({}), detectNetworks: () => Promise.resolve([LAN]),
                loadTls: () => ({ tls: null, problem: null }), retryMs: 60_000,
                bindAddressFor: a => a.address in BIND ? BIND[a.address] : a.address, peersFor: () => undefined,
            })
            await expect(svc.configure({ enabled: true, port: 0, approvedNetworks: [LAN.key] })).resolves.toBeUndefined()
            expect(svc.status().state).toBe('error')
            expect(svc.status().message).toMatch(/EACCES|permission/i)
            fs.chmodSync(ro, 0o700)
            await expect(svc.configure({ enabled: false, port: 0, approvedNetworks: [] })).resolves.toBeUndefined()
            expect(svc.status().state).toBe('off')
            await expect(svc.configure({ enabled: true, port: 0, approvedNetworks: [LAN.key] })).resolves.toBeUndefined()
            expect(svc.status().state).toBe('listening')
            await expect(svc.recheckNow()).resolves.toBeUndefined()
            await expect(svc.shutdown()).resolves.toBeUndefined()
            svc = null
            await new Promise(r => setTimeout(r, 20))
            expect(unhandled).toEqual([])
        } finally {
            fs.chmodSync(ro, 0o700)
            process.off('unhandledRejection', onUnhandled)
        }
    })

    it('set-password reports success once the password changed, even if a later step fails', async () => {
        const s = await start([LAN.key])
        await login(s)
        const orig = devices!.revokeAll.bind(devices!)
        devices!.revokeAll = () => { throw new Error('disk full') }
        try {
            const r = await s.setPassword(USER, 'another long password')
            expect(r.warning).toMatch(/disk full/)
            expect(await creds!.verify(USER, 'another long password')).toBe(true)
        } finally {
            devices!.revokeAll = orig
        }
    })
})

describe('ESC from a browser', () => {
    it('is broadcast to the windows as a PTY id', async () => {
        const s = await start([LAN.key])
        ;(s.hostForTests as any).opts.onEscInput('p1')
        expect(events.filter(e => e[0] === 'remote:esc')).toEqual([['remote:esc', 'p1']])
    })
})

describe('login lockout notifies the owner once (review r2)', () => {
    it('posts one Mac notification per lockout', async () => {
        svc = makeService()
        await creds!.set(USER, PASSWORD)
        const deps: any = (svc as any).deps
        deps.loginGate = { baseDelayMs: 0, globalMax: 3 }
        await svc.configure({ enabled: true, port: 0, approvedNetworks: [LAN.key] })
        for (let i = 0; i < 6; i++) {
            await req(svc, 'POST', '127.0.0.1', LAN.address, '/api/login', { username: USER, password: 'wrong wrong' })
        }
        expect(notes).toHaveLength(1)
        expect(notes[0][0]).toMatch(/logins paused/)
        expect(svc.status().loginLockedUntil).not.toBeNull()
        svc.unlockLogin()
        for (let i = 0; i < 3; i++) {
            await req(svc, 'POST', '127.0.0.1', LAN.address, '/api/login', { username: USER, password: 'wrong wrong' })
        }
        expect(notes).toHaveLength(2)
    })
})

describe('new / close tab: renderer round-trip (mocked IPC)', () => {
    function serviceWithWindows (answer: (event: string, payload: any) => unknown) {
        const sent: [number | null, string, any][] = []
        devices = new DeviceStore(path.join(dir, 'devices.json'))
        creds = new CredentialStore(path.join(dir, 'account.json'))
        const s: RemoteService = new RemoteService({
            ptys, broadcast: () => undefined, devices: () => devices!, credentials: () => creds!,
            caDir: path.join(dir, 'ca'), assets: () => ({}), detectNetworks: () => Promise.resolve([LAN]),
            loadTls: () => ({ tls: null, problem: null }), retryMs: 60_000,
            bindAddressFor: a => a.address in BIND ? BIND[a.address] : a.address, peersFor: () => undefined,
            home: dir,
            tabActionTimeoutMs: 300,
            sendToWindow: (id, event, payload) => {
                sent.push([id, event, payload])
                const reply = answer(event, payload)
                if (reply !== undefined) {
                    setTimeout(() => s.tabActionResult({ reqId: payload.reqId, ...reply as object }), 5)
                }
                return true
            },
        })
        return { s, sent }
    }

    it('request → renderer opens the tab → ptyId reply reaches the browser; cwd validated on the Mac', async () => {
        const { s, sent } = serviceWithWindows(event => event === 'remote:open-tab' ? { ok: true, pty: 'p-new' } : undefined)
        svc = s
        await creds!.set(USER, PASSWORD)
        await s.configure({ enabled: true, port: 0, approvedNetworks: [LAN.key] })
        const actions = (s.hostForTests as any).opts.tabActions
        const ok = await actions.newTab(dir, { id: 'd', name: 'Air' })
        expect(ok).toEqual({ ok: true, pty: 'p-new', cwd: fs.realpathSync(dir), message: undefined })
        // Most recently focused window (null), validated cwd, device name for the log.
        expect(sent[0][0]).toBeNull()
        expect(sent[0][1]).toBe('remote:open-tab')
        expect(sent[0][2]).toMatchObject({ cwd: fs.realpathSync(dir), device: 'Air' })
        // A relative path never reaches the renderer: home instead, and said so.
        const rel = await actions.newTab('../etc', { id: 'd', name: 'Air' })
        expect(sent[1][2].cwd).toBe(dir)
        expect(rel.message).toMatch(/home folder/)
    })

    it('close goes to the window that owns the tab; a silent renderer times out cleanly', async () => {
        const { s, sent } = serviceWithWindows(event => event === 'remote:close-tab' ? undefined : undefined)
        svc = s
        await creds!.set(USER, PASSWORD)
        await s.configure({ enabled: true, port: 0, approvedNetworks: [LAN.key] })
        const actions = (s.hostForTests as any).opts.tabActions
        const r = await actions.closeTab('p1', true, { id: 'd', name: 'Air' }, 7)
        expect(sent[0]).toEqual([7, 'remote:close-tab', expect.objectContaining({ pty: 'p1', confirmed: true, device: 'Air' })])
        expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/no window answered/) })
        // Late / unknown replies are ignored.
        expect(() => s.tabActionResult({ reqId: 9999, ok: true })).not.toThrow()
    })

    it('feature off: no window is ever asked to open or close anything', async () => {
        const { s, sent } = serviceWithWindows(() => ({ ok: true, pty: 'x' }))
        svc = s
        await creds!.set(USER, PASSWORD)
        await s.configure({ enabled: false, port: 0, approvedNetworks: [LAN.key] })
        await s.statusFresh()
        s.localInput('p1')
        expect(s.hostForTests).toBeNull()
        expect(sent).toEqual([])
    })
})
