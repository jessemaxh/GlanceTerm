import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { execFile } from 'child_process'

import type { ListenerInfo } from './remoteHost'

function ipv4Octets (addr: string): number[] | null {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr)
    if (!m) {
        return null
    }
    const o = m.slice(1).map(Number)
    return o.every(n => n <= 255) ? o : null
}

/** True for an IPv4 address in Tailscale's CGNAT range 100.64.0.0/10. */
export function isTailscaleIPv4 (addr: string): boolean {
    const o = ipv4Octets(addr)
    return !!o && o[0] === 100 && o[1] >= 64 && o[1] <= 127
}

/** True for an RFC 1918 private IPv4 address (10/8, 172.16/12, 192.168/16). */
export function isPrivateIPv4 (addr: string): boolean {
    const o = ipv4Octets(addr)
    if (!o) {
        return false
    }
    return o[0] === 10 || o[0] === 172 && o[1] >= 16 && o[1] <= 31 || o[0] === 192 && o[1] === 168
}

export type AddressKind = 'lan' | 'tailscale'

export interface ServableAddress {
    address: string
    kind: AddressKind
    /** Interface name (en0, utun4, bridge100 …), for display. */
    iface: string
}

/** 'tailscale' for 100.64/10, 'lan' for RFC 1918, null for anything else. */
export function classifyAddress (addr: string): AddressKind | null {
    if (isTailscaleIPv4(addr)) {
        return 'tailscale'
    }
    if (isPrivateIPv4(addr)) {
        return 'lan'
    }
    return null
}

/**
 * Every address of this machine the remote host may listen on: private IPv4
 * only (RFC 1918 LAN + Tailscale's 100.64/10). Public, loopback and all IPv6
 * addresses are never served — see the PR for why IPv6 is left out (link-local
 * needs zone ids browsers can't put in a URL; ULA adds a second address family
 * to validate for little gain on a home LAN). One listener is bound per
 * returned address, never a wildcard.
 */
export function findServableAddresses (ifaces: Record<string, os.NetworkInterfaceInfo[] | undefined> = os.networkInterfaces()): ServableAddress[] {
    const out: ServableAddress[] = []
    const seen = new Set<string>()
    for (const [iface, list] of Object.entries(ifaces)) {
        for (const info of list ?? []) {
            const family = String(info.family)
            if (family !== 'IPv4' && family !== '4' || info.internal) {
                continue
            }
            const kind = classifyAddress(info.address)
            if (!kind || seen.has(info.address)) {
                continue
            }
            seen.add(info.address)
            out.push({ address: info.address, kind, iface })
        }
    }
    // Stable order: LAN first, then Tailscale; by address within a kind.
    return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.address.localeCompare(b.address, undefined, { numeric: true }))
}

export function sameAddressSet (a: ServableAddress[], b: ServableAddress[]): boolean {
    const key = (l: ServableAddress[]) => l.map(x => `${x.kind}:${x.address}`).sort().join(',')
    return key(a) === key(b)
}

/** A URL the settings panel offers for the browser. */
export interface RemoteEndpoint {
    url: string
    kind: 'lan' | 'tailscale'
    iface: string
    secure: boolean
}

/**
 * URLs for the served listeners. An HTTPS (tailnet-cert) listener is offered
 * only under the certificate's DNS name — its bare IP has no valid cert.
 */
export function endpointsFor (listeners: ListenerInfo[], tls: TlsMaterial | null): RemoteEndpoint[] {
    const out: RemoteEndpoint[] = []
    for (const l of listeners) {
        if (l.kind === 'loopback') {
            continue
        }
        if (l.secure && tls) {
            for (const n of tls.names.filter(x => !x.startsWith('*'))) {
                out.push({ url: `https://${n}:${l.port}/`, kind: l.kind, iface: l.iface ?? '', secure: true })
            }
            // The IP itself has no valid certificate name — not offered.
            continue
        }
        out.push({ url: `http://${l.address}:${l.port}/`, kind: l.kind, iface: l.iface ?? '', secure: false })
    }
    return out
}

// ─── TLS ──────────────────────────────────────────────────────────────────

export interface TlsMaterial {
    cert: Buffer
    key: Buffer
    certPath: string
    /** DNS names from the certificate's SAN (e.g. mini.tailnet.ts.net). */
    names: string[]
    validTo: number
}

export interface TlsLookup {
    tls: TlsMaterial | null
    /** Why TLS is not in use (shown in settings), or null if it is. */
    problem: string | null
}

/** Where `Get certificate` writes and auto-detection looks. */
export function defaultTlsDir (home = os.homedir()): string {
    return path.join(home, '.glanceterm', 'remote-tls')
}

function parseCert (cert: Buffer): { names: string[], validTo: number } {
    const x = new crypto.X509Certificate(cert)
    const names = (x.subjectAltName ?? '')
        .split(',')
        .map(s => s.trim())
        .filter(s => s.startsWith('DNS:'))
        .map(s => s.slice(4).toLowerCase())
    return { names, validTo: Date.parse(x.validTo) }
}

/**
 * Resolve the HTTPS certificate. Explicit paths win; otherwise the first
 * `<name>.crt` + `<name>.key` pair in `~/.glanceterm/remote-tls/` (what
 * `tailscale cert --cert-file … --key-file …` produces). Missing / unreadable
 * / expired → null, and the host serves plain HTTP (still WireGuard-encrypted
 * by Tailscale) with a note in settings.
 */
export function loadTls (certPath: string, keyPath: string, dir = defaultTlsDir(), now = Date.now()): TlsLookup {
    let pairs: [string, string][] = []
    if (certPath || keyPath) {
        if (!certPath || !keyPath) {
            return { tls: null, problem: 'Set both the certificate and the key path' }
        }
        pairs = [[certPath, keyPath]]
    } else {
        try {
            pairs = fs.readdirSync(dir)
                .filter(f => f.endsWith('.crt'))
                .sort()
                .map(f => [path.join(dir, f), path.join(dir, f.replace(/\.crt$/, '.key'))] as [string, string])
                .filter(([, k]) => fs.existsSync(k))
        } catch {
            pairs = []
        }
        if (!pairs.length) {
            return { tls: null, problem: null }
        }
    }
    const [c, k] = pairs[0]
    try {
        const cert = fs.readFileSync(c)
        const key = fs.readFileSync(k)
        const x = new crypto.X509Certificate(cert)
        const { names, validTo } = parseCert(cert)
        if (validTo <= now) {
            return { tls: null, problem: `Certificate expired ${new Date(validTo).toISOString().slice(0, 10)} — fetch a new one` }
        }
        let privateKey: crypto.KeyObject | null = null
        try {
            privateKey = crypto.createPrivateKey(key)
        } catch {
            return { tls: null, problem: `The key file ${k} is not a readable private key` }
        }
        if (!x.checkPrivateKey(privateKey)) {
            return { tls: null, problem: `Certificate ${c} and key ${k} do not match — serving plain HTTP` }
        }
        return { tls: { cert, key, certPath: c, names, validTo }, problem: null }
    } catch (e: any) {
        return { tls: null, problem: `Could not load certificate: ${e?.message ?? e}` }
    }
}

// ─── tailscale CLI (only on explicit user action) ─────────────────────────

const TAILSCALE_CANDIDATES = [
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/usr/bin/tailscale',
    'tailscale',
]

function run (file: string, args: string[], timeoutMs: number): Promise<{ stdout: string, stderr: string }> {
    return new Promise((resolve, reject) => {
        execFile(file, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) {
                const e: any = err
                e.stderr = String(stderr)
                reject(e)
                return
            }
            resolve({ stdout: String(stdout), stderr: String(stderr) })
        })
    })
}

async function findTailscaleCli (): Promise<string | null> {
    for (const c of TAILSCALE_CANDIDATES) {
        if (c.includes('/') && !fs.existsSync(c)) {
            continue
        }
        try {
            await run(c, ['version'], 5000)
            return c
        } catch { /* try next */ }
    }
    return null
}

/**
 * Runs `tailscale cert` for this machine's MagicDNS name, writing
 * `<name>.crt/.key` into `dir`. Only invoked from the settings button.
 * Requires HTTPS certificates to be enabled for the tailnet (admin console →
 * DNS → HTTPS Certificates).
 */
export async function fetchTailscaleCert (dir = defaultTlsDir()): Promise<{ ok: boolean, message: string }> {
    const cli = await findTailscaleCli()
    if (!cli) {
        return { ok: false, message: 'tailscale CLI not found. Install Tailscale, or run `tailscale cert` yourself (see the help text).' }
    }
    let dnsName = ''
    try {
        const { stdout } = await run(cli, ['status', '--json'], 10_000)
        dnsName = String(JSON.parse(stdout)?.Self?.DNSName ?? '').replace(/\.$/, '')
    } catch (e: any) {
        return { ok: false, message: `tailscale status failed: ${e?.stderr || e?.message || e}` }
    }
    if (!dnsName) {
        return { ok: false, message: 'This machine has no MagicDNS name (enable MagicDNS in the Tailscale admin console).' }
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const certFile = path.join(dir, `${dnsName}.crt`)
    const keyFile = path.join(dir, `${dnsName}.key`)
    try {
        await run(cli, ['cert', '--cert-file', certFile, '--key-file', keyFile, dnsName], 120_000)
    } catch (e: any) {
        return { ok: false, message: `tailscale cert failed: ${(e?.stderr || e?.message || String(e)).trim()}` }
    }
    try {
        fs.chmodSync(keyFile, 0o600)
    } catch { /* best effort */ }
    return { ok: true, message: `Certificate for ${dnsName} saved` }
}
