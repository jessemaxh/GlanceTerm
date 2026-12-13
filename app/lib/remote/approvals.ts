import * as crypto from 'crypto'

import { Clock, hashToken, safeEqual } from './devices'

/** An unanswered request is refused after this long. */
export const APPROVAL_TIMEOUT_MS = 5 * 60_000
/** An allowed login waits this long for its browser to pick the token up
 *  (a phone that was locked meanwhile stops polling until it wakes). */
export const COLLECT_TIMEOUT_MS = 5 * 60_000
/** After "Don't allow", that address can't ask again for this long. */
export const DENIED_BLOCK_MS = 5 * 60_000
/** Questions on the Mac's screen at once, over all addresses. */
export const MAX_OPEN = 3
/** Questions one address may cause per window (page reloads count). */
export const MAX_PER_IP = 5
const PER_IP_WINDOW_MS = 10 * 60_000

/** What the owner sees when a new device wants in. `name` and `userAgent`
 *  are claimed by the device, and on a LAN so is `peerName` (mDNS: the host
 *  answers for itself). Only `ip` and Tailscale names are established. */
export interface ApprovalRequest {
    name: string
    userAgent: string
    ip: string
    peerName: string | null
    tailscale: boolean
    /** Shown on both screens, so the owner can tell their own login apart
     *  from somebody else's at the same moment. Not a secret. */
    code: string
    expiresAt: number
}

/** Ask the owner on the Mac. Resolves true ONLY for an explicit "Allow".
 *  `signal` aborts when the question is moot (cancelled, timed out): the
 *  prompt must disappear. */
export type ApprovalPrompt = (request: ApprovalRequest, signal: AbortSignal) => Promise<boolean>

export interface LoginCandidate {
    name: string
    userAgent: string
    ip: string
    tailscale: boolean
}

export type PollResult<T> =
    | { state: 'waiting' | 'denied' | 'gone' }
    | { state: 'approved', login: T }

interface Entry<T> {
    secretHash: string
    candidate: LoginCandidate
    state: 'waiting' | 'approved' | 'denied'
    /** What the browser got; kept in case that response was lost. */
    login?: T
    expiresAt: number
    abort: AbortController
    timer: ReturnType<typeof setTimeout>
}

/**
 * Logins of unknown devices that had the right password and now wait for
 * the owner to allow them on the Mac.
 *
 * Fails closed: no prompt, a prompt that throws, a timeout, a closed window
 * or a stopped host all mean "not allowed". The browser polls with a random
 * secret; a device login (`T`) is only created when the holder of that secret
 * collects an allowed request. Questions are asked one at a time, so a second
 * window can't appear under the owner's pointer.
 */
export class LoginApprovals<T> {
    private entries = new Set<Entry<T>>()
    private queue: Promise<void> = Promise.resolve()
    private currentEpoch = 0
    private denied = new Map<string, number>()
    private asked = new Map<string, number[]>()
    private readonly now: Clock

    constructor (
        private prompt: ApprovalPrompt,
        private peerName: (ip: string) => Promise<string | null>,
        now?: Clock,
        private timeoutMs = APPROVAL_TIMEOUT_MS,
    ) {
        this.now = now ?? Date.now
    }

    /** Changes whenever everything pending was voided. A password check that
     *  started in an older epoch must not lead to a login. */
    get epoch (): number {
        return this.currentEpoch
    }

    /** Null = refused without asking (recently denied, or too many). */
    request (candidate: LoginCandidate): { secret: string, code: string, expiresAt: number } | null {
        const now = this.now()
        const ip = candidate.ip
        if ((this.denied.get(ip) ?? 0) > now) {
            return null
        }
        const recent = (this.asked.get(ip) ?? []).filter(t => now - t < PER_IP_WINDOW_MS)
        if (recent.length >= MAX_PER_IP) {
            return null
        }
        // A reload or a second attempt replaces that address's question.
        for (const e of [...this.entries]) {
            if (e.state === 'waiting' && e.candidate.ip === ip) {
                this.remove(e)
            }
        }
        if ([...this.entries].filter(e => e.state === 'waiting').length >= MAX_OPEN) {
            return null
        }
        this.asked.set(ip, [...recent, now])
        this.forgetOld(now)

        const secret = crypto.randomBytes(32).toString('base64url')
        const code = String(crypto.randomInt(0, 10_000)).padStart(4, '0')
        const expiresAt = now + this.timeoutMs
        const entry: Entry<T> = {
            secretHash: hashToken(secret),
            candidate,
            state: 'waiting',
            expiresAt,
            abort: new AbortController(),
            timer: setTimeout(() => this.remove(entry), this.timeoutMs),
        }
        this.entries.add(entry)
        this.queue = this.queue.then(() => this.ask(entry, code))
        return { secret, code, expiresAt }
    }

    /** `issue` creates the login on the first collection; a repeat (the
     *  response got lost, a duplicated tab) returns the same one. */
    poll (secret: unknown, issue: (candidate: LoginCandidate) => T): PollResult<T> {
        const entry = this.find(secret)
        if (!entry) {
            return { state: 'gone' }
        }
        if (entry.state === 'approved') {
            entry.login ??= issue(entry.candidate)
            return { state: 'approved', login: entry.login }
        }
        if (entry.state === 'denied') {
            this.remove(entry)
            return { state: 'denied' }
        }
        return { state: 'waiting' }
    }

    /** The browser gave up. */
    cancel (secret: unknown): void {
        const entry = this.find(secret)
        if (entry) {
            this.remove(entry)
        }
    }

    /** Password changed / host stopped: nothing pending survives, not even a
     *  request that was already allowed but not collected. */
    cancelAll (): void {
        this.currentEpoch++
        for (const e of [...this.entries]) {
            this.remove(e)
        }
    }

    private async ask (entry: Entry<T>, code: string): Promise<void> {
        if (entry.abort.signal.aborted) {
            return
        }
        let allowed = false
        try {
            const { candidate, abort } = entry
            const peerName = await this.peerName(candidate.ip).catch(() => null)
            if (abort.signal.aborted) {
                return
            }
            // Don't rely on the prompt to settle when aborted: the next
            // question is waiting for this one.
            const aborted = new Promise<boolean>(resolve => {
                abort.signal.addEventListener('abort', () => resolve(false), { once: true })
            })
            allowed = await Promise.race([
                this.prompt({ ...candidate, peerName, code, expiresAt: entry.expiresAt }, abort.signal),
                aborted,
            ])
        } catch {
            allowed = false
        }
        // Cancelled, replaced or timed out meanwhile: the answer is moot.
        if (!this.entries.has(entry) || entry.expiresAt <= this.now()) {
            this.remove(entry)
            return
        }
        entry.state = allowed ? 'approved' : 'denied'
        if (!allowed) {
            this.denied.set(entry.candidate.ip, this.now() + DENIED_BLOCK_MS)
        }
        clearTimeout(entry.timer)
        entry.expiresAt = this.now() + COLLECT_TIMEOUT_MS
        entry.timer = setTimeout(() => this.remove(entry), COLLECT_TIMEOUT_MS)
    }

    private find (secret: unknown): Entry<T> | null {
        if (typeof secret !== 'string' || secret.length < 20 || secret.length > 200) {
            return null
        }
        const h = hashToken(secret)
        let found: Entry<T> | null = null
        for (const e of this.entries) {
            if (safeEqual(h, e.secretHash)) {
                found = e
            }
        }
        return found && found.expiresAt > this.now() ? found : null
    }

    private remove (entry: Entry<T>): void {
        clearTimeout(entry.timer)
        this.entries.delete(entry)
        entry.abort.abort()
    }

    private forgetOld (now: number): void {
        for (const [ip, until] of this.denied) {
            if (until <= now) {
                this.denied.delete(ip)
            }
        }
        for (const [ip, times] of this.asked) {
            if (times.every(t => now - t >= PER_IP_WINDOW_MS)) {
                this.asked.delete(ip)
            }
        }
    }
}
