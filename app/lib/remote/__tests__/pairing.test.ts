import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DeviceStore, FailureLimiter, PairingManager, hashToken, safeEqual } from '../pairing'

function clock (start = 1_000_000) {
    let t = start
    return { now: () => t, advance: (ms: number) => { t += ms } }
}

describe('PairingManager', () => {
    it('issues a 6-digit code that works exactly once', () => {
        const p = new PairingManager()
        const { code } = p.generate()
        expect(code).toMatch(/^\d{6}$/)
        expect(p.attempt(code)).toBe('ok')
        expect(p.attempt(code)).toBe('none')
        expect(p.current()).toBeNull()
    })

    it('expires after the TTL (5 min by default)', () => {
        const c = clock()
        const p = new PairingManager({ now: c.now })
        const { code, expiresAt } = p.generate()
        expect(expiresAt - c.now()).toBe(5 * 60_000)
        c.advance(5 * 60_000 - 1)
        expect(p.current()?.code).toBe(code)
        c.advance(1)
        expect(p.attempt(code)).toBe('expired')
        expect(p.current()).toBeNull()
    })

    it('locks out after 5 wrong tries, burns the code, and unlocks with time', () => {
        const c = clock()
        const p = new PairingManager({ now: c.now })
        const { code } = p.generate()
        const wrong = code === '000000' ? '111111' : '000000'
        for (let i = 0; i < 4; i++) {
            expect(p.attempt(wrong)).toBe('invalid')
        }
        expect(p.attempt(wrong)).toBe('locked')
        // Even the right code is refused during the lockout.
        expect(p.attempt(code)).toBe('locked')
        expect(p.lockedUntilMs()).toBe(c.now() + 5 * 60_000)
        c.advance(5 * 60_000)
        expect(p.lockedUntilMs()).toBeNull()
        // The old code was burned.
        expect(p.attempt(code)).toBe('none')
        const fresh = p.generate()
        expect(p.attempt(fresh.code)).toBe('ok')
    })

    it('M2: generating a new code on the Mac clears a lockout', () => {
        const c = clock()
        const p = new PairingManager({ now: c.now })
        p.generate()
        for (let i = 0; i < 5; i++) {
            p.attempt('abcdef')
        }
        expect(p.lockedUntilMs()).not.toBeNull()
        const { code } = p.generate()
        expect(p.lockedUntilMs()).toBeNull()
        expect(p.attempt(code)).toBe('ok')
    })

    it('a fresh code resets the wrong-try counter', () => {
        const p = new PairingManager()
        p.generate()
        for (let i = 0; i < 4; i++) {
            p.attempt('abcdef')
        }
        const { code } = p.generate()
        expect(p.attempt('abcdef')).toBe('invalid')
        expect(p.attempt(code)).toBe('ok')
    })

    it('rejects non-matching lengths without throwing', () => {
        const p = new PairingManager()
        p.generate()
        expect(p.attempt('1')).toBe('invalid')
        expect(p.attempt('12345678')).toBe('invalid')
    })
})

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
        expect(new DeviceStore(file).get(device.id)?.lastSeenAt).toBe(c.now())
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
