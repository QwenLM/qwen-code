import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env['PLAYWRIGHT_PORT'] ?? 5174);
const baseURL =
  process.env['PLAYWRIGHT_BASE_URL'] ?? `http://127.0.0.1:${port}`;
const previewDistEntry = fileURLToPath(
  new URL('./dist/index.html', import.meta.url),
);
const usePreview =
  process.env['WEB_SHELL_E2E_USE_PREVIEW'] === '1' &&
  existsSync(previewDistEntry);

export default defineConfig({
  tsconfig: './tsconfig.json',
  testDir: './client/e2e',
  globalSetup: './client/e2e/utils/global-setup.ts',
  // The visuals suite (screenshot/video capture) runs under its own
  // playwright.visuals.config.ts; keep it out of the smoke/e2e runs.
  testIgnore: '**/visuals/**',
  outputDir: './client/e2e/test-results',
  timeout: 60_000,
  expect: {
    // A pool host runs other jobs beside this suite, so its first paint can
    // miss the hosted 10 s budget: run 39185024821 lost ten @smoke tests to
    // visibility waits while the same commit passed on a quieter host.
    timeout: 20_000,
  },
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 2 : 0,
  reporter: [
    ['line'],
    ['html', { outputFolder: 'client/e2e/playwright-report', open: 'never' }],
  ],
  webServer: {
    command: usePreview
      ? `npm run preview -- --host 127.0.0.1 --port ${port} --strictPort`
      : `npm run dev -- --host 127.0.0.1 --port ${port}`,
    url: baseURL,
    reuseExistingServer: !process.env['CI'],
    timeout: 120_000,
  },
  use: {
    baseURL,
    // Production preview builds register `sw.js` (`import.meta.env.PROD`),
    // which caches `/assets/*` and can bypass Playwright `page.route` hooks.
    ...(usePreview ? { serviceWorkers: 'block' as const } : {}),
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: ['**/visuals/**', '**/*.mobile.spec.ts'],
    },
    {
      name: 'webkit',
      grep: /@smoke/,
      use: { ...devices['Desktop Safari'] },
      testMatch: [
        '**/managed-tool-content.shadow.spec.ts',
        '**/web-shell.environment-sub-sessions.spec.ts',
      ],
    },
    {
      name: 'mobile-webkit',
      grep: /@smoke/,
      use: { ...devices['iPhone 13'] },
      testMatch: '**/*.mobile.spec.ts',
    },
    {
      // Touch-device emulation for the mobile composer backend (#5958):
      // coarse pointer + no hover + touch points, which flips the composer
      // to the plain-textarea path.
      name: 'mobile-chromium',
      use: { ...devices['Pixel 7'] },
      testMatch: '**/*.mobile.spec.ts',
    },
  ],
});
