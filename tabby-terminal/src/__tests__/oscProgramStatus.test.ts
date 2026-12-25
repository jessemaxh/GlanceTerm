import { describe, expect, it } from 'vitest'

import { OSCProcessor } from '../middleware/oscProcessing'

function run (chunks: string[], filter?: (t: string) => string): { status: string[], titles: string[], passed: string } {
    const p = new OSCProcessor()
    if (filter) {
        p.titleFilter = filter
    }
    const status: string[] = []
    const titles: string[] = []
    let passed = ''
    p.programStatusReported$.subscribe(v => status.push(v))
    p.titleReported$.subscribe(v => titles.push(v))
    p.outputToTerminal$.subscribe(b => { passed += b.toString() })
    for (const c of chunks) {
        p.feedFromSession(Buffer.from(c))
    }
    return { status, titles, passed }
}

describe('OSCProcessor — OSC 7501 program status', () => {
    it('reports the raw payload and consumes the sequence (ST and BEL)', () => {
        const r = run(['a\x1b]7501;state=working:app=codex\x1b\\b', 'c\x1b]7501;state=clear\x07d'])
        expect(r.status).toEqual(['state=working:app=codex', 'state=clear'])
        expect(r.passed).toBe('abcd')
    })

    it('handles a report split across chunks', () => {
        const r = run(['x\x1b]7501;state=blocked:app=co', 'dex:kind=permission\x1b\\y'])
        expect(r.status).toEqual(['state=blocked:app=codex:kind=permission'])
        expect(r.passed).toBe('xy')
    })

    it('does not take OSC 75010 or other codes for 7501', () => {
        const r = run(['\x1b]75010;x\x07'])
        expect(r.status).toEqual([])
        expect(r.passed).toBe('\x1b]75010;x\x07')
    })
})

describe('OSCProcessor — window titles', () => {
    it('reports OSC 0 / OSC 2 titles and passes them through untouched by default', () => {
        const r = run(['\x1b]0;proj | a;b\x07', '\x1b]2;other\x1b\\', '\x1b]1;icon\x07'])
        expect(r.titles).toEqual(['proj | a;b', 'other'])
        expect(r.passed).toBe('\x1b]0;proj | a;b\x07\x1b]2;other\x1b\\\x1b]1;icon\x07')
    })

    it('passes a rewritten title through the filter, keeping code and terminator', () => {
        const r = run(['\x1b]0;keep | drop\x07', '\x1b]2;keep\x1b\\'], t => t.replace(' | drop', ''))
        expect(r.titles).toEqual(['keep | drop', 'keep'])
        expect(r.passed).toBe('\x1b]0;keep\x07\x1b]2;keep\x1b\\')
    })
})
