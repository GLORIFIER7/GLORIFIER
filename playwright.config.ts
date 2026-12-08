import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  testIgnore: '**/homepage-local.spec.ts',
  timeout: 60000,
  expect: { timeout: 10000 },
  use: {
    baseURL: process.env.FRONTEND_URL || 'https://glorifier.pages.dev',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
