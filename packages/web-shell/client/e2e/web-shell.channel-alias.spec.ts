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
} from './utils/mockDaemon';

const alphaKey = 'a'.repeat(64);
const betaKey = 'b'.repeat(64);

function studioScenario(showModelChannels: boolean) {
  return createWebShellDaemonScenario({
    currentModel: 'model-a',
    ...(showModelChannels
      ? {
          settings: {
            settings: [
              {
                key: 'ui.showModelChannels',
                type: 'boolean' as const,
                label: 'Show Model Channels',
                category: 'UI',
                requiresRestart: false,
                default: false,
                values: { effective: true },
              },
            ],
          },
        }
      : {}),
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

async function openStudioPicker(
  page: Page,
  testInfo: TestInfo,
  scenario: ReturnType<typeof studioScenario>,
) {
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await page.locator('[data-web-shell-model-button]').click();
  const alpha = page.locator('[data-model-id="model-a"]');
  const beta = page.locator('[data-model-id="model-b"]');
  await expect(alpha).toBeVisible();
  await expect(beta).toBeVisible();
  expect(scenario.currentModel).toBe('model-a');
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(
    daemon.modelRequests().filter((request) => request.method !== 'GET'),
  ).toHaveLength(0);
  return { alpha, beta };
}

test('selects the next same-name channel on the first click while saving a fresh alias @smoke', async ({
  page,
}, testInfo) => {
  const scenario = studioScenario(true);
  const { alpha, beta } = await openStudioPicker(page, testInfo, scenario);
  await expect(alpha).toContainText('Studio #aaaaaaaa');
  await expect(beta).toContainText('Studio #bbbbbbbb');
  await expect(alpha).toHaveAccessibleName(
    'Studio #aaaaaaaa Not enough samples (0)',
  );
  await expect(beta).toHaveAccessibleName(
    'Studio #bbbbbbbb Not enough samples (0)',
  );
  await expect(
    page.locator('[data-model-favorite]:visible').first(),
  ).toHaveAccessibleName(
    /^(?:Add to favorites|Remove from favorites): Studio #aaaaaaaa$/,
  );
  await alpha.locator('xpath=../../button[@data-channel-alias]').click();
  const input = page.locator('[data-channel-input]');
  await expect(input).toBeVisible();
  await input.fill('Blue2');
  const box = await beta.boundingBox();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await expect.poll(() => scenario.currentModel).toBe('model-b');
  await expect
    .poll(() =>
      page.evaluate(
        (key) => localStorage.getItem(key),
        `qwen.modelAlias.v1.${alphaKey}`,
      ),
    )
    .toBe('Blue2');
  await page.locator('[data-web-shell-model-button]').click();
  await expect(alpha).toContainText('Blue2');
  await expect(alpha).toHaveAccessibleName(
    'Studio #aaaaaaaa Blue2 Not enough samples (0)',
  );
  await alpha.locator('xpath=../../button[@data-channel-alias]').click();
  const editInput = page.locator('[data-channel-input]');
  await expect(editInput).toBeVisible();
  await editInput.fill('Saved');
  await page
    .locator('[data-channel-alias-save]')
    .click({ position: { x: 4, y: 4 } });
  await expect(page.locator('[data-channel-input]')).toHaveCount(0);
  await expect(alpha).toContainText('Saved');
  await expect(alpha).toHaveAccessibleName(
    'Studio #aaaaaaaa Saved Not enough samples (0)',
  );
});

test('hides channel fingerprints and alias editing by default @smoke', async ({
  page,
}, testInfo) => {
  const scenario = studioScenario(false);
  const { alpha, beta } = await openStudioPicker(page, testInfo, scenario);
  await expect(alpha).toHaveAccessibleName('Studio');
  await expect(beta).toHaveAccessibleName('Studio');
  await expect(alpha).not.toContainText('#');
  await expect(alpha).not.toContainText('samples');
  await expect(page.locator('[data-channel-alias]')).toHaveCount(0);
});
