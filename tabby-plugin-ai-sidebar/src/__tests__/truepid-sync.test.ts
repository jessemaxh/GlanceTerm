import * as fs from 'fs'
import * as path from 'path'
import { describe, expect, it } from 'vitest'

import { LAUNCH_SHELL_NAMES, LAUNCH_WRAPPER_NAMES } from '../tab-monitor'

// tab-monitor.ts carries verbatim copies of tabby-electron/src/truePid.ts's
// shell/wrapper lists and argv parser (the plugin can't import the vendored
// package). Fail when one side changes without the other.
const TRUE_PID = path.resolve(__dirname, '../../../tabby-electron/src/truePid.ts')
const TAB_MONITOR = path.resolve(__dirname, '../tab-monitor.ts')

function setLiteral (src: string, name: string): string[] {
    const m = new RegExp(`export const ${name}: ReadonlySet<string> = new Set\\(\\[([^\\]]*)\\]\\)`).exec(src)
    if (!m) {
        throw new Error(`${name} not found`)
    }
    return [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]).sort()
}

function fnSource (src: string, name: string): string {
    const start = src.indexOf(`export function ${name} (`)
    if (start < 0) {
        throw new Error(`${name} not found`)
    }
    return src.slice(start, src.indexOf('\n}\n', start) + 2)
}

describe('tab-monitor copy of truePid.ts', () => {
    const truePid = fs.readFileSync(TRUE_PID, 'utf-8')
    const tabMonitor = fs.readFileSync(TAB_MONITOR, 'utf-8')

    it('has the same shell and wrapper names', () => {
        expect([...LAUNCH_SHELL_NAMES].sort()).toEqual(setLiteral(truePid, 'SHELL_NAMES'))
        expect([...LAUNCH_WRAPPER_NAMES].sort()).toEqual(setLiteral(truePid, 'WRAPPER_NAMES'))
    })

    it('has the same isNonInteractiveShellArgv', () => {
        expect(fnSource(tabMonitor, 'isNonInteractiveShellArgv')).toBe(fnSource(truePid, 'isNonInteractiveShellArgv'))
    })
})
