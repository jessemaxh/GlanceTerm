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

    root.GlanceTermTabs = { closeNeedsConfirm, cwdChoices, nextAfterClose }
})(typeof self !== 'undefined' ? self : this)
