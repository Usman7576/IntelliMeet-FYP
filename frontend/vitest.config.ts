import { defineConfig } from 'vitest/config'
import path from 'path'

// Unit-test configuration, kept separate from vite.config.ts so the dev-server
// plugins (HTTPS certificates, LAN printing, Tailwind) are not loaded for tests.
export default defineConfig({
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/setup.ts'],
    restoreMocks: true,
  },
})
