import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { KNOWN_AFTER_EXPIRY_MS, DeviceStore, FailureLimiter, TOKEN_LIFETIME_MS, hashToken, safeEqual } from '../devices'

function clock (start = 1_000_000) {
    let t = start
    return { now: () => t, advance: (ms: number) => { t += ms } }
}

describe('safeEqual / hashToken', () => {
    it('compares strings', () => {
        expect(safeEqual('abc', 'abc')).toBe(true)
        expect(safeEqual('abc', 'abd')).toBe(false)
        expect(safeEqual('abc', 'abcd')).toBe(false)
    })
    it('hashes to sha256 hex', () => {
        expect(hashToken('x')).toMatch(/^[0-9a-f]{64}$/)
        expect(hashToken('x')).not.toBe(hashToken('y'))
    })
})

describe('DeviceStore', () => {
    let dir = ''
    let file = ''
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-'))
        file = path.join(dir, 'sub', 'remote-devices.json')
    })
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true })
    })

    it('stores only a hash, with 0600 permissions, and verifies the token', () => {
        const s = new DeviceStore(file)
        const { device, token } = s.create('Air', 'UA/1')
        const raw = fs.readFileSync(file, 'utf8')
        expect(raw).not.toContain(token)
        expect(raw).toContain(hashToken(token))
        expect(fs.statSync(file).mode & 0o777).toBe(0o600)
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700)
        expect(s.verify(token)?.id).toBe(device.id)
        expect(s.verify(token + 'x')).toBeNull()
        expect(s.verify('')).toBeNull()
        expect(s.verify(undefined)).toBeNull()
        expect((s.verify(token) as any).tokenHash).toBeUndefined()
    })

    it('persists across instances and revoke removes the device', () => {
        const a = new DeviceStore(file)
        const one = a.create('One', '')
        const two = a.create('Two', '')
        const b = new DeviceStore(file)
        expect(b.list().map(d => d.name)).toEqual(['One', 'Two'])
        expect(b.verify(one.token)?.name).toBe('One')
        expect(b.revoke(one.device.id)).toBe(true)
        expect(b.revoke(one.device.id)).toBe(false)
        expect(b.verify(one.token)).toBeNull()
        expect(new DeviceStore(file).verify(two.token)?.name).toBe('Two')
        expect(new DeviceStore(file).verify(one.token)).toBeNull()
    })

    it('tolerates a corrupt file', () => {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, '{not json')
        expect(new DeviceStore(file).list()).toEqual([])
    })

    it('touch updates last-seen', () => {
        const c = clock()
        const s = new DeviceStore(file, c.now)
        const { device } = s.create('A', '')
        c.advance(120_000)
        s.touch(device.id)
        expect(s.get(device.id)?.lastSeenAt).toBe(c.now())
        expect(new DeviceStore(file, c.now).get(device.id)?.lastSeenAt).toBe(c.now())
    })
})

describe('FailureLimiter', () => {
    it('blocks an address after N failures within the window, then releases', () => {
        const c = clock()
        const l = new FailureLimiter(3, 60_000, 30_000, c.now)
        l.fail('a')
        l.fail('a')
        expect(l.isBlocked('a')).toBe(false)
        l.fail('a')
        expect(l.isBlocked('a')).toBe(true)
        expect(l.isBlocked('b')).toBe(false)
        c.advance(30_000)
        expect(l.isBlocked('a')).toBe(false)
    })

    it('forgets failures outside the window', () => {
        const c = clock()
        const l = new FailureLimiter(3, 1000, 30_000, c.now)
        l.fail('a')
        l.fail('a')
        c.advance(1500)
        l.fail('a')
        expect(l.isBlocked('a')).toBe(false)
    })
})

describe('DeviceStore expiry (30 days, absolute)', () => {
    let dir = ''
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-exp-'))
    })
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true })
    })

    it('a token stops verifying 30 days after login, even if used every day', () => {
        const c = clock()
        const s = new DeviceStore(path.join(dir, 'd.json'), c.now)
        const { device, token } = s.create('Air', '')
        expect(device.expiresAt).toBe(c.now() + TOKEN_LIFETIME_MS)
        for (let day = 0; day < 29; day++) {
            c.advance(24 * 3600_000)
            expect(s.verify(token)?.id).toBe(device.id)
            s.touch(device.id)
        }
        c.advance(24 * 3600_000)
        expect(s.verify(token)).toBeNull()
        expect(s.get(device.id)).toBeNull()
        expect(s.active()).toEqual([])
        // Still listed (as expired): it may renew with its password…
        expect(s.pruneExpired()).toEqual([])
        expect(s.list().map(d => d.id)).toEqual([device.id])
        // …until it has been expired for too long.
        c.advance(KNOWN_AFTER_EXPIRY_MS)
        expect(s.renew(token, 'Air', '', '10.0.0.1')).toBeNull()
        expect(s.pruneExpired()).toEqual([device.id])
        expect(new DeviceStore(path.join(dir, 'd.json'), c.now).list()).toEqual([])
    })

    it('an expired device renews with its old token: same device, new token, 30 more days', () => {
        const c = clock()
        const s = new DeviceStore(path.join(dir, 'd.json'), c.now)
        const { device, token } = s.create('Air', '', '10.0.0.1')
        c.advance(TOKEN_LIFETIME_MS + 1000)
        const r = s.renew(token, 'Air 2', 'UA', '10.0.0.2')!
        expect(r.device).toMatchObject({ id: device.id, name: 'Air 2', lastIp: '10.0.0.2', expiresAt: c.now() + TOKEN_LIFETIME_MS })
        expect(s.verify(r.token)?.id).toBe(device.id)
        expect(s.verify(token)).toBeNull()
        // The new token is in use: the old one is worthless now.
        expect(s.renew(token, 'Air', '', '10.0.0.1')).toBeNull()
        expect(s.renew(undefined, 'Air', '', '10.0.0.1')).toBeNull()
    })

    it('a renewal whose response was lost can be repeated with the same old token', () => {
        const c = clock()
        const s = new DeviceStore(path.join(dir, 'd.json'), c.now)
        const { device, token } = s.create('Air', '', '10.0.0.1')
        c.advance(TOKEN_LIFETIME_MS + 1000)
        const lost = s.renew(token, 'Air', '', '10.0.0.1')!
        expect(s.verify(token)).toBeNull()
        const again = new DeviceStore(path.join(dir, 'd.json'), c.now).renew(token, 'Air', '', '10.0.0.1')!
        expect(again.device.id).toBe(device.id)
        expect(again.token).not.toBe(lost.token)
        s.revoke(device.id)
        expect(s.renew(token, 'Air', '', '10.0.0.1')).toBeNull()
    })

    it('records from before expiry existed get createdAt + 30 days', () => {
        const c = clock()
        fs.writeFileSync(path.join(dir, 'd.json'), JSON.stringify({ version: 1, devices: [{ id: 'aa', name: 'old', userAgent: '', tokenHash: hashToken('t'.repeat(43)), createdAt: c.now(), lastSeenAt: c.now() }] }))
        const s = new DeviceStore(path.join(dir, 'd.json'), c.now)
        expect(s.list()[0].expiresAt).toBe(c.now() + TOKEN_LIFETIME_MS)
    })

    it('revokeAll removes every device', () => {
        const s = new DeviceStore(path.join(dir, 'd.json'))
        const a = s.create('a', '')
        s.create('b', '')
        expect(s.revokeAll()).toHaveLength(2)
        expect(s.verify(a.token)).toBeNull()
        expect(new DeviceStore(path.join(dir, 'd.json')).list()).toEqual([])
    })
})
