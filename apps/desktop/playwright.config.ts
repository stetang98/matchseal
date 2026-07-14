import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  testMatch: 'match-flow.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: 'http://127.0.0.1:4175',
    colorScheme: 'light',
    locale: 'en-US',
    trace: 'retain-on-failure'
  },
  webServer: {
    command: 'npx vite --config vite.e2e.config.ts',
    url: 'http://127.0.0.1:4175',
    reuseExistingServer: false,
    timeout: 30_000
  }
})
