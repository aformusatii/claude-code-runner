import { defineConfig, devices } from '@playwright/test';

export const E2E_TOKEN = 'e2e-token-0123456789';
const PORT = 3200;

export default defineConfig({
  testDir: '.',
  // Tests share one database, so they run one at a time.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  // One retry absorbs a genuinely flaky browser test; failOnFlakyTests keeps it
  // visible instead of letting a test that only passes on retry stay green.
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  // `github` annotates the failing line in the PR; `list` stays readable in logs.
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    // The service worker is tested on purpose in pwa.spec.ts; elsewhere it is
    // blocked so cached files can never hide a real failure.
    serviceWorkers: 'block',
  },
  // The key flows run at all three required widths.
  projects: [
    {
      name: 'mobile',
      testIgnore: /pwa\.spec/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 360, height: 780 }, hasTouch: true },
    },
    {
      name: 'tablet',
      testIgnore: /pwa\.spec/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 768, height: 1024 }, hasTouch: true },
    },
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } } },
  ],
  // Tests run against the PRODUCTION build: the same single-port server,
  // static files and service worker that Docker ships. The server is the
  // e2e entry, which is the only place the fake Claude is reachable.
  webServer: {
    command: `rm -f data/e2e.db data/e2e.db-wal data/e2e.db-shm && npm run build && node e2e/server.ts`,
    cwd: '..',
    url: `http://localhost:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
