import { describe, expect, it } from 'vitest'

import { buildPtrQuery, cleanName, normalizeIp, parsePtrAnswer, resolvePeerName } from '../peerName'
import { DeviceStore } from '../devices'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

function label (s: string): Buffer {
    return Buffer.concat(s.split('.').map(l => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])).concat([Buffer.from([0])]))
}

/** A response echoing the question, then one PTR answer using a pointer
 *  back to the question name (as mDNSResponder does). */
function response (qname: string, target: string): Buffer {
    const header = Buffer.from([0, 0, 0x84, 0, 0, 1, 0, 1, 0, 0, 0, 0])
    const q = Buffer.concat([label(qname), Buffer.from([0, 12, 0, 1])])
    const rdata = label(target)
    const rr = Buffer.concat([Buffer.from([0xc0, 12, 0, 12, 0, 1, 0, 0, 0, 120, rdata.length >> 8, rdata.length & 0xff]), rdata])
    return Buffer.concat([header, q, rr])
}

describe('peer name lookup', () => {
    it('builds a PTR query with the QU bit and parses a compressed answer', () => {
        const name = '8.1.168.192.in-addr.arpa'
        const q = buildPtrQuery(name, 0x1234)
        expect(q.readUInt16BE(0)).toBe(0x1234)
        expect(q.readUInt16BE(4)).toBe(1)
        expect(q.subarray(q.length - 4)).toEqual(Buffer.from([0, 12, 0x80, 1]))
        expect(parsePtrAnswer(response(name, 'YWK3D3RCR6TUBI.local'), name)).toBe('YWK3D3RCR6TUBI.local')
    })

    it('ignores answers for another name and malformed packets', () => {
        const name = '8.1.168.192.in-addr.arpa'
        expect(parsePtrAnswer(response('9.1.168.192.in-addr.arpa', 'other.local'), name)).toBeNull()
        expect(parsePtrAnswer(Buffer.from([1, 2, 3]), name)).toBeNull()
        const loop = Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0xc0, 12])
        expect(parsePtrAnswer(loop, name)).toBeNull()
    })

    it('cleans names to a short printable first label', () => {
        expect(cleanName('MacBook-Air.local.')).toBe('MacBook-Air')
        expect(cleanName('air.tail1234.ts.net.')).toBe('air')
        expect(cleanName('evil‮name<script>.local')).toBe('evilnamescript')
        expect(cleanName('')).toBeNull()
        expect(cleanName(null)).toBeNull()
    })

    it('normalizes IPv4-mapped addresses; public IPs are never looked up', async () => {
        expect(normalizeIp('::ffff:192.168.1.8')).toBe('192.168.1.8')
        expect(normalizeIp('::1')).toBe('::1')
        expect(await resolvePeerName('8.8.8.8')).toBeNull()
        expect(await resolvePeerName('127.0.0.1')).toBe(cleanName(os.hostname()))
    })
})

describe('device store: last IP + computer name', () => {
    it('a new IP is stored at once and clears the old name; the name only sticks to its IP', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dev-'))
        const f = path.join(dir, 'devices.json')
        const store = new DeviceStore(f)
        const { device } = store.create('Chrome on Mac', 'UA', '192.168.1.8')
        expect(store.get(device.id)).toMatchObject({ lastIp: '192.168.1.8', peerName: null })
        expect(store.setPeerName(device.id, '192.168.1.8', 'Air')).toBe(true)
        expect(store.touch(device.id, '192.168.1.8')).toBe(false)
        expect(store.touch(device.id, '100.101.1.2')).toBe(true)
        expect(store.get(device.id)).toMatchObject({ lastIp: '100.101.1.2', peerName: null })
        // A late answer for the old IP is dropped.
        expect(store.setPeerName(device.id, '192.168.1.8', 'Air')).toBe(false)
        expect(new DeviceStore(f).get(device.id)).toMatchObject({ lastIp: '100.101.1.2', peerName: null })
        fs.rmSync(dir, { recursive: true, force: true })
    })
})
