/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';
function channelScenario(
  alphaKey: string,
  betaKey: string,
): WebShellDaemonScenario {
  return createWebShellDaemonScenario({
    currentModel: 'model-a',
    settings: {
      settings: [
        {
          key: 'ui.showModelChannels',
          type: 'boolean',
          label: 'Show Model Channels',
          category: 'UI',
          requiresRestart: false,
          default: false,
          values: { effective: true },
        },
      ],
    },
    state: {
      models: {
        currentModelId: 'model-a',
        availableModels: [
          {
            modelId: 'model-a',
            name: 'Studio',
            _meta: { channelKey: alphaKey },
          },
          {
            modelId: 'model-b',
            name: 'Studio',
            _meta: { channelKey: betaKey },
          },
        ],
      },
    },
    providers: {
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'openai',
          current: true,
          models: [
            {
              modelId: 'model-a',
              baseModelId: 'model-a',
              name: 'Studio',
              contextLimit: 131_072,
              isCurrent: true,
              isRuntime: false,
              channelKey: alphaKey,
            },
            {
              modelId: 'model-b',
              baseModelId: 'model-b',
              name: 'Studio',
              contextLimit: 131_072,
              isCurrent: false,
              isRuntime: false,
              channelKey: betaKey,
            },
          ],
        },
      ],
    },
  });
}

async function openSheet(
  page: Page,
  testInfo: TestInfo,
  scenario: WebShellDaemonScenario,
) {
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
  await modelButton.tap();
  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();
  return sheet;
}
test('selects the next same-name channel on the first touch tap while saving a fresh alias @smoke', async ({
  page,
}, testInfo) => {
  const alphaKey = 'c'.repeat(64);
  const betaKey = 'd'.repeat(64);
  const scenario = channelScenario(alphaKey, betaKey);
  const sheet = await openSheet(page, testInfo, scenario);
  const alpha = sheet.locator('[data-model-id="model-a"]:visible');
  const beta = sheet.locator('[data-model-id="model-b"]:visible');
  await expect(alpha).toBeVisible();
  await expect(beta).toBeVisible();
  await expect(alpha).toHaveAccessibleName(/Studio #cccccccc/);
  await expect(beta).toHaveAccessibleName(/Studio #dddddddd/);
  await alpha.locator('xpath=../../button[@data-channel-alias]').tap();
  const input = page.locator('[data-channel-input]');
  await expect(input).toBeVisible();
  await input.fill('TouchBlue');
  await beta.dispatchEvent('pointerdown');
  await input.blur();
  await expect(input).toBeVisible();
  await beta.tap();
  await expect.poll(() => scenario.currentModel).toBe('model-b');
  await expect
    .poll(() =>
      page.evaluate(
        (key) => localStorage.getItem(key),
        `qwen.modelAlias.v1.${alphaKey}`,
      ),
    )
    .toBe('TouchBlue');
  await expect(alpha).toContainText('TouchBlue');
});

test('keeps the modal focus loop while editing a channel alias @smoke', async ({
  page,
}, testInfo) => {
  const scenario = channelScenario('e'.repeat(64), 'f'.repeat(64));
  const sheet = await openSheet(page, testInfo, scenario);
  const alpha = sheet.locator('[data-model-id="model-a"]:visible');
  await expect(alpha).toBeVisible();
  await alpha.locator('xpath=../../button[@data-channel-alias]').tap();
  await expect(page.locator('[data-channel-input]')).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('[data-web-shell-model-sheet-done]')).toBeFocused();
});
