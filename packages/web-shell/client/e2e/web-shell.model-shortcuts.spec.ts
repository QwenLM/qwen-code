/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

test('pins favorite models and switches from desktop shortcuts without losing the draft @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const current = scenario.currentModel;
  const second = 'route-b(openai)';
  const other = 'other(openai)';
  scenario.state.models = {
    currentModelId: current,
    availableModels: [
      { modelId: current, name: 'Same' },
      { modelId: second, name: 'Same' },
      { modelId: other, name: 'Other' },
    ],
  };
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  const modelButton = page.locator('[data-web-shell-model-button]');
  await expect(modelButton).toBeVisible();
  await modelButton.click();
  const rows = page.locator('[data-model-id]:visible');
  await expect(rows).toHaveCount(3);
  const rowId = (index: number) =>
    rows.nth(index).evaluate((row) => row.getAttribute('data-model-id'));
  expect(await rowId(0)).toBe(current);
  expect(await rowId(1)).toBe(second);
  expect(await rowId(2)).toBe(other);

  const stars = page.locator('[data-model-favorite]:visible');
  await stars.nth(1).click();
  await expect(rows).toHaveCount(3);
  expect(await rowId(0)).toBe(second);
  await stars.nth(1).click();
  await expect(
    page.locator('[data-model-favorite][aria-pressed="true"]:visible'),
  ).toHaveCount(2);
  expect(await rowId(0)).toBe(second);
  expect(await rowId(1)).toBe(current);
  await expect(page.getByText('Favorites', { exact: true })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('desktop-model-favorites.png'),
  });
  await page.keyboard.press('Escape');

  const shortcuts = page.locator('[data-model-shortcuts] button');
  await expect(shortcuts).toHaveCount(2);
  await expect(shortcuts).toHaveText(['Same', 'Same']);

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type('Keep this desktop draft');
  await expect(editor).toHaveText('Keep this desktop draft');

  await shortcuts.nth(0).click();
  await expect.poll(() => scenario.currentModel).toBe(second);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText('Keep this desktop draft');

  await shortcuts.nth(0).focus();
  await page.keyboard.press('Tab');
  await expect(shortcuts.nth(1)).toBeFocused();
  await page.keyboard.press('Space');
  await expect.poll(() => scenario.currentModel).toBe(current);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText('Keep this desktop draft');

  await modelButton.click();
  await page
    .locator('[data-model-id]:visible')
    .filter({ hasText: 'Other' })
    .click();
  await expect.poll(() => scenario.currentModel).toBe(other);
  await expect(shortcuts).toHaveCount(3);
  await expect(shortcuts).toHaveText(['Same', 'Same', 'Other']);
  await page.screenshot({
    path: testInfo.outputPath('desktop-model-shortcuts-draft.png'),
  });

  const stored = await page.evaluate(() =>
    Object.entries(localStorage).filter(([key]) =>
      key.startsWith('qwen:model-shortcuts:'),
    ),
  );
  expect(stored).toHaveLength(1);
  expect(stored[0]![0]).toMatch(/^qwen:model-shortcuts:daemon:[a-f0-9]{64}$/);
  expect(stored[0]![1]).not.toMatch(/Same|Other|http|route-b/);
  const parsed = JSON.parse(stored[0]![1]);
  expect(parsed.favorites).toHaveLength(2);
  expect(parsed.recent.length).toBeGreaterThan(0);
  for (const id of [...parsed.favorites, ...parsed.recent]) {
    expect(id).toMatch(/^[a-f0-9]{64}$/);
  }
});
