import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { execFileSync } from 'child_process'
import { describe, expect, it } from 'vitest'

import { classifyAddress, endpointsFor, findServableAddresses, isPrivateIPv4, isTailscaleIPv4, loadTls, sameAddressSet, TlsMaterial } from '../network'

function v4 (address: string, internal = false): os.NetworkInterfaceInfo {
    return { address, family: 'IPv4', internal, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: null }
}
function v6 (address: string, internal = false): os.NetworkInterfaceInfo {
    return { address, family: 'IPv6', internal, netmask: 'ffff:ffff:ffff:ffff::', mac: '00:00:00:00:00:00', cidr: null, scopeid: 0 }
}

describe('address classification', () => {
    it('RFC 1918 ranges are LAN, 100.64/10 is Tailscale, everything else is refused', () => {
        for (const a of ['10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.1', '192.168.1.20']) {
            expect(classifyAddress(a)).toBe('lan')
        }
        for (const a of ['100.64.0.1', '100.101.102.103', '100.127.255.254']) {
            expect(classifyAddress(a)).toBe('tailscale')
        }
        for (const a of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.0.1', '100.63.0.1', '100.128.0.1', '127.0.0.1', '169.254.1.1', '0.0.0.0', '11.0.0.1', '300.1.1.1', 'fd00::1', 'fe80::1', '::1', 'nonsense']) {
            expect(classifyAddress(a)).toBeNull()
        }
        expect(isPrivateIPv4('192.168.0.1')).toBe(true)
        expect(isTailscaleIPv4('192.168.0.1')).toBe(false)
    })
})

describe('findServableAddresses', () => {
    it('keeps only private IPv4 (LAN + Tailscale) from mixed interfaces', () => {
        const ifaces = {
            lo0: [v4('127.0.0.1', true), v6('::1', true)],
            en0: [v4('192.168.1.20'), v6('fe80::1c2b:3a4d'), v6('fd12:3456::20'), v6('2001:db8::20')],
            en1: [v4('203.0.113.7')], // public
            utun4: [v4('100.101.102.103'), v6('fd7a:115c:a1e0::1')],
            bridge100: [v4('10.211.55.2')],
            awdl0: [v6('fe80::aa')],
            weird: [v4('169.254.10.10')], // link-local v4
            dup: [v4('192.168.1.20')],
            empty: undefined,
        }
        expect(findServableAddresses(ifaces)).toEqual([
            { address: '10.211.55.2', kind: 'lan', iface: 'bridge100' },
            { address: '192.168.1.20', kind: 'lan', iface: 'en0' },
            { address: '100.101.102.103', kind: 'tailscale', iface: 'utun4' },
        ])
    })

    it('returns nothing when the only addresses are public / loopback / IPv6', () => {
        expect(findServableAddresses({ lo0: [v4('127.0.0.1', true)], en0: [v4('198.51.100.4'), v6('fd00::1')] })).toEqual([])
    })

    it('handles the numeric family form some Node versions report', () => {
        const info = { ...v4('10.0.0.5'), family: 4 as any }
        expect(findServableAddresses({ en0: [info] })).toEqual([{ address: '10.0.0.5', kind: 'lan', iface: 'en0' }])
    })

    it('sameAddressSet detects a Wi-Fi switch / Tailscale going away', () => {
        const a = findServableAddresses({ en0: [v4('192.168.1.20')], utun4: [v4('100.100.1.1')] })
        const b = findServableAddresses({ en0: [v4('192.168.1.20')] })
        const c = findServableAddresses({ en0: [v4('10.0.0.9')], utun4: [v4('100.100.1.1')] })
        expect(sameAddressSet(a, a)).toBe(true)
        expect(sameAddressSet(a, b)).toBe(false)
        expect(sameAddressSet(a, c)).toBe(false)
    })
})

describe('endpointsFor', () => {
    const tls = { names: ['mini.tail1234.ts.net'], cert: Buffer.alloc(0), key: Buffer.alloc(0), certPath: '', validTo: 0 } as TlsMaterial

    it('lists LAN over HTTP and Tailscale over HTTP when there is no cert', () => {
        expect(endpointsFor([
            { address: '192.168.1.20', kind: 'lan', iface: 'en0', port: 7681, secure: false },
            { address: '100.101.102.103', kind: 'tailscale', iface: 'utun4', port: 7681, secure: false },
        ], null)).toEqual([
            { url: 'http://192.168.1.20:7681/', kind: 'lan', iface: 'en0', secure: false },
            { url: 'http://100.101.102.103:7681/', kind: 'tailscale', iface: 'utun4', secure: false },
        ])
    })

    it('an HTTPS Tailscale listener is offered under the certificate name only', () => {
        expect(endpointsFor([
            { address: '192.168.1.20', kind: 'lan', iface: 'en0', port: 7681, secure: false },
            { address: '100.101.102.103', kind: 'tailscale', iface: 'utun4', port: 7681, secure: true },
            { address: '127.0.0.1', kind: 'loopback', port: 7681, secure: false },
        ], tls)).toEqual([
            { url: 'http://192.168.1.20:7681/', kind: 'lan', iface: 'en0', secure: false },
            { url: 'https://mini.tail1234.ts.net:7681/', kind: 'tailscale', iface: 'utun4', secure: true },
        ])
    })
})

describe('L3: loadTls', () => {
    it('reports a certificate / key mismatch instead of failing later', (t) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-tls-'))
        try {
            const mk = (name: string) => execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
                '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`,
                '-keyout', path.join(dir, `${name}.key`), '-out', path.join(dir, `${name}.crt`)], { stdio: 'ignore' })
            try {
                mk('a.ts.net')
                mk('b.ts.net')
            } catch {
                t.skip()
                return
            }
            const ok = loadTls(path.join(dir, 'a.ts.net.crt'), path.join(dir, 'a.ts.net.key'))
            expect(ok.problem).toBeNull()
            const bad = loadTls(path.join(dir, 'a.ts.net.crt'), path.join(dir, 'b.ts.net.key'))
            expect(bad.tls).toBeNull()
            expect(bad.problem).toMatch(/do not match/)
            fs.writeFileSync(path.join(dir, 'junk.key'), 'not a key')
            expect(loadTls(path.join(dir, 'a.ts.net.crt'), path.join(dir, 'junk.key')).problem).toMatch(/not a readable private key/)
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})
