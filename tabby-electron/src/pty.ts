import { execFile } from 'child_process'
import * as fs from 'fs/promises'
import * as psNode from 'ps-node'
import { ipcRenderer } from 'electron'
import { ChildProcess, PTYInterface, PTYProxy } from 'tabby-local'
import { getWorkingDirectoryFromPID } from 'native-process-working-directory'
import { darwinProcessName, isProcessAlive, parseProcCmdline, pickTruePid, splitPsArgs, TruePidLatch } from './truePid'

/* eslint-disable block-scoped-var */

try {
    var macOSNativeProcessList = require('macos-native-processlist')  // eslint-disable-line @typescript-eslint/no-var-requires, no-var
} catch { }

try {
    var windowsProcessTree = require('@tabby-gang/windows-process-tree')  // eslint-disable-line @typescript-eslint/no-var-requires, no-var
} catch { }

export class ElectronPTYInterface extends PTYInterface {
    async spawn (...options: any[]): Promise<PTYProxy> {
        const id = ipcRenderer.sendSync('pty:spawn', ...options)
        return new ElectronPTYProxy(id)
    }

    async restore (id: string): Promise<ElectronPTYProxy|null> {
        if (ipcRenderer.sendSync('pty:exists', id)) {
            return new ElectronPTYProxy(id)
        }
        return null
    }
}

// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class ElectronPTYProxy extends PTYProxy {
    private subscriptions: Map<string, any> = new Map()
    private truePID: TruePidLatch

    constructor (
        private id: string,
    ) {
        super()
        // GlanceTerm: only skip launcher processes between the PTY and the real
        // shell; never descend into a program the shell runs, and re-walk if
        // the latched process dies. See truePid.ts.
        this.truePID = new TruePidLatch({
            ptyPid: () => this.getPID(),
            ptyExists: () => !!ipcRenderer.sendSync('pty:exists', this.id),
            walk: async root => pickTruePid(
                root,
                await this.getProcessName(root).catch(() => null),
                p => this.getChildProcessesInternal(p),
                process.platform,
                { argvOf: p => this.getProcessArgv(p) },
            ),
            isAlive: pid => isProcessAlive(pid),
        }, 2000)
    }

    getID (): string {
        return this.id
    }

    getTruePID (): Promise<number> {
        return this.truePID.get()
    }

    async getPID (): Promise<number> {
        return ipcRenderer.sendSync('pty:get-pid', this.id)
    }

    subscribe (event: string, handler: (..._: any[]) => void): void {
        const key = `pty:${this.id}:${event}`
        const newHandler = (_event, ...args) => handler(...args)
        this.subscriptions.set(key, newHandler)
        ipcRenderer.on(key, newHandler)
    }

    ackData (length: number): void {
        ipcRenderer.send('pty:ack-data', this.id, length)
    }

    unsubscribeAll (): void {
        for (const k of this.subscriptions.keys()) {
            ipcRenderer.off(k, this.subscriptions.get(k))
        }
    }

    async resize (columns: number, rows: number): Promise<void> {
        ipcRenderer.send('pty:resize', this.id, columns, rows)
    }

    async write (data: Buffer): Promise<void> {
        ipcRenderer.send('pty:write', this.id, data)
    }

    async kill (signal?: string): Promise<void> {
        ipcRenderer.send('pty:kill', this.id, signal)
    }

    async getChildProcesses (): Promise<ChildProcess[]> {
        return this.getChildProcessesInternal(await this.getTruePID())
    }

    async getChildProcessesInternal (truePID: number): Promise<ChildProcess[]> {
        if (process.platform === 'darwin') {
            const processes = await macOSNativeProcessList.getProcessList()
            // GlanceTerm: name from the executable path; proc_name() returns
            // garbage for other users' processes (see darwinProcessName).
            return processes.filter(x => x.ppid === truePID).map(p => ({
                pid: p.pid,
                ppid: p.ppid,
                command: darwinProcessName(p),
            }))
        }
        if (process.platform === 'win32') {
            return new Promise<ChildProcess[]>(resolve => {
                windowsProcessTree.getProcessTree(truePID, tree => {
                    resolve(tree ? tree.children.map(child => ({
                        pid: child.pid,
                        ppid: tree.pid,
                        command: child.name,
                    })) : [])
                })
            })
        }
        return new Promise<ChildProcess[]>((resolve, reject) => {
            psNode.lookup({ ppid: truePID }, (err, processes) => {
                if (err) {
                    reject(err)
                    return
                }
                // GlanceTerm: ps-node's ppid filter is an unanchored RegExp
                // (ppid 123 also matches 1234) and its fields are strings.
                resolve((processes as any[])
                    .map(p => ({ ...p, pid: Number(p.pid), ppid: Number(p.ppid) }))
                    .filter(p => p.ppid === truePID) as ChildProcess[])
            })
        })
    }

    /** Process name of `pid` (no path), or null when it can't be read. */
    async getProcessName (pid: number): Promise<string|null> {
        if (process.platform === 'darwin') {
            const processes = await macOSNativeProcessList.getProcessList()
            const p = processes.find(x => x.pid === pid)
            return p ? darwinProcessName(p) : null
        }
        if (process.platform === 'win32') {
            return new Promise<string|null>(resolve => {
                windowsProcessTree.getProcessTree(pid, tree => resolve(tree?.name ?? null))
            })
        }
        return (await fs.readFile(`/proc/${pid}/comm`, 'utf-8')).trim() || null
    }

    /** argv of `pid` (POSIX), or null when it can't be read. */
    async getProcessArgv (pid: number): Promise<string[]|null> {
        if (process.platform === 'win32') {
            return null
        }
        if (process.platform === 'linux') {
            return parseProcCmdline(await fs.readFile(`/proc/${pid}/cmdline`, 'utf-8'))
        }
        // macOS: one `ps` per walk step that needs it (rare).
        const out = await new Promise<string>((resolve, reject) => {
            execFile('ps', ['-o', 'args=', '-p', String(pid)], { timeout: 1000 }, (err, stdout) => err ? reject(err) : resolve(stdout))
        })
        const processes = await macOSNativeProcessList.getProcessList()
        const exePath: string|null = processes.find(x => x.pid === pid)?.path ?? null
        const argv = splitPsArgs(out, exePath?.startsWith('/') ? exePath : null)
        return argv.length ? argv : null
    }

    async getWorkingDirectory (): Promise<string|null> {
        return getWorkingDirectoryFromPID(await this.getTruePID())
    }

}
