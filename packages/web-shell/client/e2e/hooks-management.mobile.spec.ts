/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from '@playwright/test';
import { openHooksManagementHarness } from './hooks-management-harness-utils';

test('hooks management dialog on mobile @smoke', async ({ page }, testInfo) => {
  await openHooksManagementHarness(page, String(testInfo.project.use.baseURL));
  const dialog = page.locator('[role="dialog"]');
  const bulk = dialog.getByRole('button', { name: 'Disable all broken hooks' });
  await expect(bulk).toBeVisible();
  for (const control of [
    dialog,
    bulk,
    ...(await dialog.getByRole('switch').all()),
  ]) {
    const box = await control.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
  await expect(
    dialog.getByRole('switch', { name: 'Disable all hooks' }),
  ).toBeInViewport();
  await expect(
    dialog.getByRole('switch', { name: 'Show legacy timeout warnings' }),
  ).toBeInViewport();
  await page.screenshot({
    path: testInfo.outputPath('hooks-management-mobile.png'),
  });
});
