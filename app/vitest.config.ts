/**
 * Vitest config for the Electron main-process tests (app/lib): pure logic
 * (e.g. spinDetector.ts) and in-process integration tests of the
 * remote-access host (lib/remote). Nothing here imports Electron or
 * launches GlanceTerm; servers bind to 127.0.0.1 on an ephemeral port.
 * Tests live in `lib/**\/__tests__/` and are excluded from the main
 * bundle's tsconfig (tsconfig.main.json).
 *
 * Run with `npm test` in app/, or from the repo root with a plugin's copy:
 *   tabby-terminal/node_modules/.bin/vitest run --root app
 *
 * Plain object instead of `defineConfig` so loading this file needs no
 * `vitest/config` import resolvable from app/.
 */
export default {
    test: {
        include: ['lib/**/__tests__/**/*.test.ts'],
        environment: 'node',
        reporters: 'default',
    },
}
