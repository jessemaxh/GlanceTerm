import { describe, expect, it } from 'vitest'

import { PtyMirror, StreamRing } from '../screenMirror'

describe('StreamRing', () => {
    it('returns the events after a seq', () => {
        const r = new StreamRing(1000)
        r.pushData('a')
        r.pushData('b')
        r.pushResize(10, 5)
        expect(r.lastSeq).toBe(3)
        expect(r.since(3)).toEqual([])
        expect(r.since(1)?.map(e => e.seq)).toEqual([2, 3])
        expect(r.since(0)?.map(e => e.seq)).toEqual([1, 2, 3])
    })

    it('needs a snapshot when the client is too far behind (evicted)', () => {
        const r = new StreamRing(10)
        for (let i = 0; i < 10; i++) {
            r.pushData('xxxx')
        }
        // Only the last couple of 4-byte events fit in 10 bytes.
        expect(r.since(9)?.map(e => e.seq)).toEqual([10])
        expect(r.since(1)).toBeNull()
        expect(r.since(0)).toBeNull()
    })

    it('a seq from the future / garbage needs a snapshot', () => {
        const r = new StreamRing()
        r.pushData('a')
        expect(r.since(5)).toBeNull()
        expect(r.since(-1)).toBeNull()
        expect(r.since(1.5)).toBeNull()
    })
})

describe('PtyMirror', () => {
    it('snapshots the screen with the seq it covers', async () => {
        const m = new PtyMirror(20, 5)
        m.feed('hello \x1b[31mred\x1b[0m\r\n')
        m.feed('second line')
        const snap = await m.snapshot()
        expect(snap.seq).toBe(2)
        expect(snap.cols).toBe(20)
        expect(snap.rows).toBe(5)
        expect(snap.data).toContain('hello')
        expect(snap.data).toContain('second line')
        expect(snap.data).toContain('\x1b[31m')
        m.dispose()
    })

    it('resume: same epoch + recent seq → missed events; other epoch → snapshot', () => {
        const m = new PtyMirror(20, 5, { ringBytes: 100 })
        m.feed('a')
        m.feed('b')
        m.feed('c')
        expect(m.resume(m.epoch, 1)?.map(e => e.kind === 'data' && e.data)).toEqual(['b', 'c'])
        expect(m.resume('other', 1)).toBeNull()
        expect(m.resume(m.epoch, undefined)).toBeNull()
        for (let i = 0; i < 50; i++) {
            m.feed('0123456789')
        }
        expect(m.resume(m.epoch, 1)).toBeNull()
        m.dispose()
    })

    it('resizes in stream order and reports them as events', async () => {
        const m = new PtyMirror(20, 5)
        m.feed('x')
        const ev = m.resize(30, 6)
        expect(ev).toMatchObject({ kind: 'resize', cols: 30, rows: 6, seq: 2 })
        expect(m.resize(30, 6)).toBeNull()
        const snap = await m.snapshot()
        expect(snap).toMatchObject({ cols: 30, rows: 6, seq: 2 })
        m.dispose()
    })

    it('snapshot is consistent with data fed after it was requested', async () => {
        const m = new PtyMirror(40, 5)
        m.feed('before')
        const p = m.snapshot()
        m.feed('AFTER')
        const snap = await p
        expect(snap.seq).toBe(1)
        expect(snap.data).toContain('before')
        expect(snap.data).not.toContain('AFTER')
        expect(m.ring.since(snap.seq)?.map(e => e.kind === 'data' && e.data)).toEqual(['AFTER'])
        m.dispose()
    })

    it('a new mirror has a different epoch', () => {
        const a = new PtyMirror(10, 5)
        const b = new PtyMirror(10, 5)
        expect(a.epoch).not.toBe(b.epoch)
        a.dispose()
        b.dispose()
    })

    it('M4/M5: a cold mirror is seeded with the renderer screen once; a warm one ignores seeds', async () => {
        const cold = new PtyMirror(40, 5, { cold: true })
        let warmed = false
        void cold.seeded.then(() => { warmed = true })
        // Output after the seed request: not in the renderer's screen.
        cold.feed('+tail')
        await Promise.resolve()
        expect(warmed).toBe(false)
        expect(cold.seed('FULL HISTORY\r\nprompt$ ')).toBe(true)
        await cold.seeded
        expect(warmed).toBe(true)
        const snap = await cold.snapshot()
        expect(snap.seq).toBe(1)
        expect(snap.data).toContain('FULL HISTORY')
        expect(snap.data).toContain('prompt$ +tail')
        expect(cold.seed('again')).toBe(false)
        cold.feed(' more')
        expect((await cold.snapshot()).data).toContain('prompt$ +tail more')
        cold.dispose()

        const warm = new PtyMirror(40, 5)
        warm.feed('live')
        expect(warm.seed('x')).toBe(false)
        expect((await warm.snapshot()).data).toContain('live')
        warm.dispose()
    })

    it('seeding: a re-request moves the cut — nothing lost, nothing doubled', async () => {
        const m = new PtyMirror(40, 5, { cold: true })
        m.feed('A')
        // A newer request: the renderer's answer now covers 'A' too.
        m.markSeed()
        m.feed('B')
        m.seed('screen:A')
        const data = (await m.snapshot()).data
        expect(data).toContain('screen:AB')
        expect(data).not.toContain('AA')
        m.dispose()
    })

    it('seeding replays resizes in order and starts from the size at the cut', async () => {
        const m = new PtyMirror(20, 5, { cold: true })
        m.feed('x')
        m.resize(30, 6)
        m.feed('y')
        m.seed('S')
        const snap = await m.snapshot()
        expect(snap).toMatchObject({ cols: 30, rows: 6, seq: 3 })
        expect(snap.data).toContain('Sxy')
        m.dispose()
    })

    it('no seed (timeout): only the events since the cut; a disposed mirror resolves `seeded`', async () => {
        const m = new PtyMirror(20, 5, { cold: true })
        m.feed('tail')
        m.seed('')
        expect((await m.snapshot()).data).toContain('tail')
        m.dispose()
        const d = new PtyMirror(20, 5, { cold: true })
        d.dispose()
        await d.seeded
        expect(d.seed('x')).toBe(false)
    })
})
