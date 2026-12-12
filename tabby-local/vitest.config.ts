import * as path from 'path'
import { defineConfig } from 'vitest/config'

/**
 * Vitest config for GlanceTerm's unit tests of tabby-local code (mirrors
 * tabby-plugin-ai-sidebar). Tests live in `src/__tests__/` and stub the
 * Angular / Tabby imports they don't exercise. They are excluded from the
 * typings build (tsconfig.typings.json).
 *
 * tabby-core / tabby-terminal resolve to their built `dist/` entry, which
 * doesn't exist in CI (tests run before any build). Vite must resolve an
 * import before vi.mock can replace it, so point each at its own empty
 * stub (one file per package: a shared file would make both one module,
 * and their mocks would collide). Every test mocks them anyway.
 */
const stub = (name: string) => path.resolve(__dirname, `src/__tests__/stubs/${name}.ts`)

export default defineConfig({
    resolve: {
        alias: {
            'tabby-core': stub('tabby-core'),
            'tabby-terminal': stub('tabby-terminal'),
        },
    },
    test: {
        include: ['src/__tests__/**/*.test.ts'],
        environment: 'node',
        reporters: 'default',
    },
})
