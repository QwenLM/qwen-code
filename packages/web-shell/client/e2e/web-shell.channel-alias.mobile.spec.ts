import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

test('selects the next channel route on the first touch tap while saving a fresh alias @smoke', async ({
  page,
}, testInfo) => {
  const alphaKey = 'c'.repeat(64);
  const betaKey = 'd'.repeat(64);
  const scenario = createWebShellDaemonScenario({
    currentModel: 'model-a',
    state: {
      models: {
        currentModelId: 'model-a',
        availableModels: [
          {
            modelId: 'model-a',
            name: 'Alpha Model',
            _meta: { channelKey: alphaKey },
          },
          {
            modelId: 'model-b',
            name: 'Beta Model',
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
              name: 'Alpha Model',
              contextLimit: 131_072,
              isCurrent: true,
              isRuntime: false,
              channelKey: alphaKey,
            },
            {
              modelId: 'model-b',
              baseModelId: 'model-b',
              name: 'Beta Model',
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
  const alpha = sheet.locator('[data-model-id="model-a"]:visible');
  const beta = sheet.locator('[data-model-id="model-b"]:visible');
  await expect(alpha).toBeVisible();
  await expect(beta).toBeVisible();
  await alpha.locator('xpath=../../button[@data-channel-alias]').tap();
  const input = page.locator('[data-channel-input]');
  await expect(input).toBeVisible();
  await input.fill('TouchBlue');
  await beta.tap();
  await expect.poll(() => scenario.currentModel).toBe('model-b');
  expect(
    await page.evaluate(
      (key) => localStorage.getItem(key),
      `qwen.modelAlias.v1.${alphaKey}`,
    ),
  ).toBe('TouchBlue');
});
