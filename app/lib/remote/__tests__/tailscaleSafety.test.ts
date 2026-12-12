import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CommandRunner, fetchTailscaleCert, setCommandRunner } from '../network'
import { RemoteService } from '../remoteService'
import { DeviceStore } from '../devices'
import { CredentialStore } from '../credentials'

/**
 * On macOS the Tailscale app's bundled CLI starts an interactive browser
 * login when the app is logged out. GlanceTerm must never run it implicitly:
 * only the explicit "Get certificate from Tailscale" action may, and only
 * after a read-only check that Tailscale is connected.
 */

const NC_LOGGED_OUT = '* (Connected)      6968A653-4CAA-4784-927D-B5AEB57EC17B VPN (io.tailscale.ipn.macsys) "Tailscale"   [VPN:io.tailscale.ipn.macsys]\n'
const IPV4_CONNECTED = '<dictionary> {\n  Addresses : <array> {\n    0 : 100.101.102.103\n  }\n  InterfaceName : utun7\n}\n'

let calls: string[][] = []
let ipv4State = '  No such key'
let tailscaleStatus = '{"BackendState":"NeedsLogin"}'
let prev: CommandRunner | null = null
let dir = ''

const isTailscaleBinary = (file: string) => /tailscale/i.test(path.basename(file)) || file.includes('Tailscale.app')

beforeEach(() => {
    calls = []
    ipv4State = '  No such key'
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ts-safety-'))
    prev = setCommandRunner(async (file, args, opts) => {
        calls.push([file, ...args, ...opts.input ? [`<<${opts.input.trim()}`] : []])
        if (file === '/usr/sbin/scutil' && args[0] === '--nc') {
            return { stdout: NC_LOGGED_OUT, stderr: '' }
        }
        if (file === '/usr/sbin/scutil') {
            return { stdout: ipv4State, stderr: '' }
        }
        if (isTailscaleBinary(file)) {
            return { stdout: tailscaleStatus, stderr: '' }
        }
        throw new Error(`unexpected command ${file}`)
    })
})
afterEach(() => {
    setCommandRunner(prev)
    fs.rmSync(dir, { recursive: true, force: true })
})

function tailscaleCalls (): string[][] {
    return calls.filter(c => isTailscaleBinary(c[0]))
}

describe('the Tailscale CLI is never run implicitly', () => {
    it('status refresh, configure, recheck, password, revoke, CA regenerate: zero tailscale processes', async () => {
        const devices = new DeviceStore(path.join(dir, 'd.json'))
        const creds = new CredentialStore(path.join(dir, 'a.json'))
        await creds.set('owner', 'correct horse battery')
        const svc = new RemoteService({
            ptys: { list: () => [], exists: () => false, write: () => undefined, applySize: () => undefined, setObserver: () => undefined },
            broadcast: () => undefined,
            devices: () => devices,
            credentials: () => creds,
            caDir: path.join(dir, 'ca'),
            assets: () => ({}),
            // Real network detection (os interfaces + read-only Tailscale
            // probe) and real tailnet-cert lookup — no fakes here.
            retryMs: 60_000,
        })
        try {
            await svc.statusFresh()
            // Approve nothing so no real interface gets a listener in a test.
            await svc.configure({ enabled: true, port: 0, approvedNetworks: [] })
            await svc.statusFresh()
            await svc.recheckNow()
            await svc.recheckNow()
            await svc.setPassword('owner', 'another long password')
            svc.unlockLogin()
            await svc.regenerateCa()
            await svc.configure({ enabled: false, port: 0, approvedNetworks: [] })
            await svc.statusFresh()
        } finally {
            await svc.shutdown()
        }
        expect(tailscaleCalls()).toEqual([])
        if (process.platform === 'darwin') {
            // The read-only SystemConfiguration probe is what ran instead.
            expect(calls.some(c => c[0] === '/usr/sbin/scutil')).toBe(true)
        }
    })

    it('Get certificate while Tailscale is logged out: refused, CLI never started', async () => {
        const r = await fetchTailscaleCert(path.join(dir, 'tls'))
        expect(r.ok).toBe(false)
        expect(r.message).toMatch(/not connected|log in/i)
        expect(tailscaleCalls()).toEqual([])
    })

    it('Get certificate while connected: the CLI runs, but a non-Running backend is refused before `cert`', async (t) => {
        if (process.platform !== 'darwin') {
            t.skip()
            return
        }
        ipv4State = IPV4_CONNECTED
        tailscaleStatus = '{"BackendState":"NeedsLogin"}'
        const r = await fetchTailscaleCert(path.join(dir, 'tls'))
        const ts = tailscaleCalls()
        if (!ts.length) {
            // No tailscale binary on this machine: refused before any call.
            expect(r.message).toMatch(/CLI not found/)
            return
        }
        expect(r.ok).toBe(false)
        expect(ts.map(c => c.slice(1))).toEqual([['status', '--json']])
    })
})

describe('only network.ts may spawn processes', () => {
    it('no other remote-access module imports child_process', () => {
        const root = path.join(__dirname, '..')
        const offenders = fs.readdirSync(root)
            .filter(f => f.endsWith('.ts') && f !== 'network.ts')
            .filter(f => fs.readFileSync(path.join(root, f), 'utf8').includes('child_process'))
        expect(offenders).toEqual([])
    })
})
