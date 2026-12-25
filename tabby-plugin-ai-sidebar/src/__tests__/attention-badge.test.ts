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

/** Codex runs PermissionRequest hooks before it shows the prompt: under
 *  auto-approve the hook-only needs_permission is muted, and the prompt codex
 *  then reports on its own screen must still notify — once. */
describe('permission notification when codex reports its prompt after the hook', () => {
    const setup = (autoApprove: boolean) => {
        const unread = new UnreadService({ tabRemoved$: new Subject() } as any)
        const states = new BehaviorSubject<any[]>([])
        const notifier = new AttentionNotifierService({ tabs: [] } as any, unread, { store: { ai: { autoApprovePermissions: autoApprove } } } as any, { states$: states } as any)
        const fired: string[] = []
        ;(notifier as any).fire = (_s: unknown, kind: string) => { fired.push(kind) }
        return { states, notifier, fired }
    }
    const a = {}
    const st = (status: TabStatus, attentionFromTerminal = false) => ({ innerTab: a, outerTab: a, status, attentionFromTerminal })

    it('fires on the false→true flip while the row stays needs_permission (auto-approve on)', () => {
        const { states, notifier, fired } = setup(true)
        states.next([st(TabStatus.Working)])
        states.next([st(TabStatus.NeedsPermission)])          // hook line: transition fires (muted inside fire)
        expect(fired).toEqual(['permission'])
        states.next([st(TabStatus.NeedsPermission, true)])    // codex shows it: fire again (not muted)
        expect(fired).toEqual(['permission', 'permission'])
        states.next([st(TabStatus.NeedsPermission, true)])    // no repeat
        expect(fired).toHaveLength(2)
        notifier.ngOnDestroy()
    })

    it('does not fire twice with auto-approve off (the transition already notified)', () => {
        const { states, notifier, fired } = setup(false)
        states.next([st(TabStatus.Working)])
        states.next([st(TabStatus.NeedsPermission)])
        states.next([st(TabStatus.NeedsPermission, true)])
        expect(fired).toEqual(['permission'])
        notifier.ngOnDestroy()
    })
})
