/* GlanceTerm remote web client. Plain browser JS, no build step; served by
 * the Mac's RemoteHost (app/lib/remote/remoteHost.ts). Protocol types live
 * in app/lib/remote/protocol.ts. */
(function () {
    'use strict'

    const TOKEN_KEY = 'glanceterm.remote.token'
    // The last token this device held. After it expires, it proves to the Mac
    // that this device was allowed before, so logging in needs no new approval.
    const KNOWN_KEY = 'glanceterm.remote.known'
    // A login waiting for "Allow" on the Mac (survives a page reload).
    const PENDING_KEY = 'glanceterm.remote.pending'
    const NAME_KEY = 'glanceterm.remote.name'
    // The user's chosen size (A−/A+, Cmd ±), persisted per device. It is the
    // base for this browser's size vote and for font scaling.
    let baseFont = window.GlanceTermTabs.loadFontSize(window.localStorage)
    const FONT_FAMILY = 'Menlo, "SF Mono", Monaco, "DejaVu Sans Mono", Consolas, monospace'
    const STATUS_LABEL = { working: 'working', done: 'done', idle: 'idle', needs_permission: 'needs you', no_ai: '' }
    const STATUS_RANK = { needs_permission: 0, done: 1 }
    const NOTIFY_COOLDOWN_MS = 8000

    const $ = id => document.getElementById(id)

    // ─── state ──────────────────────────────────────────────────────────
    let token = localStorage.getItem(TOKEN_KEY)
    let ws = null
    let backoff = 0
    let reconnectTimer = null
    let pingTimer = null
    let lastPong = 0
    let tabs = []
    let prevStatus = null // Map ptyId → status, null until the first tab list after connect
    const lastNotified = new Map()
    let unseen = 0
    let current = null // { pty, epoch, seq, cols, rows }
    let lastReportedCap = null
    let term = null
    let cell = null // base-font cell size { w, h }

    // ─── helpers ────────────────────────────────────────────────────────
    function show (id) {
        for (const s of ['login', 'main']) {
            $(s).classList.toggle('hidden', s !== id)
        }
    }

    function defaultDeviceName () {
        const ua = navigator.userAgent
        const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
        const osName = /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'Mac' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : ''
        return osName ? `${browser} on ${osName}` : browser
    }

    async function api (method, path, body) {
        const headers = { 'Content-Type': 'application/json' }
        if (token) {
            headers.Authorization = `Bearer ${token}`
        }
        const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' })
        let data = {}
        try {
            data = await res.json()
        } catch (_) { /* empty */ }
        return { status: res.status, data }
    }

    function fmtTokens (n) {
        if (n == null) {
            return ''
        }
        if (n >= 1e9) {
            return (n / 1e9).toFixed(1) + 'b'
        }
        if (n >= 1e6) {
            return (n / 1e6).toFixed(1) + 'm'
        }
        if (n >= 1e3) {
            return Math.round(n / 1e3) + 'k'
        }
        return String(n)
    }

    /** `signedOut`: on purpose, so leave nothing behind on this computer. */
    function forgetToken (message, signedOut) {
        const stored = localStorage.getItem(TOKEN_KEY)
        if (!signedOut && stored && stored !== token) {
            // Another tab logged in meanwhile; only this tab's copy is old.
            token = stored
            startMain()
            return
        }
        if (signedOut) {
            localStorage.removeItem(KNOWN_KEY)
        } else if (token) {
            localStorage.setItem(KNOWN_KEY, token)
        }
        token = null
        localStorage.removeItem(TOKEN_KEY)
        disconnect()
        current = null
        show('login')
        $('login-error').textContent = message || ''
    }

    // ─── login ──────────────────────────────────────────────────────────
    $('login-name').value = localStorage.getItem(NAME_KEY) || defaultDeviceName()
    $('login-form').addEventListener('submit', async ev => {
        ev.preventDefault()
        const username = $('login-user').value.trim()
        const password = $('login-pass').value
        const name = $('login-name').value.trim()
        $('login-error').textContent = ''
        $('login-submit').disabled = true
        try {
            token = null
            const { status, data } = await api('POST', '/api/login', { username, password, name, known: localStorage.getItem(KNOWN_KEY) || localStorage.getItem(TOKEN_KEY) || undefined })
            if (status === 200 && data.token) {
                localStorage.setItem(NAME_KEY, name)
                loggedIn(data.token)
            } else if (status === 202 && data.request) {
                localStorage.setItem(NAME_KEY, name)
                $('login-pass').value = ''
                waitForApproval({ request: data.request, code: data.code, until: Date.now() + data.expiresInMs })
            } else {
                $('login-error').textContent = data.error || `Login failed (${status})`
            }
        } catch (e) {
            $('login-error').textContent = 'Could not reach GlanceTerm'
        } finally {
            $('login-submit').disabled = false
        }
    })

    function loggedIn (newToken) {
        token = newToken
        localStorage.setItem(TOKEN_KEY, token)
        localStorage.removeItem(KNOWN_KEY)
        $('login-pass').value = ''
        startMain()
    }

    // ─── waiting for "Allow" on the Mac ─────────────────────────────────
    let pending = null // { request, code, until }
    let pendingTimer = null

    function showPending (on) {
        $('login-form').classList.toggle('hidden', on)
        $('approval').classList.toggle('hidden', !on)
    }

    function endPending (message) {
        pending = null
        clearTimeout(pendingTimer)
        sessionStorage.removeItem(PENDING_KEY)
        showPending(false)
        $('login-error').textContent = message || ''
    }

    function waitForApproval (p) {
        pending = p
        sessionStorage.setItem(PENDING_KEY, JSON.stringify(p))
        $('approval-code').textContent = p.code
        $('approval-note').textContent = ''
        showPending(true)
        clearTimeout(pendingTimer)
        pendingTimer = setTimeout(pollApproval, 1000)
    }

    async function pollApproval () {
        const p = pending
        if (!p) {
            return
        }
        try {
            const { status, data } = await api('POST', '/api/login/wait', { request: p.request })
            if (pending !== p) {
                return
            }
            if (status === 200 && data.token) {
                endPending('')
                loggedIn(data.token)
                return
            }
            if (status !== 202) {
                endPending(data.error || 'This login was not allowed.')
                return
            }
            $('approval-note').textContent = ''
        } catch (_) {
            if (pending !== p) {
                return
            }
            $('approval-note').textContent = 'Can\'t reach the Mac — still trying…'
            if (Date.now() > p.until + 5 * 60000) {
                endPending('Could not reach GlanceTerm')
                return
            }
        }
        pendingTimer = setTimeout(pollApproval, 1500)
    }

    $('approval-cancel').addEventListener('click', () => {
        const p = pending
        endPending('')
        if (p) {
            api('POST', '/api/login/cancel', { request: p.request }).catch(() => { /* it expires by itself */ })
        }
    })

    /** Tell the user what protects this connection. */
    async function showTransport () {
        const note = $('transport-note')
        let info = null
        try {
            info = (await api('GET', '/api/info')).data
        } catch (_) { /* offline */ }
        if (!info) {
            return
        }
        if (!info.https) {
            note.textContent = 'Warning: this connection is NOT encrypted. Your password and terminal content would travel in clear text — don\'t log in here; use the https:// address.'
            note.className = 'note warn'
        } else if (info.tailscale && !info.localCa) {
            note.textContent = 'Connected over Tailscale with a trusted certificate.'
            note.className = 'note ok'
        } else {
            note.textContent = 'Encrypted with this Mac\'s own certificate. If your browser warned about the certificate before showing this page, install the GlanceTerm CA below instead of clicking through.'
            note.className = 'note'
        }
    }
    void showTransport()

    // ─── terminal ───────────────────────────────────────────────────────
    function measureCell () {
        // Prefer xterm's own measurement (scaled back to the base size).
        try {
            const dims = term && term._core._renderService.dimensions
            const f = term && term.options.fontSize
            if (dims && dims.css.cell.width > 0 && f) {
                return { w: dims.css.cell.width * baseFont / f, h: dims.css.cell.height * baseFont / f }
            }
        } catch (_) { /* internal API changed: fall back */ }
        const span = document.createElement('span')
        span.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font-family:${FONT_FAMILY};font-size:${baseFont}px;line-height:normal`
        span.textContent = 'W'.repeat(100)
        document.body.appendChild(span)
        const rect = span.getBoundingClientRect()
        span.remove()
        return { w: rect.width / 100, h: Math.ceil(rect.height) }
    }

    function ensureTerm () {
        if (term) {
            return
        }
        term = new window.Terminal({
            fontFamily: FONT_FAMILY,
            fontSize: baseFont,
            scrollback: 1000,
            cursorBlink: true,
            macOptionIsMeta: true,
            allowProposedApi: true,
            theme: { background: '#000000' },
            linkHandler: window.GlanceTermSafety.makeLinkHandler(href => window.open(href, '_blank', 'noopener,noreferrer')),
        })
        // The Mac answers terminal queries; the browser must not (see
        // term-safety.js).
        window.GlanceTermSafety.silenceQueries(term)
        term.open($('term'))
        term.onScroll(() => updateScrollbar(false))
        term.onData(data => {
            if (window.GlanceTermSafety.isSuppressedInput(data)) {
                return
            }
            if (ctrlArmed) {
                // Ctrl applies to one typed key; any other input (IME
                // commit, paste) just disarms it.
                if (data.length === 1) {
                    data = ctrlOf(data)
                }
                setCtrl(false)
            }
            sendInput(data)
        })
        cell = measureCell()
    }

    function sendInput (data) {
        if (current && ws && ws.readyState === WebSocket.OPEN) {
            // The host caps one input message at 64 KB; split big pastes.
            for (let i = 0; i < data.length; i += 16384) {
                send({ t: 'input', pty: current.pty, data: data.slice(i, i + 16384) })
            }
        }
    }

    // ─── special-key bar (touch devices) ─────────────────────────────────

    let ctrlArmed = false
    let keybarReady = false

    function setCtrl (on) {
        ctrlArmed = on
        $('key-ctrl').classList.toggle('armed', on)
    }

    /** Ctrl+<key> as a terminal sends it: a → \x01 … z → \x1a, [ → ESC.
     *  ASCII only (toUpperCase of e.g. 'ß' is 'SS'). */
    function ctrlOf (ch) {
        if (/^[a-z]$/.test(ch)) {
            return String.fromCharCode(ch.charCodeAt(0) - 96)
        }
        const c = ch.charCodeAt(0)
        if (c >= 64 && c <= 95) {
            return String.fromCharCode(c - 64)
        }
        if (ch === ' ') {
            return '\x00'
        }
        if (ch === '?') {
            return '\x7f'
        }
        return ch
    }

    function keySequence (key) {
        // Arrows follow the app's cursor-key mode (DECCKM), like a keyboard.
        const app = !!(term && term.modes && term.modes.applicationCursorKeysMode)
        const arrow = c => (app ? '\x1bO' : '\x1b[') + c
        switch (key) {
            case 'esc': return '\x1b'
            case 'tab': return '\t'
            case 'enter': return '\r'
            case 'ctrlc': return '\x03'
            case 'up': return arrow('A')
            case 'down': return arrow('B')
            case 'right': return arrow('C')
            case 'left': return arrow('D')
        }
        return null
    }

    let stopKeyRepeat = () => {}

    function setupKeybar () {
        let repeatTimer = null
        const stop = () => {
            if (repeatTimer) {
                clearTimeout(repeatTimer)
                repeatTimer = null
            }
        }
        stopKeyRepeat = stop
        window.addEventListener('blur', stop)
        document.addEventListener('visibilitychange', stop)
        for (const btn of document.querySelectorAll('#keybar button')) {
            // pointerdown + preventDefault: act at once and don't take focus,
            // so the phone keyboard stays as it is.
            btn.addEventListener('pointerdown', ev => {
                ev.preventDefault()
                const key = btn.dataset.key
                if (key === 'ctrl') {
                    setCtrl(!ctrlArmed)
                    return
                }
                const seq = keySequence(key)
                if (!seq) {
                    return
                }
                setCtrl(false)
                sendInput(seq)
                if (btn.hasAttribute('data-repeat')) {
                    stop()
                    // Repeat only into the tab that was pressed, 30 s at most.
                    const pty = current && current.pty
                    const until = Date.now() + 30_000
                    const again = delay => {
                        repeatTimer = setTimeout(() => {
                            if (!current || current.pty !== pty || Date.now() > until) {
                                stop()
                                return
                            }
                            sendInput(keySequence(key))
                            again(70)
                        }, delay)
                    }
                    again(400)
                }
            })
            for (const ev of ['pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture']) {
                btn.addEventListener(ev, stop)
            }
            // Some browsers still move focus on the compatibility mousedown,
            // which would close the phone keyboard.
            btn.addEventListener('mousedown', ev => ev.preventDefault())
            btn.addEventListener('contextmenu', ev => ev.preventDefault())
        }
        // iOS doesn't resize the layout for the on-screen keyboard; follow
        // the visual viewport so the key bar stays right above it.
        const vv = window.visualViewport
        if (vv) {
            const fit = () => {
                // Pinch-zoom also fires resize; follow only the keyboard.
                if (vv.scale > 1.01) {
                    return
                }
                document.documentElement.style.height = `${vv.height}px`
                window.scrollTo(0, 0)
            }
            vv.addEventListener('resize', fit)
            fit()
        }
    }

    /** cols × rows this window could show at the base font size. */
    /** Inner padding of #term on every side (style.css). */
    const TERM_PAD = 5

    function capacity () {
        const wrap = $('term-wrap')
        const w = wrap.clientWidth - 2 * TERM_PAD - 4
        const h = wrap.clientHeight - 2 * TERM_PAD - 4
        if (!cell) {
            cell = measureCell()
        }
        return {
            cols: Math.max(20, Math.floor(w / cell.w)),
            rows: Math.max(5, Math.floor(h / cell.h)),
        }
    }

    /** The PTY may be smaller than this window (smallest-viewer rule): scale
     *  the font so its grid fills the pane, then shrink until it fits. */
    function fitFont () {
        if (!term || !current) {
            return
        }
        const wrap = $('term-wrap')
        // Space for the grid itself: the overlay scrollbar takes no width.
        const w = wrap.clientWidth - 2 * TERM_PAD - 4
        const h = wrap.clientHeight - 2 * TERM_PAD - 4
        const scale = Math.min(w / (current.cols * cell.w), h / (current.rows * cell.h))
        const size = window.GlanceTermTabs.fitFontSize(baseFont, scale)
        term.options.fontSize = size
        // xterm re-measures and re-lays out on the next frame; settle there.
        settleLayout(w, h, 24)
        if (Date.now() >= fontLabelUntil) {
            $('pane-size').textContent = `${current.cols}×${current.rows}`
        }
    }

    /**
     * After a font change: shrink the font while the grid (+ scrollbar)
     * overflows the pane, then shrink-wrap the terminal element to exactly
     * the grid + its scrollbar, so the grid is centred and the scrollbar
     * sits flush with the text rather than at the far edge of the pane.
     */
    function settleLayout (w, h, triesLeft) {
        requestAnimationFrame(() => {
            const termEl = $('term')
            const screen = termEl.querySelector('.xterm-screen')
            if (!term || !screen) {
                return
            }
            const size = term.options.fontSize
            if ((screen.offsetWidth > w || screen.offsetHeight > h) && size > 6 && triesLeft > 0) {
                term.options.fontSize = size - 0.5
                settleLayout(w, h, triesLeft - 1)
                return
            }
            // Shrink-wrap to the grid + padding so it is centred in the pane.
            termEl.style.width = `${screen.offsetWidth + 2 * TERM_PAD}px`
            termEl.style.height = `${screen.offsetHeight + 2 * TERM_PAD}px`
            updateScrollbar(false)
        })
    }

    // ─── overlay scrollbar ──────────────────────────────────────────────
    // Hidden by default; appears while scrolling and fades out after ~1 s,
    // always at the pane's right edge regardless of grid size / font scale.
    let scrollbarTimer = null
    let dragging = null

    function updateScrollbar (reveal) {
        const bar = $('vscroll')
        const thumb = $('vscroll-thumb')
        if (!term || !current) {
            bar.classList.remove('show')
            return
        }
        const buf = term.buffer.active
        const total = buf.baseY + term.rows
        if (buf.baseY <= 0) {
            bar.classList.remove('show')
            return
        }
        const trackH = bar.clientHeight || $('term-wrap').clientHeight - 4
        const thumbH = Math.max(24, trackH * term.rows / total)
        const top = (trackH - thumbH) * (buf.viewportY / buf.baseY)
        thumb.style.height = `${thumbH}px`
        thumb.style.top = `${top}px`
        if (reveal) {
            bar.classList.add('show')
            clearTimeout(scrollbarTimer)
            scrollbarTimer = setTimeout(() => {
                if (!dragging) {
                    bar.classList.remove('show')
                }
            }, 1000)
        }
    }

    $('term-wrap').addEventListener('wheel', () => requestAnimationFrame(() => updateScrollbar(true)), { passive: true })
    $('vscroll-thumb').addEventListener('pointerdown', ev => {
        if (!term) {
            return
        }
        ev.preventDefault()
        dragging = { y: ev.clientY, line: term.buffer.active.viewportY }
        $('vscroll').classList.add('drag')
        $('vscroll-thumb').setPointerCapture(ev.pointerId)
    })
    $('vscroll-thumb').addEventListener('pointermove', ev => {
        if (!dragging || !term) {
            return
        }
        const bar = $('vscroll')
        const buf = term.buffer.active
        const thumbH = $('vscroll-thumb').offsetHeight
        const perPx = buf.baseY / Math.max(1, bar.clientHeight - thumbH)
        term.scrollToLine(Math.round(Math.min(buf.baseY, Math.max(0, dragging.line + (ev.clientY - dragging.y) * perPx))))
        updateScrollbar(true)
    })
    const endDrag = () => {
        dragging = null
        $('vscroll').classList.remove('drag')
        updateScrollbar(true)
    }
    $('vscroll-thumb').addEventListener('pointerup', endDrag)
    $('vscroll-thumb').addEventListener('pointercancel', endDrag)

    // ─── font size controls ─────────────────────────────────────────────
    let fontLabelTimer = null
    let fontLabelUntil = 0

    function setBaseFont (next) {
        const v = window.GlanceTermTabs.saveFontSize(window.localStorage, next)
        if (v === baseFont && next !== undefined) {
            flashFontLabel()
            return
        }
        baseFont = v
        if (term) {
            // Re-measure the cell at the new base, then vote + re-fit.
            cell = measureCell()
            reportSize(true)
            fitFont()
        }
        flashFontLabel()
    }

    function flashFontLabel () {
        const el = $('pane-size')
        el.textContent = `${baseFont} px`
        fontLabelUntil = Date.now() + 1500
        el.title = 'Font size (A− / A+, ⌘ − / ⌘ + / ⌘ 0)'
        clearTimeout(fontLabelTimer)
        fontLabelTimer = setTimeout(() => {
            if (current) {
                el.textContent = `${current.cols}×${current.rows}`
            }
        }, 1500)
    }

    $('btn-font-down').addEventListener('click', () => setBaseFont(baseFont - 1))
    $('btn-font-up').addEventListener('click', () => setBaseFont(baseFont + 1))

    // Cmd/Ctrl + = / + / - / 0 while a terminal is shown: change the font
    // instead of zooming the page. Captured before xterm sees the key.
    window.addEventListener('keydown', ev => {
        if (!(ev.metaKey || ev.ctrlKey) || ev.altKey || !current || $('term-wrap').classList.contains('empty')) {
            return
        }
        if (!$('newtab').classList.contains('hidden') || !$('devices').classList.contains('hidden')) {
            return
        }
        let next = null
        if (ev.key === '=' || ev.key === '+') {
            next = baseFont + 1
        } else if (ev.key === '-' || ev.key === '_') {
            next = baseFont - 1
        } else if (ev.key === '0') {
            next = window.GlanceTermTabs.FONT_DEFAULT
        }
        if (next === null) {
            return
        }
        ev.preventDefault()
        ev.stopPropagation()
        setBaseFont(next)
    }, true)

    function reportSize (force) {
        if (!current || !ws || ws.readyState !== WebSocket.OPEN) {
            return
        }
        const cap = capacity()
        if (!force && lastReportedCap && cap.cols === lastReportedCap.cols && cap.rows === lastReportedCap.rows) {
            return
        }
        lastReportedCap = cap
        send({ t: 'size', cols: cap.cols, rows: cap.rows })
    }

    let resizeTimer = null
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer)
        resizeTimer = setTimeout(() => {
            cell = measureCell()
            reportSize(false)
            fitFont()
        }, 120)
    })

    // ─── tabs list ──────────────────────────────────────────────────────
    function sortedTabs () {
        return tabs
            .map((t, i) => ({ t, i }))
            .sort((a, b) => {
                const ra = STATUS_RANK[a.t.status] ?? 2
                const rb = STATUS_RANK[b.t.status] ?? 2
                return ra - rb || a.i - b.i
            })
            .map(x => x.t)
    }

    function renderTabs () {
        const ul = $('tabs')
        ul.textContent = ''
        $('no-tabs').classList.toggle('hidden', tabs.length > 0)
        for (const t of sortedTabs()) {
            const li = document.createElement('li')
            li.dataset.status = t.status
            if (!t.ptyId) {
                li.classList.add('disabled')
                li.title = 'Not a local terminal — cannot be opened remotely'
            }
            if (current && t.ptyId === current.pty) {
                li.classList.add('selected')
            }
            const dot = document.createElement('span')
            dot.className = 'dot'
            const body = document.createElement('div')
            body.className = 'body'
            const title = document.createElement('div')
            title.className = 'title'
            title.textContent = t.title || '(tab)'
            const meta = document.createElement('div')
            meta.className = 'meta'
            const parts = []
            if (t.agent) {
                const a = document.createElement('span')
                a.className = 'agent'
                a.dataset.agent = t.agent
                a.textContent = t.agent
                meta.appendChild(a)
                if (t.model) {
                    parts.push(t.model)
                }
            }
            if (STATUS_LABEL[t.status]) {
                const s = document.createElement('span')
                s.className = 'status-label'
                s.textContent = (t.agent ? ' · ' : '') + STATUS_LABEL[t.status]
                meta.appendChild(s)
            }
            if (t.subagents > 0) {
                parts.push(`${t.subagents} agent${t.subagents === 1 ? '' : 's'}`)
            }
            if (t.tokensIn != null || t.tokensOut != null) {
                parts.push(`${fmtTokens(t.tokensIn)} in ${fmtTokens(t.tokensOut)} out`)
            }
            if (parts.length) {
                meta.appendChild(document.createTextNode(' · ' + parts.join(' · ')))
            }
            if (t.cwd) {
                li.title = t.cwd
            }
            body.append(title, meta)
            li.append(dot, body)
            if (t.ptyId) {
                li.addEventListener('click', () => openTab(t.ptyId))
                const x = document.createElement('button')
                x.className = 'close'
                x.title = 'Close this tab on the Mac'
                x.textContent = '✕'
                x.addEventListener('click', ev => {
                    ev.stopPropagation()
                    void requestClose(t)
                })
                li.appendChild(x)
            }
            ul.appendChild(li)
        }
        const cur = current && tabs.find(t => t.ptyId === current.pty)
        $('pane-title').textContent = cur ? cur.title : ''
        $('btn-close-tab').classList.toggle('hidden', !cur)
        updateTitle()
    }

    function openTab (pty) {
        if (!pty) {
            return
        }
        ensureTerm()
        $('main').classList.add('viewing')
        $('pane-empty').classList.add('hidden')
        $('term-wrap').classList.remove('empty')
        if (!current || current.pty !== pty) {
            setCtrl(false)
            stopKeyRepeat()
            current = { pty, epoch: null, seq: null, cols: 80, rows: 24 }
            term.reset()
        }
        lastReportedCap = capacity()
        send({ t: 'open', pty, cols: lastReportedCap.cols, rows: lastReportedCap.rows, epoch: current.epoch || undefined, seq: current.seq ?? undefined })
        renderTabs()
        term.focus()
    }

    function closeTab () {
        setCtrl(false)
        stopKeyRepeat()
        current = null
        $('main').classList.remove('viewing')
        $('pane-empty').classList.remove('hidden')
        $('pane-empty').textContent = 'Pick a tab on the left.'
        $('term-wrap').classList.add('empty')
        send({ t: 'close' })
        renderTabs()
    }
    $('btn-back').addEventListener('click', closeTab)

    // ─── new / close tab on the Mac ─────────────────────────────────────
    let nextReqId = 1
    const pendingReqs = new Map()

    /** Send a request over the socket and wait for its `*-result`. */
    function request (msg) {
        return new Promise(resolve => {
            if (!ws || ws.readyState !== WebSocket.OPEN) {
                resolve({ ok: false, message: 'Not connected' })
                return
            }
            const reqId = nextReqId++
            const timer = setTimeout(() => {
                pendingReqs.delete(reqId)
                resolve({ ok: false, message: 'No answer from the Mac' })
            }, 20000)
            pendingReqs.set(reqId, r => {
                clearTimeout(timer)
                resolve(r)
            })
            send({ ...msg, reqId })
        })
    }

    function settleRequest (msg) {
        // reqId comes from the host; only ids we issued (integers kept in a
        // Map, never an object lookup) resolve anything.
        if (!Number.isInteger(msg.reqId)) {
            return
        }
        const done = pendingReqs.get(msg.reqId)
        if (typeof done === 'function') {
            pendingReqs.delete(msg.reqId)
            done(msg)
        }
    }

    function showNewTab () {
        const { options, defaultValue } = window.GlanceTermTabs.cwdChoices(tabs, current && current.pty)
        const box = $('newtab-options')
        box.textContent = ''
        for (const cwd of options) {
            const label = document.createElement('label')
            label.className = 'choice'
            const radio = document.createElement('input')
            radio.type = 'radio'
            radio.name = 'newtab-cwd'
            radio.value = cwd === null ? '__home__' : cwd
            radio.checked = cwd === defaultValue
            label.append(radio, document.createTextNode(cwd === null ? 'Home folder' : cwd))
            box.appendChild(label)
        }
        $('newtab-other').value = ''
        $('newtab-error').textContent = ''
        $('newtab').classList.remove('hidden')
    }
    $('btn-new').addEventListener('click', showNewTab)
    $('newtab-cancel').addEventListener('click', () => $('newtab').classList.add('hidden'))
    $('newtab-other').addEventListener('focus', () => { $('newtab-other-radio').checked = true })
    $('newtab-form').addEventListener('submit', async ev => {
        ev.preventDefault()
        const picked = document.querySelector('input[name="newtab-cwd"]:checked')
        let cwd = null
        if (picked && picked.value === '__other__') {
            cwd = $('newtab-other').value.trim()
            if (!cwd.startsWith('/')) {
                $('newtab-error').textContent = 'Enter an absolute path (starting with /)'
                return
            }
        } else if (picked && picked.value !== '__home__') {
            cwd = picked.value
        }
        $('newtab-open').disabled = true
        try {
            const r = await request({ t: 'new-tab', cwd })
            if (!r.ok) {
                $('newtab-error').textContent = r.message || 'Could not open a tab'
                return
            }
            $('newtab').classList.add('hidden')
            if (r.message) {
                alert(r.message)
            }
            openTab(r.pty)
        } finally {
            $('newtab-open').disabled = false
        }
    })

    async function requestClose (tab) {
        if (!tab || !tab.ptyId) {
            return
        }
        const name = tab.title || 'this tab'
        const wasViewing = !!current && current.pty === tab.ptyId
        let confirmed = false
        if (window.GlanceTermTabs.closeNeedsConfirm(tab)) {
            if (!confirm(`Close "${name}" on the Mac?${tab.agent ? ` ${tab.agent} is running in it.` : ''}`)) {
                return
            }
            confirmed = true
        }
        let r = await request({ t: 'close-tab', pty: tab.ptyId, confirmed })
        if (!r.ok && r.needsConfirm) {
            const what = (r.processes || []).join(', ') || 'a program'
            if (!confirm(`"${name}" is still running ${what}. Close it anyway?`)) {
                return
            }
            r = await request({ t: 'close-tab', pty: tab.ptyId, confirmed: true })
        }
        if (!r.ok) {
            alert(r.message || 'Could not close the tab')
            return
        }
        // The PTY's exit may already have cleared `current`; either way move on.
        if (wasViewing && (!current || current.pty === tab.ptyId)) {
            const next = window.GlanceTermTabs.nextAfterClose(sortedTabs(), tab.ptyId)
            if (next) {
                current = null
                openTab(next)
            } else {
                closeTab()
            }
        }
    }
    $('btn-close-tab').addEventListener('click', () => {
        const cur = current && tabs.find(t => t.ptyId === current.pty)
        void requestClose(cur)
    })

    // ─── notifications ──────────────────────────────────────────────────
    let audioCtx = null
    function beep () {
        try {
            audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)()
            const o = audioCtx.createOscillator()
            const g = audioCtx.createGain()
            o.frequency.value = 880
            g.gain.setValueAtTime(0.0001, audioCtx.currentTime)
            g.gain.exponentialRampToValueAtTime(0.2, audioCtx.currentTime + 0.02)
            g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.35)
            o.connect(g).connect(audioCtx.destination)
            o.start()
            o.stop(audioCtx.currentTime + 0.4)
        } catch (_) { /* no audio */ }
    }

    function canSystemNotify () {
        return window.isSecureContext && 'Notification' in window && Notification.permission === 'granted'
    }

    function updateNotifyHint () {
        const hint = $('notify-hint')
        if (!window.isSecureContext) {
            hint.textContent = 'This page is not a secure context (the certificate is not trusted), so the browser blocks system notifications. Install the GlanceTerm CA on this device (see the login page). Using sound + title badge for now.'
            hint.classList.remove('hidden')
            $('btn-notify').title = 'System notifications need HTTPS'
        } else if (!('Notification' in window)) {
            hint.classList.add('hidden')
        } else if (Notification.permission === 'default') {
            hint.textContent = 'Click 🔔 to get a notification when an agent finishes or needs you.'
            hint.classList.remove('hidden')
        } else {
            hint.classList.add('hidden')
        }
    }

    $('btn-notify').addEventListener('click', async () => {
        // A click is also the user gesture browsers want before audio plays.
        beep()
        if (window.isSecureContext && 'Notification' in window && Notification.permission === 'default') {
            await Notification.requestPermission()
        }
        updateNotifyHint()
    })

    async function notify (tab, kind) {
        const title = kind === 'permission' ? 'Needs permission' : 'Agent finished'
        const body = tab.title || '(tab)'
        if (canSystemNotify()) {
            const opts = { body, tag: `gt-${tab.ptyId}`, data: { pty: tab.ptyId }, icon: '/icon-256.png' }
            try {
                const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration()
                if (reg) {
                    await reg.showNotification(title, opts)
                    return
                }
            } catch (_) { /* fall through */ }
            const n = new Notification(title, opts)
            n.onclick = () => {
                window.focus()
                openTab(tab.ptyId)
                n.close()
            }
            return
        }
        beep()
        if (document.visibilityState !== 'visible') {
            unseen++
            updateTitle()
        }
    }

    function updateTitle () {
        const attention = tabs.filter(t => t.status === 'needs_permission' || t.status === 'done').length
        const badge = unseen || attention
        document.title = badge ? `(${badge}) GlanceTerm` : 'GlanceTerm'
    }

    function checkTransitions (next) {
        const map = new Map()
        for (const t of next) {
            if (t.ptyId) {
                map.set(t.ptyId, t.status)
            }
        }
        if (prevStatus) {
            for (const t of next) {
                if (!t.ptyId) {
                    continue
                }
                const before = prevStatus.get(t.ptyId)
                if (before === t.status) {
                    continue
                }
                const kind = t.status === 'needs_permission' ? 'permission' : t.status === 'done' ? 'ready' : null
                if (!kind) {
                    continue
                }
                // Looking right at it — no need to ping.
                if (document.visibilityState === 'visible' && document.hasFocus() && current && current.pty === t.ptyId) {
                    continue
                }
                const last = lastNotified.get(t.ptyId) || 0
                if (Date.now() - last < NOTIFY_COOLDOWN_MS) {
                    continue
                }
                lastNotified.set(t.ptyId, Date.now())
                void notify(t, kind)
            }
        }
        prevStatus = map
    }

    // ─── websocket ──────────────────────────────────────────────────────
    function send (msg) {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(msg))
        }
    }

    function setConn (state) {
        const el = $('conn')
        el.className = 'conn ' + (state === 'up' ? 'up' : state === 'down' ? 'down' : '')
        el.title = state === 'up' ? 'Connected' : state === 'down' ? 'Disconnected — reconnecting…' : 'Connecting…'
    }

    function disconnect () {
        clearTimeout(reconnectTimer)
        clearInterval(pingTimer)
        if (ws) {
            ws.onclose = null
            try {
                ws.close()
            } catch (_) { /* ignore */ }
            ws = null
        }
    }

    function scheduleReconnect () {
        clearTimeout(reconnectTimer)
        const delays = [500, 1000, 2000, 4000, 8000, 15000]
        const d = delays[Math.min(backoff, delays.length - 1)] * (0.75 + Math.random() * 0.5)
        backoff++
        reconnectTimer = setTimeout(connect, d)
    }

    async function connect () {
        disconnect()
        if (!token) {
            show('login')
            return
        }
        setConn('connecting')
        const proto = location.protocol === 'https:' ? 'wss' : 'ws'
        let opened = false
        const sock = new WebSocket(`${proto}://${location.host}/ws`, ['glanceterm.v1', `auth.${token}`])
        ws = sock
        sock.onopen = () => {
            opened = true
            lastPong = Date.now()
            clearInterval(pingTimer)
            pingTimer = setInterval(() => {
                if (Date.now() - lastPong > 45000) {
                    // Server went silent (Mac asleep, network changed).
                    sock.close()
                    return
                }
                send({ t: 'ping' })
            }, 15000)
        }
        sock.onmessage = ev => {
            lastPong = Date.now()
            let msg
            try {
                msg = JSON.parse(ev.data)
            } catch (_) {
                return
            }
            onMessage(msg)
        }
        sock.onclose = async ev => {
            clearInterval(pingTimer)
            if (ws !== sock) {
                return
            }
            ws = null
            setConn('down')
            if (ev.code === 4001) {
                forgetToken('Signed out on the Mac (revoked, expired, or the password changed). Log in again.')
                return
            }
            if (!opened) {
                // The upgrade was refused — find out whether the token is bad.
                try {
                    const { status } = await api('GET', '/api/session')
                    if (status === 401) {
                        forgetToken('Signed out (expired after 30 days, revoked, or the password changed). Log in again.')
                        return
                    }
                } catch (_) { /* host unreachable: keep retrying */ }
            }
            scheduleReconnect()
        }
    }

    function onMessage (msg) {
        switch (msg.t) {
            case 'hello':
                backoff = 0
                setConn('up')
                $('host-name').textContent = msg.host || 'GlanceTerm'
                tabs = msg.tabs || []
                prevStatus = null
                checkTransitions(tabs)
                renderTabs()
                send({ t: 'visible', visible: document.visibilityState === 'visible' })
                if (current) {
                    openTab(current.pty)
                }
                break
            case 'tabs':
                checkTransitions(msg.tabs || [])
                tabs = msg.tabs || []
                renderTabs()
                break
            case 'snapshot':
                if (!current || msg.pty !== current.pty) {
                    return
                }
                current.epoch = msg.epoch
                current.seq = msg.seq
                current.cols = msg.cols
                current.rows = msg.rows
                term.reset()
                term.resize(msg.cols, msg.rows)
                term.write(msg.data)
                fitFont()
                break
            case 'data':
            case 'resize':
                if (!current || msg.pty !== current.pty || current.seq == null) {
                    return
                }
                if (msg.seq <= current.seq) {
                    return
                }
                if (msg.seq !== current.seq + 1) {
                    // Gap: ask the host to resume from what we have (once —
                    // the rest of the in-flight stream will gap too).
                    if (!current.resyncAt || Date.now() - current.resyncAt > 2000) {
                        current.resyncAt = Date.now()
                        openTab(current.pty)
                    }
                    return
                }
                current.seq = msg.seq
                if (msg.t === 'data') {
                    term.write(msg.data)
                } else {
                    current.cols = msg.cols
                    current.rows = msg.rows
                    term.resize(msg.cols, msg.rows)
                    fitFont()
                }
                break
            case 'exit':
                if (current && msg.pty === current.pty) {
                    current = null
                    $('pane-empty').textContent = 'This tab was closed on the Mac.'
                    $('pane-empty').classList.remove('hidden')
                    $('term-wrap').classList.add('empty')
                    renderTabs()
                }
                break
            case 'new-tab-result':
            case 'close-tab-result':
                settleRequest(msg)
                break
            case 'error':
                console.warn('[glanceterm]', msg.message)
                break
            default:
        }
    }

    document.addEventListener('visibilitychange', () => {
        const visible = document.visibilityState === 'visible'
        // Hidden pages drop out of the smallest-size rule on the host.
        send({ t: 'visible', visible })
        if (visible) {
            unseen = 0
            updateTitle()
            if (!ws && token) {
                backoff = 0
                connect()
            }
            reportSize(true)
        }
    })

    // ─── devices modal ──────────────────────────────────────────────────
    async function removeDevice (id) {
        let status = 0
        try {
            status = (await api('DELETE', `/api/devices/${id}`)).status
        } catch (_) { /* unreachable */ }
        // 401 / 404: already gone.
        const ok = status === 200 || status === 401 || status === 404
        if (!ok) {
            alert('That did not work: the device is still signed in. Try again, or revoke it on the Mac.')
        }
        return ok
    }

    async function showDevices () {
        const { status, data } = await api('GET', '/api/devices')
        if (status === 401) {
            forgetToken('Signed out — log in again.')
            return
        }
        const ul = $('device-list')
        ul.textContent = ''
        for (const d of data.devices || []) {
            const li = document.createElement('li')
            const info = document.createElement('div')
            info.className = 'info'
            const name = document.createElement('div')
            name.textContent = d.name + (d.id === data.self ? ' (this device)' : '')
            const sub = document.createElement('div')
            sub.className = 'sub'
            sub.textContent = `signed in ${new Date(d.createdAt).toLocaleDateString()} · last seen ${new Date(d.lastSeenAt).toLocaleString()} · expires ${new Date(d.expiresAt).toLocaleDateString()}`
            sub.title = d.userAgent
            info.append(name, sub)
            const btn = document.createElement('button')
            btn.className = 'danger'
            btn.textContent = 'Revoke'
            btn.addEventListener('click', async () => {
                if (!confirm(`Revoke "${d.name}"? To come back it has to log in and be allowed on the Mac again.`)) {
                    return
                }
                if (!await removeDevice(d.id)) {
                    return
                }
                if (d.id === data.self) {
                    $('devices').classList.add('hidden')
                    forgetToken('This device was revoked.', true)
                } else {
                    showDevices()
                }
            })
            li.append(info, btn)
            ul.appendChild(li)
        }
        $('btn-forget').onclick = async () => {
            if (!confirm('Sign out and forget this device? To come back it has to be allowed on the Mac again.')) {
                return
            }
            if (!await removeDevice(data.self)) {
                return
            }
            $('devices').classList.add('hidden')
            forgetToken('', true)
        }
        $('devices').classList.remove('hidden')
    }
    $('btn-devices').addEventListener('click', () => void showDevices())
    $('btn-devices-close').addEventListener('click', () => $('devices').classList.add('hidden'))

    // ─── boot ───────────────────────────────────────────────────────────
    function startMain () {
        if (!keybarReady) {
            keybarReady = true
            setupKeybar()
        }
        show('main')
        ensureTerm()
        updateNotifyHint()
        backoff = 0
        connect()
    }

    if ('serviceWorker' in navigator && window.isSecureContext) {
        navigator.serviceWorker.register('/sw.js').catch(() => { /* PWA install just won't be offered */ })
        navigator.serviceWorker.addEventListener('message', ev => {
            if (ev.data && ev.data.type === 'open' && ev.data.pty) {
                openTab(ev.data.pty)
            }
        })
    }

    if (token) {
        startMain()
    } else {
        show('login')
        try {
            const saved = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null')
            if (saved && saved.request) {
                waitForApproval(saved)
            }
        } catch (_) { /* nothing to resume */ }
    }
})()
