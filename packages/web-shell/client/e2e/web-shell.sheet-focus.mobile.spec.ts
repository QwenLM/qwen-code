import { expect, test } from '@playwright/test';
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('returns real keyboard focus after sheet navigation and Escape @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: '/tmp/sheet-focus',
    capabilities: {
      features: [
        'session_events',
        'session_organization',
        'session_source_metadata',
        'session_recency_sort',
      ],
      workspaces: [
        {
          id: 'sheet-focus',
          cwd: '/tmp/sheet-focus',
          primary: true,
          trusted: true,
        },
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/?language=en-US');
  await page.getByRole('button', { name: 'Toggle menu', exact: true }).click();
  const sidebar = page.getByRole('dialog', {
    name: 'Workspace sidebar',
    exact: true,
  });
  await expect(sidebar).toBeVisible();

  await page
    .getByRole('button', { name: 'Display options', exact: true })
    .click();
  const sheet = page.locator('[data-web-shell-session-sort-sheet]');
  await expect(sheet).toBeVisible();
  await sheet
    .locator('[data-web-shell-session-sort-workspace-trigger]')
    .click();
  await expect(sheet.getByRole('menuitemradio').first()).toBeFocused();
  await sheet.getByRole('button', { name: 'back', exact: true }).click();
  await expect(sheet.getByRole('menuitemradio').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(
    page.getByRole('button', { name: 'Display options', exact: true }),
  ).toBeFocused();

  const trigger = sidebar
    .getByRole('button', { name: 'Workspace actions', exact: true })
    .first();
  await trigger.click();
  await expect(
    page.locator('[data-web-shell-workspace-menu-sheet]'),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(
    page.locator('[data-web-shell-workspace-menu-sheet]'),
  ).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // Wait past WorkspaceDetailsTooltip's 300ms focus-open timer to verify
  // restoring focus to the trigger does not reopen the details popover.
  await page.waitForTimeout(450);
  await expect(page.locator('[data-slot="popover-content"]')).toHaveCount(0);
});
