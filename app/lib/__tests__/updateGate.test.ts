import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import {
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
