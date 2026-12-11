import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { RemoteService, PtyLayer } from '../remoteService'
import { DeviceStore } from '../pairing'
import { PtyObserver } from '../resizeRouting'
import { ServableAddress } from '../network'

/**
 * RemoteService lifecycle without Electron: a fake PTY layer, a controllable
 * address list (stands in for os.networkInterfaces) and loopback listeners.
 */
class FakePtys implements PtyLayer {
    observer: PtyObserver | null = null
    observerChanges = 0
    ptys = [{ id: 'old', cols: 100, rows: 30 }]
    sizes = new Map<string, [number, number]>()
    list () { return this.ptys }
    exists (id: string) { return this.ptys.some(p => p.id === id) }
    write () { /* unused */ }
    applySize (id: string, cols: number, rows: number) { this.sizes.set(id, [cols, rows]) }
    setObserver (o: PtyObserver | null) {
        this.observer = o
        this.observerChanges++
    }
}

let dir = ''
let ptys = new FakePtys()
let addresses: ServableAddress[] = []
let events: unknown[][] = []
let svc: RemoteService | null = null
let store: DeviceStore | null = null

function makeService (port = 0): RemoteService {
    store = new DeviceStore(path.join(dir, 'devices.json'))
    const s = new RemoteService({
        ptys,
        broadcast: (...args: unknown[]) => events.push(args),
        devices: () => store!,
        assets: () => ({ '/index.html': { type: 'text/html', body: 'ok' } }),
        findAddresses: () => addresses,
        loadTls: () => ({ tls: null, problem: null }),
        hostName: 'test',
        retryMs: 60_000,
        allowLoopback: true,
    })
    void s.configure({ enabled: true, port })
    return s
}

function post (port: number, pathName: string, body: unknown): Promise<number> {
    return new Promise((resolve, reject) => {
        const req = http.request(`http://127.0.0.1:${port}${pathName}`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
            res.resume()
            resolve(res.statusCode ?? 0)
        })
        req.on('error', reject)
        req.end(JSON.stringify(body))
    })
}

async function settle (s: RemoteService): Promise<void> {
    await s.configure({ enabled: true, port: 0 })
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-svc-'))
    ptys = new FakePtys()
    addresses = [{ address: '127.0.0.1', kind: 'lan', iface: 'lo0' }]
    events = []
})
afterEach(async () => {
    await svc?.shutdown()
    svc = null
    fs.rmSync(dir, { recursive: true, force: true })
})

describe('M5: mirroring only while a device is paired', () => {
    it('no observer / no mirrors with nothing paired; pairing turns it on (and asks renderers for seeds); revoking the last device turns it off', async () => {
        svc = makeService()
        await settle(svc)
        expect(svc.status().state).toBe('listening')
        expect(svc.status().mirroring).toBe(false)
        expect(ptys.observer).toBeNull()

        const { code } = svc.newCode().pairing!
        expect(await post(svc.hostForTests!.port, '/api/pair', { code, name: 'Air' })).toBe(200)
        expect(svc.status().mirroring).toBe(true)
        expect(ptys.observer).not.toBeNull()
        // The pre-existing PTY got a (cold) mirror, and renderers are asked to seed it.
        expect(svc.hostForTests!.hasMirror('old')).toBe(true)
        expect(events.some(e => e[0] === 'remote:request-seed')).toBe(true)
        svc.seed([{ ptyId: 'old', data: 'HISTORY' }])
        const snap = await (svc.hostForTests as any).mirrors.get('old').snapshot()
        expect(snap.data).toContain('HISTORY')

        svc.revoke(store!.list()[0].id)
        expect(svc.status().mirroring).toBe(false)
        expect(ptys.observer).toBeNull()
        expect(svc.hostForTests!.hasMirror('old')).toBe(false)
    })

    it('a device already paired at start → mirroring from the start', async () => {
        fs.writeFileSync(path.join(dir, 'devices.json'), '{}')
        const pre = new DeviceStore(path.join(dir, 'devices.json'))
        pre.create('Air', '')
        svc = makeService()
        await settle(svc)
        expect(svc.status().mirroring).toBe(true)
        expect(ptys.observer).not.toBeNull()
    })
})

describe('M4: losing every address keeps the host and its mirrors', () => {
    it('no-lan-address closes listeners only; screen state survives and serving resumes', async () => {
        new DeviceStore(path.join(dir, 'devices.json')).create('Air', '')
        svc = makeService()
        await settle(svc)
        const host = svc.hostForTests!
        ptys.observer!.onPtyData('old', Buffer.from('before sleep'))

        addresses = []
        await svc.recheckNow()
        expect(svc.status().state).toBe('no-lan-address')
        expect(host.listening()).toEqual([])
        expect(svc.hostForTests).toBe(host)
        expect(ptys.observer).not.toBeNull()
        // Output while offline is still mirrored.
        ptys.observer!.onPtyData('old', Buffer.from(' / during sleep'))

        addresses = [{ address: '127.0.0.1', kind: 'lan', iface: 'lo0' }]
        await svc.recheckNow()
        expect(svc.status().state).toBe('listening')
        expect(svc.hostForTests).toBe(host)
        const snap = await (host as any).mirrors.get('old').snapshot()
        expect(snap.data).toContain('before sleep / during sleep')
    })

    it('starting with no address at all still creates the host (mirrors from the start)', async () => {
        new DeviceStore(path.join(dir, 'devices.json')).create('Air', '')
        addresses = []
        svc = makeService()
        await settle(svc)
        expect(svc.status().state).toBe('no-lan-address')
        expect(svc.hostForTests).not.toBeNull()
        expect(svc.status().mirroring).toBe(true)
    })
})

describe('L3: bind failures are reported precisely', () => {
    it('a taken port is named with its address', async () => {
        const blocker = http.createServer()
        await new Promise<void>(r => blocker.listen(0, '127.0.0.1', () => r()))
        const port = (blocker.address() as any).port
        try {
            svc = makeService(port)
            await svc.configure({ enabled: true, port })
            const st = svc.status()
            expect(st.state).toBe('error')
            expect(st.message).toContain(`port ${port} is already in use on 127.0.0.1`)
            expect(st.message).not.toContain('?')
        } finally {
            await svc?.shutdown()
            svc = null
            await new Promise(r => blocker.close(r))
        }
    })
})
