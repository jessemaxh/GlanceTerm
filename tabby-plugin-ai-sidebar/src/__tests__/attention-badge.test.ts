import { describe, it, expect } from 'vitest'
import { BehaviorSubject, Subject } from 'rxjs'

import { AttentionNotifierService } from '../attention-notifier.service'
import { TabStatus } from '../tab-monitor'
import { UnreadService } from '../unread.service'

/** Tabs showing "needs you" are part of the toolbar and Dock count. */
describe('needs-you tabs on the badge', () => {
    const setup = () => {
        const unread = new UnreadService({ tabRemoved$: new Subject() } as any)
        const states = new BehaviorSubject<any[]>([])
        const notifier = new AttentionNotifierService({ tabs: [] } as any, unread, { store: { ai: {} } } as any, { states$: states } as any)
        return { unread, states, notifier }
    }
    const a = {}; const b = {}
    const st = (innerTab: object, status: TabStatus) => ({ innerTab, outerTab: innerTab, status })

    it('counts from the first update, and drops a tab once it is answered', () => {
        const { unread, states, notifier } = setup()
        states.next([st(a, TabStatus.NeedsPermission), st(b, TabStatus.Working)])
        expect(unread.count).toBe(1)
        states.next([st(a, TabStatus.NeedsPermission), st(b, TabStatus.NeedsPermission)])
        expect(unread.count).toBe(2)
        states.next([st(a, TabStatus.Working), st(b, TabStatus.NeedsPermission)])
        expect(unread.count).toBe(1)
        states.next([st(a, TabStatus.Working)]) // b closed
        expect(unread.count).toBe(0)
        notifier.ngOnDestroy()
    })

    it('counts a tab that already needs you when the window starts', () => {
        const unread = new UnreadService({ tabRemoved$: new Subject() } as any)
        const states = new BehaviorSubject<any[]>([st(a, TabStatus.NeedsPermission)])
        const notifier = new AttentionNotifierService({ tabs: [] } as any, unread, { store: { ai: {} } } as any, { states$: states } as any)
        expect(unread.count).toBe(1)
        notifier.ngOnDestroy()
    })
})
