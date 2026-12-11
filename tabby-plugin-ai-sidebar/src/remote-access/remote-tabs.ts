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
    serializeForRemote?: () => string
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

/** Serialized screens of every local tab, to seed main's mirrors. */
export function collectSeeds (
    innerTabs: unknown[],
    getPtyId: (innerTab: unknown) => string | null = ptyIdOf,
): { ptyId: string, data: string }[] {
    const out: { ptyId: string, data: string }[] = []
    for (const t of innerTabs) {
        const ptyId = getPtyId(t)
        const f = frontendOf(t)
        if (!ptyId || typeof f?.serializeForRemote !== 'function') {
            continue
        }
        try {
            out.push({ ptyId, data: f.serializeForRemote() })
        } catch { /* frontend not attached yet */ }
    }
    return out
}
