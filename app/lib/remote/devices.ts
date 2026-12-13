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

// ─── Device store ─────────────────────────────────────────────────────────

export interface DeviceRecord {
    id: string
    name: string
    userAgent: string
    /** sha256(token) hex. The token itself is never stored on the host. */
    tokenHash: string
    /** The token `renew` replaced, until the new one is first used: if that
     *  response got lost the browser still holds only this one. Good for
     *  another renewal, never for access. */
    previousTokenHash?: string
    createdAt: number
    lastSeenAt: number
    /** Absolute expiry: login + 30 days. Re-login required after. */
    expiresAt: number
    /** Source IP of the last authenticated request / connection. */
    lastIp?: string
    /** Computer name looked up for `lastIp` (mDNS / MagicDNS), if any. */
    peerName?: string | null
}

export interface PublicDevice {
    id: string
    name: string
    userAgent: string
    createdAt: number
    lastSeenAt: number
    expiresAt: number
    lastIp: string | null
    peerName: string | null
}

/** Device tokens expire this long after login (absolute, not sliding). */
export const TOKEN_LIFETIME_MS = 30 * 24 * 3600_000

/** An expired device stays on file this much longer. It can't connect, but
 *  it was allowed on the Mac once: logging in again takes the password, not
 *  another approval (the owner may be away from the Mac by then). */
export const KNOWN_AFTER_EXPIRY_MS = 90 * 24 * 3600_000

function toPublic (d: DeviceRecord): PublicDevice {
    return {
        id: d.id, name: d.name, userAgent: d.userAgent, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, expiresAt: d.expiresAt,
        lastIp: d.lastIp ?? null, peerName: d.peerName ?? null,
    }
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
                this.devices = raw.devices
                    .filter((d: any) => typeof d?.id === 'string' && typeof d.tokenHash === 'string' && d.tokenHash.length === 64)
                    .map((d: any) => ({ ...d, expiresAt: Number(d.expiresAt) || Number(d.createdAt) + TOKEN_LIFETIME_MS }))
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

    create (name: string, userAgent: string, ip?: string): { device: PublicDevice, token: string } {
        const token = crypto.randomBytes(32).toString('base64url')
        const now = this.now()
        const record: DeviceRecord = {
            id: crypto.randomBytes(8).toString('hex'),
            name: (name || 'Browser').slice(0, 80),
            userAgent: (userAgent || '').slice(0, 300),
            tokenHash: hashToken(token),
            createdAt: now,
            lastSeenAt: now,
            expiresAt: now + TOKEN_LIFETIME_MS,
            ...ip ? { lastIp: ip.slice(0, 64), peerName: null } : {},
        }
        this.devices.push(record)
        this.save()
        return { device: toPublic(record), token }
    }

    /**
     * New token and 30 more days for a device that still holds its previous
     * token (valid or expired). Null for anything not on file — never seen,
     * revoked, signed out, or wiped by a password change: those need the
     * owner's approval. The caller has already checked the password.
     */
    renew (previousToken: unknown, name: string, userAgent: string, ip: string): { device: PublicDevice, token: string } | null {
        const d = this.byToken(previousToken, true)
        const now = this.now()
        if (!d || d.expiresAt + KNOWN_AFTER_EXPIRY_MS <= now) {
            return null
        }
        const token = crypto.randomBytes(32).toString('base64url')
        d.previousTokenHash = hashToken(String(previousToken))
        d.tokenHash = hashToken(token)
        d.name = (name || 'Browser').slice(0, 80)
        d.userAgent = (userAgent || '').slice(0, 300)
        d.createdAt = now
        d.lastSeenAt = now
        d.expiresAt = now + TOKEN_LIFETIME_MS
        if (d.lastIp !== ip) {
            d.lastIp = ip.slice(0, 64)
            d.peerName = null
        }
        this.save()
        return { device: toPublic(d), token }
    }

    /** Drop devices that expired too long ago to be renewed (persisted).
     *  Returns the ids removed. */
    pruneExpired (): string[] {
        const now = this.now()
        const stale = (d: DeviceRecord) => d.expiresAt + KNOWN_AFTER_EXPIRY_MS <= now
        const gone = this.devices.filter(stale).map(d => d.id)
        if (gone.length) {
            this.devices = this.devices.filter(d => !stale(d))
            this.save()
        }
        return gone
    }

    /** Remove every device (password change). Returns the ids removed. */
    revokeAll (): string[] {
        const ids = this.devices.map(d => d.id)
        this.devices = []
        this.save()
        return ids
    }

    /** Constant-time per record; scans every record (no early exit on a hit
     *  position) so timing doesn't reveal which slot matched. */
    private byToken (token: unknown, orPrevious = false): DeviceRecord | null {
        if (typeof token !== 'string' || token.length < 20 || token.length > 200) {
            return null
        }
        const h = hashToken(token)
        let found: DeviceRecord | null = null
        for (const d of this.devices) {
            if (safeEqual(h, d.tokenHash) || orPrevious && safeEqual(h, d.previousTokenHash ?? '')) {
                found = d
            }
        }
        return found
    }

    /** Expired tokens never verify. */
    verify (token: unknown): PublicDevice | null {
        const found = this.byToken(token)
        if (!found || found.expiresAt <= this.now()) {
            return null
        }
        if (found.previousTokenHash) {
            delete found.previousTokenHash
            this.save()
        }
        return toPublic(found)
    }

    /**
     * Update last-seen (persisted at most once a minute to avoid write
     * churn) and the last IP. A new IP is persisted at once and clears the
     * looked-up computer name. Returns true when the device has no computer
     * name for its current IP (the caller may look one up).
     */
    touch (id: string, ip?: string): boolean {
        const d = this.devices.find(x => x.id === id)
        if (!d) {
            return false
        }
        d.lastSeenAt = this.now()
        if (ip && d.lastIp !== ip) {
            // In memory at once; persisted under the same 60 s throttle, so
            // a device flapping between two IPs can't churn the file.
            d.lastIp = ip.slice(0, 64)
            d.peerName = null
        }
        if (this.now() - this.lastFlush > 60_000) {
            this.save()
        }
        return !!d.lastIp && !d.peerName
    }

    /** Store a looked-up computer name, only if the IP is still current. */
    setPeerName (id: string, ip: string, name: string): boolean {
        const d = this.devices.find(x => x.id === id)
        if (!d || d.lastIp !== ip || d.peerName === name) {
            return false
        }
        d.peerName = name.slice(0, 63)
        this.save()
        return true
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

    /** Null for unknown or expired devices. */
    get (id: string): PublicDevice | null {
        const d = this.devices.find(x => x.id === id)
        return d && d.expiresAt > this.now() ? toPublic(d) : null
    }

    /** Devices whose login is still valid. */
    active (): PublicDevice[] {
        const now = this.now()
        return this.devices.filter(d => d.expiresAt > now).map(toPublic)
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
