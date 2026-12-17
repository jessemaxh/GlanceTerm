import { describe, it, expect, beforeEach } from 'vitest'
import { Subject } from 'rxjs'

import { UnreadService } from '../unread.service'

/**
 * The toolbar / dock badge counts "AI finished, you haven't looked" tabs. The
 * bug: it only cleared on terminal interaction or tab close, so when a ready tab
 * resumed working the badge stuck. clearForWorking() (wired from the notifier's
 * →working transition) is the fix.
 */
describe('UnreadService', () => {
    let svc: UnreadService
    const tab = () => ({}) as any // markReady's armInteractionListener no-ops on a frontend-less stub

    beforeEach(() => {
        svc = new UnreadService({ tabRemoved$: new Subject() } as any)
    })

    it('markReady increments the count and is idempotent', () => {
        const t = tab()
        svc.markReady(t)
        expect(svc.count).toBe(1)
        svc.markReady(t)
        expect(svc.count).toBe(1) // second mark while still unread is a no-op
    })

    it('clearForWorking unsticks a ready tab when it resumes working', () => {
        const t = tab()
        svc.markReady(t)
        expect(svc.count).toBe(1)
        svc.clearForWorking(t)
        expect(svc.count).toBe(0)
        expect(svc.isUnread(t)).toBe(false)
    })

    it('clearForWorking is a no-op for a tab that was never ready', () => {
        svc.clearForWorking(tab())
        expect(svc.count).toBe(0)
    })

    it('two ready tabs; one resumes working → count drops to 1', () => {
        const a = tab(); const b = tab()
        svc.markReady(a)
        svc.markReady(b)
        expect(svc.count).toBe(2)
        svc.clearForWorking(a)
        expect(svc.count).toBe(1)
        expect(svc.isUnread(b)).toBe(true)
    })

    it('a tab can go ready again after resuming working (re-counts)', () => {
        const t = tab()
        svc.markReady(t)
        svc.clearForWorking(t)
        expect(svc.count).toBe(0)
        svc.markReady(t) // next stable working→idle re-arms the badge
        expect(svc.count).toBe(1)
    })

    it('tabs waiting on the user count until they stop waiting', () => {
        const a = tab(); const b = tab()
        svc.setWaiting([a, b])
        expect(svc.count).toBe(2)
        expect(svc.isUnread(a)).toBe(false) // the red dot stays "finished, unseen" only
        svc.setWaiting([b])
        expect(svc.count).toBe(1)
        svc.setWaiting([])
        expect(svc.count).toBe(0)
    })

    it('a tab both waiting and unseen counts once', () => {
        const a = tab(); const b = tab()
        svc.markReady(a)
        svc.setWaiting([a, b])
        expect(svc.count).toBe(2)
        svc.clearForWorking(a)
        expect(svc.count).toBe(2) // still waiting
        svc.setWaiting([b])
        expect(svc.count).toBe(1)
    })

    it('writes the combined count to the Dock', () => {
        const badges: string[] = []
        ;(svc as any).ipc = { send: (_c: string, n: number) => badges.push(String(n)) }
        svc.markReady(tab())
        svc.setWaiting([tab()])
        svc.setWaiting([])
        expect(badges).toEqual(['1', '2', '1'])
    })

    it('tells the sidebar when a tab is read, even if the total stays the same', () => {
        const a = tab(); const b = tab()
        svc.markReady(a)
        svc.setWaiting([a, b])
        const seen: number[] = []
        const sub = svc.count$.subscribe(n => seen.push(n))
        ;(svc as any).clearOnInteraction(a)
        sub.unsubscribe()
        expect(seen).toEqual([2, 2])
        expect(svc.isUnread(a)).toBe(false)
    })
})
