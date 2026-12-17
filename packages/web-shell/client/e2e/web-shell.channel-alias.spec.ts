import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('selects the next channel route on the first click while saving a fresh alias @smoke', async ({
  page,
}, testInfo) => {
  const alphaKey = 'a'.repeat(64);
  const betaKey = 'b'.repeat(64);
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
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await page.locator('[data-web-shell-model-button]').click();
  const alpha = page.locator('[data-model-id="model-a"]');
  const beta = page.locator('[data-model-id="model-b"]');
  await expect(alpha).toBeVisible();
  await expect(beta).toBeVisible();
  await alpha.locator('xpath=../../button[@data-channel-alias]').click();
  const input = page.locator('[data-channel-input]');
  await expect(input).toBeVisible();
  await input.fill('Blue2');
  const box = await beta.boundingBox();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await expect(page.locator('[data-web-shell-model-button]')).toContainText(
    'Beta Model',
  );
  expect(
    await page.evaluate(
      (key) => localStorage.getItem(key),
      `qwen.modelAlias.v1.${alphaKey}`,
    ),
  ).toBe('Blue2');
});
