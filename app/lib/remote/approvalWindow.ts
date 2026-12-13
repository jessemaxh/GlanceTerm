import { app, BrowserWindow } from 'electron'

import { ALLOW_DELAY_MS, ALLOW_URL, approvalPage } from './approvalPage'
import { ApprovalPrompt } from './approvals'

/**
 * The "Allow a new device?" window. A window of its own, not
 * `dialog.showMessageBox`: without a parent that one runs synchronously on
 * macOS and would freeze every terminal until somebody answers, and it can't
 * be taken down when the request expires.
 *
 * It floats above other apps but does not take the focus, so whatever is
 * being typed can't answer it. Only a click on Allow allows, and only once
 * the window has been up for a moment; closing it refuses.
 */
export const promptInWindow: ApprovalPrompt = (request, signal) => new Promise<boolean>(resolve => {
    if (signal.aborted) {
        resolve(false)
        return
    }
    const win = new BrowserWindow({
        width: 460,
        height: 360,
        useContentSize: true,
        title: 'GlanceTerm Remote Access',
        show: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        alwaysOnTop: true,
        // One click answers, though the window never took the focus.
        acceptFirstMouse: true,
        skipTaskbar: false,
        autoHideMenuBar: true,
        backgroundColor: '#1C1F23',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            javascript: false,
            devTools: false,
            partition: 'glanceterm-approval',
        },
    })
    let done = false
    let shownAt = Infinity
    const finish = (allowed: boolean) => {
        if (done) {
            return
        }
        done = true
        resolve(allowed)
        if (!win.isDestroyed()) {
            win.destroy()
        }
    }
    signal.addEventListener('abort', () => finish(false), { once: true })
    win.on('closed', () => finish(false))
    win.webContents.on('will-navigate', (event, url) => {
        event.preventDefault()
        if (url !== ALLOW_URL) {
            finish(false)
        } else if (performance.now() - shownAt >= ALLOW_DELAY_MS) {
            finish(true)
        }
    })
    win.webContents.on('before-input-event', (event, input) => {
        if (['Tab', 'Enter', ' '].includes(input.key)) {
            event.preventDefault()
        }
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('render-process-gone', () => finish(false))
    win.once('ready-to-show', () => {
        if (process.platform === 'darwin') {
            win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
            app.dock?.bounce('informational')
        }
        win.showInactive()
        shownAt = performance.now()
    })
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(approvalPage(request))}`).catch(() => finish(false))
})
