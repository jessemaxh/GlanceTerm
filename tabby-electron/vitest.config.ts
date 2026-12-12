import { defineConfig } from 'vitest/config'

/**
 * Vitest config for GlanceTerm's unit tests of tabby-electron code (mirrors
 * tabby-local). Tests live in `src/__tests__/` and only import pure modules
 * (no electron / native addons). They are excluded from the production
 * webpack and typings builds (tsconfig.json, tsconfig.typings.json).
 */
export default defineConfig({
    test: {
        include: ['src/__tests__/**/*.test.ts'],
        environment: 'node',
        reporters: 'default',
    },
})
