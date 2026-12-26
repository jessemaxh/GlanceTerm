import { app, ipcMain, Menu, Tray, shell, screen, globalShortcut, dialog, MenuItemConstructorOptions, MessageBoxOptions, MessageBoxReturnValue, WebContents, BrowserWindow, powerMonitor } from 'electron'
import { autoUpdater } from 'electron-updater'
import promiseIpc from 'electron-promise-ipc'
import * as remote from '@electron/remote/main'
import { spawnSync } from 'child_process'
import { exec } from 'mz/child_process'
import * as path from 'path'
import * as fs from 'fs'
import { Subject, throttleTime } from 'rxjs'

import { saveConfig } from './config'
import { Window, WindowOptions } from './window'
import { pluginManager } from './pluginManager'
import { PTYManager } from './pty'
import { RemoteController } from './remote/controller'
import { SpinWatchdog } from './spinWatchdog'
import { MainCpuWatchdog } from './mainCpuWatchdog'
import { DockBadge } from './dockBadge'
import { updaterState, waitUntilStaged } from './updaterState'

/* eslint-disable block-scoped-var */

try {
    var wnr = require('windows-native-registry') // eslint-disable-line @typescript-eslint/no-var-requires, no-var
} catch (_) { }

export class Application {
    private tray?: Tray
    private ptyManager = new PTYManager()
    /** Remote browser access. Inert (no server, no observer) until enabled in settings. */
    readonly remoteAccess: RemoteController
    private spinWatchdog = new SpinWatchdog()
    private mainCpuWatchdog = new MainCpuWatchdog()
    private dockBadge = new DockBadge()
    private windows: Window[] = []
    private cachedPlasmaVersion?: [number, number] | null
    private globalHotkey$ = new Subject<void>()
    private quitRequested = false
    private updateMenuCheckRunning = false
    userPluginsPath: string

    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
    constructor (private configStore: any) {
        remote.initialize()
        this.useBuiltinGraphics()
        this.dockBadge.listen()
        this.ptyManager.init(this)
        this.remoteAccess = new RemoteController(this.ptyManager, (event, ...args) => this.broadcast(event, ...args))

        ipcMain.handle('app:save-config', async (event, config) => {
            await saveConfig(config)
            this.spinWatchdog.applyConfigYaml(config)
            this.broadcastExcept('host:config-change', event.sender, config)
        })

        ipcMain.on('app:register-global-hotkey', (_event, specs) => {
            globalShortcut.unregisterAll()
            if (!this.shouldRegisterGlobalHotkeys()) {
                return
            }
            for (const spec of specs) {
                globalShortcut.register(spec, () => this.globalHotkey$.next())
            }
        })

        this.globalHotkey$.pipe(throttleTime(100)).subscribe(() => {
            this.onGlobalHotkey()
        })

        ;(promiseIpc as any).on('plugin-manager:install', (name, version) => {
            return pluginManager.install(this.userPluginsPath, name, version)
        })

        ;(promiseIpc as any).on('plugin-manager:uninstall', (name) => {
            return pluginManager.uninstall(this.userPluginsPath, name)
        })

        ;(promiseIpc as any).on('get-default-mac-shell', async () => {
            try {
                return (await exec(`/usr/bin/dscl . -read /Users/${process.env.LOGNAME} UserShell`))[0].toString().split(' ')[1].trim()
            } catch {
                return '/bin/bash'
            }
        })

        if (process.platform === 'linux') {
            app.commandLine.appendSwitch('no-sandbox')
            if ((this.configStore.appearance?.opacity || 1) !== 1) {
                app.commandLine.appendSwitch('enable-transparent-visuals')
                app.disableHardwareAcceleration()
            }
        }
        if (this.configStore.hacks?.disableGPU) {
            app.commandLine.appendSwitch('disable-gpu')
            app.disableHardwareAcceleration()
        }

        this.userPluginsPath = path.join(
            app.getPath('userData'),
            'plugins',
        )

        if (!fs.existsSync(this.userPluginsPath)) {
            fs.mkdirSync(this.userPluginsPath)
        }

        app.commandLine.appendSwitch('disable-http-cache')
        app.commandLine.appendSwitch('max-active-webgl-contexts', '9000')
        app.commandLine.appendSwitch('lang', 'EN')

        for (const flag of this.configStore.flags || [['force_discrete_gpu', '0']]) {
            app.commandLine.appendSwitch(flag[0], flag[1])
        }

        app.on('before-quit', () => {
            this.quitRequested = true
        })

        app.on('window-all-closed', () => {
            if (this.quitRequested || process.platform !== 'darwin') {
                app.quit()
            }
        })
    }

    init (): void {
        this.mainCpuWatchdog.start()
        powerMonitor.on('suspend', () => this.mainCpuWatchdog.onSuspend())
        powerMonitor.on('resume', () => this.mainCpuWatchdog.onResume())
        screen.on('display-metrics-changed', () => this.broadcast('host:display-metrics-changed'))
        screen.on('display-added', () => this.broadcast('host:displays-changed'))
        screen.on('display-removed', () => this.broadcast('host:displays-changed'))
        this.spinWatchdog.applyConfig(this.configStore)
    }

    async newWindow (options?: WindowOptions): Promise<Window> {
        const window = new Window(this, this.configStore, options)
        this.windows.push(window)
        if (this.windows.length === 1) {
            window.makeMain()
        }
        window.visible$.subscribe(visible => {
            if (visible) {
                this.disableTray()
            } else {
                this.enableTray()
            }
        })
        window.closed$.subscribe(() => {
            this.windows = this.windows.filter(x => x !== window)
            if (!this.windows.some(x => x.isMainWindow)) {
                this.windows[0]?.makeMain()
                this.windows[0]?.present()
            }
        })
        if (process.platform === 'darwin') {
            this.setupMenu()
        }
        await window.ready
        return window
    }

    /** Send to a SINGLE window — focused, else main, else first. For
     *  process-global notifications (e.g. the auto-updater) that must surface
     *  exactly once regardless of how many windows are open. */
    sendToActiveWindow (event: string, ...args: any[]): void {
        // Filter destroyed windows (mirrors `send` above) — a window can be in
        // the list with its webContents torn down between `close` and `closed`,
        // and `webContents.send` on a destroyed window throws.
        const live = this.windows.filter(x => !x.isDestroyed())
        const target = live.find(x => x.isFocused())
            ?? live.find(x => x.isMainWindow)
            ?? live[0]
        target?.send(event, ...args)
    }

    onGlobalHotkey (): void {
        let isPresent = this.windows.some(x => x.isFocused() && x.isVisible())
        const isDockedOnTop = this.windows.some(x => x.isDockedOnTop())
        if (isDockedOnTop) {
            // if docked and on top, hide even if not focused right now
            isPresent = this.windows.some(x => x.isVisible())
        }

        if (isPresent) {
            for (const window of this.windows) {
                window.hide()
            }
        } else {
            for (const window of this.windows) {
                window.present()
            }
        }
    }

    presentAllWindows (): void {
        for (const window of this.windows) {
            window.present()
        }
    }

    broadcast (event: string, ...args: any[]): void {
        for (const window of this.windows) {
            window.send(event, ...args)
        }
    }

    broadcastExcept (event: string, except: WebContents, ...args: any[]): void {
        for (const window of this.windows) {
            if (window.webContents.id !== except.id) {
                window.send(event, ...args)
            }
        }
    }

    async send (event: string, ...args: any[]): Promise<void> {
        if (!this.hasWindows()) {
            await this.newWindow()
        }
        this.windows.filter(w => !w.isDestroyed())[0].send(event, ...args)
    }

    enableTray (): void {
        if (!!this.tray || process.platform === 'linux' || (this.configStore.hideTray ?? false) === true) {
            return
        }

        if (process.platform === 'darwin') {
            this.tray = new Tray(`${app.getAppPath()}/assets/tray-darwinTemplate.png`)
            this.tray.setPressedImage(`${app.getAppPath()}/assets/tray-darwinHighlightTemplate.png`)
        } else {
            this.tray = new Tray(`${app.getAppPath()}/assets/tray.png`)
        }

        this.tray.on('click', () => setTimeout(() => this.focus()))

        const contextMenu = Menu.buildFromTemplate([{
            label: 'Show',
            click: () => this.focus(),
        }])

        if (process.platform !== 'darwin') {
            this.tray.setContextMenu(contextMenu)
        }

        this.tray.setToolTip(`GlanceTerm ${app.getVersion()}`)
    }

    disableTray (): void {
        if (process.platform === 'linux') {
            return
        }
        this.tray?.destroy()
        this.tray = null
    }

    hasWindows (): boolean {
        return !!this.windows.length
    }

    private shouldRegisterGlobalHotkeys (): boolean {
        const hotkeyMode = this.configStore.hacks?.globalHotkey
        if (hotkeyMode != null) {
            return !hotkeyMode
        }

        if (process.platform !== 'linux' || !this.isWaylandSession() || !this.isPlasmaSession()) {
            return true
        }

        const plasmaVersion = this.getPlasmaVersion()
        return plasmaVersion ? this.compareVersions(plasmaVersion, [6, 6]) >= 0 : false
    }

    private isWaylandSession (): boolean {
        return (process.env.XDG_SESSION_TYPE ?? '').toLowerCase() === 'wayland' || !!process.env.WAYLAND_DISPLAY
    }

    private isPlasmaSession (): boolean {
        const sessionInfo = [
            process.env.XDG_CURRENT_DESKTOP,
            process.env.DESKTOP_SESSION,
            process.env.GDMSESSION,
        ].join(':').toLowerCase()

        return process.env.KDE_FULL_SESSION === 'true' || sessionInfo.includes('kde') || sessionInfo.includes('plasma')
    }

    private getPlasmaVersion (): [number, number] | null {
        if (this.cachedPlasmaVersion !== undefined) {
            return this.cachedPlasmaVersion
        }
        try {
            const result = spawnSync('plasmashell', ['--version'], { encoding: 'utf8' })
            const output = result.stdout + result.stderr
            const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output)
            this.cachedPlasmaVersion = match ? [
                parseInt(match[1], 10),
                parseInt(match[2], 10),
            ] : null
        } catch {
            this.cachedPlasmaVersion = null
        }
        return this.cachedPlasmaVersion ?? null
    }

    private compareVersions (a: [number, number], b: [number, number]): number {
        for (let i = 0; i < 2; i++) {
            if (a[i] !== b[i]) {
                return a[i] - b[i]
            }
        }
        return 0
    }

    focus (): void {
        for (const window of this.windows) {
            window.present()
        }
    }

    async handleSecondInstance (argv: string[], cwd: string): Promise<void> {
        if (!this.windows.length) {
            await this.newWindow()
        }
        this.presentAllWindows()
        this.windows[this.windows.length - 1].passCliArguments(argv, cwd, true)
    }

    private useBuiltinGraphics (): void {
        if (process.platform === 'win32') {
            const keyPath = 'SOFTWARE\\Microsoft\\DirectX\\UserGpuPreferences'
            const valueName = app.getPath('exe')
            if (!wnr.getRegistryValue(wnr.HK.CU, keyPath, valueName)) {
                wnr.setRegistryValue(wnr.HK.CU, keyPath, valueName, wnr.REG.SZ, 'GpuPreference=1;')
            }
        }
    }

    /**
     * Manual "Check for Updates…" from the macOS app menu. `autoUpdater` is the
     * process-global electron-updater singleton wired in window.ts (autoDownload
     * + autoInstallOnAppQuit). checkForUpdates() resolves after the version
     * check, BEFORE the download is staged, so the dialog must not stop there:
     *
     *   - already staged (updaterState.gate) → "ready" dialog with
     *     Restart now / Later, right away, WITHOUT a new check (a check would
     *     re-stage and break the pending install, see updateGate.ts);
     *   - still downloading → say so (non-blocking), wait for Squirrel to stage
     *     it, then show the same "ready" dialog;
     *   - no newer version → "up to date".
     *
     * A manual check always gets an answer (unlike the silent background
     * check). Errors, including a dev/unpackaged build or an unreachable feed,
     * surface as a plain error dialog, never an unhandled rejection.
     */
    private async checkForUpdatesFromMenu (): Promise<void> {
        if (this.updateMenuCheckRunning) {
            return
        }
        this.updateMenuCheckRunning = true
        try {
            const decision = updaterState.gate.decideCheck()
            if (decision.kind === 'staged') {
                // Already handed to Squirrel: a new check would re-stage it and
                // delete the update the waiting ShipIt installs from (see
                // updateGate.ts). Just offer the restart.
                await this.offerUpdateRestart(decision.version)
                return
            }
            const result = await autoUpdater.checkForUpdates()
            const version = result?.updateInfo.version
            if (!result?.downloadPromise || !version) {
                await this.showUpdateDialog({
                    type: 'info',
                    message: 'GlanceTerm is up to date',
                    detail: `You're on the latest version (${app.getVersion()}).`,
                    buttons: ['OK'],
                    defaultId: 0,
                })
                return
            }
            // The download promise rejects through the 'error' path too;
            // swallow it here so it can't become an unhandled rejection.
            result.downloadPromise.catch(() => null)
            if (updaterState.stagedVersion !== version) {
                updaterState.menuWaiting = true
                const notice = new AbortController()
                try {
                    this.showUpdateDialog({
                        type: 'info',
                        message: `Downloading GlanceTerm ${version}…`,
                        detail: 'You can keep working. GlanceTerm will ask you to restart once the update is ready.',
                        buttons: ['OK'],
                        defaultId: 0,
                        signal: notice.signal,
                    }).catch(() => null)
                    await waitUntilStaged(version, 15 * 60_000)
                } finally {
                    // Make room for the next dialog on the same window.
                    notice.abort()
                    updaterState.menuWaiting = false
                }
            }
            await this.offerUpdateRestart(version)
        } catch (err) {
            await this.showUpdateDialog({
                type: 'error',
                message: 'Could not update GlanceTerm',
                detail: err instanceof Error ? err.message : String(err),
                buttons: ['OK'],
                defaultId: 0,
            })
        } finally {
            this.updateMenuCheckRunning = false
        }
    }

    /** The "ready to install" dialog: Restart now / Later. */
    private async offerUpdateRestart (version: string): Promise<void> {
        const failed = updaterState.previousInstallFailure
        // After a silent failed install, say so: the user may think they
        // already updated.
        const retryNote = failed && failed.version === version
            ? ` The last attempt to install ${version} did not finish, so GlanceTerm is still on ${app.getVersion()}; this retries it.`
            : ''
        const r = await this.showUpdateDialog({
            type: 'info',
            message: `GlanceTerm ${version} is ready to install`,
            detail: `Restart now to update. If you choose Later, it installs automatically the next time you quit GlanceTerm.${retryNote}`,
            buttons: ['Restart now', 'Later'],
            defaultId: 0,
            cancelId: 1,
        })
        if (r.response === 0) {
            this.quitRequested = true
            autoUpdater.quitAndInstall()
        }
    }

    /**
     * Attached to a window, never free-standing: without a parent, macOS runs
     * a message box synchronously, which stops the main process and with it
     * every terminal until it is answered.
     */
    private showUpdateDialog (options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
        // Not resizable = the remote-access approval window; it goes away.
        const usable = BrowserWindow.getAllWindows().filter(w => w.isVisible() && !w.isMinimized() && w.isResizable())
        const parent = usable.find(w => w.isFocused()) ?? usable[0] as BrowserWindow | undefined
        return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)
    }

    private setupMenu () {
        const template: MenuItemConstructorOptions[] = [
            {
                label: 'Application',
                submenu: [
                    { role: 'about', label: 'About GlanceTerm' },
                    {
                        label: 'Check for Updates…',
                        click: () => { void this.checkForUpdatesFromMenu() },
                    },
                    { type: 'separator' },
                    {
                        label: 'Preferences',
                        accelerator: 'Cmd+,',
                        click: async () => {
                            if (!this.hasWindows()) {
                                await this.newWindow()
                            }
                            this.windows[0].send('host:preferences-menu')
                        },
                    },
                    { type: 'separator' },
                    { role: 'services', submenu: [] },
                    { type: 'separator' },
                    { role: 'hide' },
                    { role: 'hideOthers' },
                    { role: 'unhide' },
                    { type: 'separator' },
                    {
                        label: 'Quit',
                        accelerator: 'Cmd+Q',
                        click: () => {
                            this.quitRequested = true
                            app.quit()
                        },
                    },
                ],
            },
            {
                label: 'File',
                submenu: [
                    {
                        label: 'New Window',
                        // ⌘N is already handled by the renderer hotkey
                        // (tabby-electron `new-window`). Show the shortcut here
                        // for discoverability but DON'T re-register it, so a
                        // single ⌘N opens exactly one window.
                        accelerator: 'CmdOrCtrl+N',
                        registerAccelerator: false,
                        click: async () => {
                            await this.newWindow()
                        },
                    },
                    {
                        label: 'New Tab',
                        // No renderer hotkey claims ⌘T, so the menu owns it and
                        // routes to the focused window (mirrors the "+" toolbar
                        // button: profile selector → launch).
                        accelerator: 'CmdOrCtrl+T',
                        click: () => {
                            BrowserWindow.getFocusedWindow()?.webContents.send('host:command', 'new-tab')
                        },
                    },
                    { type: 'separator' },
                    {
                        label: 'Close Tab',
                        // ⌘W is already the renderer close-tab hotkey — show it
                        // but DON'T re-register, so a single ⌘W closes one tab.
                        // The click still works for mouse users.
                        accelerator: 'CmdOrCtrl+W',
                        registerAccelerator: false,
                        click: () => {
                            BrowserWindow.getFocusedWindow()?.webContents.send('host:command', 'close-tab')
                        },
                    },
                    {
                        // ⇧⌘W, not ⌘W (which closes a tab). `role: 'close'`
                        // targets the focused window automatically.
                        role: 'close',
                        label: 'Close Window',
                        accelerator: 'Shift+CmdOrCtrl+W',
                    },
                ],
            },
            {
                label: 'Edit',
                submenu: [
                    { role: 'undo' },
                    { role: 'redo' },
                    { type: 'separator' },
                    { role: 'cut' },
                    { role: 'copy' },
                    { role: 'paste' },
                    { role: 'pasteAndMatchStyle' },
                    { role: 'delete' },
                    { role: 'selectAll' },
                ],
            },
            {
                label: 'View',
                submenu: [
                    { role: 'toggleDevTools' },
                    { type: 'separator' },
                    { role: 'togglefullscreen' },
                ],
            },
            {
                role: 'window',
                submenu: [
                    { role: 'minimize' },
                    { role: 'zoom' },
                    { type: 'separator' },
                    { role: 'front' },
                ],
            },
            {
                role: 'help',
                submenu: [
                    {
                        label: 'Website',
                        click () {
                            shell.openExternal('https://github.com/jessemaxh/glanceterm')
                        },
                    },
                ],
            },
        ]

        if (process.env.TABBY_DEV) {
            template[2].submenu['unshift']({ role: 'reload' })
        }

        Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    }
}
