import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'

import { Clock, safeEqual } from './devices'

/** scrypt cost: N=2^15, r=8, p=1 (~32 MiB, tens of ms) — the OWASP-style
 *  interactive-login setting. Stored per account so it can be raised later. */
export const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32 }
const MAXMEM = 128 * SCRYPT.N * SCRYPT.r * 2

export const MIN_PASSWORD = 8

interface AccountFile {
    version: 1
    username: string
    salt: string
    hash: string
    N: number
    r: number
    p: number
    keylen: number
    changedAt: number
}

function scrypt (password: string, salt: Buffer, p: { N: number, r: number, p: number, keylen: number }): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        crypto.scrypt(password.normalize('NFC'), salt, p.keylen, { N: p.N, r: p.r, p: p.p, maxmem: Math.max(MAXMEM, 128 * p.N * p.r * 2) }, (err, key) => {
            if (err) {
                reject(err)
            } else {
                resolve(key)
            }
        })
    })
}

/**
 * The single remote-access account (the owner). Only a scrypt hash with a
 * random 16-byte salt is stored, in a 0600 file written atomically. Hashing
 * is async so a login never blocks the main process.
 */
export class CredentialStore {
    private account: AccountFile | null = null

    constructor (private filePath: string, private now: Clock = Date.now) {
        try {
            const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
            if (raw?.version === 1 && typeof raw.username === 'string' && typeof raw.hash === 'string' && typeof raw.salt === 'string') {
                this.account = raw
            }
        } catch {
            this.account = null
        }
    }

    isSet (): boolean {
        return !!this.account
    }

    username (): string | null {
        return this.account?.username ?? null
    }

    changedAt (): number | null {
        return this.account?.changedAt ?? null
    }

    async set (username: string, password: string): Promise<void> {
        const user = String(username).trim()
        if (!user || user.length > 64) {
            throw new Error('Username must be 1–64 characters')
        }
        if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > 1024) {
            throw new Error(`Password must be at least ${MIN_PASSWORD} characters`)
        }
        const salt = crypto.randomBytes(16)
        const hash = await scrypt(password, salt, SCRYPT)
        const account: AccountFile = {
            version: 1,
            username: user,
            salt: salt.toString('base64'),
            hash: hash.toString('base64'),
            ...SCRYPT,
            changedAt: this.now(),
        }
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 })
        const tmp = `${this.filePath}.${process.pid}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(account, null, 2), { mode: 0o600 })
        fs.chmodSync(tmp, 0o600)
        fs.renameSync(tmp, this.filePath)
        this.account = account
    }

    /** Constant-time check of both username and password. Always runs one
     *  scrypt (against a dummy when no account / wrong user) so timing
     *  doesn't reveal which part was wrong. */
    async verify (username: unknown, password: unknown): Promise<boolean> {
        const a = this.account
        const user = typeof username === 'string' ? username.trim() : ''
        const pass = typeof password === 'string' && password.length <= 1024 ? password : ''
        const salt = a ? Buffer.from(a.salt, 'base64') : Buffer.alloc(16)
        const params = a ? { N: a.N, r: a.r, p: a.p, keylen: a.keylen } : SCRYPT
        const got = await scrypt(pass, salt, params)
        if (!a) {
            return false
        }
        const userOk = safeEqual(crypto.createHash('sha256').update(user).digest('hex'), crypto.createHash('sha256').update(a.username).digest('hex'))
        const passOk = got.length === Buffer.from(a.hash, 'base64').length && crypto.timingSafeEqual(got, Buffer.from(a.hash, 'base64'))
        return userOk && passOk && pass.length > 0
    }
}

export interface LoginGateOptions {
    now?: Clock
    /** Per-IP: delay after the n-th attempt = min(base · 2^(n−1), max). */
    baseDelayMs?: number
    maxDelayMs?: number
    /** Global: this many failures (all IPs) within the window lock logins. */
    globalMax?: number
    globalWindowMs?: number
    globalLockMs?: number
    /** Password checks running at once, across all IPs (scrypt uses the
     *  libuv threadpool — keep it free for everything else). */
    maxInFlight?: number
    /** Called once each time the global lockout engages. */
    onLock?: (until: number) => void
}

/**
 * Brute-force protection for the login form.
 *
 * Every check happens SYNCHRONOUSLY before the (async) password hash, and
 * the attempt is reserved up front: it is counted as a failure, sets the
 * per-IP backoff and enters the global window before scrypt starts. A
 * success then refunds it. So a burst of simultaneous requests cannot slip
 * past the backoff or the lockout while earlier hashes are still running.
 *   - At most one check per IP and `maxInFlight` overall run at a time;
 *     anything beyond that fails immediately (uniform answer, no hashing).
 *   - Per IP: exponential backoff; inside the window → refused, not hashed.
 *   - Global: after `globalMax` failures in `globalWindowMs`, every login is
 *     refused for `globalLockMs` (the owner can lift it in settings, and a
 *     password change lifts it too). `onLock` fires once per lockout.
 * A hostile page in the owner's browser can't feed this: cross-site requests
 * are rejected before they reach the gate (RemoteHost), and already
 * logged-in devices authenticate with their token, which is never blocked.
 */
export class LoginGate {
    private perIp = new Map<string, { failures: number, nextAt: number }>()
    private inFlightIps = new Set<string>()
    private inFlight = 0
    private global: number[] = []
    private lockedUntil = 0
    private readonly now: Clock
    private readonly base: number
    private readonly max: number
    private readonly globalMax: number
    private readonly globalWindow: number
    private readonly globalLock: number
    private readonly maxInFlight: number

    constructor (private store: CredentialStore, private opts: LoginGateOptions = {}) {
        this.now = opts.now ?? Date.now
        this.base = opts.baseDelayMs ?? 1000
        this.max = opts.maxDelayMs ?? 5 * 60_000
        this.globalMax = opts.globalMax ?? 20
        this.globalWindow = opts.globalWindowMs ?? 15 * 60_000
        this.globalLock = opts.globalLockMs ?? 15 * 60_000
        this.maxInFlight = opts.maxInFlight ?? 2
    }

    globalLockedUntil (): number | null {
        return this.lockedUntil > this.now() ? this.lockedUntil : null
    }

    /** Password checks currently running (tests / diagnostics). */
    get running (): number {
        return this.inFlight
    }

    unlock (): void {
        this.lockedUntil = 0
        this.global = []
        this.perIp.clear()
    }

    async attempt (ip: string, username: unknown, password: unknown): Promise<'ok' | 'fail'> {
        // ── everything up to `await` is synchronous: no interleaving ──
        const now = this.now()
        if (this.lockedUntil > now) {
            return 'fail'
        }
        if (this.inFlightIps.has(ip) || this.inFlight >= this.maxInFlight) {
            return 'fail'
        }
        const prev = this.perIp.get(ip)
        if (prev && now < prev.nextAt) {
            return 'fail'
        }
        // Reserve: count as a failure now; refunded on success.
        const rec = prev ? { ...prev } : { failures: 0, nextAt: 0 }
        rec.failures++
        rec.nextAt = now + Math.min(this.base * 2 ** (rec.failures - 1), this.max)
        this.perIp.set(ip, rec)
        this.global = this.global.filter(t => now - t < this.globalWindow)
        this.global.push(now)
        let lockedHere = false
        if (this.global.length >= this.globalMax) {
            this.lockedUntil = now + this.globalLock
            this.global = []
            lockedHere = true
        }
        this.inFlightIps.add(ip)
        this.inFlight++
        let ok = false
        try {
            ok = await this.store.verify(username, password)
        } catch {
            ok = false
        } finally {
            this.inFlightIps.delete(ip)
            this.inFlight--
        }
        if (ok) {
            // Refund the reservation.
            this.perIp.delete(ip)
            const i = this.global.lastIndexOf(now)
            if (i >= 0) {
                this.global.splice(i, 1)
            }
            if (lockedHere) {
                this.lockedUntil = 0
            }
            return 'ok'
        }
        if (lockedHere) {
            try {
                this.opts.onLock?.(this.lockedUntil)
            } catch { /* notification only */ }
        }
        if (this.perIp.size > 1000) {
            for (const [k, v] of this.perIp) {
                if (v.nextAt < now - this.max) {
                    this.perIp.delete(k)
                }
            }
        }
        return 'fail'
    }
}
