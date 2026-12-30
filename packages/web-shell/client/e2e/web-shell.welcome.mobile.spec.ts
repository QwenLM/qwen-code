/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import { createGitWorkspaceScenario } from './utils/gitScenario';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('keeps the phone welcome composer compact until editing @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installMockDaemon(page, createWebShellDaemonScenario(), {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/?language=zh-CN');
  const composer = page.locator('[data-web-shell-composer-surface]');
  const keys = composer.locator('[data-web-shell-mobile-editing-keys]');
  const input = composer.locator('textarea');
  await expect(input).toHaveAttribute(
    'placeholder',
    '描述任务，或用 @ 引用文件',
  );
  await expect(keys).toBeHidden();
  await expect(composer.locator('[data-web-shell-model-button]')).toContainText(
    'Qwen Test',
  );
  expect((await composer.boundingBox())!.height).toBeLessThanOrEqual(128);
  const send = composer.locator('[data-web-shell-composer-submit]');
  await expect(send).toBeHidden();
  await input.fill('草稿');
  await input.blur();
  await expect(send).toHaveCSS('border-radius', '50%');
  await expect(send).toHaveCSS('border-top-width', '4px');
  await expect(send).toHaveCSS('width', '44px');
  await expect(send).toHaveCSS('height', '44px');
  const mode = composer.locator('[data-web-shell-mode-button]');
  for (const control of [
    composer.getByTestId('composer-add-menu-trigger'),
    mode,
    composer.locator('[data-web-shell-model-button]'),
  ]) {
    const box = (await control.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.y).toBeCloseTo((await send.boundingBox())!.y, 0);
  }
  await input.tap();
  await expect(keys).toBeVisible();
  expect((await keys.boundingBox())!.y).toBeGreaterThan(
    (await send.boundingBox())!.y,
  );
  await mode.tap();
  await expect(page.locator('[data-web-shell-mode-sheet]')).toBeVisible();
});

test('shares the medium welcome row without clipping the workspace or moving Send', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 460, height: 844 });
  const scenario = createGitWorkspaceScenario();
  scenario.capabilities.workspaces!.push({
    id: 'secondary',
    cwd: '/tmp/another-project',
    primary: false,
    trusted: true,
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/');
  const composer = page.locator('[data-web-shell-composer-surface]');
  const row = composer.locator(
    '[data-mobile-layout="medium"][data-web-shell-mobile-editing-actions]',
  );
  const label = row.locator('[data-slot="select-value"]');
  const caret = row.locator('[data-web-shell-mobile-caret-up]');
  const send = composer.locator('[data-web-shell-composer-submit]');
  await expect(row.locator('[data-web-shell-git-branch-label]')).toBeVisible();
  await expect(label).toHaveText('qwen-web-shell-e2e');
  await expect(label).toBeVisible();
  expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await expect(caret).toBeHidden();
  await expect(send).toBeHidden();
  await composer.locator('textarea').fill('Draft');
  await composer.locator('textarea').blur();
  await expect(caret).toBeHidden();
  const idleHeight = (await composer.boundingBox())!.height;
  const sendY = (await send.boundingBox())!.y;
  expect((await row.boundingBox())!.y).toBeGreaterThan(sendY);
  const input = composer.locator('textarea');
  await input.tap();
  await expect(caret).toBeVisible();
  await expect(label).toBeHidden();
  expect((await composer.boundingBox())!.height).toBe(idleHeight);
  expect((await send.boundingBox())!.y).toBeCloseTo(sendY, 0);
  await row.getByRole('button', { name: 'Hide keyboard' }).tap();
  await expect(label).toBeVisible();
  await expect(caret).toBeHidden();
});
