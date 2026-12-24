/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from '@playwright/test';
import { openHooksManagementHarness } from './hooks-management-harness-utils';

test('hooks management dialog @smoke', async ({ page }, testInfo) => {
  // Cold Vite compilation approaches the default 60 s budget on this host.
  // Keep the tighter individual behavioral waits unchanged.
  test.setTimeout(120_000);
  await openHooksManagementHarness(page, String(testInfo.project.use.baseURL));
  const dialog = page.locator('[role="dialog"]');
  await expect(dialog).toContainText('Script not found');
  await expect(dialog).toContainText('Disabled in settings');
  // Ephemeral session hooks carry health but no disable switch: the
  // persistent hooks.disabled list cannot address them.
  const sessionCard = dialog.locator('div.gap-1.rounded-md', {
    hasText: 'scripts/session-gone.sh',
  });
  await expect(sessionCard).toContainText('Script not found');
  await expect(sessionCard.locator('[role="switch"]')).toHaveCount(0);
  await expect(dialog.locator('[role="switch"]')).toHaveCount(6);
  await expect(dialog).toContainText(
    'Session hooks are not settings entries; the bulk action leaves them untouched.',
  );
  await page.screenshot({
    path: testInfo.outputPath('hooks-management-desktop.png'),
  });

  // Delete confirmation distinguishes removal from disabling.
  await dialog.getByRole('button', { name: 'Delete' }).first().click();
  const confirm = page.locator('[role="alertdialog"]');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Delete this hook?');
  await page.screenshot({
    path: testInfo.outputPath('hooks-delete-confirm-desktop.png'),
  });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();

  const warningsSwitch = dialog.getByRole('switch', {
    name: 'Show legacy timeout warnings',
  });
  const warning = dialog.getByText('Timeout looks like legacy milliseconds', {
    exact: true,
  });
  await dialog.getByRole('button', { name: 'Disabled', exact: true }).click();
  await expect(warningsSwitch).toBeChecked();
  await expect(warning).toBeInViewport();
  await page.screenshot({
    path: testInfo.outputPath('hooks-legacy-timeout-warning-shown.png'),
  });
  await warningsSwitch.press('Space');
  await expect(warningsSwitch).not.toBeChecked();
  await expect(warning).toHaveCount(0);
  await expect(dialog.getByText('echo done', { exact: true })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('hooks-legacy-timeout-warning-hidden.png'),
  });
  await dialog.getByRole('button', { name: 'All', exact: true }).click();
  await expect(sessionCard).toContainText('Script not found');

  await page.reload();
  await expect(warningsSwitch).not.toBeChecked();
  await expect(warning).toHaveCount(0);
  await warningsSwitch.click();
  await expect(warning).toBeVisible();
});

test('hooks management dialog zh-CN @smoke', async ({ page }, testInfo) => {
  await openHooksManagementHarness(page, String(testInfo.project.use.baseURL), {
    lang: 'zh-CN',
  });
  const dialog = page.locator('[role="dialog"]');
  await expect(dialog).toContainText('禁用全部 Hooks');
  await expect(dialog).toContainText('一键禁用全部失效 Hooks');
  await page.screenshot({
    path: testInfo.outputPath('hooks-management-desktop-zh-cn.png'),
  });
});
