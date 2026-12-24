/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The model sheet also stands in for the popover in narrow desktop windows:
// MODEL_SHEET_QUERY's second disjunct is (max-width: 639px), with no pointer
// condition. A mouse-driven window that narrow must get the sheet but none of
// the touch sizing. Runs under the desktop `chromium` project (no touch).

import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// Tagged @smoke on purpose: the pull-request lane runs --grep @smoke, so an
// untagged negative control would only ever run after merge.
test('a narrow mouse-driven window gets the sheet without touch sizing @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 600, height: 800 });
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('workspace_model_reload');
  scenario.state.models = {
    currentModelId: scenario.currentModel,
    availableModels: Array.from({ length: 9 }, (_, index) => ({
      modelId: index ? `qwen-${index}` : scenario.currentModel,
      name: `Qwen Test ${index}`,
    })),
  };
  scenario.state.configOptions = [
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'none', name: 'Thinking off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
      _meta: { 'qwenCode/reasoning': { defaultEffort: 'high' } },
    },
  ];
  const daemon = await installScenario(page, scenario, testInfo);
  await page.route('**/workspaces/*/models/reload', (route) =>
    route.fulfill({ json: { status: 'applied' } }),
  );
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: 0,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);

  // The window is narrow, but it is not a touch device.
  expect(
    await page.evaluate(
      () => matchMedia('(hover: none) and (pointer: coarse)').matches,
    ),
  ).toBe(false);

  await page.locator('[data-web-shell-model-button]').click();
  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();

  const done = sheet.locator('[data-web-shell-model-sheet-done]');
  await expect(done).toBeVisible();
  expect((await done.boundingBox())!.height).toBeLessThan(44);

  const list = sheet.locator('[data-web-shell-model-sheet-list]');
  const row = list.locator('[data-model-id]').first();
  await expect(row).toBeVisible();
  expect((await row.boundingBox())!.height).toBeLessThan(44);
  const star = list.locator('[data-model-favorite]:visible').first();
  await expect(star).toBeVisible();
  expect((await star.boundingBox())!.height).toBeLessThan(44);

  const search = list.getByRole('searchbox', { name: 'Search models' });
  await expect(search).toBeVisible();
  expect((await search.boundingBox())!.height).toBeLessThan(44);
  // Spell-check stays on for a mouse-driven field.
  expect(await search.getAttribute('spellcheck')).toBeNull();
  expect(await search.getAttribute('enterkeyhint')).toBeNull();

  await expect(
    sheet.getByRole('button', { name: 'Refresh models' }),
  ).toHaveCount(0);

  const controls = sheet.locator('[data-web-shell-model-reasoning]');
  const slider = controls.locator('[data-web-shell-effort-range]');
  const offStop = controls.locator('[data-web-shell-effort="none"]');
  const lowStop = controls.locator('[data-web-shell-effort="low"]');
  await expect(slider).toBeVisible();
  expect(
    (await controls.locator('[data-web-shell-effort-slider]').boundingBox())!
      .height,
  ).toBeLessThan(44);
  expect((await offStop.boundingBox())!.height).toBeLessThan(44);

  const thinkingRow = controls.locator('[data-web-shell-thinking-row]');
  await expect(thinkingRow).toBeVisible();
  expect((await thinkingRow.boundingBox())!.height).toBeLessThan(44);

  const selectedModel = list.locator('[data-model-id="qwen-8"]');
  await selectedModel.press('Enter');
  await expect.poll(() => daemon.modelRequests().length).toBe(1);
  await expect(
    sheet.locator('[data-web-shell-model-sheet-footer]'),
  ).toBeFocused();
  await expect(controls).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(slider).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(offStop).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(slider).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  const manageModels = sheet.getByRole('button', { name: 'Manage models' });
  await expect(manageModels).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  const lastModel = list.locator('[data-model-id]:visible').last();
  const lastModelStar = lastModel
    .locator('xpath=..')
    .locator('[data-model-favorite]');
  await expect(lastModelStar).toHaveCount(1);
  await expect(lastModel).not.toHaveAttribute('data-model-id', 'qwen-8');
  await expect(lastModelStar).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(lastModel).toBeFocused();
  await lowStop.press('Enter');
  await expect(sheet).toBeVisible();
  expect(daemon.configOptionRequests()[0]?.body).toEqual({
    configId: 'reasoning_effort',
    value: 'low',
    persistModelPreference: true,
  });
  await done.click();
  await expect(sheet).toBeHidden();
});
