import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { PROGRESS_UPDATE_INTERVAL_MS, TITLE_UPDATE_INTERVAL_MS, TOUCH_BAR_LABEL_INTERVAL_MS, TouchBarState, WindowChromeUpdates } from '../chromeUpdates'

describe('WindowChromeUpdates (window-set-* IPC → native calls)', () => {
    let titles: string[] = []
    let bars: TouchBarState[] = []
    let progress: number[] = []
    let chrome = new WindowChromeUpdates({ setTitle: () => undefined, setTouchBar: () => undefined, setProgressBar: () => undefined })
    const seg = (...labels: string[]) => labels.map(label => ({ label, hasActivity: false }))

    beforeEach(() => {
        vi.useFakeTimers()
        titles = []; bars = []; progress = []
        chrome = new WindowChromeUpdates({
            setTitle: t => titles.push(t),
            setTouchBar: s => bars.push(s),
            setProgressBar: v => progress.push(v),
        }, () => Date.now())
    })
    afterEach(() => vi.useRealTimers())

    it('sets a title spinning at 100 ms at most once a second', () => {
        for (let i = 0; i < 30; i++) {
            chrome.setTitle(`frame ${i}`)
            vi.advanceTimersByTime(100)
        }
        vi.advanceTimersByTime(TITLE_UPDATE_INTERVAL_MS)
        expect(titles.length).toBeLessThanOrEqual(4)
        expect(titles[titles.length - 1]).toBe('frame 29')
    })

    it('holds label-only Touch Bar changes for the label interval', () => {
        chrome.setTouchBar(seg('a', 'zsh'), 0)
        for (let i = 0; i < 50; i++) {
            chrome.setTouchBar(seg(`a${i}`, 'zsh'), 0)
            vi.advanceTimersByTime(100)
        }
        // 5 s of changes: the first plus one per label interval.
        expect(bars.length).toBeLessThanOrEqual(1 + Math.ceil(5000 / TOUCH_BAR_LABEL_INTERVAL_MS))
        vi.advanceTimersByTime(TOUCH_BAR_LABEL_INTERVAL_MS)
        expect(bars[bars.length - 1].segments[0].label).toBe('a49')
    })

    it('shows a tab added, removed or selected at once, even right after a label change', () => {
        chrome.setTouchBar(seg('a', 'b'), 0)
        chrome.setTouchBar(seg('a2', 'b'), 0) // label only: held
        chrome.setTouchBar(seg('a2', 'b', 'c'), 0) // added
        chrome.setTouchBar(seg('a2', 'b', 'c'), 2) // selected
        chrome.setTouchBar(seg('a2', 'c'), 1) // removed
        expect(bars.map(b => [b.segments.map(s => s.label).join(','), b.selectedIndex])).toEqual([
            ['a,b', 0], ['a2,b,c', 0], ['a2,b,c', 2], ['a2,c', 1],
        ])
    })

    it('shows a reorder at once when the renderer marks it urgent', () => {
        chrome.setTouchBar(seg('a', 'b'), 0)
        chrome.setTouchBar(seg('b', 'a'), 1, true)
        expect(bars).toHaveLength(2)
    })

    it('never re-applies an identical Touch Bar', () => {
        chrome.setTouchBar(seg('a'), 0)
        vi.advanceTimersByTime(TOUCH_BAR_LABEL_INTERVAL_MS * 2)
        chrome.setTouchBar(seg('a'), 0)
        chrome.setTouchBar(seg('a'), 0, true)
        expect(bars).toHaveLength(1)
    })

    it('sanitises bad IPC input', () => {
        chrome.setTouchBar('nope', 'x')
        chrome.setProgressBar('x')
        chrome.setTitle(undefined)
        expect(bars).toEqual([{ segments: [], selectedIndex: undefined }])
        expect(progress).toEqual([-1])
        expect(titles).toEqual([''])
    })

    it('rate-limits the progress bar and clamps it', () => {
        chrome.setProgressBar(0.1)
        chrome.setProgressBar(0.2)
        chrome.setProgressBar(3)
        vi.advanceTimersByTime(PROGRESS_UPDATE_INTERVAL_MS)
        expect(progress).toEqual([0.1, 1])
    })

    it('applies nothing after dispose', () => {
        chrome.setTitle('a')
        chrome.setTitle('b')
        chrome.dispose()
        vi.advanceTimersByTime(5000)
        expect(titles).toEqual(['a'])
    })
})
