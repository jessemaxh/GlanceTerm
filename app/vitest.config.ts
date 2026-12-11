import { defineConfig } from 'vitest/config'

/**
 * Unit + in-process integration tests for main-process code that doesn't
 * need Electron (currently the remote-access host in lib/remote). Nothing
 * here launches GlanceTerm; servers bind to 127.0.0.1 on an ephemeral port.
 */
export default defineConfig({
    test: {
        include: ['lib/**/__tests__/**/*.test.ts'],
        environment: 'node',
        reporters: 'default',
    },
})
