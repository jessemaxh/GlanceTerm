import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import {
    UpdateCoordinator,
    CheckResultLike,
    readLogTail,
    UpdateGate,
    classifyStartup,
    compareVersions,
    readPendingInstall,
    writePendingInstall,
    clearPendingInstall,
    PendingInstallRecord,
} from '../updateGate'

describe('compareVersions', () => {
    it('orders numeric parts numerically, not lexically', () => {
        expect(compareVersions('0.3.27', '0.3.25')).toBeGreaterThan(0)
        expect(compareVersions('0.3.9', '0.3.10')).toBeLessThan(0)
        expect(compareVersions('1.0.0', '0.99.99')).toBeGreaterThan(0)
    })

    it('treats equal versions (and a leading v / missing parts) as equal', () => {
        expect(compareVersions('0.3.27', '0.3.27')).toBe(0)
        expect(compareVersions('v0.3.27', '0.3.27')).toBe(0)
        expect(compareVersions('1.2', '1.2.0')).toBe(0)
    })

    it('sorts a pre-release before its release', () => {
        expect(compareVersions('0.4.0-dev.gabc', '0.4.0')).toBeLessThan(0)
        expect(compareVersions('0.4.0', '0.4.0-dev.gabc')).toBeGreaterThan(0)
        expect(compareVersions('0.4.0-dev.gabc', '0.3.27')).toBeGreaterThan(0)
    })
})

describe('UpdateGate', () => {
    let gate = new UpdateGate()
    beforeEach(() => {
        gate = new UpdateGate()
    })

    it('allows checks while nothing is staged', () => {
        expect(gate.decideCheck()).toEqual({ kind: 'check' })
        expect(gate.stagedVersion).toBeNull()
    })

    it('blocks every further check once an update is handed to Squirrel', () => {
        gate.onUpdateDownloaded('0.3.27')
        // The 6-hourly ticks that used to re-stage (and prune the dir the
        // waiting ShipIt installs from) now never reach checkForUpdates().
        for (let i = 0; i < 6; i++) {
            expect(gate.decideCheck()).toEqual({ kind: 'staged', version: '0.3.27' })
        }
        gate.onSquirrelReady()
        expect(gate.decideCheck()).toEqual({ kind: 'staged', version: '0.3.27' })
        expect(gate.squirrelReady).toBe(true)
    })

    it('reopens when the Squirrel stage errors before ShipIt is ready', () => {
        gate.onUpdateDownloaded('0.3.27')
        expect(gate.onError()).toBe(true)
        expect(gate.decideCheck()).toEqual({ kind: 'check' })
    })

    it('stays closed on errors after Squirrel is ready', () => {
        gate.onUpdateDownloaded('0.3.27')
        gate.onSquirrelReady()
        expect(gate.onError()).toBe(false)
        expect(gate.decideCheck()).toEqual({ kind: 'staged', version: '0.3.27' })
    })

    it('ignores check errors while nothing is staged', () => {
        expect(gate.onError()).toBe(false)
        expect(gate.decideCheck()).toEqual({ kind: 'check' })
    })

    it('ignores a native ready signal with nothing handed off', () => {
        gate.onSquirrelReady()
        expect(gate.squirrelReady).toBe(false)
        expect(gate.decideCheck()).toEqual({ kind: 'check' })
    })

    it('records a version-less download as "unknown" rather than staying open', () => {
        gate.onUpdateDownloaded('')
        expect(gate.decideCheck()).toEqual({ kind: 'staged', version: 'unknown' })
    })
})

describe('classifyStartup', () => {
    const record: PendingInstallRecord = { version: '0.3.27', fromVersion: '0.3.25', stagedAt: '2026-12-26T03:57:51.000Z' }

    it('reports nothing without a record', () => {
        expect(classifyStartup(null, '0.3.25')).toEqual({ kind: 'none' })
    })

    it('reports a failed install when still on an older version (the 2026-12-26 case)', () => {
        expect(classifyStartup(record, '0.3.25')).toEqual({ kind: 'failed', record })
    })

    it('reports unknown, not failed, after a manual install of some other version', () => {
        expect(classifyStartup(record, '0.3.20').kind).toBe('unknown')
        expect(classifyStartup(record, '0.3.26').kind).toBe('unknown')
    })

    it('reports success when running the staged version or newer', () => {
        expect(classifyStartup(record, '0.3.27')).toEqual({ kind: 'installed', record })
        expect(classifyStartup(record, '0.3.28')).toEqual({ kind: 'installed', record })
    })
})

describe('pending-install record file', () => {
    let dir = ''
    let file = ''
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-update-gate-'))
        file = path.join(dir, 'glanceterm-update-pending.json')
    })
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

    it('round-trips and clears', () => {
        const record: PendingInstallRecord = { version: '0.3.27', fromVersion: '0.3.25', stagedAt: 'x' }
        writePendingInstall(file, record)
        expect(readPendingInstall(file)).toEqual(record)
        clearPendingInstall(file)
        expect(readPendingInstall(file)).toBeNull()
        clearPendingInstall(file) // missing file: no throw
    })

    it('treats malformed content as no record', () => {
        fs.writeFileSync(file, '{not json')
        expect(readPendingInstall(file)).toBeNull()
        fs.writeFileSync(file, JSON.stringify({ version: '', fromVersion: '0.3.25', stagedAt: 'x' }))
        expect(readPendingInstall(file)).toBeNull()
    })

    it('never throws on an unwritable path', () => {
        expect(() => writePendingInstall(path.join(dir, 'no', 'such', 'dir', 'f.json'), { version: '1', fromVersion: '0', stagedAt: 'x' })).not.toThrow()
    })
})

describe('readLogTail', () => {
    let dir = ''
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-log-tail-'))
    })
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

    it('returns the last non-empty lines', () => {
        const f = path.join(dir, 'log')
        fs.writeFileSync(f, 'a\nb\n\nc\nd\n')
        expect(readLogTail(f, 2)).toEqual(['c', 'd'])
    })

    it('drops a line cut by the byte window', () => {
        const f = path.join(dir, 'log')
        fs.writeFileSync(f, 'x'.repeat(100) + '\nlast\n')
        expect(readLogTail(f, 5, 10)).toEqual(['last'])
    })

    it('returns [] for a missing file', () => {
        expect(readLogTail(path.join(dir, 'nope'), 3)).toEqual([])
    })
})

/** A fake electron-updater with controllable check / download promises. */
function harness () {
    const calls = { check: 0, download: 0 }
    const checks: { resolve: (r: CheckResultLike | null) => void, reject: (e: Error) => void }[] = []
    const records: PendingInstallRecord[] = []
    const notified: string[] = []
    const logs: string[] = []
    const c = new UpdateCoordinator({
        checkForUpdates: () => {
            calls.check++
            return new Promise((resolve, reject) => checks.push({ resolve, reject }))
        },
        downloadUpdate: () => {
            calls.download++
            return new Promise(() => undefined)
        },
        currentVersion: () => '0.3.25',
        writeRecord: r => records.push(r),
        log: m => logs.push(m),
        notifyRenderer: e => notified.push(e),
        now: () => new Date('2026-12-26T00:00:00.000Z'),
    })
    const available = (version: string): CheckResultLike => ({ isUpdateAvailable: true, updateInfo: { version } })
    const flush = () => new Promise(r => setTimeout(r, 0))
    return { c, calls, checks, records, notified, logs, available, flush }
}

describe('UpdateCoordinator', () => {
    it('downloads when an update is available and nothing is staged', async () => {
        const h = harness()
        const p = h.c.check()
        h.checks[0].resolve(h.available('0.3.27'))
        expect(await p).toEqual({ kind: 'update', version: '0.3.27' })
        expect(h.calls.download).toBe(1)
    })

    it('reports none (and does not download) when up to date', async () => {
        const h = harness()
        const p = h.c.check()
        h.checks[0].resolve({ isUpdateAvailable: false, updateInfo: { version: '0.3.25' } })
        expect(await p).toEqual({ kind: 'none' })
        expect(h.calls.download).toBe(0)
    })

    it('joins an in-flight check instead of starting another (startup double check)', async () => {
        const h = harness()
        const a = h.c.check()
        const b = h.c.check()
        expect(h.calls.check).toBe(1)
        h.checks[0].resolve(h.available('0.3.27'))
        expect(await a).toEqual(await b)
        expect(h.calls.download).toBe(1)
    })

    it('does not download when another stage was handed off during the version check (review #1 race)', async () => {
        const h = harness()
        // Check A finished its version check and is downloading.
        const a = h.c.check()
        h.checks[0].resolve(h.available('0.3.27'))
        await a
        // Check B starts while the gate is still open...
        const b = h.c.check()
        expect(h.calls.check).toBe(2)
        // ...and A hands off to Squirrel before B's feed fetch returns.
        h.c.onUpdateDownloaded('0.3.27')
        h.checks[1].resolve(h.available('0.3.27'))
        expect(await b).toEqual({ kind: 'update', version: '0.3.27' })
        expect(h.calls.download).toBe(1)
    })

    it('never checks again once handed off', async () => {
        const h = harness()
        h.c.onUpdateDownloaded('0.3.27')
        expect(await h.c.check()).toEqual({ kind: 'update', version: '0.3.27' })
        h.c.rendererCheck()
        expect(h.calls.check).toBe(0)
    })

    it('renderer check while Squirrel is still staging: replays available only, no restart prompt', () => {
        const h = harness()
        h.c.onUpdateDownloaded('0.3.27')
        h.c.rendererCheck()
        expect(h.notified).toEqual(['updater:update-available'])
        expect(h.calls.check).toBe(0)
    })

    it('announces "downloaded" and writes the record only when Squirrel is ready', () => {
        const h = harness()
        h.c.onUpdateDownloaded('0.3.27')
        expect(h.notified).toEqual([])
        expect(h.c.isReady()).toBe(false)
        h.c.onSquirrelReady()
        expect(h.c.isReady('0.3.27')).toBe(true)
        expect(h.notified).toEqual(['updater:update-downloaded'])
        expect(h.records).toEqual([{ version: '0.3.27', fromVersion: '0.3.25', stagedAt: '2026-12-26T00:00:00.000Z' }])
    })

    it('renderer check after Squirrel is ready replays both events', () => {
        const h = harness()
        h.c.onUpdateDownloaded('0.3.27')
        h.c.onSquirrelReady()
        h.notified.length = 0
        h.c.rendererCheck()
        expect(h.notified).toEqual(['updater:update-available', 'updater:update-downloaded'])
    })

    it('holds the renderer prompt back while a menu check is waiting', () => {
        const h = harness()
        h.c.menuWaiting = true
        h.c.onUpdateDownloaded('0.3.27')
        h.c.onSquirrelReady()
        expect(h.notified).toEqual([])
    })

    it('ignores a native ready signal with nothing handed off (no record)', () => {
        const h = harness()
        h.c.onSquirrelReady()
        expect(h.records).toEqual([])
        expect(h.notified).toEqual([])
    })

    it('a stage error before ready reopens the gate, writes nothing, and the next check runs', async () => {
        const h = harness()
        h.c.onUpdateDownloaded('0.3.27')
        h.c.onError('Squirrel: could not unpack')
        expect(h.c.stagedVersion).toBeNull()
        expect(h.records).toEqual([])
        expect(h.notified).toEqual([])
        const p = h.c.check()
        expect(h.calls.check).toBe(1)
        h.checks[0].resolve(h.available('0.3.27'))
        await p
        expect(h.calls.download).toBe(1)
    })

    it('an error after ready keeps the gate closed', () => {
        const h = harness()
        h.c.onUpdateDownloaded('0.3.27')
        h.c.onSquirrelReady()
        h.c.onError('late')
        expect(h.c.isReady('0.3.27')).toBe(true)
    })

    describe('waitUntilReady', () => {
        afterEach(() => vi.useRealTimers())

        it('resolves immediately when ready', async () => {
            const h = harness()
            h.c.onUpdateDownloaded('0.3.27')
            h.c.onSquirrelReady()
            await expect(h.c.waitUntilReady('0.3.27', 1000)).resolves.toBeUndefined()
        })

        it('resolves on Squirrel ready, not on the electron-updater hand-off', async () => {
            const h = harness()
            let done = false
            const p = h.c.waitUntilReady('0.3.27', 60_000).then(() => {
                done = true
            })
            h.c.onUpdateDownloaded('0.3.27')
            await h.flush()
            expect(done).toBe(false)
            h.c.onSquirrelReady()
            await p
            expect(done).toBe(true)
        })

        it('rejects when the stage fails', async () => {
            const h = harness()
            const p = h.c.waitUntilReady('0.3.27', 60_000)
            h.c.onUpdateDownloaded('0.3.27')
            h.c.onError('boom')
            await expect(p).rejects.toThrow('boom')
        })

        it('rejects on timeout', async () => {
            vi.useFakeTimers()
            const h = harness()
            const p = h.c.waitUntilReady('0.3.27', 1000)
            vi.advanceTimersByTime(1001)
            await expect(p).rejects.toThrow(/longer than expected/)
        })
    })
})
