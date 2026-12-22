import { describe, expect, it } from 'vitest'
import { progressFromOutput } from '../api/progressDetection'

describe('progressFromOutput (terminal.detectProgress heuristic)', () => {
    it('reads a percentage', () => {
        expect(progressFromOutput('Downloading 42% done', false)).toBe(42)
        expect(progressFromOutput('12.5%', false)).toBe(12.5)
    })

    it('leaves the progress alone on a chunk without a percentage (no flapping)', () => {
        expect(progressFromOutput('\r\x1b[K  • Working (3s • esc to interrupt)', false)).toBeUndefined()
        expect(progressFromOutput('', false)).toBeUndefined()
    })

    it('ignores 0% and values over 100', () => {
        expect(progressFromOutput('0%', false)).toBeUndefined()
        expect(progressFromOutput('250%', false)).toBeUndefined()
    })

    it('clears on the alternate screen', () => {
        expect(progressFromOutput('50%', true)).toBeNull()
    })
})
