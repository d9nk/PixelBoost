import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test',
  testMatch: /e2e\.spec\.mjs/,
  timeout: 180_000,
  fullyParallel: false,
  workers: 3,
  retries: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:8123',
  },
  webServer: {
    command: 'node test/server.mjs 8123',
    url: 'http://localhost:8123/size-report.json',
    reuseExistingServer: true,
    timeout: 15_000,
  },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox', use: { browserName: 'firefox' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
});
