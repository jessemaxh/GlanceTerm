import { defineConfig } from 'vitest/config'

/**
 * Vitest config for GlanceTerm's unit tests of tabby-local code (mirrors
 * tabby-plugin-ai-sidebar). Tests live in `src/__tests__/` and stub the
 * Angular / Tabby imports they don't exercise. They are excluded from the
 * typings build (tsconfig.typings.json).
 */
export default defineConfig({
    test: {
        include: ['src/__tests__/**/*.test.ts'],
        environment: 'node',
        reporters: 'default',
    },
})
