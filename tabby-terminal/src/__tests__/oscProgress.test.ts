import { describe, expect, it, vi } from 'vitest'

vi.mock('tabby-core', () => ({ SubscriptionContainer: class { subscribe (): void { /* unused */ } cancelAll (): void { /* unused */ } } }))

import { OSCProcessor, parseOSC9Progress } from '../middleware/oscProcessing'

describe('parseOSC9Progress', () => {
    it('reads a normal, error and paused value', () => {
        expect(parseOSC9Progress(['4', '1', '42'])).toBe(42)
        expect(parseOSC9Progress(['4', '2', '7'])).toBe(7)
        expect(parseOSC9Progress(['4', '4', '99'])).toBe(99)
    })

    it('clears on state 0 and on a zero value', () => {
        expect(parseOSC9Progress(['4', '0'])).toBeNull()
        expect(parseOSC9Progress(['4', '0', '0'])).toBeNull()
        expect(parseOSC9Progress(['4', '1', '0'])).toBeNull()
    })

    it('clamps to 100', () => {
        expect(parseOSC9Progress(['4', '1', '250'])).toBe(100)
    })

    it('keeps the current value for indeterminate and for paused without a value', () => {
        expect(parseOSC9Progress(['4', '3'])).toBeUndefined()
        expect(parseOSC9Progress(['4', '3', '50'])).toBeUndefined()
        expect(parseOSC9Progress(['4', '4'])).toBeUndefined()
    })

    it('ignores unknown states and non-progress OSC 9', () => {
        expect(parseOSC9Progress(['4', '9', '10'])).toBeUndefined()
        expect(parseOSC9Progress(['4', '1'])).toBeUndefined()
        expect(parseOSC9Progress(['Build finished'])).toBeUndefined()
    })
})

describe('OSCProcessor progress', () => {
    function run (chunks: string[]): { progress: (number | null)[], passed: string } {
        const p = new OSCProcessor()
        const progress: (number | null)[] = []
        let passed = ''
        p.progressReported$.subscribe(v => progress.push(v))
        p.outputToTerminal$.subscribe(b => { passed += b.toString() })
        for (const c of chunks) {
            p.feedFromSession(Buffer.from(c))
        }
        return { progress, passed }
    }

    it('reports OSC 9;4 and strips it from the output', () => {
        const r = run(['a\x1b]9;4;1;30\x07b', 'c\x1b]9;4;0\x1b\\d'])
        expect(r.progress).toEqual([30, null])
        expect(r.passed).toBe('abcd')
    })

    it('handles a sequence split across chunks', () => {
        const r = run(['x\x1b]9;4;1', ';55\x07y'])
        expect(r.progress).toEqual([55])
        expect(r.passed).toBe('xy')
    })

    it('passes an OSC 9 notification through untouched', () => {
        const r = run(['\x1b]9;done\x07'])
        expect(r.progress).toEqual([])
        expect(r.passed).toBe('\x1b]9;done\x07')
    })

    it('leaves OSC 0 titles alone', () => {
        const r = run(['\x1b]0;⠋ Working\x07'])
        expect(r.passed).toBe('\x1b]0;⠋ Working\x07')
    })
})
