import * as os from 'os'
import * as path from 'path'
import { app, ipcMain, Notification, shell, webContents, WebContents } from 'electron'

import { PTYManager } from '../pty'
import { promptInWindow } from './approvalWindow'
import { DeviceStore } from './devices'
import { CredentialStore } from './credentials'
import { fetchTailscaleCert } from './network'
import { defaultCaDir, RemoteService } from './remoteService'
import { webAssets } from './webAssets'

export type { RemoteConfig, RemoteState, RemoteStatus } from './remoteService'

/**
 * Electron IPC shim around RemoteService. Inert until a renderer sends
 * `remote:configure` with `enabled: true` (the setting is off by default):
 * until then there is no server, no headless terminal and the PTY layer's
 * observer stays null, so resizes go straight to the PTY as before.
 */
export class RemoteController {
    private service: RemoteService
    private devices: DeviceStore | null = null
    private credentials: CredentialStore | null = null
    private trackedSenders = new Set<number>()
    private lastFocusedWindow: number | null = null

    constructor (ptys: PTYManager, broadcast: (event: string, ...args: any[]) => void) {
        this.service = new RemoteService({
            ptys,
            broadcast,
            // Respects HOME (os.homedir), alongside the other ~/.glanceterm state.
            devices: () => {
                this.devices ??= new DeviceStore(path.join(os.homedir(), '.glanceterm', 'remote-devices.json'))
                return this.devices
            },
            credentials: () => {
                this.credentials ??= new CredentialStore(path.join(os.homedir(), '.glanceterm', 'remote-account.json'))
                return this.credentials
            },
            caDir: defaultCaDir(),
            home: os.homedir(),
            // Never focuses / raises a window: just an IPC message.
            sendToWindow: (id, event, ...args) => {
                const target = id !== null ? webContents.fromId(id) : this.pickWindow()
                if (!target || target.isDestroyed()) {
                    return false
                }
                target.send(event, ...args)
                return true
            },
            notify: (title, body) => {
                if (Notification.isSupported()) {
                    new Notification({ title, body }).show()
                }
            },
            approveDevice: promptInWindow,
            assets: webAssets,
        })
        const svc = this.service
        ipcMain.on('remote:configure', (_e, raw) => {
            svc.configure(raw).catch(() => undefined)
        })
        ipcMain.on('remote:tabs', (e, tabs) => this.onTabs(e.sender, tabs))
        app.on('browser-window-focus', (_e, win) => {
            this.lastFocusedWindow = win.webContents.id
        })
        ipcMain.on('remote:tab-action-result', (_e, result) => {
            try {
                svc.tabActionResult(result)
            } catch { /* ignore */ }
        })
        ipcMain.on('remote:local-input', (_e, ptyId) => {
            try {
                svc.localInput(ptyId)
            } catch { /* activity hint only */ }
        })
        ipcMain.on('remote:seed', (_e, items, seedId) => {
            try {
                svc.seed(items, seedId)
            } catch { /* a bad seed must not throw out of IPC */ }
        })
        ipcMain.handle('remote:status', () => svc.statusFresh())
        ipcMain.handle('remote:refresh-networks', () => svc.refreshNetworks())
        ipcMain.handle('remote:set-password', async (_e, username: unknown, password: unknown) => {
            try {
                const r = await svc.setPassword(String(username ?? ''), String(password ?? ''))
                return { ok: true, message: r.warning ?? undefined, status: r.status }
            } catch (e: any) {
                return { ok: false, message: String(e?.message ?? e), status: svc.status() }
            }
        })
        ipcMain.handle('remote:unlock-login', () => svc.unlockLogin())
        ipcMain.handle('remote:regenerate-ca', () => svc.regenerateCa())
        ipcMain.handle('remote:reveal-ca', () => {
            const ca = svc.status().ca
            if (ca) {
                shell.showItemInFolder(ca.path)
            }
        })
        ipcMain.handle('remote:revoke', (_e, id: string) => svc.revoke(String(id)))
        ipcMain.handle('remote:fetch-cert', async () => {
            const result: { ok: boolean, message: string } = await fetchTailscaleCert()
                .catch((e: any) => ({ ok: false, message: String(e?.message ?? e) }))
            if (result.ok && svc.status().enabled) {
                await svc.restart()
            }
            return { ...result, status: svc.status() }
        })
    }

    /** Most recently focused GlanceTerm window (one that runs the remote
     *  bridge, i.e. has reported tabs), else the first such window. */
    private pickWindow (): WebContents | null {
        const ids = [...this.trackedSenders]
        if (!ids.length) {
            return null
        }
        const id = this.lastFocusedWindow !== null && ids.includes(this.lastFocusedWindow) ? this.lastFocusedWindow : ids[0]
        return webContents.fromId(id) ?? null
    }

    private onTabs (sender: WebContents, tabs: any): void {
        const id = sender.id
        this.service.setTabs(id, tabs)
        if (!this.trackedSenders.has(id)) {
            this.trackedSenders.add(id)
            sender.once('destroyed', () => {
                this.trackedSenders.delete(id)
                this.service.removeTabSource(id)
            })
        }
    }
}
