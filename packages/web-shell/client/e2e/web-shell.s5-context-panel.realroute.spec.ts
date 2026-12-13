import { expect, test } from './utils/test';
import {
  startRealManagedBackend,
  type RealManagedBackend,
} from './utils/realManagedBackend';

let backend: RealManagedBackend;

test.beforeAll(async () => {
  backend = await startRealManagedBackend();
});

test.afterAll(async () => {
  await backend?.close();
});

test('context usage renders from a real loopback HTTP backend @smoke', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Same-origin: the real backend serves the built managed-host bundle and
  // the API, so no dev CSP / route intercept is involved.
  await page.goto(`${backend.origin}/`);
  await page
    .locator('[data-web-shell-composer-editor]')
    .first()
    .waitFor({ state: 'visible' });
  // Open via the composer context ring, exercising the real route.
  await page.locator('[data-web-shell-context-usage]').click();
  const aside = page.locator('aside[aria-label="Right panel"]');
  await expect(aside).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Context Usage' })).toBeVisible();
  await expect(aside).toContainText('real-model');
  await expect(aside).toContainText('30.0%');
  await expect(aside).toContainText('read_file');
  await expect(aside).toContainText('Categories are local estimates');
  const before = backend.contextReads();
  expect(before).toBeGreaterThan(0);
  await aside.locator('button[aria-label="Refresh"]').click();
  await expect.poll(() => backend.contextReads()).toBeGreaterThan(before);
  expect(errors).toEqual([]);
});
