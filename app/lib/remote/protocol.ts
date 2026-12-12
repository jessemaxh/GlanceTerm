/**
 * Wire types shared by the main-process RemoteHost and (by convention — the
 * web client is plain JS) the browser app in `./web/app.js`.
 *
 * Transport: one WebSocket per browser page at `/ws`, JSON text frames.
 * Authentication happens at the HTTP upgrade (see remoteHost.ts), so every
 * message on an open socket is already from a paired device.
 */

/** Status values as the sidebar DISPLAYS them (the renderer has already
 *  folded `idle + unread` into `done`). */
export type RemoteTabStatus = 'working' | 'done' | 'idle' | 'needs_permission' | 'no_ai'

/** One row of the tab list, pushed by each renderer window over IPC. */
export interface RemoteTab {
    /** Main-process PTY id, or null for tabs without a local PTY (SSH, …) —
     *  those are listed but can't be opened remotely. */
    ptyId: string | null
    title: string
    /** Agent name (claude / codex / gemini / opencode) or null for a shell. */
    agent: string | null
    model: string | null
    status: RemoteTabStatus
    subagents: number
    tokensIn: number | null
    tokensOut: number | null
    cwd: string | null
    /** Index in the tab bar of its window, for stable ordering. */
    index: number
    /** True for the tab currently focused in its mini window. */
    active: boolean
}

export interface RemoteTabWithWindow extends RemoteTab {
    window: number
}

// ─── client → host ────────────────────────────────────────────────────────

export type ClientMessage =
    | { t: 'visible', visible: boolean }
    | { t: 'open', pty: string, cols: number, rows: number, epoch?: string, seq?: number }
    | { t: 'size', cols: number, rows: number }
    | { t: 'input', pty: string, data: string }
    | { t: 'close' }
    | { t: 'ping' }
    | { t: 'new-tab', reqId: number, cwd?: string | null }
    | { t: 'close-tab', reqId: number, pty: string, confirmed?: boolean }

// ─── host → client ────────────────────────────────────────────────────────

export type HostMessage =
    | { t: 'hello', device: { id: string, name: string }, host: string, tabs: RemoteTabWithWindow[] }
    | { t: 'tabs', tabs: RemoteTabWithWindow[] }
    | { t: 'snapshot', pty: string, epoch: string, seq: number, cols: number, rows: number, data: string }
    | { t: 'data', pty: string, seq: number, data: string }
    | { t: 'resize', pty: string, seq: number, cols: number, rows: number }
    | { t: 'exit', pty: string }
    | { t: 'error', message: string }
    | { t: 'pong' }
    | { t: 'new-tab-result', reqId: number, ok: boolean, pty?: string, cwd?: string, message?: string }
    | { t: 'close-tab-result', reqId: number, ok: boolean, needsConfirm?: boolean, processes?: string[], message?: string }

/** WebSocket close codes used by the host (4000–4999 is the app range). */
export const CloseCode = {
    Revoked: 4001,
    TooSlow: 4008,
    ShuttingDown: 4010,
} as const
