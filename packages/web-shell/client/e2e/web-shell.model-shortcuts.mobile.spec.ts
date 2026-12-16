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

test('pins and selects models in the touch bottom sheet while keeping the draft @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const current = scenario.currentModel;
  const other = 'other(openai)';
  scenario.state.models = {
    currentModelId: current,
    availableModels: [
      { modelId: current, name: 'Same' },
      { modelId: 'route-b(openai)', name: 'Same' },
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
  const textarea = page.locator('textarea[data-web-shell-composer-editor]');
  await textarea.fill('Keep this mobile draft');

  await modelButton.tap();
  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();
  const stars = sheet.locator('[data-model-favorite]:visible');
  await expect(stars).toHaveCount(3);
  for (let index = 0; index < 3; index++) {
    const box = await stars.nth(index).boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(43.99);
    expect(box!.height).toBeGreaterThanOrEqual(43.99);
  }
  await stars.first().tap();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('Favorites', { exact: true })).toBeVisible();
  await expect(page.locator('[data-model-shortcuts]')).toHaveCount(0);
  const beforeSwitch = await page.evaluate(() =>
    Object.entries(localStorage)
      .filter(([key]) => key.startsWith('qwen:model-shortcuts:'))
      .map(([, value]) => JSON.parse(value)),
  );
  expect(beforeSwitch[0]?.favorites).toHaveLength(1);
  expect(beforeSwitch[0]?.recent ?? []).toHaveLength(0);

  await sheet
    .locator('[data-model-id]:visible')
    .filter({ hasText: 'Other' })
    .tap();
  await expect.poll(() => scenario.currentModel).toBe(other);
  await page.locator('[data-web-shell-model-sheet-done]').tap();
  await expect(sheet).toHaveCount(0);
  await expect(modelButton).toBeFocused();
  await expect(textarea).toHaveValue('Keep this mobile draft');
  await expect(page.locator('[data-model-shortcuts]')).toHaveCount(0);
  const recentAfterSwitch = await page.evaluate(() =>
    Object.entries(localStorage)
      .filter(([key]) => key.startsWith('qwen:model-shortcuts:'))
      .flatMap(([, value]) => JSON.parse(value).recent),
  );
  expect(recentAfterSwitch).toHaveLength(1);
  expect(recentAfterSwitch[0]).toMatch(/^[a-f0-9]{64}$/);
  await page.screenshot({
    path: testInfo.outputPath('mobile-model-shortcuts-draft.png'),
  });
});
