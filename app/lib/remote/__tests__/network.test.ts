import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { execFileSync } from 'child_process'
import { describe, expect, it } from 'vitest'

import { detectNetworks, endpointsFor, inSubnet, isCgnatIPv4, isPrivateIPv4, loadTls, peerAllowed, peersFor, sameAddressSet, servableFrom, subnetOf, TailscaleStateCache, TailscaleState, TlsMaterial, parseNcList, parseScutilIPv4 } from '../network'

function v4 (address: string, internal = false, cidr: string | null = null): os.NetworkInterfaceInfo {
    return { address, family: 'IPv4', internal, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr }
}
function v6 (address: string, internal = false): os.NetworkInterfaceInfo {
    return { address, family: 'IPv6', internal, netmask: 'ffff:ffff:ffff:ffff::', mac: '00:00:00:00:00:00', cidr: null, scopeid: 0 }
}

function ts (ips: string[], ifaces: string[] = []): TailscaleState {
    return { ips: new Set(ips), ifaces: new Set(ifaces) }
}

describe('address ranges', () => {
    it('RFC 1918 and CGNAT', () => {
        for (const x of ['10.0.0.1', '172.16.0.1', '172.31.255.1', '192.168.1.20']) {
            expect(isPrivateIPv4(x)).toBe(true)
        }
        for (const x of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.0.1', '100.64.0.1', '127.0.0.1', '300.1.1.1', 'fd00::1']) {
            expect(isPrivateIPv4(x)).toBe(false)
        }
        expect(isCgnatIPv4('100.64.0.1')).toBe(true)
        expect(isCgnatIPv4('100.127.255.254')).toBe(true)
        expect(isCgnatIPv4('100.128.0.1')).toBe(false)
        expect(subnetOf('192.168.1.20', 24)).toBe('192.168.1.0/24')
        expect(subnetOf('10.20.30.40', 8)).toBe('10.0.0.0/8')
        expect(subnetOf('172.17.5.9', 12)).toBe('172.16.0.0/12')
    })
})

describe('detectNetworks: Tailscale vs CGNAT vs LAN / VPN / bridge', () => {
    const ifaces = {
        lo0: [v4('127.0.0.1', true), v6('::1', true)],
        en0: [v4('192.168.1.20', false, '192.168.1.20/24'), v6('fe80::1c2b:3a4d'), v6('fd12:3456::20')],
        en1: [v4('203.0.113.7')], // public — never a candidate
        utun4: [v4('100.101.102.103', false, '100.101.102.103/32'), v6('fd7a:115c:a1e0::1')],
        utun7: [v4('100.70.1.2', false, '100.70.1.2/32')], // CGNAT-range VPN that is NOT Tailscale
        utun9: [v4('10.8.0.6', false, '10.8.0.6/24')], // corporate VPN
        en5: [v4('100.80.0.9', false, '100.80.0.9/10')], // carrier CGNAT on a physical port
        bridge100: [v4('192.168.64.1', false, '192.168.64.1/24')], // VMs / Internet Sharing
        weird0: [v4('172.20.0.1', false, '172.20.0.1/16')],
        awdl0: [v6('fe80::aa')],
        empty: undefined,
    }

    it('Tailscale is identified by the Tailscale state, not by the 100.64/10 range', () => {
        const nets = detectNetworks(ifaces, ts(['100.101.102.103']))
        const by = Object.fromEntries(nets.map(n => [n.iface, n]))
        expect(Object.keys(by).sort()).toEqual(['bridge100', 'en0', 'en5', 'utun4', 'utun7', 'utun9', 'weird0'])
        expect(by.utun4).toMatchObject({ kind: 'tailscale', key: 'tailscale', recommended: true })
        expect(by.utun7).toMatchObject({ kind: 'cgnat', recommended: false })
        expect(by.utun7.label).toMatch(/not Tailscale/)
        expect(by.en5).toMatchObject({ kind: 'cgnat', recommended: false })
        expect(by.en0).toMatchObject({ kind: 'lan', key: 'en0|192.168.1.0/24', subnet: '192.168.1.0/24', recommended: true })
        expect(by.utun9).toMatchObject({ kind: 'vpn', key: 'utun9|10.8.0.0/24', recommended: false })
        expect(by.bridge100).toMatchObject({ kind: 'bridge', recommended: false })
        expect(by.weird0).toMatchObject({ kind: 'other', recommended: false })
    })

    it('without the Tailscale CLI a utun 100.x address is NOT labelled Tailscale', () => {
        const nets = detectNetworks(ifaces, null)
        expect(nets.find(n => n.iface === 'utun4')).toMatchObject({ kind: 'cgnat', recommended: false })
        expect(nets.some(n => n.kind === 'tailscale')).toBe(false)
    })

    it('a `tailscale0` interface (Linux) counts as Tailscale even without the CLI', () => {
        const nets = detectNetworks({ tailscale0: [v4('100.90.1.1', false, '100.90.1.1/32')] }, null)
        expect(nets[0]).toMatchObject({ kind: 'tailscale', key: 'tailscale' })
    })

    it('handles the numeric family form and netmask-only entries', () => {
        const info = { ...v4('10.0.0.5'), family: 4 as any, netmask: '255.255.0.0' }
        expect(detectNetworks({ en0: [info] }, null)[0]).toMatchObject({ key: 'en0|10.0.0.0/16' })
    })

    it('only approved keys are served', () => {
        const nets = detectNetworks(ifaces, ts(['100.101.102.103']))
        expect(servableFrom(nets, [])).toEqual([])
        const served = servableFrom(nets, ['en0|192.168.1.0/24', 'tailscale'])
        expect(served.map(a => [a.address, a.kind])).toEqual([['192.168.1.20', 'lan'], ['100.101.102.103', 'tailscale']])
        // An approved CGNAT/VPN network is served as plain LAN (never "tailscale").
        expect(servableFrom(nets, ['utun7|100.70.1.2/32'])[0].kind).toBe('lan')
        // Same subnet on a different interface is a different network.
        expect(servableFrom(detectNetworks({ en1: [v4('192.168.1.30', false, '192.168.1.30/24')] }, null), ['en0|192.168.1.0/24'])).toEqual([])
    })

    it('sameAddressSet detects a Wi-Fi switch / Tailscale going away', () => {
        const a = servableFrom(detectNetworks({ en0: [v4('192.168.1.20')], utun4: [v4('100.100.1.1')] }, ts(['100.100.1.1'])), ['en0|192.168.1.0/24', 'tailscale'])
        const b = servableFrom(detectNetworks({ en0: [v4('192.168.1.20')] }, null), ['en0|192.168.1.0/24', 'tailscale'])
        expect(sameAddressSet(a, a)).toBe(true)
        expect(sameAddressSet(a, b)).toBe(false)
    })
})

describe('endpointsFor', () => {
    const tls = { names: ['mini.tail1234.ts.net'], cert: Buffer.alloc(0), key: Buffer.alloc(0), certPath: '', validTo: 0 } as TlsMaterial

    it('every listener is offered over https by IP; the Tailscale one by cert name when a tailnet cert is used', () => {
        const ls = [
            { address: '192.168.1.20', kind: 'lan' as const, label: 'Wi-Fi en0', port: 7681, secure: true, setupPort: 7682 },
            { address: '100.101.102.103', kind: 'tailscale' as const, label: 'Tailscale', port: 7681, secure: true, setupPort: 7682 },
            { address: '127.0.0.1', kind: 'loopback' as const, port: 7681, secure: true, setupPort: null },
        ]
        expect(endpointsFor(ls, null)).toEqual([
            { url: 'https://192.168.1.20:7681/', kind: 'lan', label: 'Wi-Fi en0', publicCert: false },
            { url: 'https://100.101.102.103:7681/', kind: 'tailscale', label: 'Tailscale', publicCert: false },
        ])
        expect(endpointsFor(ls, tls)[1]).toEqual({ url: 'https://mini.tail1234.ts.net:7681/', kind: 'tailscale', label: 'Tailscale', publicCert: true })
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

describe('peer filter (review r2)', () => {
    it('inSubnet / peerAllowed, incl. IPv4-mapped IPv6 sources', () => {
        expect(inSubnet('192.168.1.77', '192.168.1.0/24')).toBe(true)
        expect(inSubnet('192.168.2.1', '192.168.1.0/24')).toBe(false)
        expect(inSubnet('100.101.1.1', '100.64.0.0/10')).toBe(true)
        expect(inSubnet('100.128.0.1', '100.64.0.0/10')).toBe(false)
        expect(peerAllowed('::ffff:192.168.1.77', ['192.168.1.0/24'])).toBe(true)
        expect(peerAllowed('::FFFF:192.168.64.2', ['192.168.1.0/24'])).toBe(false)
        // A VM on bridge100 / an Internet Sharing client reaching the en0 address:
        expect(peerAllowed('192.168.64.5', ['192.168.1.0/24'])).toBe(false)
        expect(peerAllowed('fe80::1', ['192.168.1.0/24'])).toBe(false)
        expect(peerAllowed('', ['192.168.1.0/24'])).toBe(false)
        expect(peerAllowed(undefined, ['192.168.1.0/24'])).toBe(false)
        expect(peerAllowed('1.2.3.4', undefined)).toBe(true)
    })

    it('each served network allows only its own subnet; Tailscale the tailnet range', () => {
        const nets = detectNetworks({
            en0: [v4('192.168.1.20', false, '192.168.1.20/24')],
            utun4: [v4('100.101.102.103', false, '100.101.102.103/32')],
        }, ts(['100.101.102.103']))
        const served = servableFrom(nets, nets.map(n => n.key))
        expect(served.map(a => a.peers)).toEqual([['192.168.1.0/24'], ['100.64.0.0/10']])
        expect(peersFor({ kind: 'lan', subnet: '10.0.0.0/8' })).toEqual(['10.0.0.0/8'])
    })
})

describe('Tailscale state cache (review r2)', () => {
    it('holds the last good state for 10 minutes across failed/empty probes', () => {
        const c = new TailscaleStateCache(600_000)
        const good = ts(['100.101.102.103'], ['utun7'])
        expect(c.update(good, 0)).toBe(good)
        expect(c.update(null, 60_000)).toBe(good)
        expect(c.update(ts([]), 599_999)).toBe(good)
        expect(c.update(null, 600_000)).toBeNull()
        expect(c.update(null, 600_001)).toBeNull()
        const next = ts(['100.90.1.1'])
        expect(c.update(next, 700_000)).toBe(next)
    })
})

describe('read-only Tailscale detection from SystemConfiguration', () => {
    const NC_LIST = `Available network connection services in the current set (*=enabled):
* (Disconnected)   7E01F61E-6297-47AC-A12F-0B70F4F27DBA PPP --> MT65xx Preloader "MT65xx Preloader 3"             [PPP:Modem]
* (Connected)      6968A653-4CAA-4784-927D-B5AEB57EC17B VPN (io.tailscale.ipn.macsys) "Tailscale"                      [VPN:io.tailscale.ipn.macsys]
* (Disconnected)   11111111-2222-3333-4444-555555555555 VPN (io.tailscale.ipn.macos) "Tailscale"                      [VPN:io.tailscale.ipn.macos]
* (Connected)      AAAAAAAA-2222-3333-4444-555555555555 VPN (com.wireguard.macos) "Work"                      [VPN:com.wireguard.macos]
`
    it('finds Tailscale VPN services (standalone + App Store) and their state', () => {
        expect(parseNcList(NC_LIST)).toEqual([
            { id: '6968A653-4CAA-4784-927D-B5AEB57EC17B', connected: true },
            { id: '11111111-2222-3333-4444-555555555555', connected: false },
        ])
        expect(parseNcList('')).toEqual([])
    })

    it('reads the tunnel interface + addresses; logged out = no IPv4 state', () => {
        const loggedIn = `<dictionary> {
  Addresses : <array> {
    0 : 100.101.102.103
  }
  InterfaceName : utun7
  NetworkSignature : VPN.RemoteAddress=Tailscale
  SubnetMasks : <array> {
    0 : 255.255.255.255
  }
}`
        expect(parseScutilIPv4(loggedIn)).toEqual({ iface: 'utun7', addresses: ['100.101.102.103'] })
        expect(parseScutilIPv4('  No such key')).toEqual({ iface: null, addresses: [] })
    })

    it('the utun of a connected Tailscale service is Tailscale; another utun with 100.64/10 is CGNAT', () => {
        const ifaces = {
            utun7: [v4('100.101.102.103', false, '100.101.102.103/32')],
            utun9: [v4('100.70.1.2', false, '100.70.1.2/32')],
        }
        const nets = detectNetworks(ifaces, ts([], ['utun7']))
        expect(nets.find(n => n.iface === 'utun7')?.kind).toBe('tailscale')
        expect(nets.find(n => n.iface === 'utun9')?.kind).toBe('cgnat')
        // A non-CGNAT address on the Tailscale tunnel is never "Tailscale".
        expect(detectNetworks({ utun7: [v4('10.1.1.1', false, '10.1.1.1/24')] }, ts([], ['utun7']))[0].kind).toBe('vpn')
    })
})
