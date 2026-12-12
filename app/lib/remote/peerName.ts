import * as dgram from 'dgram'
import * as dns from 'dns'
import * as os from 'os'

import { isCgnatIPv4, isPrivateIPv4 } from './network'

/** `::ffff:192.168.1.8` → `192.168.1.8`. */
export function normalizeIp (ip: string): string {
    return ip.startsWith('::ffff:') && ip.includes('.') ? ip.slice(7) : ip
}

/** `MacBook-Air.local.` / `air.tail1234.ts.net.` → first label, bounded. */
export function cleanName (name: string | null | undefined): string | null {
    if (!name) {
        return null
    }
    const first = name.replace(/\.$/, '').split('.')[0].trim()
    // Printable, no control/bidi characters; the UI shows it as text.
    const safe = first.replace(/[^\p{L}\p{N}\-_ ']/gu, '').slice(0, 63)
    return safe || null
}

async function magicDnsReverse (ip: string, timeoutMs: number): Promise<string | null> {
    const r = new dns.promises.Resolver({ timeout: timeoutMs, tries: 1 })
    r.setServers(['100.100.100.100'])
    const names = await r.reverse(ip)
    return names[0] ?? null
}

function encodeName (name: string): Buffer {
    const parts = name.split('.').map(l => Buffer.concat([Buffer.from([l.length]), Buffer.from(l, 'ascii')]))
    return Buffer.concat([...parts, Buffer.from([0])])
}

/** Exported for tests: build a one-question PTR query (QU bit set). */
export function buildPtrQuery (name: string, id: number): Buffer {
    const header = Buffer.from([id >> 8, id & 0xff, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0])
    return Buffer.concat([header, encodeName(name), Buffer.from([0, 12, 0x80, 1])])
}

function readName (m: Buffer, start: number): [string, number] {
    const labels: string[] = []
    let off = start
    let end = -1
    for (let hops = 0; hops < 32; hops++) {
        if (off >= m.length) {
            throw new Error('truncated')
        }
        const len = m[off]
        if (len === 0) {
            off++
            break
        }
        if ((len & 0xc0) === 0xc0) {
            if (end < 0) {
                end = off + 2
            }
            off = (len & 0x3f) << 8 | m[off + 1]
            continue
        }
        labels.push(m.subarray(off + 1, off + 1 + len).toString('utf8'))
        off += len + 1
    }
    return [labels.join('.'), end < 0 ? off : end]
}

/** Exported for tests: the PTR target for `name` in an mDNS response. */
export function parsePtrAnswer (m: Buffer, name: string): string | null {
    try {
        const qd = m.readUInt16BE(4)
        const an = m.readUInt16BE(6)
        let off = 12
        for (let i = 0; i < qd; i++) {
            off = readName(m, off)[1] + 4
        }
        for (let i = 0; i < an; i++) {
            const [n, o] = readName(m, off)
            const type = m.readUInt16BE(o)
            const rdlen = m.readUInt16BE(o + 8)
            if (type === 12 && n.toLowerCase() === name.toLowerCase()) {
                return readName(m, o + 10)[0]
            }
            off = o + 10 + rdlen
        }
    } catch { /* malformed */ }
    return null
}

/** Exported for tests: a response from `peer` to our query `id`. */
export function isOwnAnswer (msg: Buffer, from: string, peer: string, id: number): boolean {
    return msg.length >= 12 && normalizeIp(from) === peer && (msg[2] & 0x80) !== 0 && msg.readUInt16BE(0) === id
}

/** This Mac's IPv4 address on the subnet containing `ip`, if any. */
function localAddressFor (ip: string): string | null {
    const toInt = (a: string) => a.split('.').reduce((n, o) => n * 256 + Number(o), 0)
    const target = toInt(ip)
    for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list ?? []) {
            if (a.family !== 'IPv4' || a.internal) {
                continue
            }
            const mask = toInt(a.netmask)
            if ((toInt(a.address) & mask) >>> 0 === (target & mask) >>> 0) {
                return a.address
            }
        }
    }
    return null
}

function mdnsReverse (ip: string, timeoutMs: number): Promise<string | null> {
    const name = `${ip.split('.').reverse().join('.')}.in-addr.arpa`
    return new Promise(resolve => {
        const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
        let done = false
        let timer: ReturnType<typeof setTimeout> | null = null
        const finish = (v: string | null) => {
            if (done) {
                return
            }
            done = true
            if (timer) {
                clearTimeout(timer)
            }
            try {
                sock.close()
            } catch { /* already closed */ }
            resolve(v)
        }
        timer = setTimeout(() => finish(null), timeoutMs)
        sock.on('error', () => finish(null))
        const id = Math.floor(Math.random() * 0xffff)
        sock.on('message', (msg, rinfo) => {
            // Any LAN host can send to our port: accept only the queried
            // host's own response (QR bit set) echoing our query ID.
            if (!isOwnAnswer(msg, rinfo.address, ip, id)) {
                return
            }
            const v = parsePtrAnswer(msg, name)
            if (v) {
                finish(v)
            }
        })
        sock.bind(0, () => {
            // Ask on the interface whose subnet holds the peer, not whatever
            // the default route is (VPN / Tailscale exit node / second NIC).
            const local = localAddressFor(ip)
            if (local) {
                try {
                    sock.setMulticastInterface(local)
                } catch { /* fall back to the default interface */ }
            }
            sock.send(buildPtrQuery(name, id), 5353, '224.0.0.251', err => {
                if (err) {
                    finish(null)
                }
            })
        })
    })
}

/**
 * Best-effort computer name for a signed-in device's IP, so the settings
 * list can tell "Chrome on Mac" apart. Never throws; null when unknown.
 *
 *   - Tailscale (100.64/10): reverse lookup at MagicDNS (100.100.100.100),
 *     which answers with the tailnet machine name. No Tailscale CLI.
 *   - Private LAN: multicast DNS reverse (PTR) query — macOS, iOS, most
 *     Linux (Avahi) and recent Windows answer with `<name>.local`.
 *     Ordinary unicast reverse DNS on home routers returns junk
 *     ("bogon", "localhost"), so it is not used.
 *   - Loopback: this Mac's own name.
 */
export async function resolvePeerName (rawIp: string, timeoutMs = 1500): Promise<string | null> {
    const ip = normalizeIp(rawIp)
    try {
        if (ip === '127.0.0.1' || ip === '::1') {
            return cleanName(os.hostname())
        }
        if (isCgnatIPv4(ip)) {
            return cleanName(await magicDnsReverse(ip, timeoutMs))
        }
        if (isPrivateIPv4(ip)) {
            return cleanName(await mdnsReverse(ip, timeoutMs))
        }
    } catch { /* best effort */ }
    return null
}
