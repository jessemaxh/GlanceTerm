/* Pure helpers for the tab list (also evaluated by
 * app/lib/remote/__tests__/tabUtils.test.ts — keep dependency-free). */
(function (root) {
    'use strict'

    /** Ask before closing? Yes if an agent runs in it or it is busy. (The
     *  Mac additionally checks for any foreground process and asks again.) */
    function closeNeedsConfirm (tab) {
        if (!tab) {
            return false
        }
        return !!tab.agent || tab.status === 'working' || tab.status === 'needs_permission' || (tab.subagents || 0) > 0
    }

    /** Start-directory choices for a new tab: home first, then the distinct
     *  cwds of existing tabs. The default is the viewed tab's cwd, else home
     *  (`null` = home, resolved on the Mac). */
    function cwdChoices (tabs, currentPty) {
        const seen = new Set()
        const cwds = []
        for (const t of tabs || []) {
            if (t && typeof t.cwd === 'string' && t.cwd && !seen.has(t.cwd)) {
                seen.add(t.cwd)
                cwds.push(t.cwd)
            }
        }
        cwds.sort((a, b) => a.localeCompare(b))
        const cur = (tabs || []).find(t => t && t.ptyId && t.ptyId === currentPty)
        const def = cur && typeof cur.cwd === 'string' && cur.cwd ? cur.cwd : null
        return { options: [null, ...cwds], defaultValue: def }
    }

    /** Which tab to show after the viewed one was closed: the next one in
     *  the list (or the previous at the end), else null = empty state. */
    function nextAfterClose (orderedTabs, closedPty) {
        const list = (orderedTabs || []).filter(t => t && t.ptyId)
        const i = list.findIndex(t => t.ptyId === closedPty)
        const rest = list.filter(t => t.ptyId !== closedPty)
        if (!rest.length) {
            return null
        }
        if (i < 0) {
            return rest[0].ptyId
        }
        return (rest[i] || rest[rest.length - 1]).ptyId
    }

    // ─── font size ──────────────────────────────────────────────────────
    const FONT_MIN = 9
    const FONT_MAX = 24
    const FONT_DEFAULT = 14
    const FONT_KEY = 'glanceterm.remote.fontSize'
    /** Scale-up limit relative to the chosen size; scaling down is free
     *  (down to 6 px) so a big PTY still fits. */
    const MAX_UPSCALE = 1.25

    /** Chosen base size: integer within 9–24, default 14. */
    function clampFontSize (n) {
        const v = Math.round(Number(n))
        if (!Number.isFinite(v)) {
            return FONT_DEFAULT
        }
        return Math.min(FONT_MAX, Math.max(FONT_MIN, v))
    }

    function loadFontSize (storage) {
        try {
            const raw = storage && storage.getItem(FONT_KEY)
            return raw === null || raw === undefined ? FONT_DEFAULT : clampFontSize(raw)
        } catch (_) {
            return FONT_DEFAULT
        }
    }

    function saveFontSize (storage, n) {
        const v = clampFontSize(n)
        try {
            storage && storage.setItem(FONT_KEY, String(v))
        } catch (_) { /* private mode */ }
        return v
    }

    /** Rendered size for a grid that needs `scale` × the base to fill the
     *  pane: up to 1.25× (then centred with margins), down to 6 px. */
    function fitFontSize (base, scale) {
        const s = Number.isFinite(scale) && scale > 0 ? scale : 1
        return Math.max(6, Math.min(base * MAX_UPSCALE, Math.floor(base * s * 2) / 2))
    }

    root.GlanceTermTabs = {
        closeNeedsConfirm, cwdChoices, nextAfterClose,
        clampFontSize, loadFontSize, saveFontSize, fitFontSize,
        FONT_MIN, FONT_MAX, FONT_DEFAULT, FONT_KEY, MAX_UPSCALE,
    }
})(typeof self !== 'undefined' ? self : this)
