import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(import.meta.dirname, 'src/shared'),
      '@renderer': resolve(import.meta.dirname, 'src/renderer'),
      '@main': resolve(import.meta.dirname, 'src/main')
    }
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'jsdom',
          include: ['src/**/*.test.{ts,tsx}', 'tests/unit/**/*.test.{ts,tsx}']
        }
      },
      {
        extends: true,
        test: {
          name: 'integration',
          environment: 'node',
          include: ['tests/integration/**/*.test.ts'],
          // Runs under Electron's Node (ELECTRON_RUN_AS_NODE=1) so the
          // Electron-ABI better-sqlite3 build loads. See package.json.
          pool: 'forks',
          maxWorkers: 1,
          testTimeout: 15000,
          hookTimeout: 30000
        }
      }
    ]
  }
})
