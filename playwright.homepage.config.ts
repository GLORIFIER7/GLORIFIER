import { defineConfig } from '@playwright/test';

const localURL = 'http://127.0.0.1:4173';

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'homepage-local.spec.ts',
  timeout: 30_000,
  webServer: {
    command: './node_modules/.bin/vite preview --host 127.0.0.1 --port 4173 --strictPort',
    url: localURL,
    reuseExistingServer: false,
    timeout: 30_000,
  },
  use: {
    baseURL: localURL,
    browserName: 'chromium',
    launchOptions: { executablePath: process.env.HOMEPAGE_CHROMIUM_PATH },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
