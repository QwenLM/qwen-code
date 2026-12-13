/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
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
