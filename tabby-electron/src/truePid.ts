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
 * wrapper, and on POSIX it stops as soon as it stands on a shell: a shell's
 * children are programs the user ran (claude, vim, a nested `bash`), never
 * part of the launch chain. Windows keeps descending through shells because
 * Git for Windows' launcher and the real shell share the name `bash.exe`.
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
    'login', 'env', 'sudo', 'su', 'doas', 'script', 'nice', 'nohup', 'setsid', 'sg', 'newgrp',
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

function isLaunchChainName (name: string): boolean {
    const n = normalizeProcessName(name)
    return SHELL_NAMES.has(n) || WRAPPER_NAMES.has(n)
}

/**
 * Walk from the PTY's process to the real shell. Steps into the only child of
 * the current process when that child is a known shell or wrapper; stops at
 * anything else (claude, node, git, vim, conhost, …), at zero or several
 * children, and (POSIX only) as soon as the current process is a shell.
 *
 * `rootName` may be null when it could not be read; the walk then still only
 * enters shell/wrapper children. Errors from `childrenOf` end the walk at the
 * last good pid.
 */
export async function pickTruePid (
    rootPid: number,
    rootName: string | null,
    childrenOf: (pid: number) => Promise<ProcInfo[]>,
    platform: string,
    maxDepth = 8,
): Promise<number> {
    let pid = rootPid
    let name = rootName
    for (let depth = 0; depth < maxDepth; depth++) {
        if (platform !== 'win32' && isShellName(name)) {
            break
        }
        const children = await childrenOf(pid).catch(() => null)
        if (!children) {
            break
        }
        if (children.length !== 1) {
            break
        }
        const child = children[0]
        if (!child.pid || child.pid === pid || !isLaunchChainName(child.command)) {
            break
        }
        pid = child.pid
        name = child.command
    }
    return pid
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
