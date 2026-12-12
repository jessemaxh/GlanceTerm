import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CredentialStore, LoginGate, SCRYPT } from '../credentials'

let dir = ''
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-remote-cred-'))
})
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

function clock (start = 1_000_000) {
    let t = start
    return { now: () => t, advance: (ms: number) => { t += ms } }
}

describe('CredentialStore', () => {
    it('stores only a salted scrypt hash, 0600, and verifies username + password', async () => {
        const file = path.join(dir, 'sub', 'remote-account.json')
        const s = new CredentialStore(file)
        expect(s.isSet()).toBe(false)
        expect(await s.verify('owner', 'anything')).toBe(false)
        await s.set('owner', 'correct horse battery')
        const raw = fs.readFileSync(file, 'utf8')
        expect(raw).not.toContain('correct horse')
        const json = JSON.parse(raw)
        expect(json).toMatchObject({ username: 'owner', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p })
        expect(Buffer.from(json.salt, 'base64')).toHaveLength(16)
        expect(fs.statSync(file).mode & 0o777).toBe(0o600)
        expect(await s.verify('owner', 'correct horse battery')).toBe(true)
        expect(await s.verify(' owner ', 'correct horse battery')).toBe(true)
        expect(await s.verify('owner', 'correct horse batter')).toBe(false)
        expect(await s.verify('Owner', 'correct horse battery')).toBe(false)
        expect(await s.verify('owner', '')).toBe(false)
        expect(await s.verify(undefined, null)).toBe(false)
        // Persisted.
        expect(await new CredentialStore(file).verify('owner', 'correct horse battery')).toBe(true)
    })

    it('a new password replaces the old and uses a fresh salt', async () => {
        const file = path.join(dir, 'a.json')
        const s = new CredentialStore(file)
        await s.set('owner', 'first password')
        const salt1 = JSON.parse(fs.readFileSync(file, 'utf8')).salt
        await s.set('owner', 'second password')
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).salt).not.toBe(salt1)
        expect(await s.verify('owner', 'first password')).toBe(false)
        expect(await s.verify('owner', 'second password')).toBe(true)
    })

    it('rejects weak input', async () => {
        const s = new CredentialStore(path.join(dir, 'a.json'))
        await expect(s.set('owner', 'short')).rejects.toThrow(/at least/)
        await expect(s.set('', 'long enough password')).rejects.toThrow(/Username/)
        expect(s.isSet()).toBe(false)
    })
})

describe('LoginGate', () => {
    async function gate (opts = {}) {
        const s = new CredentialStore(path.join(dir, 'g.json'))
        await s.set('owner', 'correct horse battery')
        const c = clock()
        return { c, g: new LoginGate(s, { now: c.now, ...opts }) }
    }

    it('per-IP exponential backoff; attempts inside the window are refused without checking', async () => {
        const { c, g } = await gate({ baseDelayMs: 1000, maxDelayMs: 8000 })
        expect(await g.attempt('a', 'owner', 'x')).toBe('fail')        // 1st failure → wait 1 s
        expect(await g.attempt('a', 'owner', 'correct horse battery')).toBe('fail') // in backoff
        c.advance(1000)
        expect(await g.attempt('a', 'owner', 'x')).toBe('fail')        // 2nd → 2 s
        c.advance(1999)
        expect(await g.attempt('a', 'owner', 'correct horse battery')).toBe('fail')
        c.advance(1)
        expect(await g.attempt('a', 'owner', 'x')).toBe('fail')        // 3rd → 4 s
        c.advance(4000)
        expect(await g.attempt('a', 'owner', 'x')).toBe('fail')        // 4th → 8 s (cap)
        c.advance(8000)
        expect(await g.attempt('a', 'owner', 'x')).toBe('fail')        // 5th → still 8 s
        c.advance(7999)
        expect(await g.attempt('a', 'owner', 'correct horse battery')).toBe('fail')
        // Another address is unaffected.
        expect(await g.attempt('b', 'owner', 'correct horse battery')).toBe('ok')
        c.advance(1)
        expect(await g.attempt('a', 'owner', 'correct horse battery')).toBe('ok')
        // Success resets the address.
        expect(await g.attempt('a', 'owner', 'x')).toBe('fail')
        c.advance(1000)
        expect(await g.attempt('a', 'owner', 'correct horse battery')).toBe('ok')
    })

    it('global lockout after N failures across IPs, lifted by time or by the owner', async () => {
        const { c, g } = await gate({ baseDelayMs: 1000, globalMax: 3, globalWindowMs: 60_000, globalLockMs: 600_000 })
        await g.attempt('a', 'x', 'x')
        await g.attempt('b', 'x', 'x')
        expect(g.globalLockedUntil()).toBeNull()
        await g.attempt('c', 'x', 'x')
        expect(g.globalLockedUntil()).toBe(c.now() + 600_000)
        expect(await g.attempt('d', 'owner', 'correct horse battery')).toBe('fail')
        c.advance(600_000)
        expect(await g.attempt('d', 'owner', 'correct horse battery')).toBe('ok')
        await g.attempt('e', 'x', 'x')
        await g.attempt('f', 'x', 'x')
        await g.attempt('g', 'x', 'x')
        expect(g.globalLockedUntil()).not.toBeNull()
        g.unlock()
        expect(await g.attempt('d', 'owner', 'correct horse battery')).toBe('ok')
    })
})

describe('LoginGate: concurrent bursts (review r2 CRITICAL)', () => {
    async function counted () {
        const s = new CredentialStore(path.join(dir, 'b.json'))
        await s.set('owner', 'correct horse battery')
        let verifies = 0
        let maxConcurrent = 0
        let running = 0
        const orig = s.verify.bind(s)
        s.verify = async (u: unknown, p: unknown) => {
            verifies++
            running++
            maxConcurrent = Math.max(maxConcurrent, running)
            try {
                const ok: boolean = await orig(u, p)
                return ok
            } finally {
                running--
            }
        }
        return { s, stats: () => ({ verifies, maxConcurrent }) }
    }

    it('200 simultaneous attempts from one IP: one reaches scrypt, the correct password at the end fails, the threadpool stays free', async () => {
        const { s, stats } = await counted()
        const g = new LoginGate(s) // production defaults
        const N = 200
        const ps: Promise<string>[] = []
        for (let i = 0; i < N; i++) {
            ps.push(g.attempt('192.168.1.66', 'owner', i === N - 1 ? 'correct horse battery' : `guess${i}`))
        }
        const t0 = Date.now()
        await fs.promises.readFile(path.join(dir, 'b.json'))
        const fsDelay = Date.now() - t0
        const r = await Promise.all(ps)
        expect(stats().verifies).toBe(1)
        expect(r[N - 1]).toBe('fail')
        expect(r.filter(x => x === 'ok')).toHaveLength(0)
        expect(fsDelay).toBeLessThan(500)
        // The per-IP backoff from that one counted failure is in force.
        expect(await g.attempt('192.168.1.66', 'owner', 'correct horse battery')).toBe('fail')
    })

    it('a burst from many IPs hashes at most maxInFlight at once and cannot outrun the global lockout', async () => {
        const { s, stats } = await counted()
        const locks: number[] = []
        const g = new LoginGate(s, { globalMax: 5, onLock: until => locks.push(until) })
        const waves: Promise<string>[] = []
        for (let wave = 0; wave < 10; wave++) {
            const ps: Promise<string>[] = []
            for (let i = 0; i < 50; i++) {
                ps.push(g.attempt(`10.0.${wave}.${i}`, 'owner', `guess-${wave}-${i}`))
            }
            waves.push(...ps)
            await Promise.all(ps)
        }
        await Promise.all(waves)
        expect(stats().maxConcurrent).toBeLessThanOrEqual(2)
        expect(stats().verifies).toBeLessThanOrEqual(5)
        expect(g.globalLockedUntil()).not.toBeNull()
        expect(locks).toHaveLength(1)
        // Correct password inside the locked window fails, from a fresh IP.
        expect(await g.attempt('10.9.9.9', 'owner', 'correct horse battery')).toBe('fail')
        g.unlock()
        expect(await g.attempt('10.9.9.9', 'owner', 'correct horse battery')).toBe('ok')
    })

    it('a successful login refunds its reservation (no backoff, no global count)', async () => {
        const { s } = await counted()
        const g = new LoginGate(s, { globalMax: 2 })
        expect(await g.attempt('a', 'owner', 'correct horse battery')).toBe('ok')
        expect(await g.attempt('a', 'owner', 'correct horse battery')).toBe('ok')
        expect(await g.attempt('b', 'owner', 'correct horse battery')).toBe('ok')
        expect(g.globalLockedUntil()).toBeNull()
    })
})
