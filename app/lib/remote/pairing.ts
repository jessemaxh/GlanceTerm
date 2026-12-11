import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'

export type Clock = () => number

/** Equal-length, constant-time string compare. Different lengths → false
 *  (the length itself is not secret: codes are always 6 digits, hashes 64
 *  hex chars). */
export function safeEqual (a: string, b: string): boolean {
    const ab = Buffer.from(a, 'utf8')
    const bb = Buffer.from(b, 'utf8')
    if (ab.length !== bb.length) {
        return false
    }
    return crypto.timingSafeEqual(ab, bb)
}

export function hashToken (token: string): string {
    return crypto.createHash('sha256').update(token, 'utf8').digest('hex')
}

// ─── Pairing code ─────────────────────────────────────────────────────────

export type PairAttemptResult = 'ok' | 'invalid' | 'expired' | 'locked' | 'none'

export interface PairingCode {
    code: string
    expiresAt: number
}

export interface PairingOptions {
    now?: Clock
    ttlMs?: number
    maxAttempts?: number
    lockoutMs?: number
}

/**
 * One-time pairing code shown on the mini. 6 digits, 5 min TTL, single use.
 * Five wrong guesses burn the current code AND lock pairing for `lockoutMs`
 * (time-based) — with 10^6 codes and 5 tries per lockout window an online
 * guesser has a ~5e-6 chance per window, on top of the per-IP rate limit.
 */
export class PairingManager {
    private active: PairingCode | null = null
    private failures = 0
    private lockedUntil = 0
    private readonly now: Clock
    private readonly ttlMs: number
    private readonly maxAttempts: number
    private readonly lockoutMs: number

    constructor (opts: PairingOptions = {}) {
        this.now = opts.now ?? Date.now
        this.ttlMs = opts.ttlMs ?? 5 * 60_000
        this.maxAttempts = opts.maxAttempts ?? 5
        this.lockoutMs = opts.lockoutMs ?? 5 * 60_000
    }

    /** Issue a fresh code (replacing any previous one). The person at the
     *  Mac is trusted, so this also clears a lockout — otherwise a guesser on
     *  the network could keep pairing locked forever. */
    generate (): PairingCode {
        const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0')
        this.active = { code, expiresAt: this.now() + this.ttlMs }
        this.failures = 0
        this.lockedUntil = 0
        return { ...this.active }
    }

    cancel (): void {
        this.active = null
    }

    current (): PairingCode | null {
        if (this.active && this.now() >= this.active.expiresAt) {
            this.active = null
        }
        return this.active ? { ...this.active } : null
    }

    lockedUntilMs (): number | null {
        return this.lockedUntil > this.now() ? this.lockedUntil : null
    }

    attempt (code: string): PairAttemptResult {
        const now = this.now()
        if (this.lockedUntil > now) {
            return 'locked'
        }
        if (!this.active) {
            return 'none'
        }
        if (now >= this.active.expiresAt) {
            this.active = null
            return 'expired'
        }
        if (typeof code === 'string' && safeEqual(code, this.active.code)) {
            // Single use.
            this.active = null
            this.failures = 0
            return 'ok'
        }
        this.failures++
        if (this.failures >= this.maxAttempts) {
            this.active = null
            this.failures = 0
            this.lockedUntil = now + this.lockoutMs
            return 'locked'
        }
        return 'invalid'
    }
}

// ─── Device store ─────────────────────────────────────────────────────────

export interface DeviceRecord {
    id: string
    name: string
    userAgent: string
    /** sha256(token) hex. The token itself is never stored on the host. */
    tokenHash: string
    createdAt: number
    lastSeenAt: number
}

export interface PublicDevice {
    id: string
    name: string
    userAgent: string
    createdAt: number
    lastSeenAt: number
}

function toPublic (d: DeviceRecord): PublicDevice {
    return { id: d.id, name: d.name, userAgent: d.userAgent, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt }
}

/**
 * Paired browsers. Persisted as JSON (mode 0600, dir 0700) so pairing
 * survives a restart. Tokens are 32 random bytes (base64url): high entropy,
 * so a plain sha256 is the right hash (a slow KDF buys nothing here).
 */
export class DeviceStore {
    private devices: DeviceRecord[] = []
    private lastFlush = 0
    private readonly now: Clock

    constructor (private filePath: string, now?: Clock) {
        this.now = now ?? Date.now
        this.load()
    }

    private load (): void {
        try {
            const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
            if (Array.isArray(raw?.devices)) {
                this.devices = raw.devices.filter((d: any) =>
                    typeof d?.id === 'string' && typeof d.tokenHash === 'string' && d.tokenHash.length === 64)
            }
        } catch {
            this.devices = []
        }
    }

    private save (): void {
        const dir = path.dirname(this.filePath)
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        const tmp = `${this.filePath}.${process.pid}.tmp`
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, devices: this.devices }, null, 2), { mode: 0o600 })
        fs.chmodSync(tmp, 0o600)
        fs.renameSync(tmp, this.filePath)
        this.lastFlush = this.now()
    }

    create (name: string, userAgent: string): { device: PublicDevice, token: string } {
        const token = crypto.randomBytes(32).toString('base64url')
        const now = this.now()
        const record: DeviceRecord = {
            id: crypto.randomBytes(8).toString('hex'),
            name: (name || 'Browser').slice(0, 80),
            userAgent: (userAgent || '').slice(0, 300),
            tokenHash: hashToken(token),
            createdAt: now,
            lastSeenAt: now,
        }
        this.devices.push(record)
        this.save()
        return { device: toPublic(record), token }
    }

    /** Constant-time per record; scans every record (no early exit on a hit
     *  position) so timing doesn't reveal which slot matched. */
    verify (token: unknown): PublicDevice | null {
        if (typeof token !== 'string' || token.length < 20 || token.length > 200) {
            return null
        }
        const h = hashToken(token)
        let found: DeviceRecord | null = null
        for (const d of this.devices) {
            if (safeEqual(h, d.tokenHash)) {
                found = d
            }
        }
        return found ? toPublic(found) : null
    }

    /** Update last-seen. Persisted at most once a minute to avoid write churn. */
    touch (id: string): void {
        const d = this.devices.find(x => x.id === id)
        if (!d) {
            return
        }
        d.lastSeenAt = this.now()
        if (this.now() - this.lastFlush > 60_000) {
            this.save()
        }
    }

    revoke (id: string): boolean {
        const before = this.devices.length
        this.devices = this.devices.filter(d => d.id !== id)
        if (this.devices.length !== before) {
            this.save()
            return true
        }
        return false
    }

    get (id: string): PublicDevice | null {
        const d = this.devices.find(x => x.id === id)
        return d ? toPublic(d) : null
    }

    list (): PublicDevice[] {
        return this.devices.map(toPublic)
    }

    flush (): void {
        if (this.devices.length || fs.existsSync(this.filePath)) {
            this.save()
        }
    }
}


// ─── Auth-failure rate limiter ────────────────────────────────────────────

/**
 * Per-remote-address failure counter. `maxFailures` failures within
 * `windowMs` blocks that address for `blockMs`. Applied to every
 * authentication failure (bad token on HTTP/WS, wrong pairing code).
 */
export class FailureLimiter {
    private entries = new Map<string, { failures: number[], blockedUntil: number }>()
    private readonly now: Clock

    constructor (
        private maxFailures = 10,
        private windowMs = 60_000,
        private blockMs = 60_000,
        now?: Clock,
    ) {
        this.now = now ?? Date.now
    }

    isBlocked (key: string): boolean {
        const e = this.entries.get(key)
        return !!e && e.blockedUntil > this.now()
    }

    fail (key: string): void {
        const now = this.now()
        const e = this.entries.get(key) ?? { failures: [], blockedUntil: 0 }
        e.failures = e.failures.filter(t => now - t < this.windowMs)
        e.failures.push(now)
        if (e.failures.length >= this.maxFailures) {
            e.blockedUntil = now + this.blockMs
            e.failures = []
        }
        this.entries.set(key, e)
        if (this.entries.size > 1000) {
            // Bound memory: drop entries that are neither blocked nor recent.
            for (const [k, v] of this.entries) {
                if (v.blockedUntil <= now && !v.failures.some(t => now - t < this.windowMs)) {
                    this.entries.delete(k)
                }
            }
        }
    }
}
