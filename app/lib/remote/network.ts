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

/** True for an IPv4 address in the shared CGNAT range 100.64.0.0/10. That
 *  range alone does NOT mean Tailscale — carriers use it too. */
export function isCgnatIPv4 (addr: string): boolean {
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

/**
 * What a candidate network is, for labelling and for the default approval:
 *   tailscale — confirmed by the Tailscale CLI/state (or a `tailscale*`
 *               interface); traffic is WireGuard-encrypted end to end.
 *   lan       — RFC 1918 on a physical Wi-Fi / Ethernet interface.
 *   vpn       — utun/tun/tap/ppp/ipsec/wg (not Tailscale).
 *   bridge    — bridge / vmnet / docker … (VMs, Internet Sharing).
 *   cgnat     — 100.64/10 on an interface that is NOT Tailscale.
 *   other     — anything else private.
 */
export type NetworkKind = 'tailscale' | 'lan' | 'vpn' | 'bridge' | 'cgnat' | 'other'

export interface NetworkCandidate {
    /** Stable approval key: `tailscale`, or `<iface>|<subnet>`. */
    key: string
    kind: NetworkKind
    iface: string
    address: string
    /** e.g. 192.168.1.0/24 */
    subnet: string
    /** Human label, e.g. "Wi-Fi / Ethernet en0 192.168.1.0/24". */
    label: string
    /** Pre-ticked the first time remote access is enabled. */
    recommended: boolean
}

// ─── command runner ───────────────────────────────────────────────────────
// Every external command goes through `runner` so tests can prove which
// binaries each code path spawns. The Tailscale CLI is NEVER run implicitly:
// on macOS the app's bundled CLI starts an interactive browser login when the
// app is logged out. Only the explicit "Get certificate from Tailscale"
// action (fetchTailscaleCert) may run it, and only after a read-only check
// that Tailscale is connected.

export interface RunResult {
    stdout: string
    stderr: string
}
export type CommandRunner = (file: string, args: string[], opts: { timeoutMs: number, input?: string }) => Promise<RunResult>

const defaultRunner: CommandRunner = (file, args, opts) => new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: opts.timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
            const e: any = err
            e.stderr = String(stderr)
            reject(e)
            return
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) })
    })
    if (opts.input !== undefined) {
        child.stdin?.end(opts.input)
    }
})

let runner: CommandRunner = defaultRunner

/** Tests: swap the command runner; returns the previous one. */
export function setCommandRunner (r: CommandRunner | null): CommandRunner {
    const prev = runner
    runner = r ?? defaultRunner
    return prev
}

function run (file: string, args: string[], timeoutMs: number, input?: string): Promise<RunResult> {
    return runner(file, args, { timeoutMs, input })
}

const TAILSCALE_CANDIDATES = [
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/usr/bin/tailscale',
]

/** Locate the CLI by file existence only — never by executing it. */
function findTailscaleCli (): string | null {
    for (const c of TAILSCALE_CANDIDATES) {
        if (fs.existsSync(c)) {
            return c
        }
    }
    for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
        if (dir && fs.existsSync(path.join(dir, 'tailscale'))) {
            return path.join(dir, 'tailscale')
        }
    }
    return null
}

// ─── Tailscale detection (read-only, no CLI) ──────────────────────────────

export interface TailscaleState {
    /** Tunnel interfaces of a connected Tailscale VPN service. */
    ifaces: Set<string>
    /** The service's IPv4 addresses (present only while logged in + up). */
    ips: Set<string>
}

/** `scutil --nc list` lines of Tailscale VPN services (io.tailscale.ipn.*,
 *  App Store and standalone builds): service id + connected flag. */
export function parseNcList (out: string): { id: string, connected: boolean }[] {
    const res: { id: string, connected: boolean }[] = []
    for (const line of out.split('\n')) {
        if (!/\bio\.tailscale\.ipn\b/.test(line)) {
            continue
        }
        const m = /\(([^)]+)\)\s+([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})/i.exec(line)
        if (m) {
            res.push({ id: m[2], connected: m[1].trim().toLowerCase() === 'connected' })
        }
    }
    return res
}

/** Parse `scutil` `show State:/Network/Service/<id>/IPv4` output. */
export function parseScutilIPv4 (out: string): { iface: string | null, addresses: string[] } {
    if (out.includes('No such key') && !out.includes('InterfaceName')) {
        return { iface: null, addresses: [] }
    }
    const iface = /InterfaceName\s*:\s*(\S+)/.exec(out)?.[1] ?? null
    const addrBlock = /Addresses\s*:\s*<array>\s*\{([^}]*)\}/.exec(out)?.[1] ?? ''
    const addresses = [...addrBlock.matchAll(/\d+\s*:\s*(\d{1,3}(?:\.\d{1,3}){3})/g)].map(m => m[1])
    return { iface, addresses }
}

/**
 * Which addresses belong to Tailscale — from the operating system's own
 * network configuration, never the Tailscale CLI. macOS: the Tailscale
 * network-extension VPN service (`scutil --nc list`, read-only) and its
 * live IPv4 state in the SystemConfiguration store (tunnel interface +
 * addresses; absent while logged out). Other platforms: null — a
 * `tailscale*` interface name identifies it there (see detectNetworks).
 */
async function probeTailscaleState (): Promise<TailscaleState | null> {
    if (process.platform !== 'darwin') {
        return null
    }
    const { stdout } = await run('/usr/sbin/scutil', ['--nc', 'list'], 5000)
    const services = parseNcList(stdout).filter(sv => sv.connected)
    const state: TailscaleState = { ifaces: new Set(), ips: new Set() }
    for (const sv of services) {
        const r = await run('/usr/sbin/scutil', [], 5000, `show State:/Network/Service/${sv.id}/IPv4\nquit\n`)
        const v4 = parseScutilIPv4(r.stdout)
        if (v4.iface && v4.addresses.some(isCgnatIPv4)) {
            state.ifaces.add(v4.iface)
            v4.addresses.filter(isCgnatIPv4).forEach(ip => state.ips.add(ip))
        }
    }
    return state
}

/**
 * Keeps the last good Tailscale state for `holdMs` when a probe fails or
 * momentarily reports nothing, so the Tailscale listener isn't demoted to
 * "CGNAT" (and closed) by one bad probe.
 */
export class TailscaleStateCache {
    private last: { state: TailscaleState, at: number } | null = null

    constructor (private holdMs = 10 * 60_000) { }

    update (result: TailscaleState | null, now = Date.now()): TailscaleState | null {
        if (result?.ips.size) {
            this.last = { state: result, at: now }
            return result
        }
        if (this.last && now - this.last.at < this.holdMs) {
            return this.last.state
        }
        this.last = null
        return result
    }
}

const tailscaleCache = new TailscaleStateCache()

/** Current Tailscale state (read-only), last good one held for 10 min. */
export async function readTailscaleState (): Promise<TailscaleState | null> {
    let probed: TailscaleState | null = null
    try {
        probed = await probeTailscaleState()
    } catch {
        probed = null
    }
    return tailscaleCache.update(probed)
}

function prefixFromNetmask (mask: string): number {
    const o = ipv4Octets(mask)
    return o ? o.reduce((n, b) => n + b.toString(2).split('').filter(c => c === '1').length, 0) : 32
}

export function subnetOf (address: string, prefix: number): string {
    const o = ipv4Octets(address) ?? [0, 0, 0, 0]
    const n = (o[0] << 24 >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3]
    const mask = prefix === 0 ? 0 : ~0 << 32 - prefix >>> 0
    const net = (n & mask) >>> 0
    return `${net >>> 24}.${net >>> 16 & 255}.${net >>> 8 & 255}.${net & 255}/${prefix}`
}

function ifaceClass (iface: string): 'physical' | 'vpn' | 'bridge' | 'tailscale' | 'other' {
    const n = iface.toLowerCase()
    if (n.startsWith('tailscale')) {
        return 'tailscale'
    }
    if (/^(utun|tun|tap|ppp|ipsec|wg|gif|stf)\d*/.test(n)) {
        return 'vpn'
    }
    if (/^(bridge|vmnet|vboxnet|docker|br-|virbr|veth|vnic|anpi|ap\d)/.test(n)) {
        return 'bridge'
    }
    if (/^(en|eth|wlan|wl|wifi|wi-fi|ethernet)/.test(n)) {
        return 'physical'
    }
    return 'other'
}

/**
 * Candidate networks for remote access: every private IPv4 address of this
 * machine (RFC 1918 or 100.64/10), never public, loopback or IPv6 — see the
 * PR for why IPv6 is left out. `tailscaleIps` is what the Tailscale CLI
 * reports for this machine (null = CLI unavailable). Only an address the CLI
 * confirms — or one on a `tailscale*` interface — is labelled Tailscale; a
 * 100.64/10 address anywhere else is carrier-grade NAT.
 */
export function detectNetworks (
    ifaces: Record<string, os.NetworkInterfaceInfo[] | undefined>,
    tailscale: TailscaleState | null,
): NetworkCandidate[] {
    const out: NetworkCandidate[] = []
    const seen = new Set<string>()
    for (const [iface, list] of Object.entries(ifaces)) {
        for (const info of list ?? []) {
            const family = String(info.family)
            if (family !== 'IPv4' && family !== '4' || info.internal) {
                continue
            }
            const addr = info.address
            if (!isPrivateIPv4(addr) && !isCgnatIPv4(addr) || seen.has(addr)) {
                continue
            }
            seen.add(addr)
            const prefix = info.cidr ? Number(info.cidr.split('/')[1]) : prefixFromNetmask(info.netmask)
            const subnet = subnetOf(addr, Number.isFinite(prefix) ? prefix : 32)
            const cls = ifaceClass(iface)
            // Tailscale only when the OS says so (address of the connected
            // Tailscale VPN service / its tunnel) or the interface is named
            // tailscale*; a bare 100.64/10 address is carrier-grade NAT.
            const isTailscale = isCgnatIPv4(addr) && (!!tailscale?.ips.has(addr) || !!tailscale?.ifaces.has(iface) || cls === 'tailscale')
            const kind: NetworkKind = isTailscale ? 'tailscale'
                : isCgnatIPv4(addr) ? 'cgnat'
                    : cls === 'physical' ? 'lan'
                        : cls === 'vpn' || cls === 'tailscale' ? 'vpn'
                            : cls === 'bridge' ? 'bridge' : 'other'
            const labels: Record<NetworkKind, string> = {
                tailscale: `Tailscale (${iface}) ${addr}`,
                lan: `Wi-Fi / Ethernet ${iface} ${subnet}`,
                vpn: `VPN interface ${iface} ${subnet} — not Tailscale`,
                bridge: `Bridge / VM / Internet Sharing ${iface} ${subnet}`,
                cgnat: `Carrier-grade NAT ${iface} ${subnet} — not Tailscale`,
                other: `Other network ${iface} ${subnet}`,
            }
            out.push({
                key: kind === 'tailscale' ? 'tailscale' : `${iface}|${subnet}`,
                kind,
                iface,
                address: addr,
                subnet,
                label: labels[kind],
                recommended: kind === 'tailscale' || kind === 'lan',
            })
        }
    }
    const order: NetworkKind[] = ['lan', 'tailscale', 'vpn', 'bridge', 'cgnat', 'other']
    return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.address.localeCompare(b.address, undefined, { numeric: true }))
}

/** True if `cidr` (a.b.c.d/n) contains the IPv4 address. */
export function inSubnet (addr: string, cidr: string): boolean {
    const [base, bitsText] = cidr.split('/')
    const bits = Number(bitsText)
    const a = ipv4Octets(addr)
    const b = ipv4Octets(base)
    if (!a || !b || !Number.isInteger(bits) || bits < 0 || bits > 32) {
        return false
    }
    const toInt = (o: number[]) => (o[0] << 24 >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3]
    const mask = bits === 0 ? 0 : ~0 << 32 - bits >>> 0
    const na = (toInt(a) & mask) >>> 0
    const nb = (toInt(b) & mask) >>> 0
    return na === nb
}

/**
 * Peer filter for a listener. macOS accepts packets for an address on one
 * interface that arrive through another (weak host model, worse with IP
 * forwarding on), so binding to an approved address alone does not keep a
 * VM on bridge100 or an Internet-Sharing client out. Each connection's
 * source must be inside the listener's own approved subnet(s). IPv4-mapped
 * IPv6 sources (`::ffff:a.b.c.d`) are unwrapped; anything else is refused.
 * `cidrs` undefined = no filter (loopback tests only).
 */
export function peerAllowed (remote: string | undefined, cidrs: string[] | undefined): boolean {
    if (!cidrs) {
        return true
    }
    if (!remote) {
        return false
    }
    const v4 = remote.toLowerCase().startsWith('::ffff:') ? remote.slice(7) : remote
    return cidrs.some(c => inSubnet(v4, c))
}

/** Allowed peers for a served network: its own subnet; for Tailscale the
 *  whole tailnet range (peers' 100.x addresses). */
export function peersFor (a: { kind: string, subnet?: string }): string[] {
    if (a.kind === 'tailscale') {
        return ['100.64.0.0/10']
    }
    return a.subnet ? [a.subnet] : []
}

/** This machine's Tailscale IPv4 addresses from the CLI, or null if the CLI
 *  isn't available / Tailscale isn't running. */
/** Detect candidates on this machine (os + read-only Tailscale state). */
export async function detectLocalNetworks (): Promise<NetworkCandidate[]> {
    return detectNetworks(os.networkInterfaces(), await readTailscaleState())
}

/** One listener per approved candidate. */
export interface ServableAddress {
    address: string
    kind: 'lan' | 'tailscale'
    iface: string
    networkKey: string
    label: string
    /** Sources allowed to connect (see peerAllowed). */
    peers: string[]
}

export function servableFrom (candidates: NetworkCandidate[], approved: string[]): ServableAddress[] {
    const ok = new Set(approved)
    return candidates.filter(c => ok.has(c.key)).map(c => ({
        address: c.address,
        kind: c.kind === 'tailscale' ? 'tailscale' : 'lan',
        iface: c.iface,
        networkKey: c.key,
        label: c.label,
        peers: peersFor(c),
    }))
}

export function sameAddressSet (a: { address: string, kind: string }[], b: { address: string, kind: string }[]): boolean {
    const key = (l: { address: string, kind: string }[]) => l.map(x => `${x.kind}:${x.address}`).sort().join(',')
    return key(a) === key(b)
}

/** A URL the settings panel offers for the browser. */
export interface RemoteEndpoint {
    url: string
    kind: 'lan' | 'tailscale'
    label: string
    /** Approval key of the network this listener serves (settings groups
     *  each URL under its network row). */
    networkKey?: string
    /** Tailnet (Let's Encrypt) certificate rather than the local CA. */
    publicCert: boolean
}

/**
 * URLs for the served listeners. Every listener is HTTPS. A listener using
 * the tailnet certificate is offered under that certificate's DNS name (its
 * bare IP isn't in that cert); all others by IP (the local CA's leaf has
 * the IPs as SANs).
 */
export function endpointsFor (listeners: ListenerInfo[], tailnetTls: TlsMaterial | null): RemoteEndpoint[] {
    const out: RemoteEndpoint[] = []
    for (const l of listeners) {
        if (l.kind === 'loopback') {
            continue
        }
        const label = l.label ?? l.iface ?? ''
        if (l.kind === 'tailscale' && tailnetTls) {
            for (const n of tailnetTls.names.filter(x => !x.startsWith('*'))) {
                out.push({ url: `https://${n}:${l.port}/`, kind: l.kind, label, networkKey: l.networkKey, publicCert: true })
            }
            continue
        }
        const host = l.address.includes(':') ? `[${l.address}]` : l.address
        out.push({ url: `${l.secure ? 'https' : 'http'}://${host}:${l.port}/`, kind: l.kind, label, networkKey: l.networkKey, publicCert: false })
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

/**
 * Runs `tailscale cert` for this machine's MagicDNS name, writing
 * `<name>.crt/.key` into `dir`. Only invoked from the settings button.
 * Requires HTTPS certificates to be enabled for the tailnet (admin console →
 * DNS → HTTPS Certificates).
 */
export async function fetchTailscaleCert (dir = defaultTlsDir()): Promise<{ ok: boolean, message: string }> {
    // 1. Read-only: is Tailscale connected (logged in, with an address)?
    //    Never run the CLI otherwise — on a logged-out Mac it starts a login.
    let connected = false
    if (process.platform === 'darwin') {
        const st = await probeTailscaleState().catch(() => null)
        connected = !!st?.ips.size
    } else {
        connected = Object.entries(os.networkInterfaces()).some(([n, l]) =>
            n.toLowerCase().startsWith('tailscale') && (l ?? []).some(i => isCgnatIPv4(i.address)))
    }
    if (!connected) {
        return { ok: false, message: 'Tailscale is not connected on this Mac (logged out or turned off). Open the Tailscale app and log in first — GlanceTerm never starts a Tailscale login.' }
    }
    const cli = findTailscaleCli()
    if (!cli) {
        return { ok: false, message: 'tailscale CLI not found. Install Tailscale, or run `tailscale cert` yourself (see the help text).' }
    }
    // 2. Explicit user action + confirmed connected: now the CLI may run.
    let dnsName = ''
    try {
        const { stdout } = await run(cli, ['status', '--json'], 10_000)
        const st = JSON.parse(stdout)
        if (st?.BackendState && st.BackendState !== 'Running') {
            return { ok: false, message: `Tailscale is not running (state: ${st.BackendState}). Log in from the Tailscale app first.` }
        }
        dnsName = String(st?.Self?.DNSName ?? '').replace(/\.$/, '')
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
