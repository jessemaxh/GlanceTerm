import * as fs from 'fs'
import * as path from 'path'

/**
 * New / close tab from the browser — validation and guards that run in the
 * main process before anything reaches a renderer window.
 */

export interface CwdResult {
    cwd: string
    /** Set when the requested directory could not be used (home instead). */
    fellBack: string | null
}

/**
 * Validate a start directory sent by a browser. Must be an absolute path to
 * an existing directory, without `..` segments or NUL bytes; it is resolved
 * with realpath (so a symlink to a directory is fine, a symlink to a file or
 * a dangling one is not). Anything else → the home directory, with a reason.
 * The result is only ever passed to the PTY spawn as a cwd, never to a shell.
 */
export function validateCwd (input: unknown, home: string): CwdResult {
    if (input === null || input === undefined || input === '') {
        return { cwd: home, fellBack: null }
    }
    const fallback = (why: string): CwdResult => ({ cwd: home, fellBack: why })
    if (typeof input !== 'string' || input.length > 4096 || input.includes('\0')) {
        return fallback('invalid path')
    }
    if (!path.isAbsolute(input)) {
        return fallback('not an absolute path')
    }
    if (input.split(/[\\/]+/).includes('..')) {
        return fallback('path contains ".."')
    }
    let real = ''
    try {
        real = fs.realpathSync(input)
    } catch {
        return fallback('directory does not exist')
    }
    try {
        if (!fs.statSync(real).isDirectory()) {
            return fallback('not a directory')
        }
    } catch {
        return fallback('directory does not exist')
    }
    return { cwd: real, fellBack: null }
}

/**
 * Runaway-client guard for remote tab creation: at most one new tab per
 * second per device, and at most `cap` tabs created remotely since the last
 * local input on the Mac (someone at the Mac resets it).
 */
export class TabCreationGuard {
    private lastByDevice = new Map<string, number>()
    private sinceLocal = 0

    constructor (
        private cap = 20,
        private minIntervalMs = 1000,
        private now: () => number = Date.now,
    ) { }

    /** null = allowed (and counted); otherwise the reason it is refused. */
    check (deviceId: string): string | null {
        const t = this.now()
        const last = this.lastByDevice.get(deviceId)
        if (last !== undefined && t - last < this.minIntervalMs) {
            return 'Too fast — wait a second between new tabs'
        }
        if (this.sinceLocal >= this.cap) {
            return `${this.cap} tabs were opened remotely without anyone using the Mac — type in any tab on the Mac to allow more`
        }
        this.lastByDevice.set(deviceId, t)
        return null
    }

    /** A tab was actually created. */
    created (): void {
        this.sinceLocal++
    }

    /** Local keyboard/paste input on the Mac. */
    localInput (): void {
        this.sinceLocal = 0
    }

    get remoteCount (): number {
        return this.sinceLocal
    }
}

export interface NewTabResult {
    ok: boolean
    pty?: string
    cwd?: string
    message?: string
}

export interface CloseTabResult {
    ok: boolean
    /** The tab has a running foreground process and the browser hasn't
     *  confirmed yet. */
    needsConfirm?: boolean
    processes?: string[]
    message?: string
}

/** Implemented by RemoteService (renderer round-trip), faked in tests. */
export interface TabActions {
    newTab: (cwd: unknown, device: { id: string, name: string }) => Promise<NewTabResult>
    closeTab: (pty: string, confirmed: boolean, device: { id: string, name: string }, window: number) => Promise<CloseTabResult>
}
