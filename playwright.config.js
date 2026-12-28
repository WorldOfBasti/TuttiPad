import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';
if (existsSync('.env')) process.loadEnvFile('.env');
const report = process.env.REPORT_NAME || 'lan-offline';
export default defineConfig({
  testDir: './e2e',
  timeout: 90000,
  expect: { timeout: 15000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  outputDir: `test-results/${report}`,
  reporter: [
    ['list'],
    ['json', { outputFile: `evidence/${report}.json` }],
    ['html', { open: 'never', outputFolder: `playwright-report/${report}` }],
  ],
  use: {
    viewport: { width: 1280, height: 1000 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { browserName: 'chromium' },
      testMatch: ['core.spec.js', 'lan.spec.js', 'viewer.spec.js'],
    },
    {
      name: 'firefox',
      use: { browserName: 'firefox' },
      testMatch: ['core.spec.js', 'lan.spec.js', 'viewer.spec.js'],
    },
    { name: 'webkit', use: { browserName: 'webkit' }, testMatch: ['core.spec.js', 'lan.spec.js', 'viewer.spec.js'] },
    { name: 'mixed', testMatch: 'mixed.spec.js' },
  ],
});
