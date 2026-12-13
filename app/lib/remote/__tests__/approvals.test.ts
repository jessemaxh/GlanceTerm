import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ALLOW_URL, approvalPage, DENY_URL, safeText } from '../approvalPage'
import { APPROVAL_TIMEOUT_MS, ApprovalPrompt, COLLECT_TIMEOUT_MS, DENIED_BLOCK_MS, LoginApprovals, MAX_OPEN, MAX_PER_IP } from '../approvals'

const from = (ip: string) => ({ name: 'Air', userAgent: 'UA', ip, tailscale: false })
const settle = () => vi.advanceTimersByTimeAsync(0)

function make (prompt: ApprovalPrompt, peerName: (ip: string) => Promise<string | null> = () => Promise.resolve(null)): LoginApprovals<string> {
    return new LoginApprovals<string>(prompt, peerName)
}

const poll = (a: LoginApprovals<string>, secret: string) => a.poll(secret, c => `login for ${c.name}`)

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('LoginApprovals', () => {
    it('times out as refused and takes the prompt down', async () => {
        let signal: AbortSignal | null = null
        const a = make((_r, s) => {
            signal = s
            return new Promise(() => undefined)
        })
        const r = a.request(from('10.0.0.1'))!
        await settle()
        expect(poll(a, r.secret).state).toBe('waiting')
        await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS)
        expect(poll(a, r.secret).state).toBe('gone')
        expect(signal!.aborted).toBe(true)
    })

    it('a prompt that throws is a refusal', async () => {
        const a = make(() => {
            throw new Error('no display')
        })
        const r = a.request(from('10.0.0.1'))!
        await settle()
        expect(poll(a, r.secret).state).toBe('denied')
    })

    it('a failing computer-name lookup does not block the question', async () => {
        const a = make(() => Promise.resolve(true), () => Promise.reject(new Error('mdns')))
        const r = a.request(from('10.0.0.1'))!
        await settle()
        expect(poll(a, r.secret).state).toBe('approved')
    })

    it('an allowed login nobody picks up expires', async () => {
        const a = make(() => Promise.resolve(true))
        const r = a.request(from('10.0.0.1'))!
        await settle()
        await vi.advanceTimersByTimeAsync(COLLECT_TIMEOUT_MS)
        expect(poll(a, r.secret).state).toBe('gone')
    })

    it('a refused address may ask again after the block', async () => {
        const a = make(() => Promise.resolve(false))
        a.request(from('10.0.0.1'))
        await settle()
        expect(a.request(from('10.0.0.1'))).toBeNull()
        expect(a.request(from('10.0.0.2'))).not.toBeNull()
        await vi.advanceTimersByTimeAsync(DENIED_BLOCK_MS + 1)
        expect(a.request(from('10.0.0.1'))).not.toBeNull()
    })

    it('one question per address, a few per window, and a few at once', async () => {
        const signals: AbortSignal[] = []
        const a = make((_r, s) => {
            signals.push(s)
            return new Promise(() => undefined)
        })
        for (let i = 0; i < MAX_PER_IP; i++) {
            expect(a.request(from('10.0.0.1'))).not.toBeNull()
            await settle()
        }
        expect(signals.filter(s => !s.aborted)).toHaveLength(1)
        expect(a.request(from('10.0.0.1'))).toBeNull()
        // The refused sixth attempt leaves the open question alone.
        expect(signals.filter(s => !s.aborted)).toHaveLength(1)
        for (let i = 1; i < MAX_OPEN; i++) {
            expect(a.request(from(`10.0.1.${i}`))).not.toBeNull()
        }
        expect(a.request(from('10.0.2.1'))).toBeNull()
    })

    it('asks one question at a time; one cancelled while queued is never shown', async () => {
        const open: { ip: string, answer: (ok: boolean) => void }[] = []
        const a = make(r => new Promise(answer => open.push({ ip: r.ip, answer })))
        a.request(from('10.0.0.1'))
        const second = a.request(from('10.0.0.2'))!
        a.request(from('10.0.0.3'))
        await settle()
        expect(open.map(o => o.ip)).toEqual(['10.0.0.1'])
        a.cancel(second.secret)
        open[0].answer(true)
        await settle()
        expect(open.map(o => o.ip)).toEqual(['10.0.0.1', '10.0.0.3'])
    })

    it('a lost response can be collected again: same login, issued once', async () => {
        const a = make(() => Promise.resolve(true))
        const r = a.request(from('10.0.0.1'))!
        await settle()
        const issue = vi.fn(() => 'token')
        expect(a.poll(r.secret, issue)).toEqual({ state: 'approved', login: 'token' })
        expect(a.poll(r.secret, issue)).toEqual({ state: 'approved', login: 'token' })
        expect(issue).toHaveBeenCalledTimes(1)
        a.cancelAll()
        expect(a.poll(r.secret, issue).state).toBe('gone')
    })
})

describe('approval page', () => {
    const base = { name: 'Air', userAgent: 'UA', ip: '100.64.1.2', peerName: 'air', tailscale: true, code: '0042', expiresAt: 0 }

    it('shows who is asking and the code, with both answers', () => {
        const html = approvalPage(base)
        for (const s of ['air', '100.64.1.2 (Tailscale)', '0042', ALLOW_URL, DENY_URL]) {
            expect(html).toContain(s)
        }
    })

    it('a hostile device name cannot add markup, lines or reordered text', () => {
        const html = approvalPage({ ...base, name: `</dd><a href="${ALLOW_URL}">x</a>\n\u202Eevil`, peerName: '<img src=x>' })
        expect(html.split(ALLOW_URL)).toHaveLength(2 + 1)
        expect(html.match(/<a /g)).toHaveLength(2)
        expect(html).not.toContain('<img')
        expect(html).not.toContain('\u202E')
        expect(safeText('a'.repeat(500), 80)).toHaveLength(81)
    })
})
