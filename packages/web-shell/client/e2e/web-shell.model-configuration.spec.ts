/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { openSidebarSettings } from './utils/sidebar';
import { expect, test, type Page, type TestInfo } from './utils/test';
import { submitLocalCommand } from './visuals/harness';

test('moves the default radio when selecting from welcome settings', async ({
  page,
}, testInfo) => {
  await openModelSettings(page, testInfo, true);
  const current = modelRow(page, 'Qwen Test').getByRole('radio');
  const configured = modelRow(page, 'Configured Test Model').getByRole('radio');
  await expect(current).toBeChecked();
  await configured.click();
  await expect(configured).toBeChecked();
  await expect(current).not.toBeChecked();
});

import type {
  DaemonAuthProviderCatalog,
  DaemonAuthProviderInstallRequest,
  DaemonModelConfiguration,
} from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';
import {
  chooseModelAction,
  modelRow,
  openModelActions,
} from './utils/modelSettings';

async function openModelSettings(
  page: Page,
  testInfo: TestInfo,
  welcome: boolean | 'harness' = false,
) {
  const scenario = createWebShellDaemonScenario({
    settings: {
      settings: (
        [
          ['fastModel', 'Fast Model'],
          ['advisorModel', 'Advisor Model'],
          ['imageModel', 'Image Model'],
          ['videoModel', 'Video Model'],
          ['voiceModel', 'Voice Model'],
        ] as const
      ).map(([key, label]) => ({
        key,
        type: 'string',
        label,
        category: 'Model',
        requiresRestart: false,
        default: '',
        values: { effective: '' },
      })),
    },
    voice: {
      availableVoiceModels: [
        { id: 'qwen3-asr-flash', transport: 'qwen-asr-chat' },
        { id: 'qwen3-asr-flash-realtime', transport: 'qwen-asr-realtime' },
      ],
    },
  });
  scenario.capabilities.features.push('voice_transcribe');
  scenario.providers.providers.push({
    kind: 'model_provider',
    status: 'ok',
    authType: 'openai',
    current: false,
    models: [
      {
        modelId: 'configured-test-model',
        configurationKey: 'configured-test-key',
        baseModelId: 'configured-test-model',
        name: 'Configured Test Model',
        description: 'Configured for image and audio input.',
        contextLimit: 131072,
        modalities: { image: true, audio: true, video: false, pdf: false },
        baseUrl: 'https://models.example/v1',
        envKey: 'WEB_SHELL_TEST_API_KEY',
        isCurrent: false,
        isRuntime: false,
      },
      {
        modelId: 'configured-test-model',
        configurationKey: 'configured-second-key',
        baseModelId: 'configured-test-model',
        name: 'Configured Second Endpoint',
        baseUrl: 'https://second.example/v1',
        envKey: 'SECOND_API_KEY',
        isCurrent: false,
        isRuntime: false,
      },
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const catalog: DaemonAuthProviderCatalog = {
    v: 1,
    workspaceCwd: scenario.workspaceCwd,
    providers: [
      {
        id: 'custom-openai-compatible',
        label: 'Custom Provider',
        description: 'Custom provider',
        protocol: 'openai',
        protocolOptions: ['openai', 'anthropic', 'gemini'],
        steps: [
          'protocol',
          'wireApi',
          'baseUrl',
          'apiKey',
          'models',
          'advancedConfig',
        ],
        showAdvancedConfig: true,
      },
    ],
    groups: [
      {
        id: 'custom',
        label: 'Custom',
        description: 'Custom providers',
        providerIds: ['custom-openai-compatible'],
      },
    ],
  };
  await page.route('**/workspace/auth/providers', (route) =>
    route.fulfill({ json: catalog }),
  );
  const configurations: DaemonModelConfiguration[] = [
    {
      key: 'configured-test-key',
      authType: 'openai',
      modelId: 'configured-test-model',
      name: 'Configured Test Model',
      baseUrl: 'https://models.example/v1',
      envKey: 'WEB_SHELL_TEST_API_KEY',
      contextWindowSize: 131072,
      purpose: 'chat',
      advisorModel: 'openai:configured-test-model\0https://models.example/v1',
    },
    {
      key: 'configured-second-key',
      authType: 'openai',
      modelId: 'configured-test-model',
      name: 'Configured Second Endpoint',
      baseUrl: 'https://second.example/v1',
      envKey: 'SECOND_API_KEY',
      purpose: 'chat',
      advisorModel: 'openai:configured-test-model\0https://second.example/v1',
    },
    ...['one', 'two'].map((endpoint) => ({
      key: `image-${endpoint}-key`,
      authType: 'openai',
      modelId: 'image-model',
      name: `Image endpoint ${endpoint}`,
      baseUrl: `https://images-${endpoint}.example/v1`,
      envKey: `IMAGE_${endpoint.toUpperCase()}_KEY`,
      purpose: 'image' as const,
      imageModel: `openai:image-model\0https://images-${endpoint}.example/v1`,
    })),
    {
      key: 'voice-config-key',
      authType: 'openai',
      modelId: 'qwen3-asr-flash',
      name: 'Voice Only ASR',
      baseUrl: 'https://voice.example/v1',
      envKey: 'VOICE_API_KEY',
      purpose: 'voice',
    },
  ];
  await page.route('**/workspace/models', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { models: configurations } });
    } else {
      await route.fallback();
    }
  });
  await page.route('**/image-models', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        json: {
          models: configurations.filter((entry) => entry.purpose === 'image'),
        },
      });
    } else {
      await route.fallback();
    }
  });
  await page.route('**/workspace/settings', async (route) => {
    let changed:
      | { key: string; value: unknown; scope: 'user' | 'workspace' }
      | undefined;
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as {
        key: string;
        value: unknown;
        scope: 'user' | 'workspace';
      };
      const setting = scenario.settings.settings.find(
        (item) => item.key === body.key,
      );
      if (setting) {
        setting.values = {
          ...setting.values,
          effective: body.value,
          [body.scope]: body.value,
        };
      }
      changed = body;
    }
    await route.fallback();
    if (changed)
      await daemon.sendEvent({ v: 1, type: 'settings_changed', data: changed });
  });
  await page.goto(
    welcome === 'harness'
      ? `/e2e/settings-harness.html?sessionId=${encodeURIComponent(scenario.sessionId)}`
      : welcome
        ? '/'
        : `/session/${encodeURIComponent(scenario.sessionId)}`,
  );
  if (welcome !== true) {
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId: connection.sessionId }),
    );
  }
  if (welcome === 'harness') {
    await submitLocalCommand(page, '/settings');
  } else if ((page.viewportSize()?.width ?? 1440) < 768) {
    await page
      .getByRole('button', { name: 'Toggle menu', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Main navigation', exact: true })
      .click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
  } else {
    await openSidebarSettings(page);
  }
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: /^Model/ })
    .click();
  const modelList = page.getByTestId('model-management');
  await chooseModelAction(
    page,
    'Configured Test Model',
    'Provider configuration',
  );
  const dialog = page.getByRole('dialog', { name: 'Provider configuration' });
  await expect(
    dialog.getByText('configured-test-model · 131K context · Image · Audio', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(dialog.getByText(/Video/)).toHaveCount(0);
  await expect(
    dialog.getByText('Configured for image and audio input.', { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText('WEB_SHELL_TEST_API_KEY', { exact: true }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(await openModelActions(page, 'Qwen Test')).toHaveText([
    'Provider configuration',
  ]);
  await page.keyboard.press('Escape');
  await expect(
    (await openModelActions(page, 'Configured Test Model')).filter({
      hasText: 'Delete',
    }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await modelList.scrollIntoViewIfNeeded();
  const listBounds = await modelList.boundingBox();
  expect(listBounds).not.toBeNull();
  expect(listBounds!.x).toBeGreaterThanOrEqual(0);
  expect(listBounds!.x + listBounds!.width).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
  await page.screenshot({
    path: testInfo.outputPath('model-list.png'),
    fullPage: true,
  });
  return { daemon, scenario, configurations };
}

async function openAdvancedConfiguration(page: Page, testInfo: TestInfo) {
  await openModelSettings(page, testInfo);
  await page.getByRole('button', { name: '+ Add Model', exact: true }).click();
  await enterCustomConnection(page);
}

async function enterCustomConnection(page: Page) {
  await page.getByRole('button', { name: /Custom providers/ }).click();
  await expect(
    page.getByRole('combobox', { name: 'API format' }),
  ).toContainText('Chat Completions');
  await page
    .getByLabel('Base URL', { exact: true })
    .fill('https://models.example/v1');
  await page.getByLabel('API Key', { exact: true }).fill('test-only-api-key');
  await page
    .getByLabel('Model IDs', { exact: true })
    .fill('test-model, second-model, test-model');
  const context = page.getByLabel('Context window', { exact: true });
  await expect(context).toBeHidden();
  await page
    .getByRole('button', { name: 'Advanced Config (optional)', exact: true })
    .click();
  await expect(context).toBeVisible();
}

async function reviewConfiguration(page: Page) {
  await page
    .getByRole('button', { name: 'Review configuration', exact: true })
    .click();
}

for (const viewport of [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
]) {
  test(`configures and reviews model limits at ${viewport.width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    await openAdvancedConfiguration(page, testInfo);
    await page
      .getByRole('switch', { name: 'Enable thinking', exact: true })
      .check();
    await page
      .getByRole('switch', { name: 'Enable modality', exact: true })
      .check();
    await page.getByRole('checkbox', { name: 'Image', exact: true }).check();
    await page.getByRole('checkbox', { name: 'Video', exact: true }).uncheck();
    await page.getByRole('checkbox', { name: 'Audio', exact: true }).check();
    await expect(
      page.getByRole('checkbox', { name: 'PDF', exact: true }),
    ).not.toBeChecked();
    const context = page.getByLabel('Context window', { exact: true });
    const maxTokens = page.getByLabel('Maximum output tokens', { exact: true });
    await context.fill('131072');
    await context.press('Tab');
    await expect(maxTokens).toBeFocused();
    await maxTokens.fill('8192');
    for (const input of [context, maxTokens]) {
      const bounds = await input.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
    }
    await page.screenshot({
      path: testInfo.outputPath('advanced.png'),
      fullPage: true,
    });
    await reviewConfiguration(page);
    await expect(
      page.getByRole('button', { name: 'Save', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'previous', exact: true }).click();
    await expect(page.getByLabel('Model IDs', { exact: true })).toHaveValue(
      'test-model, second-model, test-model',
    );
    await expect(context).toBeVisible();
    await expect(context).toHaveValue('131072');
    await expect(maxTokens).toHaveValue('8192');
    await expect(
      page.getByRole('switch', { name: 'Enable thinking', exact: true }),
    ).toBeChecked();
    await reviewConfiguration(page);
    await expect(page.getByText('131072', { exact: true })).toBeVisible();
    await expect(page.getByText('8192', { exact: true })).toBeVisible();
    await expect(
      page
        .getByRole('dialog', { name: 'Connect a Provider' })
        .getByText('https://models.example/v1', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText('Image, Audio', { exact: true })).toBeVisible();
    await expect(page.getByText('Set (hidden)', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('dialog', { name: 'Connect a Provider' }),
    ).not.toContainText('test-only-api-key');
    await page.screenshot({
      path: testInfo.outputPath('review.png'),
      fullPage: true,
    });

    const requests: DaemonAuthProviderInstallRequest[] = [];
    let releaseSave: () => void = () => {};
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    await page.route('**/workspace/auth/provider', async (route) => {
      requests.push(
        route.request().postDataJSON() as DaemonAuthProviderInstallRequest,
      );
      await saveGate;
      await route.fulfill({
        json: {
          v: 1,
          providerId: 'custom-openai-compatible',
          providerLabel: 'Custom Provider',
          authType: 'openai',
          message: 'Provider saved.',
        },
      });
    });
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(
      page.getByRole('button', { name: 'Saving...', exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByRole('button', { name: 'previous', exact: true }),
    ).toBeDisabled();
    await expect
      .poll(() => requests)
      .toEqual([
        {
          providerId: 'custom-openai-compatible',
          protocol: 'openai',
          wireApi: 'chat-completions',
          baseUrl: 'https://models.example/v1',
          apiKey: 'test-only-api-key',
          modelIds: ['test-model', 'second-model'],
          advancedConfig: {
            replaceExisting: true,
            enableThinking: true,
            multimodal: { image: true, audio: true },
            contextWindowSize: 131072,
            maxTokens: 8192,
          },
        },
      ]);
    releaseSave();
    await expect(
      page.getByRole('dialog', { name: 'Connect a Provider' }),
    ).toHaveCount(0);
  });
}

test('keeps invalid values editable and preserves defaults on a failed save', async ({
  page,
}, testInfo) => {
  await openAdvancedConfiguration(page, testInfo);
  const context = page.getByLabel('Context window', { exact: true });
  const maxTokens = page.getByLabel('Maximum output tokens', { exact: true });
  for (const input of [context, maxTokens]) {
    for (const value of ['0', '-1', '1.5', 'abc', '10000001']) {
      await input.fill(value);
      await reviewConfiguration(page);
      await expect(input).toHaveValue(value);
      await expect(input).toHaveAttribute('aria-invalid', 'true');
      await expect(
        page.getByRole('button', { name: 'Save', exact: true }),
      ).toHaveCount(0);
    }
    await input.fill('');
  }
  await page
    .getByRole('switch', { name: 'Enable modality', exact: true })
    .check();
  await page.getByRole('checkbox', { name: 'Image', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: 'Video', exact: true }).uncheck();
  await reviewConfiguration(page);
  await expect(
    page.getByText('Select at least one input type or turn off modality.', {
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole('switch', { name: 'Enable modality', exact: true })
    .uncheck();
  await reviewConfiguration(page);

  const requests: DaemonAuthProviderInstallRequest[] = [];
  await page.route('**/workspace/auth/provider', async (route) => {
    requests.push(
      route.request().postDataJSON() as DaemonAuthProviderInstallRequest,
    );
    await route.fulfill(
      requests.length === 1
        ? {
            status: 500,
            json: {
              error: 'Test save failed',
              code: 'save_failed',
            },
          }
        : {
            json: {
              v: 1,
              providerId: 'custom-openai-compatible',
              providerLabel: 'Custom Provider',
              authType: 'openai',
              message: 'Provider saved.',
            },
          },
    );
  });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  await expect(page.getByRole('alert')).toContainText('Test save failed');
  await expect(
    page.getByRole('button', { name: 'Save', exact: true }),
  ).toBeEnabled();
  await page.getByRole('button', { name: 'previous', exact: true }).click();
  await expect(context).toHaveValue('');
  await expect(maxTokens).toHaveValue('');
  await expect(
    page.getByRole('switch', { name: 'Enable modality', exact: true }),
  ).not.toBeChecked();
  await reviewConfiguration(page);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[0]).toHaveProperty('wireApi', 'chat-completions');
  expect(requests[0]).toHaveProperty('advancedConfig', {
    replaceExisting: true,
  });
  expect(requests[1]).toEqual(requests[0]);
  await expect(
    page.getByRole('dialog', { name: 'Connect a Provider' }),
  ).toHaveCount(0);
});

test('starts a fresh provider configuration with default limits and capabilities', async ({
  page,
}, testInfo) => {
  await openAdvancedConfiguration(page, testInfo);
  await page.getByLabel('Context window', { exact: true }).fill('2048');
  await page.getByLabel('Maximum output tokens', { exact: true }).fill('4096');
  await page
    .getByRole('switch', { name: 'Enable thinking', exact: true })
    .check();
  await page
    .getByRole('switch', { name: 'Enable modality', exact: true })
    .check();
  await page.getByRole('checkbox', { name: 'Image', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: 'Video', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: 'Audio', exact: true }).check();
  await page.getByRole('combobox', { name: 'Model purpose' }).click();
  await page
    .getByRole('option', { name: 'Image generation', exact: true })
    .click();
  await page.getByRole('button', { name: 'previous', exact: true }).click();
  await enterCustomConnection(page);
  await expect(
    page.getByRole('combobox', { name: 'Model purpose' }),
  ).toContainText('Conversation');
  await expect(page.getByLabel('Context window', { exact: true })).toHaveValue(
    '',
  );
  await expect(
    page.getByLabel('Maximum output tokens', { exact: true }),
  ).toHaveValue('');
  await expect(
    page.getByRole('switch', { name: 'Enable thinking', exact: true }),
  ).not.toBeChecked();
  await expect(
    page.getByRole('switch', { name: 'Enable modality', exact: true }),
  ).not.toBeChecked();
  await page
    .getByRole('switch', { name: 'Enable modality', exact: true })
    .check();
  await expect(
    page.getByRole('checkbox', { name: 'Image', exact: true }),
  ).toBeChecked();
  await expect(
    page.getByRole('checkbox', { name: 'Video', exact: true }),
  ).toBeChecked();
  await expect(
    page.getByRole('checkbox', { name: 'Audio', exact: true }),
  ).not.toBeChecked();
  await expect(
    page.getByRole('checkbox', { name: 'PDF', exact: true }),
  ).not.toBeChecked();
});

function roleSetting(page: Page, name: string) {
  return page
    .getByRole('group')
    .filter({
      has: page.locator('[data-slot="field-label"]').filter({ hasText: name }),
    })
    .locator('button:not([data-reset-setting])');
}

test('revoking add permission closes auxiliary setup and keeps existing choices available', async ({
  page,
}, testInfo) => {
  await openModelSettings(page, testInfo, 'harness');
  await roleSetting(page, 'Image Model').click();
  const add = page.getByRole('button', { name: 'Add Image Model' });
  await add.click();
  await expect(
    page
      .getByRole('dialog', { name: 'Add Image Model' })
      .getByLabel('Base URL', { exact: true }),
  ).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('model-management-change', {
        detail: { allowAdd: false },
      }),
    ),
  );
  await expect(
    page.getByRole('listbox', { name: 'Set Image Model' }),
  ).toBeVisible();
  await expect(add).toHaveCount(0);
  await expect(
    page.getByRole('option', { name: /Image endpoint/ }),
  ).toHaveCount(2);
});

test('adds video from an empty picker and binds the selected protocol and endpoint', async ({
  page,
}, testInfo) => {
  const { daemon } = await openModelSettings(page, testInfo);
  const baseUrl = 'https://videos.example';
  const modelId = 'custom-video';
  const videoModel = `openai:${modelId}\0${baseUrl}`;
  const requests: DaemonAuthProviderInstallRequest[] = [];
  await page.route('**/models?scene=video', (route) =>
    route.fulfill({
      json: {
        models: requests.length
          ? [
              {
                authType: 'openai',
                modelId,
                baseUrl: `${baseUrl}/`,
                videoModel,
              },
            ]
          : [],
      },
    }),
  );
  await page.route('**/workspace/auth/provider', async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({
      json: {
        authType: 'openai',
        modelId: 'current-chat',
        baseUrl: 'https://chat.example/v1',
      },
    });
  });
  await roleSetting(page, 'Video Model').click();
  const add = page.getByRole('button', { name: 'Add Video Model' });
  await add.click();
  await page
    .getByRole('dialog', { name: 'Add Video Model' })
    .getByRole('button', { name: 'cancel', exact: true })
    .click();
  await expect(add).toBeVisible();
  expect(requests).toHaveLength(0);
  await add.click();
  const dialog = page.getByRole('dialog', { name: 'Add Video Model' });
  await expect(dialog.getByRole('combobox')).toHaveCount(1);
  const baseUrlInput = dialog.getByLabel('Base URL', { exact: true });
  await expect(baseUrlInput).toHaveAccessibleDescription(/video-synthesis/);
  await dialog.getByRole('combobox', { name: 'Video protocol' }).click();
  await page.getByRole('option', { name: 'OpenAI-compatible Videos' }).click();
  await expect(baseUrlInput).toHaveAccessibleDescription(/without \/videos/);
  await baseUrlInput.fill(baseUrl);
  await dialog.getByLabel('API Key', { exact: true }).fill('dummy-key');
  await dialog.getByLabel('Model IDs', { exact: true }).fill(modelId);
  await reviewConfiguration(page);
  await dialog.getByRole('button', { name: 'Save and use' }).click();
  await expect
    .poll(() =>
      daemon.requests
        .filter((r) => r.method === 'POST' && r.path === '/workspace/settings')
        .map((r) => r.body),
    )
    .toContainEqual({
      scope: 'workspace',
      key: 'videoModel',
      value: videoModel,
    });
  expect(requests).toMatchObject([
    {
      modelIds: [modelId],
      baseUrl,
      advancedConfig: { purpose: 'video', videoProtocol: 'openai-videos' },
    },
  ]);
  expect(daemon.modelRequests()).toHaveLength(0);
});

test('leaves a batch of image models for manual selection after a failed save and retry', async ({
  page,
}, testInfo) => {
  const { daemon } = await openModelSettings(page, testInfo);
  let attempts = 0;
  await page.route('**/workspace/auth/provider', async (route) => {
    attempts++;
    await route.fulfill(
      attempts === 1
        ? { status: 400, json: { error: 'Retry setup' } }
        : { json: { authType: 'openai' } },
    );
  });
  await roleSetting(page, 'Image Model').click();
  await page.getByRole('button', { name: 'Add Image Model' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Image Model' });
  await expect(dialog.getByRole('combobox')).toHaveCount(0);
  await dialog
    .getByLabel('Base URL', { exact: true })
    .fill('https://images-one.example/v1');
  await dialog.getByLabel('API Key', { exact: true }).fill('dummy-key');
  await dialog
    .getByLabel('Model IDs', { exact: true })
    .fill('image-model, another');
  await reviewConfiguration(page);
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await save.click();
  await expect(dialog.getByRole('alert')).toContainText('Retry setup');
  await save.click();
  await expect(
    page.getByRole('listbox', { name: 'Set Image Model' }),
  ).toBeVisible();
  expect(attempts).toBe(2);
  expect(
    daemon.requests.filter(
      (r) => r.method === 'POST' && r.path === '/workspace/settings',
    ),
  ).toHaveLength(0);
});

test('retries role configurations after closing and reopening a failed picker', async ({
  page,
}, testInfo) => {
  const { configurations } = await openModelSettings(page, testInfo);
  let reads = 0;
  await page.route('**/workspace/models', async (route) => {
    reads += 1;
    await route.fulfill(
      reads === 1
        ? {
            status: 500,
            json: { error: 'Temporary model configuration failure' },
          }
        : { json: { models: configurations } },
    );
  });
  // Advisor Model is user-only and hidden on the Workspace tab.
  await page.getByRole('tab', { name: 'User', exact: true }).click();
  await roleSetting(page, 'Advisor Model').click();
  const picker = page.getByRole('listbox', { name: 'Set Advisor Model' });
  await expect(picker.getByRole('alert')).toContainText(
    'Temporary model configuration failure',
  );
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await roleSetting(page, 'Advisor Model').click();
  await expect(
    picker.getByRole('option', {
      name: /Configured (Test Model|Second Endpoint)/,
    }),
  ).toHaveCount(2);
  expect(reads).toBe(2);
});

test('selects Advisor defaults, endpoint-specific image routes, and voice-only ASR choices', async ({
  page,
}, testInfo) => {
  const { daemon } = await openModelSettings(page, testInfo);
  // Advisor Model is user-only; configure it on the User tab, then return to
  // the Workspace tab for workspace-scoped Image/Voice model picks.
  await page.getByRole('tab', { name: 'User', exact: true }).click();
  await roleSetting(page, 'Advisor Model').click();
  const advisor = page.getByRole('listbox', { name: 'Set Advisor Model' });
  await expect(
    advisor.getByRole('option', {
      name: /Configured (Test Model|Second Endpoint)/,
    }),
  ).toHaveCount(2);
  await advisor
    .getByRole('option', { name: /Configured Second Endpoint/ })
    .click();
  await expect
    .poll(() =>
      daemon.requests
        .filter(
          (request) =>
            request.method === 'POST' && request.path === '/workspace/settings',
        )
        .map((request) => request.body),
    )
    .toContainEqual({
      scope: 'user',
      key: 'advisorModel',
      value: 'openai:configured-test-model\0https://second.example/v1',
    });
  await roleSetting(page, 'Advisor Model').click();
  await advisor.getByRole('option', { name: /Disabled/ }).click();
  await expect
    .poll(() =>
      daemon.requests
        .filter(
          (request) =>
            request.method === 'POST' && request.path === '/workspace/settings',
        )
        .map((request) => request.body),
    )
    .toContainEqual({
      scope: 'user',
      key: 'advisorModel',
      value: '',
    });

  await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
  await roleSetting(page, 'Image Model').click();
  const images = page.getByRole('listbox', { name: 'Set Image Model' });
  await expect(
    images.getByRole('option', { name: /Image endpoint/ }),
  ).toHaveCount(2);
  await images.getByRole('option', { name: /Image endpoint two/ }).click();
  await expect
    .poll(() =>
      daemon.requests
        .filter(
          (request) =>
            request.method === 'POST' && request.path === '/workspace/settings',
        )
        .map((request) => request.body),
    )
    .toContainEqual({
      scope: 'workspace',
      key: 'imageModel',
      value: 'openai:image-model\0https://images-two.example/v1',
    });
  await roleSetting(page, 'Image Model').click();
  await expect(
    images.getByRole('option', { name: /Image endpoint two/ }),
  ).toHaveAttribute('aria-selected', 'true');
  await images.getByRole('option', { name: /Disabled/ }).click();
  await expect
    .poll(() =>
      daemon.requests
        .filter(
          (request) =>
            request.method === 'POST' && request.path === '/workspace/settings',
        )
        .map((request) => request.body),
    )
    .toContainEqual({
      scope: 'workspace',
      key: 'imageModel',
      value: '',
    });

  await roleSetting(page, 'Voice Model').click();
  const voices = page.getByRole('listbox', { name: 'Set Voice Model' });
  // The voice picker now offers a Disabled default row alongside the two ASR
  // routes, matching the advisor and image pickers.
  await expect(voices.getByRole('option')).toHaveCount(3);
  await expect(voices.getByRole('option', { name: /Disabled/ })).toHaveCount(1);
  await voices
    .getByRole('option', { name: /qwen3-asr-flash-realtime/ })
    .click();
  await expect
    .poll(() =>
      daemon.requests
        .filter(
          (request) =>
            request.method === 'POST' && request.path === '/workspace/settings',
        )
        .map((request) => request.body),
    )
    .toContainEqual({
      scope: 'workspace',
      key: 'voiceModel',
      value: 'qwen3-asr-flash-realtime',
    });
  expect(
    daemon.requests.some((request) => request.path === '/workspace/voice'),
  ).toBe(true);
  expect(daemon.modelRequests()).toHaveLength(0);
  await page.screenshot({
    path: testInfo.outputPath('model-roles.png'),
    fullPage: true,
  });
});

for (const [purpose, label, modelId] of [
  ['image', 'Image generation', 'image-generation-test'],
  ['voice', 'Voice transcription', 'qwen3-asr-flash'],
] as const) {
  test(`adds custom ${purpose} model configuration without a conversation-model request`, async ({
    page,
  }, testInfo) => {
    const { daemon } = await openModelSettings(page, testInfo);
    await page
      .getByRole('button', { name: '+ Add Model', exact: true })
      .click();
    await enterCustomConnection(page);
    await page.getByLabel('Model IDs', { exact: true }).fill(modelId);
    await page.getByRole('combobox', { name: 'Model purpose' }).click();
    await page.getByRole('option', { name: label, exact: true }).click();
    await expect(
      page.getByRole('switch', { name: 'Enable thinking', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByLabel('Maximum output tokens', { exact: true }),
    ).toHaveCount(0);
    await page.getByLabel('Context window', { exact: true }).fill('32768');
    await reviewConfiguration(page);
    const dialog = page.getByRole('dialog', { name: 'Connect a Provider' });
    await expect(dialog.getByText(label, { exact: true })).toBeVisible();
    const requests: DaemonAuthProviderInstallRequest[] = [];
    await page.route('**/workspace/auth/provider', async (route) => {
      requests.push(
        route.request().postDataJSON() as DaemonAuthProviderInstallRequest,
      );
      await route.fulfill({
        json: {
          v: 1,
          providerId: 'custom-openai-compatible',
          providerLabel: 'Custom Provider',
          authType: 'openai',
          message: 'Provider saved.',
        },
      });
    });
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect
      .poll(() => requests)
      .toEqual([
        {
          providerId: 'custom-openai-compatible',
          protocol: 'openai',
          wireApi: 'chat-completions',
          baseUrl: 'https://models.example/v1',
          apiKey: 'test-only-api-key',
          modelIds: [modelId],
          advancedConfig: {
            replaceExisting: true,
            purpose,
            contextWindowSize: 32768,
          },
        },
      ]);
    await expect(dialog).toHaveCount(0);
    expect(daemon.modelRequests()).toHaveLength(0);
  });
}

test('reports a failed runtime sync after saving a context window', async ({
  page,
}, testInfo) => {
  const { configurations } = await openModelSettings(page, testInfo);
  await page.route('**/workspace/models', async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.fallback();
      return;
    }
    expect(route.request().postDataJSON()).toEqual({
      key: 'configured-test-key',
      contextWindowSize: 65536,
    });
    configurations.find(
      (item) => item.key === 'configured-test-key',
    )!.contextWindowSize = 65536;
    await route.fulfill({
      json: {
        updated: true,
        requiresRestart: true,
        runtimeSync: { status: 'failed' },
      },
    });
  });
  const edit = page.getByRole('button', {
    name: 'Provider window limit Configured Test Model',
    exact: true,
  });
  await chooseModelAction(
    page,
    'Configured Test Model',
    'Provider configuration',
  );
  await edit.click();
  await page.getByLabel('Provider window limit', { exact: true }).fill('65536');
  await page
    .getByRole('button', { name: 'save Configured Test Model', exact: true })
    .click();
  await expect(page.getByRole('status')).toContainText(
    'The change was saved, but running sessions could not be refreshed. Restart qwen serve before using the updated model list.',
  );
  await edit.click();
  await expect(
    page.getByLabel('Provider window limit', { exact: true }),
  ).toHaveValue('65536');
});

test('edits a persisted context window, retries a failure, and resets to automatic', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { configurations } = await openModelSettings(page, testInfo);
  const reloadSettings = async () => {
    await page.reload();
    await expect(page).toHaveURL(/\/settings\?category=Model$/);
    await expect(page.getByTestId('inline-panel')).toHaveAttribute(
      'aria-label',
      'Settings',
    );
    await expect(
      page
        .getByRole('navigation', { name: 'Settings' })
        .getByRole('button', { name: /^Model/ }),
    ).toHaveAttribute('aria-current', 'page');
  };
  const configuration = configurations.find(
    (item) => item.key === 'configured-test-key',
  )!;
  const updates: Array<{ key: string; contextWindowSize: number | null }> = [];
  let failNextSave = true;
  await page.route('**/workspace/models', async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.fallback();
      return;
    }
    const body = route.request().postDataJSON() as {
      key: string;
      contextWindowSize: number | null;
    };
    updates.push(body);
    if (failNextSave) {
      failNextSave = false;
      await route.fulfill({
        status: 500,
        json: {
          error: 'Test context save failed',
          code: 'write_failed',
        },
      });
      return;
    }
    if (body.contextWindowSize === null) delete configuration.contextWindowSize;
    else configuration.contextWindowSize = body.contextWindowSize;
    await route.fulfill({ json: { updated: true, requiresRestart: true } });
  });
  const edit = page.getByRole('button', {
    name: 'Provider window limit Configured Test Model',
    exact: true,
  });
  await chooseModelAction(
    page,
    'Configured Test Model',
    'Provider configuration',
  );
  await edit.click();
  const context = page.getByLabel('Provider window limit', { exact: true });
  await expect(context).toHaveValue('131072');
  await context.fill('0');
  await expect(
    page.getByRole('button', {
      name: 'save Configured Test Model',
      exact: true,
    }),
  ).toBeDisabled();
  expect(updates).toHaveLength(0);
  await context.fill('65536');
  await page
    .getByRole('button', { name: 'save Configured Test Model', exact: true })
    .click();
  await expect(page.getByRole('alert')).toContainText(
    'Test context save failed',
  );
  await expect(context).toHaveValue('65536');
  await page
    .getByRole('button', { name: 'save Configured Test Model', exact: true })
    .click();
  await expect(edit).toBeVisible();
  await expect
    .poll(() => updates)
    .toEqual([
      { key: 'configured-test-key', contextWindowSize: 65536 },
      { key: 'configured-test-key', contextWindowSize: 65536 },
    ]);
  await expect(
    page.getByText('Saved. Restart existing sessions to apply.', {
      exact: true,
    }),
  ).toBeVisible();
  await edit.click();
  await expect(
    page.getByText('Saved. Restart existing sessions to apply.', {
      exact: true,
    }),
  ).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Cancel Configured Test Model', exact: true })
    .click();
  await reloadSettings();
  await chooseModelAction(
    page,
    'Configured Test Model',
    'Provider configuration',
  );
  await edit.click();
  await expect(context).toHaveValue('65536');
  await context.fill('');
  await page
    .getByRole('button', { name: 'save Configured Test Model', exact: true })
    .click();
  await expect(edit).toBeVisible();
  await expect
    .poll(() => updates.at(-1))
    .toEqual({ key: 'configured-test-key', contextWindowSize: null });
  await reloadSettings();
  await chooseModelAction(
    page,
    'Configured Test Model',
    'Provider configuration',
  );
  await edit.click();
  await expect(context).toHaveValue('');
  await page.screenshot({
    path: testInfo.outputPath('edit-context-window-mobile.png'),
    fullPage: true,
  });
});
