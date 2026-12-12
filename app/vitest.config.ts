/**
 * Vitest config for the Electron main-process unit tests (app/lib). Pure
 * logic only (e.g. spinDetector.ts); nothing here imports Electron.
 * Tests live in `lib/__tests__/` and are excluded from the main bundle's
 * tsconfig (tsconfig.main.json).
 *
 * app/ has no vitest of its own (it would end up in the app's dependency
 * install); run it with a plugin's copy from the repo root:
 *   tabby-terminal/node_modules/.bin/vitest run --root app
 *
 * Plain object instead of `defineConfig` so loading this file needs no
 * `vitest/config` import resolvable from app/.
 */
export default {
    test: {
        include: ['lib/__tests__/**/*.test.ts'],
        environment: 'node',
        reporters: 'default',
    },
}
