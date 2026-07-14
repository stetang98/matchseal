import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'src/renderer/src/test/**/*.test.tsx'],
    setupFiles: ['src/renderer/src/test/setup.ts'],
    testTimeout: 15_000
  }
})
