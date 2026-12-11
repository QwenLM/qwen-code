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
  await expect(dialog).toContainText('Disable all broken hooks');
  await page.screenshot({
    path: testInfo.outputPath('hooks-management-mobile.png'),
  });
});
