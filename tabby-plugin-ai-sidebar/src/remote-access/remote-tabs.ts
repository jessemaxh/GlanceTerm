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
