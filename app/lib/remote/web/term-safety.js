/* Safety hooks for the browser's xterm.js (loaded before app.js; also
 * evaluated by app/lib/remote/__tests__/termSafety.test.ts against
 * @xterm/headless, so keep it dependency-free).
 *
 * The Mac's own terminal already answers every query the program sends
 * (device attributes, cursor position, colours, …). If the browser answered
 * too, its reply would go to the PTY as if the user had typed it — garbage
 * in the agent's prompt, repeated on every resume replay. So the browser's
 * terminal swallows all query sequences and never reports focus: the Mac
 * stays the only responder. */
(function (root) {
    'use strict'

    // xterm.js window-ops (CSI Ps t) that produce a report.
    const WINOPS_REPORTS = new Set([11, 13, 14, 15, 16, 18, 19, 20, 21, 22, 23])
    const FOCUS_IN = '\x1b[I'
    const FOCUS_OUT = '\x1b[O'

    function firstParam (params) {
        const p = params.length ? params[0] : 0
        return Array.isArray(p) ? p[0] : p
    }

    /** Install the query swallowers. Returns the list of disposables. */
    function silenceQueries (term) {
        const p = term.parser
        const swallow = () => true
        const d = []
        // DA1 (CSI c / CSI 0 c), DA2 (CSI > c), DA3 (CSI = c)
        d.push(p.registerCsiHandler({ final: 'c' }, swallow))
        d.push(p.registerCsiHandler({ prefix: '>', final: 'c' }, swallow))
        d.push(p.registerCsiHandler({ prefix: '=', final: 'c' }, swallow))
        // DSR / CPR (CSI 5 n, CSI 6 n, CSI ? 6 n, …)
        d.push(p.registerCsiHandler({ final: 'n' }, swallow))
        d.push(p.registerCsiHandler({ prefix: '?', final: 'n' }, swallow))
        // DECRQM (CSI Ps $ p, CSI ? Ps $ p)
        d.push(p.registerCsiHandler({ intermediates: '$', final: 'p' }, swallow))
        d.push(p.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, swallow))
        // XTVERSION (CSI > q)
        d.push(p.registerCsiHandler({ prefix: '>', final: 'q' }, swallow))
        // Window-op reports only; other CSI t passes through.
        d.push(p.registerCsiHandler({ final: 't' }, params => WINOPS_REPORTS.has(firstParam(params))))
        // DECRQSS (DCS $ q …)
        d.push(p.registerDcsHandler({ intermediates: '$', final: 'q' }, swallow))
        // XTGETTCAP (DCS + q …)
        d.push(p.registerDcsHandler({ intermediates: '+', final: 'q' }, swallow))
        // Colour queries: OSC 4 / 10 / 11 / 12 (/ 17 / 19) with a `?`.
        for (const id of [4, 10, 11, 12, 17, 19]) {
            d.push(p.registerOscHandler(id, data => data.split(';').includes('?')))
        }
        return d
    }

    /** True for data the browser must not forward (focus reports). */
    function isSuppressedInput (data) {
        return data === FOCUS_IN || data === FOCUS_OUT
    }

    /** xterm `linkHandler`: only http(s) links open (OSC 8 hyperlinks). */
    function makeLinkHandler (open) {
        return {
            allowNonHttpProtocols: false,
            activate (_event, uri) {
                let u = null
                try {
                    u = new URL(uri)
                } catch (_) {
                    return
                }
                if (u.protocol === 'http:' || u.protocol === 'https:') {
                    open(u.href)
                }
            },
        }
    }

    root.GlanceTermSafety = { silenceQueries, isSuppressedInput, makeLinkHandler }
})(typeof self !== 'undefined' ? self : this)
