import * as glasstron from 'glasstron'
import { autoUpdater } from 'electron-updater'
import { Subject, Observable, debounceTime } from 'rxjs'
import { BrowserWindow, app, autoUpdater as nativeAutoUpdater, ipcMain, Rectangle, Menu, screen, BrowserWindowConstructorOptions, TouchBar, nativeImage, WebContents, nativeTheme, systemPreferences } from 'electron'
import ElectronConfig = require('electron-config')
import { enable as enableRemote } from '@electron/remote/main'
import * as os from 'os'
import * as path from 'path'
import macOSRelease from 'macos-release'
import { compare as compareVersions } from 'compare-versions'

import type { Application } from './app'
import { parseArgs } from './cli'
import { parseTabbyURL, isTabbyURL } from './urlHandler'
import { updaterState } from './updaterState'
import { appendDebugLog } from './debugLog'
import { classifyStartup, clearPendingInstall, readPendingInstall, writePendingInstall } from './updateGate'
import { TouchBarState, WindowChromeUpdates } from './chromeUpdates'

let DwmEnableBlurBehindWindow: any = null
if (process.platform === 'win32') {
    DwmEnableBlurBehindWindow = require('@tabby-gang/windows-blurbehind').DwmEnableBlurBehindWindow
}

export interface WindowOptions {
    hidden?: boolean
}

abstract class GlasstronWindow extends BrowserWindow {
    blurType: string
    abstract setBlur (_: boolean)
}

const macOSVibrancyType: any = process.platform === 'darwin' ? compareVersions(macOSRelease().version || '0.0', '10.14', '>=') ? 'fullscreen-ui' : 'dark' : null

const activityIcon = nativeImage.createFromPath(`${app.getAppPath()}/assets/activity.png`)

export class Window {
    ready: Promise<void>
    isMainWindow = false
    webContents: WebContents
    private visible = new Subject<boolean>()
    private closed = new Subject<void>()
    private window?: GlasstronWindow
    private windowConfig: ElectronConfig
    private windowBounds?: Rectangle
    private closing = false
    private lastVibrancy: { enabled: boolean, type?: string } | null = null
    private disableVibrancyWhileDragging = false
    private isFluentVibrancy = false
    private dockHidden = false
    private chrome: WindowChromeUpdates

    get visible$ (): Observable<boolean> { return this.visible }
    get closed$ (): Observable<void> { return this.closed }

    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
    constructor (private application: Application, private configStore: any, options?: WindowOptions) {
        options = options ?? {}

        this.windowConfig = new ElectronConfig({ name: 'window' })
        this.windowBounds = this.windowConfig.get('windowBoundaries')

        const maximized = this.windowConfig.get('maximized')
        const bwOptions: BrowserWindowConstructorOptions = {
            width: 800,
            height: 600,
            title: 'GlanceTerm',
            minWidth: 400,
            minHeight: 300,
            webPreferences: {
                nodeIntegration: true,
                preload: path.join(__dirname, 'sentry.js'),
                backgroundThrottling: false,
                contextIsolation: false,
            },
            maximizable: true,
            frame: false,
            show: false,
            backgroundColor: '#00000000',
            acceptFirstMouse: true,
        }

        if (this.windowBounds) {
            Object.assign(bwOptions, this.windowBounds)
            const closestDisplay = screen.getDisplayNearestPoint( { x: this.windowBounds.x, y: this.windowBounds.y } )

            const [left1, top1, right1, bottom1] = [this.windowBounds.x, this.windowBounds.y, this.windowBounds.x + this.windowBounds.width, this.windowBounds.y + this.windowBounds.height]
            const [left2, top2, right2, bottom2] = [closestDisplay.bounds.x, closestDisplay.bounds.y, closestDisplay.bounds.x + closestDisplay.bounds.width, closestDisplay.bounds.y + closestDisplay.bounds.height]

            if ((left2 > right1 || right2 < left1 || top2 > bottom1 || bottom2 < top1) && !maximized) {
                bwOptions.x = closestDisplay.bounds.width / 2 - bwOptions.width / 2
                bwOptions.y = closestDisplay.bounds.height / 2 - bwOptions.height / 2
            }
        }

        if (this.configStore.appearance?.frame === 'native') {
            bwOptions.frame = true
        } else {
            bwOptions.titleBarStyle = 'hidden'
            if (process.platform === 'win32') {
                bwOptions.titleBarOverlay = {
                    color: '#00000000',
                }
            }
        }

        if (process.platform === 'darwin') {
            bwOptions.visualEffectState = 'active'
        }

        if (process.platform === 'darwin') {
            this.window = new BrowserWindow(bwOptions) as GlasstronWindow
        } else {
            this.window = new glasstron.BrowserWindow(bwOptions)
        }

        this.webContents = this.window.webContents

        this.window.webContents.once('did-finish-load', () => {
            if (process.platform === 'darwin') {
                this.window.setVibrancy(macOSVibrancyType)
            } else if (process.platform === 'win32' && this.configStore.appearance?.vibrancy) {
                this.setVibrancy(true)
            }

            this.setDarkMode(this.configStore.appearance?.colorSchemeMode ?? 'dark')

            if (!options.hidden) {
                if (maximized) {
                    this.window.maximize()
                } else {
                    this.window.show()
                }
                this.window.focus()
                this.window.moveTop()
                application.focus()
            }
        })

        this.window.on('blur', () => {
            if (
                (this.configStore.appearance?.dock ?? 'off') !== 'off' &&
                this.configStore.appearance?.dockHideOnBlur &&
                !BrowserWindow.getFocusedWindow()
            ) {
                this.hide()
            }
        })

        enableRemote(this.window.webContents)

        this.window.loadFile(path.join(app.getAppPath(), 'dist', 'index.html'))

        this.window.webContents.setVisualZoomLevelLimits(1, 1)
        this.window.webContents.setZoomFactor(1)
        this.window.webContents.session.setPermissionCheckHandler(() => true)
        this.window.webContents.session.setDevicePermissionHandler(() => true)
        this.window.webContents.session.setSpellCheckerEnabled(false)

        if (process.platform === 'darwin') {
            this.applyTouchBar({ segments: [] })
        } else {
            this.window.setMenu(null)
        }

        this.setupChromeUpdates()
        this.setupWindowManagement()
        this.setupUpdater()

        this.ready = new Promise(resolve => {
            const listener = event => {
                if (event.sender === this.window.webContents) {
                    ipcMain.removeListener('app:ready', listener as any)
                    resolve()
                }
            }
            ipcMain.on('app:ready', listener)
        })
    }

    makeMain (): void {
        this.isMainWindow = true
        this.window.webContents.send('host:became-main-window')
    }

    setVibrancy (enabled: boolean, type?: string, userRequested?: boolean): void {
        if (userRequested ?? true) {
            this.lastVibrancy = { enabled, type }
        }
        if (process.platform === 'win32') {
            if (parseFloat(os.release()) >= 10) {
                this.window.blurType = enabled ? type === 'fluent' ? 'acrylic' : 'blurbehind' : null
                try {
                    this.window.setBlur(enabled)
                    this.isFluentVibrancy = enabled && type === 'fluent'
                } catch (error) {
                    console.error('Failed to set window blur', error)
                }
            } else {
                DwmEnableBlurBehindWindow(this.window.getNativeWindowHandle(), enabled)
            }
        } else if (process.platform === 'linux') {
            this.window.setBackgroundColor(enabled ? '#00000000' : '#131d27')
            this.window.setBlur(enabled)
        } else {
            this.window.setVibrancy(enabled ? macOSVibrancyType : null)
        }
    }

    setDarkMode (mode: string): void {
        if (process.platform === 'darwin') {
            if ('light' === mode ) {
                nativeTheme.themeSource = 'light'
            } else if ('auto' === mode) {
                nativeTheme.themeSource = 'system'
            } else {
                nativeTheme.themeSource = 'dark'
            }
        }
    }

    focus (): void {
        this.window.focus()
    }

    send (event: string, ...args: any[]): void {
        if (!this.window) {
            return
        }
        this.window.webContents.send(event, ...args)
        if (event === 'host:config-change') {
            this.configStore = args[0]
            this.enableDockedWindowStyles(this.isDockedOnTop())
        }
    }

    isDestroyed (): boolean {
        return !this.window || this.window.isDestroyed()
    }

    isFocused (): boolean {
        return this.window.isFocused()
    }

    isVisible (): boolean {
        return this.window.isVisible()
    }

    isDockedOnTop (): boolean {
        return this.isMainWindow && this.configStore.appearance?.dock && this.configStore.appearance?.dock !== 'off' && (this.configStore.appearance?.dockAlwaysOnTop ?? true)
    }

    async hide (): Promise<void> {
        if (process.platform === 'darwin') {
            // Lose focus
            Menu.sendActionToFirstResponder('hide:')
            // Don't disable docked window styles when hiding - keep dock hidden if feature is enabled
            if (this.isDockedOnTop()) {
                // Temporarily disable always-on-top and other properties while hidden
                if (this.window.isAlwaysOnTop()) {
                    this.window.setAlwaysOnTop(false)
                }
            }
        }
        this.window.blur()
        this.window.hide()
    }

    async show (): Promise<void> {
        await this.enableDockedWindowStyles(this.isDockedOnTop())
        this.window.show()
        this.window.focus()
    }

    async present (): Promise<void> {
        await this.show()
        this.window.moveTop()
    }

    passCliArguments (argv: string[], cwd: string, secondInstance: boolean): void {
        const urlArg = argv.find(arg => isTabbyURL(arg))
        if (urlArg) {
            this.send('cli', parseTabbyURL(urlArg, cwd), cwd, secondInstance)
        } else {
            this.send('cli', parseArgs(argv, cwd), cwd, secondInstance)
        }
    }

    private async enableDockedWindowStyles (enabled: boolean) {
        if (process.platform === 'darwin') {
            if (enabled) {
                if (!this.dockHidden) {
                    app.dock.hide()
                    this.dockHidden = true
                }
                this.window.setAlwaysOnTop(true, 'screen-saver', 1)
                if (!this.window.isVisibleOnAllWorkspaces()) {
                    this.window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
                }
                if (this.window.fullScreenable) {
                    this.window.setFullScreenable(false)
                }
            } else {
                if (this.dockHidden) {
                    await app.dock.show()
                    this.dockHidden = false
                }
                if (this.window.isAlwaysOnTop()) {
                    this.window.setAlwaysOnTop(false)
                }
                if (this.window.isVisibleOnAllWorkspaces()) {
                    this.window.setVisibleOnAllWorkspaces(false)
                }
                if (!this.window.fullScreenable) {
                    this.window.setFullScreenable(true)
                }
            }
        }
    }

    private setupWindowManagement () {
        this.window.on('show', () => {
            this.visible.next(true)
            this.send('host:window-shown')
        })

        this.window.on('hide', () => {
            this.visible.next(false)
        })

        const moveSubscription = new Observable<void>(observer => {
            this.window.on('move', () => observer.next())
        }).pipe(debounceTime(250)).subscribe(() => {
            this.send('host:window-moved')
        })

        this.window.on('closed', () => {
            moveSubscription.unsubscribe()
        })

        this.window.on('enter-full-screen', () => this.send('host:window-enter-full-screen'))
        this.window.on('leave-full-screen', () => this.send('host:window-leave-full-screen'))

        this.window.on('maximize', () => this.send('host:window-maximized'))
        this.window.on('unmaximize', () => this.send('host:window-unmaximized'))

        this.window.on('close', event => {
            if (!this.closing) {
                event.preventDefault()
                this.send('host:window-close-request')
                return
            }
            this.windowConfig.set('windowBoundaries', this.windowBounds)
            this.windowConfig.set('maximized', this.window.isMaximized())
        })

        this.window.on('closed', () => {
            this.destroy()
        })

        this.window.on('resize', () => {
            if (!this.window.isMaximized()) {
                this.windowBounds = this.window.getBounds()
            }
        })

        this.window.on('move', () => {
            if (!this.window.isMaximized()) {
                this.windowBounds = this.window.getBounds()
            }
        })

        this.window.on('focus', () => {
            this.send('host:window-focused')
        })

        this.on('ready', () => {
            this.window?.webContents.send('start', {
                config: this.configStore,
                executable: app.getPath('exe'),
                windowID: this.window.id,
                isMainWindow: this.isMainWindow,
                userPluginsPath: this.application.userPluginsPath,
            })
        })

        this.on('window-minimize', () => {
            this.window?.minimize()
        })

        this.on('window-set-bounds', (_, bounds) => {
            this.window?.setBounds(bounds)
        })

        this.on('window-set-always-on-top', (_, flag) => {
            this.window?.setAlwaysOnTop(flag)
        })

        this.on('window-set-vibrancy', (_, enabled, type) => {
            this.setVibrancy(enabled, type)
        })

        this.on('window-set-dark-mode', (_, mode) => {
            this.setDarkMode(mode)
        })

        this.on('window-set-window-controls-color', (_, theme) => {
            if (process.platform === 'win32') {
                const symbolColor: string = theme.foreground
                this.window?.setTitleBarOverlay(
                    {
                        symbolColor: symbolColor,
                        height: 32,
                    },
                )
            }
        })

        this.on('window-set-title', (_, title) => {
            this.chrome.setTitle(title)
        })

        this.on('window-bring-to-front', () => {
            if (this.window?.isMinimized()) {
                this.window.restore()
            }
            this.present()
        })

        this.on('window-close', () => {
            this.closing = true
            this.window.close()
        })

        this.on('window-set-touch-bar', (_, segments, selectedIndex, urgent) => {
            this.chrome.setTouchBar(segments, selectedIndex, urgent)
        })

        this.window.webContents.setWindowOpenHandler(() => {
            return { action: 'deny' }
        })

        ipcMain.on('window-set-disable-vibrancy-while-dragging', (_event, value) => {
            this.disableVibrancyWhileDragging = value && this.configStore.hacks?.disableVibrancyWhileDragging
        })

        let moveEndedTimeout: any = null
        const onBoundsChange = () => {
            if (!this.lastVibrancy?.enabled || !this.disableVibrancyWhileDragging || !this.isFluentVibrancy) {
                return
            }
            this.setVibrancy(false, undefined, false)
            if (moveEndedTimeout) {
                clearTimeout(moveEndedTimeout)
            }
            moveEndedTimeout = setTimeout(() => {
                this.setVibrancy(this.lastVibrancy.enabled, this.lastVibrancy.type)
            }, 50)
        }
        this.window.on('move', onBoundsChange)
        this.window.on('resize', onBoundsChange)

        ipcMain.on('window-set-traffic-light-position', (_event, x, y) => {
            this.window.setWindowButtonPosition({ x, y })
        })

        ipcMain.on('window-set-opacity', (_event, opacity) => {
            this.window.setOpacity(opacity)
        })

        this.on('window-set-progress-bar', (_, value) => {
            this.chrome.setProgressBar(value)
        })
    }

    /**
     * Title, Touch Bar and Dock progress follow what runs in the tabs, which
     * can change them many times a second (a spinner in the terminal title).
     * Every change is a native call on this process's main thread, the same
     * thread that delivers keystrokes, so they are rate-limited here (see
     * WindowChromeUpdates). It is done in the main process so that every
     * caller is covered, including plugins that use these IPC channels.
     */
    private setupChromeUpdates (): void {
        this.chrome = new WindowChromeUpdates({
            setTitle: title => {
                if (!this.window.isDestroyed()) {
                    this.window.setTitle(title)
                }
            },
            setTouchBar: state => this.applyTouchBar(state),
            setProgressBar: value => {
                if (!this.window.isDestroyed()) {
                    this.window.setProgressBar(value, { mode: value < 0 ? 'none' : 'normal' })
                }
            },
        })
        this.window.on('closed', () => this.chrome.dispose())
    }

    /**
     * Installs a new Touch Bar for each change instead of changing the
     * segmented control in place. On macOS 26, setting `segments` or
     * `selectedIndex` on an existing control re-renders SwiftUI-backed chrome
     * whose cost grows with every change (measured: 1.7 ms per change at the
     * start, 22 ms after 6,700 label changes; 2.1 ms to 9.4 ms after 10,900
     * selection changes), while a fresh Touch Bar per change stayed flat at
     * about 0.35 ms over 9,000 changes.
     */
    private applyTouchBar (state: TouchBarState): void {
        if (process.platform !== 'darwin' || this.window.isDestroyed()) {
            return
        }
        const control = new TouchBar.TouchBarSegmentedControl({
            segments: state.segments.map(s => ({
                label: s.label,
                icon: s.hasActivity ? activityIcon : undefined,
            })),
            selectedIndex: state.selectedIndex,
            change: index => this.send('touchbar-selection', index),
        })
        this.window.setTouchBar(new TouchBar({ items: [control] }))
    }

    on (event: string, listener: (...args: any[]) => void): void {
        ipcMain.on(event, (e, ...args) => {
            if (!this.window || e.sender !== this.window.webContents) {
                return
            }
            listener(e, ...args)
        })
    }

    // `autoUpdater` (electron-updater) is a process-global singleton, but
    // setupUpdater() runs in every Window constructor. Without this guard, N
    // windows register N copies of each listener — one update-downloaded then
    // fires N restart prompts, and any one window's quitAndInstall yanks the
    // app out from under the others. Wire the global exactly once.
    private static updaterWired = false

    private setupUpdater () {
        // Only macOS is code-signed and ships a baked update feed (see
        // scripts/build-macos.mjs). On unsigned Windows/Linux there is no
        // app-update.yml, so checks could only ever error — and turning the
        // updater on there without signing would be an unsigned-RCE footgun.
        if (process.platform !== 'darwin') {
            return
        }
        if (Window.updaterWired) {
            return
        }
        Window.updaterWired = true

        // Update the app bundle IN PLACE (write into Contents/) instead of
        // moving the whole .app out of and back into /Applications. The default
        // "move" method writes to the /Applications DIRECTORY (root:admin), which
        // on macOS 15/26 makes Squirrel escalate to a privileged launchd helper
        // — the "add a new helper tool" admin-password prompt that was silently
        // breaking auto-updates (Cancel aborts the update). Direct-contents-write
        // only needs the .app itself writable (it is — user-owned), leaving the
        // parent directory untouched, so the install stays silent. This is the
        // exact key + mechanism Electron's own autoUpdater spec uses to enable it
        // (spec/api-autoupdater-darwin-spec.ts); Squirrel reads it from
        // standardUserDefaults at install time. Only affects updates applied FROM
        // a build that ships this — the running app's Squirrel does the install.
        systemPreferences.setUserDefault('SquirrelMacEnableDirectContentsWrite', 'boolean', true)

        // Did the update staged by the previous run get installed? Squirrel
        // fails silently (ShipIt retries, gives up and relaunches the old
        // version), so compare the version we recorded with what is running.
        const pendingFile = path.join(app.getPath('userData'), 'glanceterm-update-pending.json')
        const outcome = classifyStartup(readPendingInstall(pendingFile), app.getVersion())
        if (outcome.kind === 'installed') {
            appendDebugLog('updater', `update ${outcome.record.version} installed (was ${outcome.record.fromVersion})`)
        } else if (outcome.kind === 'failed') {
            updaterState.previousInstallFailure = outcome.record
            appendDebugLog('updater', `update ${outcome.record.version} staged at ${outcome.record.stagedAt} did NOT install: still on ${app.getVersion()}; it will be downloaded and staged again`, 'WARN')
        }
        // Reported once; a fresh stage writes a new record.
        clearPendingInstall(pendingFile)

        const application = this.application
        autoUpdater.autoDownload = true
        autoUpdater.autoInstallOnAppQuit = true
        // Never silently apply an OLDER build than the one running (rollback /
        // botched-release protection). Explicit because electron-updater can
        // flip this on for some channel configurations.
        autoUpdater.allowDowngrade = false

        // Route lifecycle events to a SINGLE window (focused → main → first) so
        // the user sees exactly one restart prompt no matter how many are open.
        autoUpdater.on('update-available', () => application.sendToActiveWindow('updater:update-available'))
        autoUpdater.on('update-not-available', () => application.sendToActiveWindow('updater:update-not-available'))
        autoUpdater.on('error', err => {
            // A checksum/signature/integrity failure is security-relevant (a
            // possibly tampered feed or artifact) and must be distinguishable
            // from a benign network/404 (offline, or feed not yet published).
            // Classify HERE, where the full Error is intact — `.code`/`.message`
            // are lossy once structured-cloned across IPC. Pass a plain message
            // string + an `integrity` flag.
            const msg = err.message || String(err)
            const integrity = /sha512|checksum|signature|not signed|integrity|tamper/i.test(msg)
            if (updaterState.gate.onError()) {
                // The Squirrel stage failed before ShipIt was ready, so nothing
                // is waiting to install: let the next check retry it.
                appendDebugLog('updater', `staging failed, next check will retry: ${msg}`, 'WARN')
            }
            application.sendToActiveWindow('updater:error', msg, integrity)
        })
        // Track whether an update is actually staged, so a stray
        // `updater:quit-and-install` (any window can send it) is a no-op rather
        // than registering a dangling native listener on each call.
        // The staged version lives in updaterState so the app-menu "Check for
        // Updates…" can tell "ready to install" apart from "still downloading".
        autoUpdater.on('update-downloaded', info => {
            // Closes the gate: from here on, checkForUpdates() would re-run
            // the Squirrel stage (see updateGate.ts) — never do that again in
            // this process.
            updaterState.gate.onUpdateDownloaded(info.version)
            appendDebugLog('updater', `update ${updaterState.stagedVersion} downloaded, handing to Squirrel`)
            // A menu check that is waiting on this download shows its own
            // "Restart now / Later" dialog; don't stack the renderer's on top.
            if (!updaterState.menuWaiting) {
                application.sendToActiveWindow('updater:update-downloaded')
            }
        })

        // App-global actions — register on ipcMain once so ANY window can drive
        // them (not via this.on, which is scoped to one window's sender).
        // checkForUpdates() rethrows after emitting 'error' on a failed feed
        // fetch; swallow the rejection so an offline/404 tick can't become an
        // unhandledRejection — the 'error' event above still reaches the
        // renderer for logging (fail-open).
        // Electron's native updater reports Squirrel's own completion: the
        // update is unpacked, ShipItState.plist written and ShipIt waiting
        // for the quit. Persist what was staged so the next launch can tell
        // whether the install actually happened.
        nativeAutoUpdater.on('update-downloaded', () => {
            const version = updaterState.stagedVersion
            updaterState.gate.onSquirrelReady()
            if (version) {
                writePendingInstall(pendingFile, { version, fromVersion: app.getVersion(), stagedAt: new Date().toISOString() })
                appendDebugLog('updater', `update ${version} staged by Squirrel, installs on quit`)
            }
        })
        ipcMain.on('updater:check-for-updates', () => {
            const decision = updaterState.gate.decideCheck()
            if (decision.kind === 'staged') {
                // Already handed to Squirrel. A real check would re-stage it,
                // deleting the update dir the waiting ShipIt installs from,
                // so answer from state instead. Replaying the two events keeps
                // the renderer's flow (ElectronUpdaterService.check() resolving,
                // AutoUpdateService's once-a-day reminder) exactly as when
                // electron-updater re-emitted them on every check.
                appendDebugLog('updater', `check skipped: ${decision.version} already staged, installs on quit`)
                application.sendToActiveWindow('updater:update-available')
                if (!updaterState.menuWaiting) {
                    application.sendToActiveWindow('updater:update-downloaded')
                }
                return
            }
            void autoUpdater.checkForUpdates().catch(() => { /* surfaced via the 'error' event */ })
        })
        ipcMain.on('updater:quit-and-install', () => {
            if (updaterState.stagedVersion !== null) {
                autoUpdater.quitAndInstall()
            }
        })
    }

    private destroy () {
        this.window = null
        this.closed.next()
        this.visible.complete()
        this.closed.complete()
    }
}
