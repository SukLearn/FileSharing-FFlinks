import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests against an already running stack (default: the local Docker
 * stack on http://127.0.0.1:8080). Admin credentials come from the root .env
 * (BOOTSTRAP_ADMIN_*) or E2E_ADMIN_USER / E2E_ADMIN_PASSWORD.
 */
export default defineConfig({
  testDir: './tests',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } }],
});
