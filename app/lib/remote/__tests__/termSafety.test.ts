import * as fs from 'fs'
import * as path from 'path'
import { describe, expect, it, vi } from 'vitest'
import { Terminal } from '@xterm/headless'

/**
 * H3 / L2: the browser's xterm must never answer terminal queries (the Mac's
 * terminal already does — a second answer lands in the PTY as typed text)
 * and must only open http(s) links. web/term-safety.js is plain browser JS;
 * evaluate it here and drive it with @xterm/headless, which shares the
 * parser and the query responders with the browser build.
 */
const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'term-safety.js'), 'utf8')
function loadSafety (): any {
    const root: any = {}
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function('self', src)(root)
    return root.GlanceTermSafety
}

const QUERIES: Record<string, string> = {
    DA1: '\x1b[c',
    'DA1 (0)': '\x1b[0c',
    DA2: '\x1b[>c',
    'DA2 (0)': '\x1b[>0c',
    DA3: '\x1b[=c',
    'DSR status': '\x1b[5n',
    'DSR/CPR': '\x1b[6n',
    'DEC CPR': '\x1b[?6n',
    'DECRQM ANSI': '\x1b[4$p',
    'DECRQM DEC': '\x1b[?2004$p',
    XTVERSION: '\x1b[>q',
    'window size report': '\x1b[18t',
    'window pixel report': '\x1b[14t',
    DECRQSS: '\x1bP$qm\x1b\\',
    XTGETTCAP: '\x1bP+q544e\x1b\\',
    'OSC 4 query': '\x1b]4;1;?\x07',
    'OSC 10 query': '\x1b]10;?\x07',
    'OSC 11 query': '\x1b]11;?\x1b\\',
    'OSC 12 query': '\x1b]12;?\x07',
}

function replies (term: Terminal, seq: string): Promise<string[]> {
    const out: string[] = []
    const sub = term.onData(d => out.push(d))
    return new Promise(resolve => term.write(seq, () => {
        sub.dispose()
        resolve(out)
    }))
}

describe('H3: browser terminal does not answer queries', () => {
    it('control: an unprotected terminal DOES answer DA1 and CPR (the bug)', async () => {
        const term = new Terminal({ allowProposedApi: true })
        expect((await replies(term, QUERIES.DA1)).length).toBeGreaterThan(0)
        expect((await replies(term, QUERIES['DSR/CPR'])).length).toBeGreaterThan(0)
        term.dispose()
    })

    for (const [name, seq] of Object.entries(QUERIES)) {
        it(`swallows ${name}`, async () => {
            const term = new Terminal({ allowProposedApi: true })
            loadSafety().silenceQueries(term)
            expect(await replies(term, seq)).toEqual([])
            term.dispose()
        })
    }

    it('still renders normal output and non-report sequences', async () => {
        const term = new Terminal({ cols: 20, rows: 3, allowProposedApi: true })
        loadSafety().silenceQueries(term)
        const out = await replies(term, '\x1b[31mhi\x1b[0m\x1b]0;title\x07\x1b[2J\x1b[Hok')
        expect(out).toEqual([])
        expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('ok')
        term.dispose()
    })

    it('focus reports are never forwarded', () => {
        const s = loadSafety()
        expect(s.isSuppressedInput('\x1b[I')).toBe(true)
        expect(s.isSuppressedInput('\x1b[O')).toBe(true)
        expect(s.isSuppressedInput('a')).toBe(false)
        expect(s.isSuppressedInput('\x1b[A')).toBe(false)
    })
})

describe('L2: link handler', () => {
    it('opens http(s) only', () => {
        const open = vi.fn()
        const h = loadSafety().makeLinkHandler(open)
        expect(h.allowNonHttpProtocols).toBe(false)
        h.activate(null, 'javascript:alert(1)')
        h.activate(null, 'file:///etc/passwd')
        h.activate(null, 'data:text/html,x')
        h.activate(null, 'not a url')
        expect(open).not.toHaveBeenCalled()
        h.activate(null, 'https://example.com/a')
        h.activate(null, 'http://example.com/b')
        expect(open.mock.calls).toEqual([['https://example.com/a'], ['http://example.com/b']])
    })
})
