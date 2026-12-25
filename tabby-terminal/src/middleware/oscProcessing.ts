import * as os from 'os'
import { Subject, Observable } from 'rxjs'
import { SessionMiddleware } from '../api/middleware'

const OSCPrefix = Buffer.from('\x1b]')
const OSCSuffixes = [Buffer.from('\x07'), Buffer.from('\x1b\\')]

/**
 * A reported cwd is UNTRUSTED input — OSC 7 over SSH carries bytes straight from
 * the remote shell, and `cwd` flows downstream into sinks that bypass Angular's
 * HTML escaping (the desktop Notification body, the mobile-bridge Telegram topic
 * title). Strip control chars (a `%0a` decoded to a newline would forge extra
 * lines / inject text into those sinks) and bound the length. '' = nothing usable.
 */
function sanitizeCwd (raw: string): string {
    // eslint-disable-next-line no-control-regex
    return raw.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 1024)
}

/**
 * OSC 9;4 progress report (ConEmu / Windows Terminal, also used by systemd,
 * winget, cargo and others): `ESC ] 9 ; 4 ; <state> [; <percent>] BEL`.
 * Returns the progress as 0–100, null to clear it, or undefined to leave the
 * current progress as it is.
 *   0 remove                     → null
 *   1 normal, 2 error, 4 paused  → the percentage (the tab bar draws only a
 *                                  fraction, no error/paused colour); without
 *                                  a percentage the current value stays
 *   3 indeterminate              → the current value stays (the tab bar has no
 *                                  indeterminate state)
 * The value stays until the program clears it; it doesn't time out.
 */
export function parseOSC9Progress (oscParams: string[]): number | null | undefined {
    if (oscParams[0] !== '4') {
        return undefined
    }
    const state = parseInt(oscParams[1] ?? '0') || 0
    if (state === 0) {
        return null
    }
    if (state === 3) {
        return undefined
    }
    if (state !== 1 && state !== 2 && state !== 4) {
        return undefined
    }
    const value = parseInt(oscParams[2] ?? '')
    if (!Number.isFinite(value)) {
        return undefined
    }
    const clamped = Math.max(0, Math.min(value, 100))
    return clamped > 0 ? clamped : null
}

export class OSCProcessor extends SessionMiddleware {
    get cwdReported$ (): Observable<string> { return this.cwdReported }
    get copyRequested$ (): Observable<string> { return this.copyRequested }
    get progressReported$ (): Observable<number | null> { return this.progressReported }
    /** Raw payload of each OSC 7501 program-status report (everything after
     *  `7501;`, e.g. `state=working:app=codex`). The sequence is consumed. */
    get programStatusReported$ (): Observable<string> { return this.programStatusReported }
    /** Raw text of each OSC 0 / OSC 2 window-title report, before
     *  {@link titleFilter}. The sequence itself still reaches the terminal. */
    get titleReported$ (): Observable<string> { return this.titleReported }

    /**
     * Optional rewrite of an OSC 0 / OSC 2 title before it reaches the
     * terminal (and so the tab title). Return the title unchanged to pass the
     * original bytes through untouched.
     */
    titleFilter: ((title: string) => string) | null = null

    private cwdReported = new Subject<string>()
    private progressReported = new Subject<number | null>()
    private programStatusReported = new Subject<string>()
    private titleReported = new Subject<string>()
    private buffer: Buffer | null = null
    private copyRequested = new Subject<string>()

    feedFromSession (data: Buffer): void {
        // Prepend any buffered data from previous chunks
        if (this.buffer) {
            data = Buffer.concat([this.buffer, data])
            this.buffer = null
        }

        let startIndex = 0
        const processedData: Buffer[] = []

        while (startIndex < data.length) {
            const prefixIndex = data.indexOf(OSCPrefix, startIndex)

            if (prefixIndex === -1) {
                // No more OSC sequences, pass remaining data
                if (startIndex < data.length) {
                    processedData.push(data.subarray(startIndex))
                }
                break
            }

            // Pass data before this OSC sequence
            if (prefixIndex > startIndex) {
                processedData.push(data.subarray(startIndex, prefixIndex))
            }

            // Look for suffix after the prefix
            const suffixSearchStart = prefixIndex + OSCPrefix.length
            let foundSuffix: [Buffer, number] | null = null

            for (const suffix of OSCSuffixes) {
                const suffixIndex = data.indexOf(suffix, suffixSearchStart)
                if (suffixIndex !== -1) {
                    if (!foundSuffix || suffixIndex < foundSuffix[1]) {
                        foundSuffix = [suffix, suffixIndex]
                    }
                }
            }

            if (!foundSuffix) {
                // No suffix found - buffer the rest and wait for next chunk
                this.buffer = data.subarray(prefixIndex)
                break
            }

            // Extract OSC string (between prefix and suffix)
            const oscString = data.subarray(suffixSearchStart, foundSuffix[1]).toString()
            const [oscCodeString, ...oscParams] = oscString.split(';')
            const oscCode = parseInt(oscCodeString)

            if (oscCode === 1337) {
                const paramString = oscParams.join(';')
                if (paramString.startsWith('CurrentDir=')) {
                    let reportedCWD = paramString.split('=', 2)[1]
                    if (reportedCWD.startsWith('~')) {
                        reportedCWD = os.homedir() + reportedCWD.substring(1)
                    }
                    const clean = sanitizeCwd(reportedCWD)
                    if (clean) {
                        this.cwdReported.next(clean)
                    }
                } else {
                    console.debug('Unsupported OSC 1337 parameter:', paramString)
                }
            } else if (oscCode === 52) {
                if (oscParams[0] === 'c' || oscParams[0] === '') {
                    const content = Buffer.from(oscParams[1], 'base64')
                    this.copyRequested.next(content.toString())
                }
            } else if (oscCode === 7) {
                // OSC 7 — `file://<host>/<percent-encoded-path>`: the de-facto
                // standard "current directory" report (bash/zsh/fish ship it by
                // default on many distros). Complements OSC 1337 above; for an
                // SSH tab this is the REMOTE shell reporting its cwd, which rides
                // back over the connection — the one zero-config way to surface a
                // remote path. We use only the path, ignoring the host part.
                const url = oscParams.join(';')
                if (url.startsWith('file://')) {
                    const afterScheme = url.slice('file://'.length)
                    const slashIndex = afterScheme.indexOf('/')
                    if (slashIndex !== -1) {
                        let reportedCWD = afterScheme.slice(slashIndex)
                        try { reportedCWD = decodeURIComponent(reportedCWD) } catch { /* keep raw on a bad %xx */ }
                        const clean = sanitizeCwd(reportedCWD)
                        if (clean) {
                            this.cwdReported.next(clean)
                        }
                    }
                }
            } else if (oscCode === 9 && oscParams[0] === '4') {
                // Progress report. Other OSC 9 payloads (iTerm2-style
                // notifications, `OSC 9 ; message`) pass through unchanged.
                const progress = parseOSC9Progress(oscParams)
                if (progress !== undefined) {
                    this.progressReported.next(progress)
                }
            } else if (oscCode === 7501 && oscCodeString === '7501') {
                // Program status report (codex-cli: `state=…:app=codex…`).
                // Parsed by the consumer; nothing for the terminal to draw.
                this.programStatusReported.next(oscParams.join(';'))
            } else if ((oscCode === 0 || oscCode === 2) && /^[02]$/.test(oscCodeString)) {
                const title = oscParams.join(';')
                this.titleReported.next(title)
                const rewritten = this.titleFilter ? this.titleFilter(title) : title
                if (rewritten !== title) {
                    processedData.push(Buffer.concat([
                        Buffer.from(`\x1b]${oscCodeString};${rewritten}`),
                        foundSuffix[0],
                    ]))
                } else {
                    processedData.push(data.subarray(prefixIndex, foundSuffix[1] + foundSuffix[0].length))
                }
            } else {
                processedData.push(data.subarray(prefixIndex, foundSuffix[1] + foundSuffix[0].length))
            }

            // Move past this OSC sequence
            startIndex = foundSuffix[1] + foundSuffix[0].length
        }

        // Pass through all processed data
        if (processedData.length > 0) {
            super.feedFromSession(Buffer.concat(processedData))
        }
    }

    close (): void {
        this.cwdReported.complete()
        this.copyRequested.complete()
        this.progressReported.complete()
        this.programStatusReported.complete()
        this.titleReported.complete()
        super.close()
    }
}
