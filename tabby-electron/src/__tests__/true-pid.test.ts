import { describe, expect, it } from 'vitest'
import { isProcessAlive, normalizeProcessName, pickTruePid, ProcInfo } from '../truePid'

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

        it('does not descend into conhost', async () => {
            const t = tree({ '10': [[11, 'conhost.exe']] })
            expect(await pickTruePid(10, 'cmd.exe', t, 'win32')).toBe(10)
        })
    })

    it('is bounded on a pathological chain', async () => {
        const t = async (pid: number): Promise<ProcInfo[]> => [{ pid: pid + 1, command: 'env' }]
        expect(await pickTruePid(1, 'env', t, 'linux', 5)).toBe(6)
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
