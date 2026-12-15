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
  await expect(modelButton).toContainText('qwen3.8-max · Extra High');

  await openReasoning(page);
  const medium = page.locator('[data-web-shell-effort="medium"]');
  await medium.click();
  await expect(modelButton).toContainText('qwen3.8-max · Medium');
  await closeReasoningPicker(page);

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
  expect(daemon.configOptionRequests()).toHaveLength(0);
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await daemon.sendEvent(
    turnCompleteEvent('welcome-effort-persisted', { id: 1 }),
  );

  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect(modelButton).toContainText('qwen3.8-max · Medium');
});

async function openReasoning(page: Page) {
  await page.locator('[data-web-shell-model-button]').click();
  await page.locator('[data-web-shell-model-submenu-trigger]').click();
}

async function closeReasoningPicker(page: Page) {
  await page.keyboard.press('Escape');
  const trigger = page.locator('[data-web-shell-model-submenu-trigger]');
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeHidden();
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
