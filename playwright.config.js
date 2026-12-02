// @ts-check
const { defineConfig, devices } = require('@playwright/test');

const PORT = Number(process.env.E2E_PORT || 3199);

module.exports = defineConfig({
  testDir: './e2e',
  // The mock backend holds shared in-memory state that each test resets.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node backend/scripts/mock-server.js',
    url: `http://localhost:${PORT}/health`,
    env: { PORT: String(PORT), MOCK_AI_DELAY_MS: '250', LOG_LEVEL: 'warn', NODE_ENV: 'test' },
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
