/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import { createWebShellDaemonScenario } from './utils/mockDaemon';
import { openRecentActivity } from './utils/sidebar';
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
  const details = page.getByRole('dialog', { name: displayName });
  await expect(details).toBeVisible();
  const actionBox = (await button.boundingBox())!;
  const clickPoint: [number, number] = [
    actionBox.x + actionBox.width - 4,
    actionBox.y + actionBox.height / 2,
  ];
  expect(
    await button.evaluate(
      (el, [x, y]) => el.contains(document.elementFromPoint(x, y)),
      clickPoint,
    ),
  ).toBe(true);
  await page.mouse.click(...clickPoint);
  await expect(page.getByRole('menu')).toBeVisible();
  await checkLayout();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toBeHidden();
  await page.mouse.move(0, 0);
  await expect(details).toBeHidden();
  expect(
    await page
      .locator('aside [data-web-shell-sidebar-body]')
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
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
  await page.mouse.click(menu.x + menu.width - 2, menu.y + menu.height / 2);
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(child).not.toHaveAttribute('aria-current', 'page');
});

test('narrow Recent rows ellipsize long tags before the toolbar @smoke', async ({
  page,
}, testInfo) => {
  const tag = '一二三四五六七八九十';
  const displayName = `修复工作区切换后会话列表丢失的问题 · ${tag}`;
  const scenario = createWebShellDaemonScenario({ displayName });
  scenario.capabilities.features.push(
    'workspace_qualified_rest_core',
    'session_organization',
    'session_archive',
  );
  scenario.capabilities.workspaces = [
    { id: 'primary', cwd: scenario.workspaceCwd, trusted: true, primary: true },
  ];
  for (const session of scenario.sessions) {
    session.lastUserPromptAt = '2026-07-03T00:00:00.000Z';
  }
  await page.addInitScript(() =>
    localStorage.setItem('qwen-code-web-shell-sidebar-width', '276'),
  );
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'light');
  const recent = await openRecentActivity(page);
  const title = recent
    .locator('[data-web-shell-session-title]')
    .filter({ hasText: displayName });
  await title.hover();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const suffix = title.getByText(tag, { exact: true }).locator('..');
  const buttons = title.locator('..').locator('button');
  await expect(buttons).toHaveCount(3);
  await expect(suffix).toHaveCSS('text-overflow', 'ellipsis');
  await expect(suffix).toHaveCSS('overflow', 'hidden');
  expect(await suffix.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
    true,
  );
  const tail = (await suffix.boundingBox())!;
  const box = (await title.boundingBox())!;
  expect(tail.x + tail.width).toBeLessThanOrEqual(box.x + box.width);
  expect(box.x + box.width).toBeLessThanOrEqual(
    (await buttons.first().boundingBox())!.x,
  );
});

test('flipped RTL details card clears the overhanging trigger @smoke', async ({
  page,
}, testInfo) => {
  const prefix = '修复工作区切换后会话列表丢失的问题并核对所有项目的历史会话';
  const displayName = `${prefix} · 桌面端`;
  const arabicTitle = 'مرحبا بالعالم هذا عنوان طويل جدا للاختبار · تجربة';
  const scenario = createWebShellDaemonScenario({ displayName });
  scenario.sessions.push({
    sessionId: 'arabic-split',
    workspaceCwd: scenario.workspaceCwd,
    displayName: arabicTitle,
  });
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'light');
  const arabic = page
    .locator('aside [data-web-shell-session-title]')
    .filter({ hasText: arabicTitle })
    .first();
  await expect(arabic).toBeVisible();
  const arabicSpans = arabic.locator('[data-desktop-title] > span');
  await expect(arabicSpans).toHaveCount(2);
  const arabicPrefix = (await arabicSpans.nth(0).boundingBox())!;
  const arabicSuffix = (await arabicSpans.nth(1).boundingBox())!;
  expect(arabicSuffix.x + arabicSuffix.width).toBeLessThanOrEqual(
    arabicPrefix.x + 1,
  );
  await page.evaluate(() => {
    document.querySelector('[data-web-shell-root]')?.setAttribute('dir', 'rtl');
    document.documentElement.dir = 'rtl';
  });
  const root = page.locator('[data-web-shell-root]').first();
  await expect(root).toHaveAttribute('dir', 'rtl');
  const title = page
    .locator('aside [data-web-shell-session-title]')
    .filter({ hasText: displayName })
    .first();
  const row = title.locator('..');
  const button = row.locator('button[aria-haspopup="menu"]');
  await expect(title).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const splitSpans = title.locator('[data-desktop-title] > span');
  await expect(splitSpans).toHaveCount(2);
  const titleBox = (await title.boundingBox())!;
  const chinesePrefix = (await splitSpans.nth(0).boundingBox())!;
  const chineseSuffix = (await splitSpans.nth(1).boundingBox())!;
  expect(chinesePrefix.x + chinesePrefix.width).toBeLessThanOrEqual(
    chineseSuffix.x + 1,
  );
  expect(chineseSuffix.x + chineseSuffix.width).toBeLessThanOrEqual(
    titleBox.x + titleBox.width + 0.5,
  );
  expect(
    await splitSpans.nth(0).evaluate((el) => el.scrollWidth > el.clientWidth),
  ).toBe(true);
  const sidebar = (await page.locator('aside').first().boundingBox())!;
  expect(sidebar.x).toBeGreaterThan(page.viewportSize()!.width / 2);
  await title.hover();
  const details = page.getByRole('dialog', { name: displayName });
  await expect(details).toBeVisible();
  expect(await details.getAttribute('data-side')).toBe('left');
  const box = (await button.boundingBox())!;
  const rowBox = (await row.boundingBox())!;
  expect(box.x).toBeLessThan(rowBox.x);
  const clickPoint: [number, number] = [box.x + 4, box.y + box.height / 2];
  expect(
    await button.evaluate(
      (el, [x, y]) => el.contains(document.elementFromPoint(x, y)),
      clickPoint,
    ),
  ).toBe(true);
  await page.mouse.click(...clickPoint);
  await expect(page.getByRole('menu')).toBeVisible();
});
