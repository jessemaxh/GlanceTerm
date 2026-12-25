import { describe, expect, it } from 'vitest'

import {
    CodexTerminalSignals,
    CodexTerminalState,
    mergeCodexTerminalStatus,
    parseCodexTitleThreadPrefix,
    parseOsc7501,
    stripCodexTitleThreadId,
} from '../codex-terminal-status'
import { codexSnapshotUsable } from '../tab-monitor'

/**
 * Codex status from the TUI's own terminal output (OSC 7501) and the opt-in
 * thread-id title item. Wire formats pinned from codex-rs rust-v0.180.0
 * `tui/src/terminal_program_status.rs` (SetTerminalProgramStatus /
 * ClearTerminalProgramStatus write_ansi) and `chatwidget/status_surfaces.rs`
 * (truncate_terminal_title_part: 29 chars + "...", items joined by " | ").
 */

const THREAD = '019b4f2e-7c1a-7d30-9e21-5a6b7c8d9e0f'
const PREFIX = THREAD.slice(0, 29)

describe('parseOsc7501 — structured fields only', () => {
    it('reads every state codex writes', () => {
        expect(parseOsc7501('state=idle:app=codex')).toEqual({ op: 'set', state: 'idle', kind: null, id: null })
        expect(parseOsc7501('state=working:app=codex')).toEqual({ op: 'set', state: 'working', kind: null, id: null })
        expect(parseOsc7501('state=done:app=codex')).toEqual({ op: 'set', state: 'done', kind: null, id: null })
        expect(parseOsc7501('state=error:app=codex')).toEqual({ op: 'set', state: 'error', kind: null, id: null })
        expect(parseOsc7501('state=blocked:app=codex:kind=permission')).toEqual({ op: 'set', state: 'blocked', kind: 'permission', id: null })
        expect(parseOsc7501('state=blocked:app=codex:kind=question')).toMatchObject({ kind: 'question' })
        expect(parseOsc7501('state=blocked:app=codex:kind=auth')).toMatchObject({ kind: 'auth' })
    })

    it('reads dialog records and clears', () => {
        expect(parseOsc7501('state=blocked:app=codex:kind=permission:id=startup/trust'))
            .toEqual({ op: 'set', state: 'blocked', kind: 'permission', id: 'startup/trust' })
        expect(parseOsc7501('state=clear')).toEqual({ op: 'clear', id: null })
        expect(parseOsc7501('state=clear:id=startup/hooks')).toEqual({ op: 'clear', id: 'startup/hooks' })
    })

    it('ignores unknown keys and field order', () => {
        expect(parseOsc7501('app=codex:future=1:state=working')).toMatchObject({ op: 'set', state: 'working' })
        expect(parseOsc7501('state=blocked:app=codex:kind=telepathy')).toMatchObject({ state: 'blocked', kind: null })
        // kind only means something on blocked
        expect(parseOsc7501('state=working:app=codex:kind=permission')).toMatchObject({ kind: null })
    })

    it('rejects other apps, unknown states and malformed input', () => {
        expect(parseOsc7501('state=working:app=other')).toBeNull()
        expect(parseOsc7501('state=working')).toBeNull()
        expect(parseOsc7501('state=clear:app=other')).toBeNull()
        expect(parseOsc7501('state=sleeping:app=codex')).toBeNull()
        expect(parseOsc7501('working')).toBeNull()
        expect(parseOsc7501('')).toBeNull()
        expect(parseOsc7501('state=working:app=codex:id=bad id;rm')).toBeNull()
        expect(parseOsc7501('state=working:app=codex' + 'x'.repeat(600))).toBeNull()
        // No prose matching: a message mentioning the words is not a field.
        expect(parseOsc7501('codex is working')).toBeNull()
    })
})

describe('CodexTerminalState — root + dialog records', () => {
    const set = (state: string, extra = ''): ReturnType<typeof parseOsc7501> => parseOsc7501(`state=${state}:app=codex${extra}`)

    it('follows the root record; done / error stay distinct until acknowledged', () => {
        const st = new CodexTerminalState()
        expect(st.apply(set('idle')!, 1000)).toBe(true)
        expect(st.effective(0)).toMatchObject({ state: 'idle', at: 1000 })
        expect(st.apply(set('idle')!, 1100)).toBe(false)   // a repeat is not a change
        st.apply(set('working')!, 2000)
        st.apply(set('done')!, 3000)
        expect(st.effective(0)).toMatchObject({ state: 'done' })
    })

    it('a blocked dialog sits on top of the root until it clears', () => {
        const st = new CodexTerminalState()
        st.apply(set('idle')!, 1000)
        st.apply(set('blocked', ':kind=permission:id=startup/trust')!, 1001)
        expect(st.effective(0)).toMatchObject({ state: 'blocked', kind: 'permission' })
        st.apply(parseOsc7501('state=clear:id=startup/trust')!, 1002)
        expect(st.effective(0)).toMatchObject({ state: 'idle' })
    })

    it('a root clear (exit, ^Z, editor hand-off) drops everything', () => {
        const st = new CodexTerminalState()
        st.apply(set('working')!, 1000)
        st.apply(set('blocked', ':kind=permission:id=startup/hooks')!, 1001)
        expect(st.apply(parseOsc7501('state=clear')!, 1002)).toBe(true)
        expect(st.effective(0)).toBeNull()
        expect(st.apply(parseOsc7501('state=clear')!, 1003)).toBe(false)
    })

    it('records from before the current codex process (since) do not count', () => {
        const st = new CodexTerminalState()
        st.apply(set('working')!, 1000)   // a previous codex that died without clearing
        expect(st.effective(5000)).toBeNull()
        st.apply(set('idle')!, 6000)
        expect(st.effective(5000)).toMatchObject({ state: 'idle' })
    })
})

describe('mergeCodexTerminalStatus — hooks first, terminal only raises attention', () => {
    const term = (state: 'idle' | 'working' | 'blocked' | 'done' | 'error', kind: 'permission' | 'question' | 'auth' | null = null, at = 5000) => ({ state, kind, at })
    const hook = (status: 'working' | 'idle' | 'needs_permission', questionState: 'pending' | 'unanswered' | null = null, eventAt = 4000) => ({ status, eventAt, questionState })

    it('no hooks (plain codex on the shared server): the terminal decides', () => {
        expect(mergeCodexTerminalStatus(null, term('working'))).toMatchObject({ status: 'working', fromTerminal: true, eventAt: 5000 })
        expect(mergeCodexTerminalStatus(null, term('done'))).toMatchObject({ status: 'idle' })
        expect(mergeCodexTerminalStatus(null, term('error'))).toMatchObject({ status: 'idle' })
        expect(mergeCodexTerminalStatus(null, term('idle'))).toMatchObject({ status: 'idle' })
        expect(mergeCodexTerminalStatus(null, term('blocked', 'permission'))).toMatchObject({ status: 'needs_permission', questionBlocking: false, authBlocking: false, fromTerminal: true })
        expect(mergeCodexTerminalStatus(null, term('blocked', 'question'))).toMatchObject({ status: 'needs_permission', questionBlocking: true })
        expect(mergeCodexTerminalStatus(null, term('blocked', 'auth'))).toMatchObject({ status: 'needs_permission', authBlocking: true })
        expect(mergeCodexTerminalStatus(null, term('blocked', null))).toMatchObject({ status: 'needs_permission', questionBlocking: false, authBlocking: false })
        expect(mergeCodexTerminalStatus(null, null)).toBeNull()
    })

    it('no terminal report: hooks unchanged', () => {
        expect(mergeCodexTerminalStatus(hook('working'), null)).toMatchObject({ status: 'working', fromTerminal: false, eventAt: 4000 })
    })

    it('hook needs_permission is never replaced', () => {
        expect(mergeCodexTerminalStatus(hook('needs_permission'), term('working'))).toMatchObject({ status: 'needs_permission', fromTerminal: false, eventAt: 4000 })
        expect(mergeCodexTerminalStatus(hook('needs_permission'), term('blocked', 'auth'))).toMatchObject({ status: 'needs_permission', authBlocking: false, fromTerminal: false })
    })

    it('terminal working lifts a lagging / stale hook idle', () => {
        expect(mergeCodexTerminalStatus(hook('idle'), term('working'))).toMatchObject({ status: 'working', fromTerminal: true })
    })

    it('terminal idle / done / error never lowers a hook working', () => {
        for (const s of ['idle', 'done', 'error'] as const) {
            expect(mergeCodexTerminalStatus(hook('working'), term(s))).toMatchObject({ status: 'working', fromTerminal: false })
        }
        // idle gate measures from the later of the two
        expect(mergeCodexTerminalStatus(hook('idle', null, 4000), term('done', null, 9000))).toMatchObject({ status: 'idle', eventAt: 9000 })
    })

    it('terminal blocked raises a hook working / idle to needs_permission', () => {
        expect(mergeCodexTerminalStatus(hook('working'), term('blocked', 'permission'))).toMatchObject({ status: 'needs_permission', fromTerminal: true })
        expect(mergeCodexTerminalStatus(hook('idle'), term('blocked', 'question'))).toMatchObject({ status: 'needs_permission', questionBlocking: true })
    })

    it('blocked:question while hooks show the async-question badge keeps the badge-only design', () => {
        expect(mergeCodexTerminalStatus(hook('idle', 'unanswered'), term('blocked', 'question'))).toMatchObject({ status: 'idle', fromTerminal: false })
        expect(mergeCodexTerminalStatus(hook('working', 'pending'), term('blocked', 'question'))).toMatchObject({ status: 'working' })
        // a permission prompt still raises it
        expect(mergeCodexTerminalStatus(hook('idle', 'unanswered'), term('blocked', 'permission'))).toMatchObject({ status: 'needs_permission' })
    })
})

describe('title thread-id item — parse and strip', () => {
    it('finds the 29-char prefix codex writes, alone or among items', () => {
        expect(parseCodexTitleThreadPrefix(`${PREFIX}...`)).toBe(PREFIX)
        expect(parseCodexTitleThreadPrefix(`proj | ${PREFIX}... | gpt-5`)).toBe(PREFIX)
        expect(parseCodexTitleThreadPrefix(`⠋ ${PREFIX}...`)).toBe(PREFIX)
        expect(parseCodexTitleThreadPrefix(`[ ! ] Action Required | proj | ${PREFIX}...`)).toBe(PREFIX)
        // a whole UUID as its own segment
        expect(parseCodexTitleThreadPrefix(`proj | ${THREAD}`)).toBe(PREFIX)
    })

    it('ignores ids glued to other text, wrong shapes and plain titles', () => {
        expect(parseCodexTitleThreadPrefix(`x${PREFIX}...`)).toBeNull()
        expect(parseCodexTitleThreadPrefix(`/tmp/${THREAD}.log`)).toBeNull()
        expect(parseCodexTitleThreadPrefix(`${PREFIX.toUpperCase()}...`)).toBeNull()
        expect(parseCodexTitleThreadPrefix(`${PREFIX.slice(0, 28)}...`)).toBeNull()
        expect(parseCodexTitleThreadPrefix('proj | gpt-5')).toBeNull()
        expect(parseCodexTitleThreadPrefix('')).toBeNull()
        expect(parseCodexTitleThreadPrefix(null)).toBeNull()
    })

    it('strips the item with its separator', () => {
        expect(stripCodexTitleThreadId(`proj | ${PREFIX}... | gpt-5`)).toBe('proj | gpt-5')
        expect(stripCodexTitleThreadId(`proj | ${PREFIX}...`)).toBe('proj')
        expect(stripCodexTitleThreadId(`${PREFIX}... | proj`)).toBe('proj')
        expect(stripCodexTitleThreadId(`⠋ ${PREFIX}... | proj`)).toBe('⠋ proj')
        expect(stripCodexTitleThreadId(`${PREFIX}...`)).toBe('codex')
        expect(stripCodexTitleThreadId('proj | gpt-5')).toBe('proj | gpt-5')
        // A full UUID is never stripped (could be another program's title).
        expect(stripCodexTitleThreadId(`proj | ${THREAD}`)).toBe(`proj | ${THREAD}`)
    })
})

describe('codexSnapshotUsable — title thread id names the displayed thread', () => {
    const OTHER = '019b4f2e-0000-7000-8000-000000000000'
    it('a snapshot of the titled thread is usable even when the argv names another (after /new)', () => {
        expect(codexSnapshotUsable({ sessionId: THREAD, eventAt: 10_000 }, OTHER, false, 0, PREFIX)).toBe(true)
        expect(codexSnapshotUsable({ sessionId: THREAD, eventAt: 10_000 }, null, false, 0, PREFIX)).toBe(true)
    })
    it('a snapshot of another thread is not, even the argv one', () => {
        expect(codexSnapshotUsable({ sessionId: OTHER, eventAt: 10_000 }, OTHER, false, 0, PREFIX)).toBe(false)
        expect(codexSnapshotUsable({ sessionId: OTHER, eventAt: 10_000 }, null, true, 0, PREFIX)).toBe(false)
    })
    it('a plain codex: a titled snapshot from a previous process stays unusable', () => {
        expect(codexSnapshotUsable({ sessionId: THREAD, eventAt: 1_000 }, null, false, 5_000, PREFIX)).toBe(false)
    })
    it('no title prefix: unchanged behaviour', () => {
        expect(codexSnapshotUsable({ sessionId: OTHER, eventAt: 10_000 }, OTHER, false, 0, null)).toBe(true)
        expect(codexSnapshotUsable({ sessionId: THREAD, eventAt: 10_000 }, OTHER, false, 0)).toBe(false)
    })
})

describe('CodexTerminalSignals — per-session capture', () => {
    function fakeSession () {
        const subs: { status: ((v: string) => void)[], title: ((v: string) => void)[], closed: (() => void)[] } = { status: [], title: [], closed: [] }
        const sub = <T>(list: ((v: T) => void)[]) => ({ subscribe (fn: (v: T) => void) { list.push(fn); return { unsubscribe () { /* */ } } } })
        const session = {
            oscProcessor: {
                programStatusReported$: sub<string>(subs.status),
                titleReported$: sub<string>(subs.title),
                titleFilter: null as ((t: string) => string) | null,
            },
            closed$: sub<void>(subs.closed as unknown as ((v: void) => void)[]),
        }
        return {
            session,
            status: (p: string) => subs.status.forEach(f => f(p)),
            title: (t: string) => subs.title.forEach(f => f(t)),
            close: () => subs.closed.forEach(f => f()),
        }
    }

    it('attaches once, installs the title filter, and fires onChange only on real changes', () => {
        let clock = 1000
        let changes = 0
        const sig = new CodexTerminalSignals(() => { changes++ }, () => clock)
        const s = fakeSession()
        sig.attach(s.session)
        sig.attach(s.session)
        expect(s.session.oscProcessor.titleFilter!(`proj | ${PREFIX}...`)).toBe('proj')

        s.status('state=idle:app=codex')
        s.status('state=idle:app=codex')
        s.status('state=working:app=other')
        expect(changes).toBe(1)
        expect(sig.statusFor(s.session, 0)).toMatchObject({ state: 'idle', at: 1000 })

        clock = 2000
        s.title(`⠋ proj | ${PREFIX}...`)
        s.title(`⠙ proj | ${PREFIX}...`)   // spinner frame: same prefix, no change
        expect(changes).toBe(2)
        expect(sig.titlePrefixFor(s.session, 0)).toBe(PREFIX)
        expect(sig.titlePrefixFor(s.session, 2500)).toBeNull()   // older than this codex

        // /new: another thread id replaces the prefix
        const NEXT = '019b5000-1111-7222-8333-444455556666'
        s.title(`proj | ${NEXT.slice(0, 29)}...`)
        expect(sig.titlePrefixFor(s.session, 0)).toBe(NEXT.slice(0, 29))
        expect(changes).toBe(3)
        // title without the item: no prefix
        s.title('zsh')
        expect(sig.titlePrefixFor(s.session, 0)).toBeNull()

        s.status('state=working:app=codex')
        s.close()
        expect(sig.statusFor(s.session, 0)).toBeNull()
    })

    it('ignores sessions without an OSC processor (older / foreign sessions)', () => {
        const sig = new CodexTerminalSignals(() => { /* */ })
        expect(() => sig.attach({})).not.toThrow()
        expect(() => sig.attach(null)).not.toThrow()
        expect(sig.statusFor({}, 0)).toBeNull()
    })
})
