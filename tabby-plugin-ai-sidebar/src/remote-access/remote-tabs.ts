/**
 * Pure conversion from the sidebar's TabState list to the rows the remote
 * web client shows (mirrors app/lib/remote/protocol.ts `RemoteTab`). Kept
 * free of Angular/Tabby imports so it is unit-testable.
 */

export type RemoteTabStatus = 'working' | 'done' | 'idle' | 'needs_permission' | 'no_ai'

export interface RemoteTab {
    ptyId: string | null
    title: string
    agent: string | null
    model: string | null
    status: RemoteTabStatus
    subagents: number
    tokensIn: number | null
    tokensOut: number | null
    cwd: string | null
    index: number
    active: boolean
}

/** The subset of TabState this needs. */
export interface TabStateLike {
    outerTab: unknown
    innerTab: unknown
    title: string
    aiTool: string | null
    model: string | null
    status: string
    subagentCount: number
    tokensIn: number | null
    tokensOut: number | null
    cwd: string | null
}

/** Main-process PTY id of a local terminal tab (tabby-local Session →
 *  ElectronPTYProxy id), or null for tabs without one (SSH, serial, …). */
export function ptyIdOf (innerTab: unknown): string | null {
    try {
        const session = (innerTab as { session?: { getID?: () => unknown } } | null)?.session
        const id = typeof session?.getID === 'function' ? session.getID() : null
        return typeof id === 'string' && id ? id : null
    } catch {
        return null
    }
}

export function toRemoteTabs (
    states: TabStateLike[],
    isUnread: (innerTab: unknown) => boolean,
    activeTab: unknown,
    getPtyId: (innerTab: unknown) => string | null = ptyIdOf,
): RemoteTab[] {
    return states.map((s, index) => {
        // Same derivation as the sidebar: done = idle + not yet looked at.
        const status = (s.status === 'idle' && isUnread(s.innerTab) ? 'done' : s.status) as RemoteTabStatus
        return {
            ptyId: getPtyId(s.innerTab),
            title: s.title,
            agent: s.aiTool,
            model: s.model,
            status,
            subagents: s.subagentCount,
            tokensIn: s.tokensIn,
            tokensOut: s.tokensOut,
            cwd: s.cwd,
            index,
            active: s.outerTab === activeTab || s.innerTab === activeTab,
        }
    })
}

interface RemoteCapableFrontend {
    setGridCap?: (cap: { cols: number, rows: number } | null) => void
    serializeForRemote?: () => string | Promise<string>
}

function frontendOf (innerTab: unknown): RemoteCapableFrontend | null {
    const f = (innerTab as { frontend?: RemoteCapableFrontend } | null)?.frontend
    return f && typeof f === 'object' ? f : null
}

/**
 * Main told us the PTY's actual size (smallest visible viewer) — or null
 * when it is back to this view's own size. Draw the Mac's grid at that size
 * so the shell's line wrapping matches (M3). Returns how many tabs it hit.
 */
export function applyGridCap (
    innerTabs: unknown[],
    ptyId: string,
    cap: { cols: number, rows: number } | null,
    getPtyId: (innerTab: unknown) => string | null = ptyIdOf,
): number {
    let n = 0
    for (const t of innerTabs) {
        if (getPtyId(t) !== ptyId) {
            continue
        }
        const f = frontendOf(t)
        if (typeof f?.setGridCap === 'function') {
            try {
                f.setGridCap(cap)
                n++
            } catch { /* frontend not attached yet */ }
        }
    }
    return n
}

/**
 * Serialized screens of every local tab, to seed main's mirrors. Every
 * frontend is asked synchronously, in this call, so each screen covers
 * exactly the output that reached this window before main's seed request
 * (see app/lib/remote/remoteHost.ts requestSeed).
 */
export async function collectSeeds (
    innerTabs: unknown[],
    getPtyId: (innerTab: unknown) => string | null = ptyIdOf,
    timeoutMs = 2000,
): Promise<{ ptyId: string, data: string }[]> {
    const pending: Promise<{ ptyId: string, data: string } | null>[] = []
    for (const t of innerTabs) {
        const ptyId = getPtyId(t)
        const f = frontendOf(t)
        if (!ptyId || typeof f?.serializeForRemote !== 'function') {
            continue
        }
        try {
            // A frontend that never answers (disposed xterm) must not hold
            // back the other tabs' seeds.
            const screen = Promise.race([
                Promise.resolve(f.serializeForRemote()),
                new Promise<null>(resolve => setTimeout(() => resolve(null), timeoutMs)),
            ])
            pending.push(screen.then(
                data => typeof data === 'string' ? { ptyId, data } : null,
                () => null,
            ))
        } catch { /* frontend not attached yet */ }
    }
    return (await Promise.all(pending)).filter((s): s is { ptyId: string, data: string } => !!s)
}

// Terminal-generated replies that reach the frontend's input stream but are
// not the user typing: DA1/DA2/DA3, CPR/DSR, DECRQM, focus in/out, window
// reports, OSC and DCS replies. Mouse reports and every key still count.
const TERMINAL_REPLY = /^\x1b(?:\[[?>=]?[\d;]*[cRnIOt]|\[[?]?[\d;]*\$y|\][\s\S]*|P[\s\S]*)$/

/** True for local input that should re-activate the Mac's size vote:
 *  keystrokes, mouse, paste (`null`) — not terminal replies. */
export function isUserInput (data: Buffer | string | null | undefined): boolean {
    if (data === null) {
        return true // paste
    }
    if (data === undefined) {
        return false
    }
    const text = typeof data === 'string' ? data : data.toString('utf8')
    return text.length > 0 && !TERMINAL_REPLY.test(text)
}

/** Leading-edge throttle per key: the first event passes at once, then at
 *  most one per `intervalMs`. */
export class PerKeyThrottle {
    private last = new Map<string, number>()

    constructor (private intervalMs = 1000, private now: () => number = Date.now) { }

    pass (key: string): boolean {
        const t = this.now()
        const prev = this.last.get(key)
        if (prev !== undefined && t - prev < this.intervalMs) {
            return false
        }
        this.last.set(key, t)
        if (this.last.size > 500) {
            for (const [k, v] of this.last) {
                if (t - v > this.intervalMs) {
                    this.last.delete(k)
                }
            }
        }
        return true
    }
}

interface InputSource {
    subscribe: (fn: (d: Buffer | string | null) => void) => { unsubscribe: () => void }
}

/**
 * Watches the user-input stream (`localInput$`) of every local terminal tab
 * and reports activity per PTY (throttled, leading edge). Programmatic
 * writes (`sendInput` from auto-resume etc.) never reach that stream, and
 * terminal replies are filtered, so only real keystrokes / mouse / paste on
 * the Mac count. Used only while remote access is enabled.
 */
export class LocalInputWatcher {
    private subs = new Map<unknown, { unsubscribe: () => void }>()

    constructor (
        private report: (ptyId: string) => void,
        private throttle = new PerKeyThrottle(1000),
        private getPtyId: (innerTab: unknown) => string | null = ptyIdOf,
    ) { }

    update (innerTabs: unknown[]): void {
        const live = new Set(innerTabs)
        for (const [tab, sub] of this.subs) {
            if (!live.has(tab)) {
                sub.unsubscribe()
                this.subs.delete(tab)
            }
        }
        for (const tab of innerTabs) {
            const input$ = (tab as { localInput$?: InputSource } | null)?.localInput$
            if (this.subs.has(tab) || !input$ || typeof input$.subscribe !== 'function') {
                continue
            }
            this.subs.set(tab, input$.subscribe(data => {
                if (!isUserInput(data)) {
                    return
                }
                const ptyId = this.getPtyId(tab)
                if (ptyId && this.throttle.pass(ptyId)) {
                    this.report(ptyId)
                }
            }))
        }
    }

    dispose (): void {
        for (const sub of this.subs.values()) {
            sub.unsubscribe()
        }
        this.subs.clear()
    }
}

/** The local terminal tab owning a PTY, or null. */
export function findTabByPty (innerTabs: unknown[], ptyId: string, getPtyId: (innerTab: unknown) => string | null = ptyIdOf): unknown {
    return innerTabs.find(t => getPtyId(t) === ptyId) ?? null
}

/** Poll until a freshly opened tab's session has a PTY id (or time out). */
export async function waitForPty (tab: unknown, timeoutMs = 10_000, stepMs = 100, getPtyId: (innerTab: unknown) => string | null = ptyIdOf): Promise<string | null> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        const id = getPtyId(tab)
        if (id !== null || Date.now() >= deadline) {
            return id
        }
        await new Promise(r => setTimeout(r, stepMs))
    }
}

/** Names of a tab session's foreground child processes (empty if none or
 *  unknown). Used to ask the browser for confirmation before closing. */
export async function runningProcesses (innerTab: unknown): Promise<string[]> {
    try {
        const session = (innerTab as { session?: { getChildProcesses?: () => Promise<{ command?: string }[]> } } | null)?.session
        if (typeof session?.getChildProcesses !== 'function') {
            return []
        }
        const list = await session.getChildProcesses()
        return list.map(p => String(p.command ?? '?')).slice(0, 10)
    } catch {
        return []
    }
}
