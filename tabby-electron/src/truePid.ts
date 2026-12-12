/**
 * GlanceTerm: decides which process a PTY's "true pid" is, i.e. the process
 * whose cwd and children the terminal reports (getWorkingDirectory,
 * getChildProcesses, the close-tab "still running" check).
 *
 * Upstream Tabby (2018, "getChildProcesses() support for win32") walked down
 * from the PTY's process while it had exactly one child, 2 s after the proxy
 * was created. That was meant to skip launcher processes between the PTY and
 * the real shell (msys2_shell.cmd running under cmd, Git for Windows'
 * bin/bash.exe launcher, `login`/`env` style wrappers). On a fresh tab the
 * shell has no children at 2 s, so the walk stopped at the shell. But a window
 * reload re-creates the proxy while an agent is running, and the walk then
 * descended through the agent into whatever single child it had at that
 * instant (e.g. a transient `/bin/sh` running git, cwd `~`) and latched it:
 * the sidebar showed the wrong folder, or none once that process died.
 *
 * The walk now only steps into a single child that is itself a known shell or
 * wrapper, and leaves an interactive shell only in narrow cases (see
 * pickTruePid): a shell's children are programs the user ran (claude, vim, a
 * nested `bash`), not part of the launch chain. If the latched process dies,
 * TruePidLatch re-walks from the PTY pid.
 * Pure (no electron / native imports) so it can be unit tested.
 */

export interface ProcInfo {
    pid: number
    command: string
}

/** Interactive shells, lowercase, without path or `.exe`. */
export const SHELL_NAMES: ReadonlySet<string> = new Set([
    'sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'mksh', 'pdksh', 'oksh', 'yash',
    'tcsh', 'csh', 'nu', 'xonsh', 'elvish', 'ion', 'oil', 'osh',
    'pwsh', 'powershell', 'cmd',
])

/** Launchers that exec/spawn the real shell. Never a shell themselves. */
export const WRAPPER_NAMES: ReadonlySet<string> = new Set([
    'login', 'env', 'sudo', 'su', 'doas', 'script', 'nice', 'nohup', 'setsid', 'sg', 'newgrp', 'screen',
    'wsl', 'wslhost', 'ubuntu', 'debian', 'kali',
])

/** `/bin/-zsh.exe` → `zsh`. Login shells may report argv0 as `-zsh`. */
export function normalizeProcessName (name: string | null | undefined): string {
    if (!name) {
        return ''
    }
    let n = name.trim().split(/[\\/]/).pop() ?? ''
    n = n.replace(/^-/, '').toLowerCase()
    if (n.endsWith('.exe')) {
        n = n.slice(0, -4)
    }
    return n
}

export function isShellName (name: string | null | undefined): boolean {
    return SHELL_NAMES.has(normalizeProcessName(name))
}

/**
 * Is a shell with this argv running a command or script (and so may hand off
 * to the real shell, e.g. `sh -c 'cd x; zsh'` or a profile that is a script)
 * rather than being the interactive shell itself? argv[0] is skipped. Only
 * POSIX-style shell flags are understood; anything unclear reads as
 * interactive (false), which keeps the walk at this shell.
 */
export function isNonInteractiveShellArgv (argv: string[]): boolean {
    // Options that consume the next token: bash/zsh -o/-O, bash --rcfile/
    // --init-file, zsh --emulate, fish -C/--init-command.
    const takesValue = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file', '--emulate', '-C', '--init-command'])
    for (let i = 1; i < argv.length; i++) {
        const a = argv[i]
        if (a === '--') {
            return i + 1 < argv.length
        }
        if (takesValue.has(a)) {
            i++
            continue
        }
        if (a === '--command') {
            return true
        }
        if (a.startsWith('--') || a === '-' || a === '+') {
            continue
        }
        if (/^[-+][a-zA-Z]+$/.test(a)) {
            if (a.startsWith('-') && a.includes('c')) {
                return true
            }
            if (a.startsWith('-') && a.includes('s')) {
                return false // commands come from stdin: the user's terminal
            }
            continue
        }
        if (a) {
            return true // first operand: a script path
        }
    }
    return false
}

/**
 * Split macOS `ps -o args=` output into argv. ps joins argv with spaces, so
 * an executable path containing spaces would split into bogus operands. When
 * the line starts with the process's known executable path, take that as
 * argv[0] whole; the rest is whitespace-split (enough to spot `-c` / an
 * operand; quoting inside later arguments is not recovered).
 */
export function splitPsArgs (args: string, exePath: string | null): string[] {
    const line = args.trim()
    if (exePath && line.startsWith(exePath) && (line.length === exePath.length || /\s/.test(line[exePath.length]))) {
        return [exePath, ...line.slice(exePath.length).trim().split(/\s+/).filter(Boolean)]
    }
    return line.split(/\s+/).filter(Boolean)
}

export interface PickTruePidOptions {
    /** argv of a process, or null when it can't be read. POSIX only. */
    argvOf?: (pid: number) => Promise<string[] | null>
    maxDepth?: number
}

/**
 * Walk from the PTY's process to the real shell. Steps into the only child of
 * the current process when that child is a known shell or wrapper; stops at
 * anything else (claude, node, git, vim, conhost, …), at zero or several
 * children, or when a child's list can't be read.
 *
 * From a wrapper (or a process whose name is unknown) it steps into any
 * shell/wrapper child. From a shell:
 *  - POSIX: only when the shell is non-interactive (argv has `-c` or a script
 *    operand, see isNonInteractiveShellArgv). An interactive shell's children
 *    are programs the user ran, even a nested `bash`. Unreadable argv keeps
 *    the walk at the shell.
 *  - Windows: into a wrapper, into a shell of the same name (Git for Windows'
 *    `bin\bash.exe` launcher → `usr\bin\bash.exe`), or from `cmd` into a
 *    shell (msys2_shell.cmd, cmder/VS `cmd /k` profiles). Windows argv isn't
 *    read, so a user typing `bash` in cmd is walked as well (as upstream did).
 */
export async function pickTruePid (
    rootPid: number,
    rootName: string | null,
    childrenOf: (pid: number) => Promise<ProcInfo[]>,
    platform: string,
    options: PickTruePidOptions = {},
): Promise<number> {
    const maxDepth = options.maxDepth ?? 8
    let pid = rootPid
    let name = normalizeProcessName(rootName)
    for (let depth = 0; depth < maxDepth; depth++) {
        const children = await childrenOf(pid).catch(() => null)
        if (children?.length !== 1) {
            break
        }
        const child = children[0]
        const childName = normalizeProcessName(child.command)
        if (!child.pid || child.pid === pid || !SHELL_NAMES.has(childName) && !WRAPPER_NAMES.has(childName)) {
            break
        }
        if (SHELL_NAMES.has(name)) {
            if (platform === 'win32') {
                if (SHELL_NAMES.has(childName) && childName !== name && name !== 'cmd') {
                    break
                }
            } else {
                const argv = options.argvOf ? await options.argvOf(pid).catch(() => null) : null
                if (!argv || !isNonInteractiveShellArgv(argv)) {
                    break
                }
            }
        }
        pid = child.pid
        name = childName
    }
    return pid
}

/**
 * Display/compare name for a macos-native-processlist entry. Its `name` comes
 * from proc_name(), which fails for processes of another user (login, sudo
 * and su run as root) and then leaves a stale buffer: garbage. proc_pidpath()
 * works across users, so prefer the executable's basename; fall back to
 * `name` when the path is missing (proc_pidpath failed, which leaves the
 * same shared buffer holding the name).
 */
export function darwinProcessName (p: { name?: string | null, path?: string | null }): string {
    const path = p.path ?? ''
    if (path.startsWith('/')) {
        const base = path.split('/').pop()
        if (base) {
            return base
        }
    }
    return p.name ?? ''
}

/** Parse /proc/<pid>/cmdline (NUL-separated) into argv. */
export function parseProcCmdline (raw: string): string[] {
    return raw.split('\0').filter((a, i, all) => a !== '' || i < all.length - 1)
}

export interface TruePidLatchDeps {
    ptyPid: () => Promise<number>
    /** False once the PTY has exited: its pid may since belong to a stranger. */
    ptyExists: () => boolean
    walk: (rootPid: number) => Promise<number>
    isAlive: (pid: number) => boolean
    sleep?: (ms: number) => Promise<void>
}

/**
 * Holds a PTY's truePID. The first walk runs after `initialDelayMs` (the
 * shell needs a moment to start its launch chain). If the latched pid later
 * dies, the next get() re-walks from the PTY pid (no delay) and latches that;
 * concurrent callers share one re-walk. Once the PTY has exited (or its
 * process is gone) it never re-walks, since a reused pid could belong to an
 * unrelated process; the PTY pid is returned as is.
 */
export class TruePidLatch {
    private current: Promise<number>

    constructor (private deps: TruePidLatchDeps, initialDelayMs: number) {
        const sleep = deps.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)))
        this.current = this.resolve(sleep(initialDelayMs))
    }

    async get (): Promise<number> {
        const latched = this.current
        const pid = await latched
        if (this.deps.isAlive(pid)) {
            return pid
        }
        if (this.current !== latched) {
            return this.current // another caller already started the re-walk
        }
        const ptyPid = await this.deps.ptyPid()
        if (!this.deps.ptyExists() || !this.deps.isAlive(ptyPid)) {
            return ptyPid
        }
        if (this.current === latched) {
            this.current = this.resolve(Promise.resolve())
        }
        return this.current
    }

    private async resolve (before: Promise<void>): Promise<number> {
        const ptyPid = await this.deps.ptyPid()
        try {
            await before
            return await this.deps.walk(ptyPid)
        } catch {
            return ptyPid
        }
    }
}

/** Signal-0 liveness probe. EPERM means the process exists but isn't ours. */
export function isProcessAlive (pid: number, kill: (pid: number, signal: number) => unknown = process.kill.bind(process)): boolean {
    if (!pid || pid <= 0) {
        return false
    }
    try {
        kill(pid, 0)
        return true
    } catch (e: any) {
        return e?.code === 'EPERM'
    }
}
