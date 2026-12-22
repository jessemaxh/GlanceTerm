import * as path from 'path'
import { defineConfig } from 'vitest/config'

/**
 * GlanceTerm: unit tests for pure helpers in tabby-terminal (no Angular, no
 * xterm). Layout: `src/__tests__/<topic>.test.ts`.
 *
 * `tabby-core` is aliased to a small stub: CI runs these tests without building
 * the other packages, so the real one can't be resolved there.
 */
export default defineConfig({
    resolve: {
        alias: {
            'tabby-core': path.resolve(__dirname, 'src/__tests__/stubs/tabby-core.ts'),
        },
    },
    test: {
        include: ['src/__tests__/**/*.test.ts'],
        environment: 'node',
    },
})
