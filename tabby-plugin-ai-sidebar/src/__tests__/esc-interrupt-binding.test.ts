import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BehaviorSubject, Subject } from 'rxjs'

import { ESC_TIMEOUT_MS, EscInterruptService } from '../esc-interrupt.service'

/** Which tabs the ESC sniffer is attached to, and what a confirmed ESC does. */

const ESC = Buffer.from('\x1b')

function makePane (tabId: string, ptyId = `pty-${tabId}`): any {
    return { frontend: undefined, session: { glancetermTabId: tabId, getID: () => ptyId } }
}

function setup () {
    const app = { tabs: [] as any[], tabsChanged$: new Subject<void>() }
    const states$ = new BehaviorSubject<any[]>([])
    const monitor = { states$, get current () { return states$.value } }
    const hooks = { noteEsc: vi.fn() }
    const service = new EscInterruptService(app as any, monitor as any, hooks as any)
    /** What the sidebar's poll does. */
    const tick = (rows: any[] = []) => states$.next(rows)
    return { app, hooks, service, tick }
}

const press = (input$: Subject<Buffer>) => {
    input$.next(ESC)
    vi.advanceTimersByTime(ESC_TIMEOUT_MS)
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('EscInterruptService binding', () => {
    it('binds a restored tab, whose pane and frontend appear after the last tabsChanged$', () => {
        const { app, hooks, tick } = setup()
        // AppService restore: the empty split is added and tabsChanged$ fires;
        // recoverContainer adds the pane later without any event.
        const panes: any[] = []
        app.tabs.push({ getAllTabs: () => panes })
        app.tabsChanged$.next()
        const pane = makePane('t1')
        panes.push(pane)
        tick()
        pane.frontend = { input$: new Subject<Buffer>() }
        tick()
        press(pane.frontend.input$)
        expect(hooks.noteEsc).toHaveBeenCalledTimes(1)
        expect(hooks.noteEsc.mock.calls[0].slice(0, 2)).toEqual(['t1', 'user-esc'])
    })

    it('binds once however often the monitor polls', () => {
        const { app, hooks, tick } = setup()
        const pane = makePane('t1')
        pane.frontend = { input$: new Subject<Buffer>() }
        app.tabs.push(pane)
        tick()
        tick()
        app.tabsChanged$.next()
        expect(pane.frontend.input$.observers).toHaveLength(1)
        press(pane.frontend.input$)
        expect(hooks.noteEsc).toHaveBeenCalledTimes(1)
    })

    it('follows a replaced frontend and lets go of the old one', () => {
        const { app, hooks, tick } = setup()
        const pane = makePane('t1')
        const old = new Subject<Buffer>()
        pane.frontend = { input$: old }
        app.tabs.push(pane)
        tick()
        pane.frontend = { input$: new Subject<Buffer>() }
        tick()
        expect(old.observers).toHaveLength(0)
        press(pane.frontend.input$)
        expect(hooks.noteEsc).toHaveBeenCalledTimes(1)
    })

    it('unbinds closed tabs and, on destroy, all of them', () => {
        const { app, service, tick } = setup()
        const a = makePane('a')
        const b = makePane('b')
        a.frontend = { input$: new Subject<Buffer>() }
        b.frontend = { input$: new Subject<Buffer>() }
        app.tabs.push(a, b)
        tick()
        app.tabs.shift()
        app.tabsChanged$.next()
        expect(a.frontend.input$.observers).toHaveLength(0)
        expect(b.frontend.input$.observers).toHaveLength(1)
        service.ngOnDestroy()
        expect(b.frontend.input$.observers).toHaveLength(0)
    })
})

describe('a confirmed ESC', () => {
    it('is reported with its press time even when the row is not working', () => {
        const { app, hooks, tick } = setup()
        const pane = makePane('session-id')
        pane.frontend = { input$: new Subject<Buffer>() }
        app.tabs.push(pane)
        // The id the monitor read from the agent wins over the session's.
        tick([{ innerTab: pane, tabId: 'env-id', status: 'idle' }])
        const pressedAt = Date.now()
        press(pane.frontend.input$)
        expect(hooks.noteEsc).toHaveBeenCalledWith('env-id', 'user-esc', pressedAt)
    })

    it('from a remote browser goes to the tab owning the pty, and only there', () => {
        const { app, hooks, service } = setup()
        app.tabs.push({ getAllTabs: () => [makePane('a', 'p1'), makePane('b', 'p2')] })
        service.onRemoteEsc('p2')
        service.onRemoteEsc('in-another-window')
        expect(hooks.noteEsc).toHaveBeenCalledTimes(1)
        expect(hooks.noteEsc.mock.calls[0].slice(0, 2)).toEqual(['b', 'remote-esc'])
    })
})
