import { describe, expect, it } from 'vitest'
import {
    darwinProcessName, isNonInteractiveShellArgv, isProcessAlive, normalizeProcessName, parseProcCmdline,
    pickTruePid, ProcInfo, splitPsArgs, TruePidLatch,
} from '../truePid'

/** Build a `childrenOf` from a static pid → [child pid, name][] table. */
function tree (table: Partial<Record<number, [number, string][]>>): (pid: number) => Promise<ProcInfo[]> {
    return async pid => (table[pid] ?? []).map(([p, command]) => ({ pid: p, command }))
}

describe('pickTruePid', () => {
    it('keeps a bare shell with no children', async () => {
        expect(await pickTruePid(100, 'zsh', tree({}), 'darwin')).toBe(100)
    })

    it('skips a login wrapper to reach the shell', async () => {
        const t = tree({ '100': [[101, 'zsh']], '101': [] })
        expect(await pickTruePid(100, 'login', t, 'darwin')).toBe(101)
    })

    it('skips login and env wrappers, then stops at the shell even if it runs a program', async () => {
        const t = tree({ '100': [[101, '/usr/bin/env']], '101': [[102, '-zsh']], '102': [[103, 'vim']] })
        expect(await pickTruePid(100, 'login', t, 'linux')).toBe(102)
    })

    // 2026-12-12: a window reload re-created the proxy while claude ran a
    // transient `/bin/sh -c git …`; the old walk latched that sh (cwd ~).
    it('stops at the shell when it runs claude → sh → git', async () => {
        const t = tree({ '43098': [[42326, '2.1.4']], '42326': [[55902, 'sh']], '55902': [[55903, 'git']] })
        expect(await pickTruePid(43098, 'zsh', t, 'darwin')).toBe(43098)
    })

    it('stops at the shell when it runs claude, even with an unknown root name', async () => {
        const t = tree({ '43098': [[42326, 'claude']], '42326': [[55902, 'sh']] })
        expect(await pickTruePid(43098, null, t, 'darwin')).toBe(43098)
    })

    it('stops at the shell when it runs vim', async () => {
        const t = tree({ '100': [[101, 'vim']] })
        expect(await pickTruePid(100, 'bash', t, 'linux')).toBe(100)
    })

    it('does not descend into a nested shell the user started (POSIX)', async () => {
        const t = tree({ '100': [[101, 'bash']] })
        expect(await pickTruePid(100, 'zsh', t, 'darwin')).toBe(100)
    })

    it('stops at the shell when its single child dies mid-walk', async () => {
        const t = tree({ '100': [[101, 'zsh']] }) // 101 already gone: no children
        expect(await pickTruePid(100, 'login', t, 'darwin')).toBe(101)
        const failing = async (pid: number): Promise<ProcInfo[]> => {
            if (pid === 100) {
                return [{ pid: 101, command: 'zsh' }]
            }
            throw new Error('ESRCH')
        }
        expect(await pickTruePid(100, 'login', failing, 'darwin')).toBe(101)
    })

    it('stops when a wrapper has several children', async () => {
        const t = tree({ '100': [[101, 'zsh'], [102, 'zsh']] })
        expect(await pickTruePid(100, 'login', t, 'darwin')).toBe(100)
    })

    it('stops when the root cannot be listed', async () => {
        const failing = async (): Promise<ProcInfo[]> => { throw new Error('ps failed') }
        expect(await pickTruePid(100, 'login', failing, 'linux')).toBe(100)
    })

    describe('Windows', () => {
        it('walks Git for Windows bash.exe launcher → bash.exe', async () => {
            const t = tree({ '10': [[11, 'bash.exe']], '11': [] })
            expect(await pickTruePid(10, 'bash.exe', t, 'win32')).toBe(11)
        })

        it('walks cmd.exe (msys2_shell.cmd) → env.exe → zsh.exe', async () => {
            const t = tree({ '10': [[11, 'env.exe']], '11': [[12, 'zsh.exe']], '12': [] })
            expect(await pickTruePid(10, 'cmd.exe', t, 'win32')).toBe(12)
        })

        it('stops at the shell when it runs claude / node', async () => {
            const t = tree({ '10': [[11, 'claude.exe']], '11': [[12, 'cmd.exe']] })
            expect(await pickTruePid(10, 'pwsh.exe', t, 'win32')).toBe(10)
            const n = tree({ '10': [[11, 'node.exe']] })
            expect(await pickTruePid(10, 'cmd.exe', n, 'win32')).toBe(10)
        })

        it('does not step from pwsh into a different shell the user typed', async () => {
            const t = tree({ '10': [[11, 'bash.exe']] })
            expect(await pickTruePid(10, 'pwsh.exe', t, 'win32')).toBe(10)
        })

        it('steps from cmd into a shell (msys2_shell.cmd without env)', async () => {
            const t = tree({ '10': [[11, 'zsh.exe']], '11': [] })
            expect(await pickTruePid(10, 'cmd.exe', t, 'win32')).toBe(11)
        })

        it('does not descend into conhost', async () => {
            const t = tree({ '10': [[11, 'conhost.exe']] })
            expect(await pickTruePid(10, 'cmd.exe', t, 'win32')).toBe(10)
        })
    })

    it('is bounded on a pathological chain', async () => {
        const t = async (pid: number): Promise<ProcInfo[]> => [{ pid: pid + 1, command: 'env' }]
        expect(await pickTruePid(1, 'env', t, 'linux', { maxDepth: 5 })).toBe(6)
    })
})

describe('normalizeProcessName', () => {
    it('strips path, login dash, .exe and case', () => {
        expect(normalizeProcessName('/bin/zsh')).toBe('zsh')
        expect(normalizeProcessName('-zsh')).toBe('zsh')
        expect(normalizeProcessName('C:\\Program Files\\Git\\bin\\Bash.EXE')).toBe('bash')
        expect(normalizeProcessName(null)).toBe('')
    })
})

describe('isProcessAlive', () => {
    const err = (code: string) => () => { throw Object.assign(new Error(code), { code }) }
    it('treats signal-0 success and EPERM as alive, ESRCH as dead', () => {
        expect(isProcessAlive(5, () => true)).toBe(true)
        expect(isProcessAlive(5, err('EPERM'))).toBe(true)
        expect(isProcessAlive(5, err('ESRCH'))).toBe(false)
        expect(isProcessAlive(0, () => true)).toBe(false)
    })
    it('sees the current process as alive', () => {
        expect(isProcessAlive(process.pid)).toBe(true)
    })
})

describe('pickTruePid: launchers and non-interactive shells', () => {
    const argv = (table: Partial<Record<number, string[]>>) => async (pid: number) => table[pid] ?? null

    it('walks screen (client → SCREEN server) to the shell', async () => {
        const t = tree({ '100': [[101, 'SCREEN']], '101': [[102, 'zsh']], '102': [[103, 'claude']] })
        expect(await pickTruePid(100, 'screen', t, 'darwin')).toBe(102)
    })

    it('steps from `sh -c \'cd x; zsh\'` into the zsh it starts', async () => {
        const t = tree({ '100': [[101, 'zsh']], '101': [[102, 'claude']] })
        const a = argv({ '100': ['/bin/sh', '-c', '\'cd', 'x;', 'zsh\''], '101': ['zsh'] })
        expect(await pickTruePid(100, 'sh', t, 'darwin', { argvOf: a })).toBe(101)
    })

    it('steps from a shell running a profile script into the shell it starts', async () => {
        const t = tree({ '100': [[101, 'bash']], '101': [] })
        const a = argv({ '100': ['/bin/sh', '/Users/me/bin/start-shell.sh'] })
        expect(await pickTruePid(100, 'sh', t, 'linux', { argvOf: a })).toBe(101)
    })

    it('stays on an interactive login shell even when its child is a shell', async () => {
        const t = tree({ '100': [[101, 'bash']] })
        expect(await pickTruePid(100, 'zsh', t, 'darwin', { argvOf: argv({ '100': ['-zsh'] }) })).toBe(100)
        expect(await pickTruePid(100, 'zsh', t, 'darwin', { argvOf: argv({ '100': ['/bin/zsh', '--login'] }) })).toBe(100)
    })

    it('stays on the shell when its argv cannot be read', async () => {
        const t = tree({ '100': [[101, 'zsh']] })
        const failing = async (): Promise<string[] | null> => { throw new Error('ps failed') }
        expect(await pickTruePid(100, 'sh', t, 'darwin', { argvOf: argv({}) })).toBe(100)
        expect(await pickTruePid(100, 'sh', t, 'darwin', { argvOf: failing })).toBe(100)
        expect(await pickTruePid(100, 'sh', t, 'darwin')).toBe(100)
    })

    it('a non-interactive shell still never descends into a program', async () => {
        const t = tree({ '100': [[101, 'claude']] })
        expect(await pickTruePid(100, 'sh', t, 'darwin', { argvOf: argv({ '100': ['sh', '-c', 'claude'] }) })).toBe(100)
    })

    it('with a garbage root name, enters a shell child but not a program', async () => {
        const garbage = '\u0010\u00ff/Users/x/Library/zz'
        expect(await pickTruePid(100, garbage, tree({ '100': [[101, 'zsh']], '101': [] }), 'darwin')).toBe(101)
        expect(await pickTruePid(100, garbage, tree({ '100': [[101, '2.1.4']] }), 'darwin')).toBe(100)
    })
})

describe('isNonInteractiveShellArgv', () => {
    it('detects -c (also clustered) and a script operand', () => {
        expect(isNonInteractiveShellArgv(['sh', '-c', 'zsh'])).toBe(true)
        expect(isNonInteractiveShellArgv(['bash', '-lc', 'exec zsh'])).toBe(true)
        expect(isNonInteractiveShellArgv(['bash', '--login', 'script.sh'])).toBe(true)
        expect(isNonInteractiveShellArgv(['bash', '--', 'script.sh'])).toBe(true)
        expect(isNonInteractiveShellArgv(['fish', '--command', 'zsh'])).toBe(true)
    })
    it('treats login / interactive / option-only argv as interactive', () => {
        expect(isNonInteractiveShellArgv(['-zsh'])).toBe(false)
        expect(isNonInteractiveShellArgv(['/bin/zsh', '-l'])).toBe(false)
        expect(isNonInteractiveShellArgv(['bash', '--login', '-i'])).toBe(false)
        expect(isNonInteractiveShellArgv(['bash', '-o', 'vi'])).toBe(false)
        expect(isNonInteractiveShellArgv(['bash', '--rcfile', '/tmp/rc'])).toBe(false)
        expect(isNonInteractiveShellArgv(['bash', '-s', 'arg'])).toBe(false)
        expect(isNonInteractiveShellArgv([])).toBe(false)
    })
    it('skips the values of zsh --emulate and fish -C / --init-command, and a bare -', () => {
        expect(isNonInteractiveShellArgv(['zsh', '--emulate', 'sh'])).toBe(false)
        expect(isNonInteractiveShellArgv(['fish', '-C', 'cmd'])).toBe(false)
        expect(isNonInteractiveShellArgv(['fish', '--init-command', 'set x'])).toBe(false)
        expect(isNonInteractiveShellArgv(['bash', '-'])).toBe(false)
        expect(isNonInteractiveShellArgv(['zsh', '--emulate', 'sh', '-c', 'zsh'])).toBe(true)
    })
})

describe('darwinProcessName (getProcessName / child-name mapping)', () => {
    it('prefers the executable basename over proc_name', () => {
        expect(darwinProcessName({ name: 'zsh', path: '/bin/zsh' })).toBe('zsh')
    })
    it('ignores a garbage proc_name when the path is fine (root-owned login)', () => {
        expect(darwinProcessName({ name: '\u0010\u00ffgarbage/x', path: '/usr/bin/login' })).toBe('login')
        expect(normalizeProcessName(darwinProcessName({ name: '???', path: '/usr/bin/sudo' }))).toBe('sudo')
    })
    it('falls back to proc_name when the path is missing or not absolute', () => {
        expect(darwinProcessName({ name: 'zsh', path: '' })).toBe('zsh')
        expect(darwinProcessName({ name: 'zsh', path: 'zsh' })).toBe('zsh')
        expect(darwinProcessName({ name: null, path: null })).toBe('')
    })
})

describe('splitPsArgs (macOS ps -o args=)', () => {
    it('keeps an executable path with spaces as one argv[0]', () => {
        expect(splitPsArgs('/opt/my tools/bin/zsh -l\n', '/opt/my tools/bin/zsh')).toEqual(['/opt/my tools/bin/zsh', '-l'])
        expect(isNonInteractiveShellArgv(splitPsArgs('/opt/my tools/bin/zsh -l', '/opt/my tools/bin/zsh'))).toBe(false)
    })
    it('falls back to a whitespace split when argv[0] is not the path', () => {
        expect(splitPsArgs('-zsh', '/bin/zsh')).toEqual(['-zsh'])
        expect(splitPsArgs('/bin/sh -c \'cd x; zsh\'', null)).toEqual(['/bin/sh', '-c', '\'cd', 'x;', 'zsh\''])
        expect(splitPsArgs('/bin/zshx -l', '/bin/zsh')).toEqual(['/bin/zshx', '-l'])
        expect(splitPsArgs('', null)).toEqual([])
    })
})

describe('parseProcCmdline', () => {
    it('splits NUL-separated argv and drops the trailing NUL', () => {
        expect(parseProcCmdline('/bin/sh\0-c\0cd x; zsh\0')).toEqual(['/bin/sh', '-c', 'cd x; zsh'])
    })
})

describe('TruePidLatch', () => {
    const noSleep = async () => { /* no delay in tests */ }

    it('latches the first walk and keeps it while alive', async () => {
        let walks = 0
        const latch = new TruePidLatch({
            ptyPid: async () => 100,
            ptyExists: () => true,
            walk: async () => { walks++; return 101 },
            isAlive: () => true,
            sleep: noSleep,
        }, 2000)
        expect(await latch.get()).toBe(101)
        expect(await latch.get()).toBe(101)
        expect(walks).toBe(1)
    })

    it('re-walks from the PTY pid once the latched pid has died', async () => {
        const alive = new Set([100, 101])
        const results = [101, 102]
        const roots: number[] = []
        const latch = new TruePidLatch({
            ptyPid: async () => 100,
            ptyExists: () => true,
            walk: async root => { roots.push(root); return results.shift()! },
            isAlive: pid => alive.has(pid),
            sleep: noSleep,
        }, 2000)
        expect(await latch.get()).toBe(101)
        alive.delete(101)
        alive.add(102)
        const [a, b] = await Promise.all([latch.get(), latch.get()])
        expect([a, b]).toEqual([102, 102])
        expect(roots).toEqual([100, 100]) // concurrent callers shared one re-walk
        expect(await latch.get()).toBe(102)
    })

    it('returns the PTY pid without re-walking when the PTY process is gone', async () => {
        let walks = 0
        const latch = new TruePidLatch({
            ptyPid: async () => 100,
            ptyExists: () => true,
            walk: async () => { walks++; return 101 },
            isAlive: () => false,
            sleep: noSleep,
        }, 2000)
        expect(await latch.get()).toBe(100)
        expect(walks).toBe(1)
    })

    it('two concurrent get() calls over a dead latched pid walk exactly once', async () => {
        const alive = new Set([100, 101])
        let walks = 0
        const latch = new TruePidLatch({
            ptyPid: async () => 100,
            ptyExists: () => true,
            walk: async () => { walks++; return walks === 1 ? 101 : 102 },
            isAlive: pid => alive.has(pid),
            sleep: noSleep,
        }, 2000)
        expect(await latch.get()).toBe(101)
        alive.delete(101)
        alive.add(102)
        expect(await Promise.all([latch.get(), latch.get()])).toEqual([102, 102])
        expect(walks).toBe(2) // the initial walk + one shared re-walk
    })

    it('never re-walks once the PTY has exited, even if its pid was reused', async () => {
        let walks = 0
        const alive = new Set([100, 101])
        let exists = true
        const latch = new TruePidLatch({
            ptyPid: async () => 100,
            ptyExists: () => exists,
            walk: async () => { walks++; return 101 },
            isAlive: pid => alive.has(pid),
            sleep: noSleep,
        }, 2000)
        expect(await latch.get()).toBe(101)
        alive.delete(101)
        exists = false // pid 100 is alive again: a stranger reused it
        expect(await latch.get()).toBe(100)
        expect(walks).toBe(1)
    })

    it('falls back to the PTY pid when the walk throws', async () => {
        const latch = new TruePidLatch({
            ptyPid: async () => 100,
            ptyExists: () => true,
            walk: async () => { throw new Error('boom') },
            isAlive: () => true,
            sleep: noSleep,
        }, 2000)
        expect(await latch.get()).toBe(100)
    })
})
