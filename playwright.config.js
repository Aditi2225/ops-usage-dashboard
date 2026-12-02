// End-to-end tests: real browser against the real server.
//   npm run test:e2e            (first time: npx playwright install chromium)
import { defineConfig, devices } from '@playwright/test';

const PORT = 4398; // the normal app with the sample data
const BROKEN_PORT = 4399; // started with a data file that has no usable rows

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  // Each worker is a full browser; more than a few just makes everything time out on a laptop.
  workers: process.env.CI ? 2 : 4,
  forbidOnly: Boolean(process.env.CI),
  retries: 0, // a flaky test is a bug to fix, not to retry away
  reporter: [['list'], ['html', { open: 'never' }]],
  timeout: 45_000,
  expect: { timeout: 7_000 },
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'desktop',
      testIgnore: /responsive\.spec/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'mobile',
      testMatch: /(responsive|smoke)\.spec/,
      use: { ...devices['Pixel 7'], browserName: 'chromium' },
    },
  ],
  webServer: [
    {
      command: 'node src/server.js',
      env: { PORT: String(PORT) },
      url: `http://localhost:${PORT}/api/health`,
      reuseExistingServer: false,
    },
    {
      command: 'node src/server.js',
      env: { PORT: String(BROKEN_PORT), DATA_FILE: 'e2e/fixtures/wrong-shape.json' },
      url: `http://localhost:${BROKEN_PORT}/api/health`,
      reuseExistingServer: false,
    },
  ],
});

export { BROKEN_PORT };
