import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/**
 * Append one line to ~/.glanceterm/debug.log from the main process, in the
 * same file and line format as the renderer's DebugLog
 * (tabby-plugin-ai-sidebar/src/debug-log.service.ts). That one owns
 * rotation; appends from here are best-effort and never throw.
 */
export function appendDebugLog (area: string, msg: string, level: 'INFO' | 'WARN' = 'INFO'): void {
    try {
        const dir = path.join(os.homedir(), '.glanceterm')
        fs.mkdirSync(dir, { recursive: true })
        fs.appendFileSync(path.join(dir, 'debug.log'), `${new Date().toISOString()} ${level} [${area}] ${msg}\n`)
    } catch { /* never throw from a diagnostic */ }
}
