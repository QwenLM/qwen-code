import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  installMockDaemon,
  turnCompleteEvent,
  type DaemonRequestRecord,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const qwen38ReasoningConfigOptions = (currentValue = 'xhigh') => [
  {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    type: 'select',
    currentValue,
    options: [
      { value: 'none', name: 'Thinking off' },
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'xhigh', name: 'Extra high' },
    ],
    _meta: {
      'qwenCode/reasoning': { defaultEffort: 'xhigh' },
    },
  },
];

test('remembers Welcome-selected effort across sessions when the daemon confirms startupConfig persistence @smoke', async ({
  page,
}, testInfo) => {
  const stableModel = {
    modelId: 'qwen3.8-max',
    baseModelId: 'qwen3.8-max',
    name: 'qwen3.8-max',
    contextLimit: 131_072,
    isCurrent: true,
    isRuntime: false,
    configOptions: qwen38ReasoningConfigOptions('xhigh'),
  };
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    capabilities: {
      features: [
        ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
        'session_startup_config',
      ],
    },
    state: {
      configOptions: qwen38ReasoningConfigOptions('xhigh'),
      models: {
        currentModelId: 'qwen3.8-max',
        availableModels: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'qwen3.8-max',
            contextLimit: 131_072,
          },
        ],
      },
    },
    providers: {
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen-oauth',
          current: true,
          models: [stableModel],
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const modelButton = page.locator('[data-web-shell-model-button]');
  await expect(modelButton).toHaveAccessibleName(/Extra High/);

  await openReasoning(page);
  const controls = page.locator('[data-web-shell-model-reasoning]');
  const medium = controls.locator('[data-web-shell-effort="medium"]');
  await medium.click();
  await expect(controls).toBeHidden();
  await expect(modelButton).toHaveAccessibleName(/Medium/);

  await fillComposer(page, 'Create a session with the Welcome effort');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect
    .poll(
      () =>
        daemon.requests.filter(
          (request) => request.method === 'POST' && request.path === '/session',
        ).length,
    )
    .toBe(1);
  const createRequest = daemon.requests.find(
    (request) => request.method === 'POST' && request.path === '/session',
  )!;
  expect(requestBodyRecord(createRequest)).toMatchObject({
    startupConfig: {
      modelServiceId: 'qwen3.8-max',
      reasoningEffort: 'medium',
    },
    persistReasoningPreference: true,
  });
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(daemon.configOptionRequests()).toHaveLength(0);
  await daemon.sendEvent(
    turnCompleteEvent('welcome-effort-persisted', { id: 1 }),
  );

  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect(modelButton).toHaveAccessibleName(/Medium/);
});

test('applies a startupConfig model and effort to mock state when it differs from the initial model @smoke', async ({
  page,
}, testInfo) => {
  const currentModel = {
    modelId: 'qwen3.8-max',
    baseModelId: 'qwen3.8-max',
    name: 'Qwen 3.8 Max',
    contextLimit: 131_072,
    isCurrent: true,
    isRuntime: false,
    configOptions: qwen38ReasoningConfigOptions('xhigh'),
  };
  const altModel = {
    modelId: 'qwen-test-alt',
    baseModelId: 'qwen-test-alt',
    name: 'Qwen Test Alt',
    contextLimit: 131_072,
    isCurrent: false,
    isRuntime: false,
    configOptions: qwen38ReasoningConfigOptions('xhigh'),
  };
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    capabilities: {
      features: [
        ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
        'session_startup_config',
      ],
    },
    state: {
      configOptions: qwen38ReasoningConfigOptions('xhigh'),
      models: {
        currentModelId: 'qwen3.8-max',
        availableModels: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            contextLimit: 131_072,
          },
          {
            modelId: 'qwen-test-alt',
            baseModelId: 'qwen-test-alt',
            name: 'Qwen Test Alt',
            contextLimit: 131_072,
          },
        ],
      },
    },
    providers: {
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'qwen-oauth',
          current: true,
          models: [currentModel, altModel],
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const modelButton = page.locator('[data-web-shell-model-button]');
  await modelButton.click();
  const picker = page.locator('[data-web-shell-toolbar-popover]').first();
  await picker.locator('[data-model-id="qwen-test-alt"]').click();
  await expect(modelButton).toHaveAccessibleName(/Qwen Test Alt|qwen-test-alt/);

  await modelButton.click();
  await picker.locator('[data-model-id="qwen-test-alt"]').hover();
  const controls = page.locator('[data-web-shell-model-reasoning]');
  await expect(controls).toBeVisible();
  await controls.locator('[data-web-shell-effort="medium"]').click();

  await fillComposer(page, 'Create a session on the alternate model');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect
    .poll(
      () =>
        daemon.requests.filter(
          (request) => request.method === 'POST' && request.path === '/session',
        ).length,
    )
    .toBe(1);
  const createRequest = daemon.requests.find(
    (request) => request.method === 'POST' && request.path === '/session',
  )!;
  expect(requestBodyRecord(createRequest)).toMatchObject({
    startupConfig: {
      modelServiceId: 'qwen-test-alt',
      reasoningEffort: 'medium',
    },
    persistReasoningPreference: true,
  });
  const stateOption = (
    scenario.state.configOptions as Array<{
      id?: string;
      currentValue?: string;
    }>
  ).find((option) => option.id === 'reasoning_effort');
  expect(scenario.currentModel).toBe('qwen-test-alt');
  expect(stateOption?.currentValue).toBe('medium');
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await daemon.sendEvent(
    turnCompleteEvent('welcome-alternate-model', { id: 1 }),
  );
});

async function openReasoning(page: Page, modelId = 'qwen3.8-max') {
  await page.locator('[data-web-shell-model-button]').click();
  const picker = page.locator('[data-web-shell-toolbar-popover]').first();
  await picker.locator(`[data-model-id="${modelId}"]`).hover();
  await expect(page.locator('[data-web-shell-model-reasoning]')).toBeVisible();
}

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

async function fillComposer(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+A' : 'Control+A',
  );
  await page.keyboard.type(text);
}

function requestBodyRecord(
  request: DaemonRequestRecord,
): Record<string, unknown> {
  expect(typeof request.body).toBe('object');
  expect(request.body).not.toBeNull();
  expect(Array.isArray(request.body)).toBe(false);
  return request.body as Record<string, unknown>;
}
