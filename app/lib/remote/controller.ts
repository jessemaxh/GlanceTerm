import * as os from 'os'
import * as path from 'path'
import { ipcMain, shell, WebContents } from 'electron'

import { PTYManager } from '../pty'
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
            assets: webAssets,
        })
        const svc = this.service
        ipcMain.on('remote:configure', (_e, raw) => void svc.configure(raw))
        ipcMain.on('remote:tabs', (e, tabs) => this.onTabs(e.sender, tabs))
        ipcMain.on('remote:seed', (_e, items) => svc.seed(items))
        ipcMain.handle('remote:status', () => svc.statusFresh())
        ipcMain.handle('remote:set-password', async (_e, username: unknown, password: unknown) => {
            try {
                return { ok: true, status: await svc.setPassword(String(username ?? ''), String(password ?? '')) }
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
            const result = await fetchTailscaleCert()
            if (result.ok && svc.status().enabled) {
                await svc.restart()
            }
            return { ...result, status: svc.status() }
        })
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
