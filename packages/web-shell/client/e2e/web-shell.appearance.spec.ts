/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { openSidebarSettings } from './utils/sidebar';
import { expect, test, type Page } from './utils/test';
import { submitLocalCommand } from './visuals/harness';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

async function openAppearanceSettings(page: Page, baseURL: string | undefined) {
  await page.setViewportSize({ width: 1280, height: 960 });
  await page.emulateMedia({ colorScheme: 'light' });
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: '/workspace/example',
    settings: {
      settings: [
        {
          key: 'ui.theme',
          type: 'string',
          category: 'UI',
          label: 'Theme',
          requiresRestart: false,
          default: 'Qwen Dark',
          values: { effective: 'Qwen Dark' },
        },
      ],
    },
  });
  await installMockDaemon(page, scenario, { baseURL });
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET' && request.url().includes('settings'))
      writes.push(request.url());
  });
  await page.addInitScript(() =>
    localStorage.setItem('qwen-code-web-shell-language', 'zh-CN'),
  );
  await page.goto('/');
  const root = page
    .locator(
      '[data-web-shell-root][data-web-shell-shadcn]:not([data-web-shell-gate])',
    )
    .first();
  await expect(root).toHaveAttribute('data-web-shell-preset', 'graphite-light');
  await openSidebarSettings(page);
  await page
    .getByRole('navigation', { name: '设置' })
    .getByRole('button', { name: /界面/ })
    .click();
  const area = page.locator('[data-web-shell-appearance]');
  const portal = page.locator('[data-web-shell-portal-root]').first();
  const theme = area.getByRole('combobox', { name: '主题' });
  return { scenario, writes, root, area, portal, theme };
}

test('browser appearance remembers preset customizations, care mode, and reset @smoke', async ({
  page,
  baseURL,
}, info) => {
  test.setTimeout(120_000);
  const { writes, root, area, portal, theme } = await openAppearanceSettings(
    page,
    baseURL,
  );
  const search = page.getByPlaceholder('搜索设置…');
  await search.fill('CLI 明暗模式');
  await expect(
    page.getByRole('combobox', { name: 'CLI 明暗模式' }),
  ).toBeVisible();
  await search.fill('品牌名称');
  await expect(
    area.getByRole('switch', { name: '移动端显示品牌名称' }),
  ).toBeVisible();
  await search.fill('移动端显示品牌名称');
  await expect(
    area.getByRole('switch', { name: '移动端显示品牌名称' }),
  ).toBeVisible();
  await search.fill('');
  await area.getByRole('button', { name: '跟随系统' }).click();
  await theme.click();
  await page.getByRole('option', { name: '经典白' }).click();
  await expect(root).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(portal).toHaveAttribute(
    'data-web-shell-preset',
    'classic-light',
  );
  await page.mouse.move(2, 2);
  await page.screenshot({
    path: info.outputPath('classic.png'),
    animations: 'disabled',
  });
  const field = area.getByLabel('背景 HEX');
  await field.fill('#222222');
  await field.press('Enter');
  await expect(area.getByRole('alert')).toBeVisible();
  await expect(root).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await field.press('Escape');
  await field.fill('#fffbef');
  await field.press('Enter');
  await expect(root).toHaveCSS('background-color', 'rgb(255, 251, 239)');
  await expect(page.locator('meta[name=theme-color]')).toHaveAttribute(
    'content',
    '#fffbef',
  );
  await area.getByRole('combobox', { name: '强调色' }).click();
  await page.getByRole('option', { name: '紫色' }).click();
  await expect
    .poll(() =>
      portal.evaluate((el) =>
        getComputedStyle(el).getPropertyValue('--interactive-accent').trim(),
      ),
    )
    .toBe('#7247c8');
  const font = area.getByRole('combobox', { name: '字体' });
  await font.click();
  await page.getByRole('option', { name: '等宽' }).click();
  await expect(font).toHaveCSS('font-family', /Mono|monospace/);
  await theme.click();
  await page.getByRole('option', { name: '柔和石墨' }).click();
  await expect(root).toHaveCSS('background-color', 'rgb(248, 249, 251)');
  await expect(font).toContainText('系统');
  await theme.click();
  await page.getByRole('option', { name: '经典白' }).click();
  await expect(root).toHaveCSS('background-color', 'rgb(255, 251, 239)');
  await expect(font).toContainText('等宽');
  const care = page.locator('[data-web-shell-care-mode-switch]');
  await care.click();
  await expect(root).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(page.locator('meta[name=theme-color]')).toHaveAttribute(
    'content',
    '#ffffff',
  );
  await care.click();
  await expect(root).toHaveCSS('background-color', 'rgb(255, 251, 239)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(root).toHaveAttribute('data-web-shell-preset', 'qwen-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveCSS('background-color', 'rgb(255, 251, 239)');
  await expect(area.getByRole('combobox', { name: '强调色' })).toContainText(
    '紫色',
  );
  await page.reload({ timeout: 60_000 });
  await expect(root).toHaveCSS('background-color', 'rgb(255, 251, 239)', {
    timeout: 60_000,
  });
  await expect(area).toBeVisible({ timeout: 60_000 });
  await expect(area.getByRole('combobox', { name: '强调色' })).toContainText(
    '紫色',
    { timeout: 60_000 },
  );
  await area.getByText('高级', { exact: true }).click();
  await area.getByRole('button', { name: '恢复当前主题' }).click();
  await expect(root).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  expect(writes).toEqual([]);
});

test('browser appearance follows system changes, resets mode, and ignores CLI theme', async ({
  page,
  baseURL,
}, info) => {
  const { scenario, writes, root, area, theme } = await openAppearanceSettings(
    page,
    baseURL,
  );
  await area.getByRole('button', { name: '跟随系统' }).click();
  await theme.click();
  await page.getByRole('option', { name: '经典白' }).click();
  await expect(root).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await area.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(root).toHaveAttribute('data-web-shell-preset', 'qwen-dark');
  await theme.click();
  await page.getByRole('option', { name: '墨蓝' }).click();
  await expect(root).toHaveCSS('background-color', 'rgb(17, 27, 43)');
  await page.mouse.move(2, 2);
  await page.screenshot({
    path: info.outputPath('ink.png'),
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(area).toBeVisible();
  expect(
    await area.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await area.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await area.getByRole('heading', { name: '外观' }).click();
  await page.screenshot({
    path: info.outputPath('mobile.png'),
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 1280, height: 960 });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveAttribute('data-web-shell-preset', 'classic-light');
  await expect(root).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  expect(
    await page.evaluate(() =>
      localStorage.getItem('qwen-code-web-shell-theme'),
    ),
  ).toBe('system');
  await area.getByRole('button', { name: '浅色', exact: true }).click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(root).toHaveAttribute('data-web-shell-preset', 'classic-light');
  await area.getByText('高级', { exact: true }).click();
  await area.getByRole('button', { name: '恢复跟随系统' }).click();
  await expect(
    area.getByRole('button', { name: '恢复跟随系统' }),
  ).toBeDisabled();
  expect(
    await page.evaluate(() =>
      localStorage.getItem('qwen-code-web-shell-theme'),
    ),
  ).toBeNull();
  await expect(root).toHaveAttribute('data-web-shell-preset', 'ink-dark');
  scenario.settings.settings[0]!.values = {
    workspace: 'Qwen Light',
    effective: 'Qwen Light',
  };
  await page.reload();
  await expect(area).toBeVisible();
  await expect(root).toHaveAttribute('data-web-shell-preset', 'ink-dark');
  expect(writes).toEqual([]);
});

test('two tabs keep each other’s edits to different modes', async ({
  page,
  context,
  baseURL,
}) => {
  const other = await context.newPage();
  for (const [tab, mode] of [
    [page, 'light'],
    [other, 'dark'],
  ] as const) {
    await installMockDaemon(tab, createWebShellDaemonScenario(), { baseURL });
    await tab.goto('/?theme=' + mode + '&language=en');
    await expect(
      tab.locator('[data-web-shell-composer-editor] .cm-content'),
    ).toBeVisible();
    await submitLocalCommand(tab, '/theme');
    await expect(tab.locator('[data-web-shell-theme-dialog]')).toBeVisible();
  }
  await page.locator('[data-appearance-picker="theme"]').click();
  await page.getByRole('option', { name: 'Classic White' }).click();
  await expect(other.locator('[data-web-shell-theme-dialog]')).toContainText(
    'Classic White',
  );
  await other.locator('[data-appearance-picker="theme"]').click();
  await other.getByRole('option', { name: 'Ink Blue' }).click();
  await expect(page.locator('[data-web-shell-theme-dialog]')).toContainText(
    'Ink Blue',
  );
  await other.close();
  await page.goto('/?theme=light');
  await expect(
    page
      .locator('[data-web-shell-root][data-web-shell-preset="classic-light"]')
      .first(),
  ).toBeVisible();
});

test('the theme command changes presets without changing mode or starting a session', async ({
  page,
  baseURL,
}) => {
  const daemon = await installMockDaemon(page, createWebShellDaemonScenario(), {
    baseURL,
  });
  await page.goto('/?theme=light&language=en');
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toBeVisible();
  await submitLocalCommand(page, '/theme');
  const list = page.locator('[data-web-shell-theme-dialog]');
  const picker = page.locator('[data-appearance-picker="theme"]');
  await expect(list).toContainText('Soft Graphite');
  await picker.press('Enter');
  await expect(
    page.getByRole('option', { name: 'Soft Graphite' }),
  ).toBeFocused();
  await page.keyboard.press('End');
  await expect(
    page.getByRole('option', { name: 'Classic White' }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(list).toContainText('Classic White');
  await expect(list.locator('[data-theme-id="light"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await list.focus();
  await list.press('Home');
  await list.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(
    page
      .locator('[data-web-shell-root][data-web-shell-preset="qwen-dark"]')
      .first(),
  ).toBeVisible();
  expect(
    daemon.requests.filter(
      (request) => request.method === 'POST' && request.path === '/session',
    ),
  ).toHaveLength(0);
});

test('imports a saved theme once and ignores later CLI changes', async ({
  page,
  baseURL,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: '/workspace/example',
    settings: {
      settings: [
        {
          key: 'ui.theme',
          type: 'string',
          category: 'UI',
          label: 'Theme',
          requiresRestart: false,
          default: 'Qwen Dark',
          values: { workspace: 'Qwen Light', effective: 'Qwen Light' },
        },
      ],
    },
  });
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/');
  const root = page
    .locator(
      '[data-web-shell-root][data-web-shell-shadcn]:not([data-web-shell-gate])',
    )
    .first();
  await expect(root).toHaveAttribute('data-web-shell-preset', 'graphite-light');
  expect(
    await page.evaluate(() =>
      localStorage.getItem('qwen-code-web-shell-theme'),
    ),
  ).toBe('light');
  scenario.settings.settings[0]!.values = {
    workspace: 'Qwen Dark',
    effective: 'Qwen Dark',
  };
  await page.reload();
  await expect(root).toHaveAttribute('data-web-shell-preset', 'graphite-light');
});
