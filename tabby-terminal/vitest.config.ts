import { defineConfig } from 'vitest/config'

/**
 * GlanceTerm: unit tests for pure helpers in tabby-terminal (no Angular, no
 * xterm). Layout: `src/__tests__/<topic>.test.ts`.
 */
export default defineConfig({
    test: {
        include: ['src/__tests__/**/*.test.ts'],
        environment: 'node',
    },
})
