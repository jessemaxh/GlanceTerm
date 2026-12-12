/* eslint-disable @typescript-eslint/no-extraneous-class -- empty classes stand in for DI tokens */
import { describe, it, expect, vi } from 'vitest'

// Stub the Angular / Tabby surface Session touches; only `start()`'s PTY
// acquisition is under test.
vi.mock('tabby-core', () => ({
    HostAppService: class HostAppService {},
    ConfigService: class ConfigService {},
    LogService: class LogService {},
    BOOTSTRAP_DATA: 'BOOTSTRAP_DATA',
    WIN_BUILD_CONPTY_SUPPORTED: 0,
    isWindowsBuild: () => false,
    Platform: { macOS: 'macOS', Windows: 'Windows', Linux: 'Linux' },
}))
vi.mock('tabby-terminal', () => ({
    BaseSession: class BaseSession {
        open = false
        destroyed$ = { subscribe: () => undefined }
        constructor (public logger: unknown) {}
        emitOutput (): void { /* stub */ }
        destroy (): void { /* stub */ }
    },
}))
vi.mock('mz/fs', () => ({ realpath: async (p: string) => p, access: async () => undefined }))
vi.mock('../api', () => ({
    PTYInterface: class PTYInterface {},
    PTYProxy: class PTYProxy {},
}))

/* eslint-disable import/first */
import { HostAppService, ConfigService, LogService, BOOTSTRAP_DATA } from 'tabby-core'
import { PTYInterface } from '../api'
import { Session } from '../session'
/* eslint-enable import/first */

function fakeProxy (id: string) {
    return {
        getID: () => id,
        getTruePID: () => new Promise<number>(() => { /* never settles in tests */ }),
        getPID: async () => 4242,
        getWorkingDirectory: async () => null,
        subscribe: () => undefined,
        unsubscribeAll: () => undefined,
        ackData: () => undefined,
    }
}

function deferred<T> () {
    const box: { resolve: (v: T) => void } = { resolve: () => undefined }
    const promise = new Promise<T>(r => { box.resolve = r })
    return { promise, resolve: (v: T) => box.resolve(v) }
}

function makeSession (pty: { restore: (id: string) => Promise<any>, spawn: (...a: any[]) => Promise<any> }) {
    const tokens = new Map<unknown, unknown>([
        [HostAppService, { platform: 'Linux' }],
        [ConfigService, { store: { terminal: { environment: {}, setComSpec: false, useConPTY: false } } }],
        [LogService, { create: () => ({ info: () => undefined }) }],
        [BOOTSTRAP_DATA, { executable: '/bin/tabby' }],
        [PTYInterface, pty],
    ])
    const injector = { get: (t: unknown) => tokens.get(t) }
    return new Session(injector as any)
}

const baseOptions = {
    command: '/bin/sh',
    args: [],
    cwd: null,
    env: {},
    width: 80,
    height: 24,
    shellType: null,
    pauseAfterExit: false,
    runAsAdministrator: false,
}

describe('Session.ptyOrigin (GlanceTerm auto-resume gate)', () => {
    it('is "restored" when restoreFromPTYID re-attaches to a live pty (window reload)', async () => {
        const spawn = vi.fn()
        const s = makeSession({ restore: async () => fakeProxy('live'), spawn })
        await s.start({ ...baseOptions, restoreFromPTYID: 'live' })
        expect(s.ptyOrigin).toBe('restored')
        expect(spawn).not.toHaveBeenCalled()
    })

    it('is "spawned" when the saved pty is gone and a new shell is spawned (app restart)', async () => {
        const spawn = vi.fn(async () => fakeProxy('fresh'))
        const s = makeSession({ restore: async () => null, spawn })
        await s.start({ ...baseOptions, restoreFromPTYID: 'gone' })
        expect(spawn).toHaveBeenCalledTimes(1)
        expect(s.ptyOrigin).toBe('spawned')
    })

    it('is "spawned" for a brand-new tab with nothing to restore', async () => {
        const s = makeSession({ restore: async () => null, spawn: async () => fakeProxy('new') })
        await s.start({ ...baseOptions, restoreFromPTYID: null })
        expect(s.ptyOrigin).toBe('spawned')
    })

    it('is "pending" until restore settles', async () => {
        const restore = deferred<any>()
        const s = makeSession({ restore: () => restore.promise, spawn: async () => fakeProxy('x') })
        expect(s.ptyOrigin).toBe('pending')
        const started = s.start({ ...baseOptions, restoreFromPTYID: 'live' })
        await Promise.resolve()
        expect(s.ptyOrigin).toBe('pending')
        restore.resolve(fakeProxy('live'))
        await started
        expect(s.ptyOrigin).toBe('restored')
    })

    it('is "pending" until spawn settles', async () => {
        const spawn = deferred<any>()
        const s = makeSession({ restore: async () => null, spawn: () => spawn.promise })
        const started = s.start({ ...baseOptions, restoreFromPTYID: 'gone' })
        await Promise.resolve()
        await Promise.resolve()
        expect(s.ptyOrigin).toBe('pending')
        spawn.resolve(fakeProxy('fresh'))
        await started
        expect(s.ptyOrigin).toBe('spawned')
    })
})
