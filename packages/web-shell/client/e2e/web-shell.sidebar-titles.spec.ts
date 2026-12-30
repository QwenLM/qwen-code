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

test('desktop session menu leaves the title and suffix in place @smoke', async ({
  page,
}, testInfo) => {
  const prefix = '修复工作区切换后会话列表丢失的问题并核对所有项目的历史会话';
  const displayName = `${prefix} · 桌面端`;
  const scenario = createWebShellDaemonScenario({ displayName });
  scenario.sessions.push({
    sessionId: 'running-child',
    workspaceCwd: scenario.workspaceCwd,
    parentSessionId: 'previous-session',
    displayName: 'Running child',
    hasActivePrompt: true,
    clientCount: 1,
  });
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
  const suffix = title.getByText('桌面端', { exact: true });
  await expect(suffix).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const leading = title.getByText(prefix, { exact: true });
  const width = await title.evaluate((el) => el.clientWidth);
  const checkLayout = async () => {
    const box = (await title.boundingBox())!;
    expect(Math.round(box.width)).toBe(width);
    await expect(leading).toHaveCSS('text-overflow', 'ellipsis');
    expect(
      await leading.evaluate((el) => el.scrollWidth > el.clientWidth),
    ).toBe(true);
    const tail = (await suffix.boundingBox())!;
    const action = (await button.boundingBox())!;
    expect(tail.x).toBeGreaterThanOrEqual(box.x);
    expect(tail.x + tail.width).toBeLessThanOrEqual(box.x + box.width);
    expect(tail.x + tail.width).toBeLessThanOrEqual(action.x);
  };
  await checkLayout();
  await title.hover();
  await checkLayout();
  await page.mouse.move(0, 0);
  const details = page.getByRole('dialog', { name: displayName });
  await expect(details).toBeHidden();
  await button.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(row).toBeFocused();
  await expect(details).toBeVisible();
  await page.getByText('Previous Session', { exact: true }).first().hover();
  await expect(
    page.getByRole('dialog', { name: 'Previous Session' }),
  ).toBeVisible();
  await expect(details).toBeHidden();
  await page.mouse.move(0, 0);
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  await expect(details).toBeHidden();
  await checkLayout();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();
  await checkLayout();
  await page.keyboard.press('Escape');
  await page
    .locator('aside [data-web-shell-session-tree-count]')
    .first()
    .click();
  const child = page
    .locator('aside [data-session-tree-last-child]')
    .filter({ hasText: 'Running child' })
    .first();
  await child.hover();
  const status = (await child
    .locator('[data-web-shell-session-running]')
    .boundingBox())!;
  const menu = (await child
    .locator('button[aria-haspopup="menu"]')
    .boundingBox())!;
  expect(status.x + status.width).toBeLessThanOrEqual(menu.x);
});
