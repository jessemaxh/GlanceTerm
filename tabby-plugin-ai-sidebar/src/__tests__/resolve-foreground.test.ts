import { describe, expect, it } from 'vitest'

import { agentScanPids, detectAiToolFromCommand, resolveForeground } from '../tab-monitor'

// Shell 66393 on a tab whose pty proxy was re-created by a window reload while
// claude 20166 was running: truePID latched onto 20166. The user then quit it
// and started claude 45221 (the 2026-11-13 report).
const SHELL = 66393
const snap = (entries: [number, number][]) => ({ pidParent: new Map(entries) })

describe('resolveForeground', () => {
    it('keeps a live truePID', () => {
        const s = snap([[SHELL, 1], [20166, SHELL]])
        expect(resolveForeground(20166, SHELL, s)).toEqual({ pid: 20166, childPids: null })
    })

    it('falls back to the shell and its live children when truePID has died', () => {
        const s = snap([[SHELL, 1], [45221, SHELL], [45300, 45221], [999, 2]])
        expect(resolveForeground(20166, SHELL, s)).toEqual({ pid: SHELL, childPids: [45221] })
    })

    it('returns no children for a dead truePID over an idle shell', () => {
        const s = snap([[SHELL, 1]])
        expect(resolveForeground(20166, SHELL, s)).toEqual({ pid: SHELL, childPids: [] })
    })

    it('does not fall back when the snapshot is empty (cannot tell what died)', () => {
        expect(resolveForeground(20166, SHELL, snap([]))).toEqual({ pid: 20166, childPids: null })
    })

    it('does not fall back when the shell is gone too, or unknown', () => {
        const s = snap([[45221, 7]])
        expect(resolveForeground(20166, SHELL, s)).toEqual({ pid: 20166, childPids: null })
        expect(resolveForeground(20166, null, s)).toEqual({ pid: 20166, childPids: null })
    })

    // Right after a window reload the re-created proxy has not settled truePID
    // (2 s delay > the 1 s IPC timeout), so makeState has none. The shell's
    // children must still be scanned or a live claude reads as "no agent"
    // (the 2026-12-12 auto-resume incident).
    it('scans the shell and its children while truePID is not resolved yet', () => {
        const s = snap([[SHELL, 1], [45221, SHELL], [999, 2]])
        expect(resolveForeground(null, SHELL, s)).toEqual({ pid: SHELL, childPids: [45221] })
    })

    it('stays unresolved when neither truePID nor the shell is known', () => {
        const s = snap([[SHELL, 1], [45221, SHELL]])
        expect(resolveForeground(null, null, s)).toEqual({ pid: null, childPids: null })
        expect(resolveForeground(null, SHELL, snap([]))).toEqual({ pid: null, childPids: null })
    })
})

// tabby-electron now keeps truePID on the shell instead of descending into the
// running agent (2026-12-12: the old walk latched claude's transient `sh`
// child, cwd ~). The agent must still be found, as a child of the shell.
describe('agentScanPids with truePID on the shell', () => {
    const ZSH = 43098, CLAUDE = 42326, SH = 55902, LAUNCHD = 1, APP = 500
    const s = snap([[APP, LAUNCHD], [ZSH, APP], [CLAUDE, ZSH], [SH, CLAUDE]])
    const cmd = new Map<number, string>([
        [ZSH, '-zsh'], [APP, '/Applications/GlanceTerm.app/Contents/MacOS/GlanceTerm'],
        [CLAUDE, 'claude --resume 1234'], [SH, '/bin/sh -c git status'],
    ])
    const detect = (pids: number[]) => {
        for (const pid of pids) {
            const tool = detectAiToolFromCommand(cmd.get(pid) ?? '')
            if (tool) {
                return { tool, pid }
            }
        }
        return null
    }

    it('orders the shell, its ancestors, then its children', () => {
        expect(agentScanPids(ZSH, [CLAUDE], s)).toEqual([ZSH, APP, CLAUDE])
    })

    it('detects claude as the shell\'s child', () => {
        expect(detect(agentScanPids(ZSH, [CLAUDE], s))).toEqual({ tool: 'claude', pid: CLAUDE })
    })

    it('still detects claude when an old build latched truePID below it', () => {
        expect(detect(agentScanPids(SH, [], s))).toEqual({ tool: 'claude', pid: CLAUDE })
    })
})
