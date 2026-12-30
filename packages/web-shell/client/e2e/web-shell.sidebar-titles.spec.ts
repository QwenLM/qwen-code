/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import { createWebShellDaemonScenario } from './utils/mockDaemon';
import {
  gotoSession,
  installScenario,
  resolveBaseURL,
} from './visuals/harness';

test('desktop session menu leaves the title and suffix in place', async ({
  page,
}, testInfo) => {
  const displayName = '修复工作区切换后会话列表丢失的问题 · 桌面端';
  const scenario = createWebShellDaemonScenario({ displayName });
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'light');
  const title = page
    .locator('aside [data-web-shell-session-title]')
    .filter({ hasText: displayName })
    .first();
  const row = title.locator('..');
  const button = row.locator('button[aria-haspopup="menu"]');
  const suffix = title.getByText('· 桌面端', { exact: true });
  await expect(suffix).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const width = await title.evaluate((el) => el.clientWidth);
  const checkLayout = async () => {
    expect(await title.evaluate((el) => el.clientWidth)).toBe(width);
    const tail = (await suffix.boundingBox())!;
    const action = (await button.boundingBox())!;
    expect(tail.x + tail.width).toBeLessThanOrEqual(action.x);
  };
  await title.hover();
  await checkLayout();
  await page.mouse.move(0, 0);
  await row.focus();
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  await checkLayout();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();
  await checkLayout();
});
