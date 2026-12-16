import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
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

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

function firstRequest(
  requests: readonly DaemonRequestRecord[],
): DaemonRequestRecord {
  const request = requests[0];
  if (!request) throw new Error('Expected a recorded daemon request.');
  return request;
}

function requestBodyRecord(
  request: DaemonRequestRecord,
): Record<string, unknown> {
  expect(typeof request.body).toBe('object');
  expect(request.body).not.toBeNull();
  expect(Array.isArray(request.body)).toBe(false);
  return request.body as Record<string, unknown>;
}

async function openReasoning(page: Page) {
  await page.locator('[data-web-shell-model-button]').click();
  await expect(page.locator('[data-web-shell-model-reasoning]')).toBeVisible();
}

async function closeReasoningPicker(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-web-shell-model-reasoning]')).toBeHidden();
  await expect(page.locator('[data-web-shell-model-button]')).toBeFocused();
}

test('changes desktop effort in two clicks without refreshing models @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: { configOptions: qwen38ReasoningConfigOptions('none') },
  });
  scenario.capabilities.features.push('workspace_model_reload');
  const daemon = await installScenario(page, scenario, testInfo);
  let reloads = 0;
  await page.route('**/workspaces/*/models/reload', (route) => {
    reloads += 1;
    return route.fulfill({ json: { status: 'applied' } });
  });
  await gotoSession(page, scenario, daemon);

  const effort = page.locator('[data-web-shell-effort-button]');
  await expect(effort).toContainText('Thinking Off');
  await effort.click();
  const controls = page.locator('[data-web-shell-model-reasoning]');
  await expect(controls).toBeVisible();
  await expect(page.locator('[data-model-id]')).toHaveCount(0);
  await controls.locator('[data-web-shell-effort="medium"]').click();
  await expect(controls).toBeHidden();
  await expect(effort).toContainText('Medium');
  expect(daemon.configOptionRequests().map((request) => request.body)).toEqual([
    { configId: 'reasoning_effort', value: 'medium', persistIfUnset: true },
  ]);
  expect(daemon.modelRequests()).toHaveLength(0);
  expect(reloads).toBe(0);

  await openReasoning(page);
  await expect.poll(() => reloads).toBe(1);
});

test('keeps model, effort and approval mode popovers mutually exclusive', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: { configOptions: qwen38ReasoningConfigOptions() },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const model = page.locator('[data-web-shell-model-button]');
  const effort = page.locator('[data-web-shell-effort-button]');
  const mode = page.locator('[data-web-shell-mode-button]');
  const popovers = page.locator('[data-web-shell-toolbar-popover]');
  const controls = page.locator('[data-web-shell-model-reasoning]');

  await effort.click();
  await expect(controls).toBeVisible();
  await expect(popovers).toHaveCount(1);

  await model.click();
  await expect(page.locator('[data-model-id]').first()).toBeVisible();
  await expect(popovers).toHaveCount(1);
  await expect(controls).toHaveCount(1);

  await effort.click();
  await expect(page.locator('[data-model-id]')).toHaveCount(0);
  await expect(popovers).toHaveCount(1);
  await expect(controls).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(popovers).toHaveCount(0);
  await expect(effort).toBeFocused();

  await effort.click();
  await expect(controls).toBeVisible();
  await mode.click();
  await expect(popovers).toHaveCount(1);
  await expect(controls).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(popovers).toHaveCount(0);
  await expect(mode).toBeFocused();

  const originalViewport = page.viewportSize()!;
  await effort.click();
  await expect(controls).toBeVisible();
  await page.setViewportSize({ width: 400, height: 800 });
  await page.setViewportSize(originalViewport);
  await expect(popovers).toHaveCount(0);
});

test('restores a recent model and effort in two clicks @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: { configOptions: qwen38ReasoningConfigOptions() },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const model = page.locator('[data-web-shell-model-button]');
  const picker = page.locator('[data-web-shell-model-picker]');
  await model.click();
  await picker.locator('[data-web-shell-effort="medium"]').click();
  await expect(picker).toBeHidden();
  await model.click();
  await picker.locator('[data-model-id="qwen-test-alt"]').click();
  await picker.locator('[data-web-shell-effort="low"]').click();
  await expect(picker).toBeHidden();
  await expect(model).toHaveAccessibleName(/Low/);
  await model.click();
  await picker
    .locator('[data-web-shell-recent-model="qwen3.8-max"]')
    .filter({ hasText: 'Medium' })
    .click();
  await expect(picker).toBeHidden();
  await expect(model).toHaveAccessibleName(/Medium/);
  expect(daemon.modelRequests().map(requestBodyRecord)).toEqual([
    {
      modelId: 'qwen-test-alt',
      _meta: {
        'qwen.session.modelPersistDefault': false,
        modelAtTurnBoundary: true,
      },
    },
    {
      modelId: 'qwen3.8-max',
      _meta: {
        'qwen.session.modelPersistDefault': false,
        modelAtTurnBoundary: true,
      },
    },
  ]);
  expect(
    daemon
      .configOptionRequests()
      .map((request) => requestBodyRecord(request)['value']),
  ).toEqual(['medium', 'low', 'medium']);
});

test('configures qwen3.8-max reasoning from the model popover @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: {
      configOptions: qwen38ReasoningConfigOptions(),
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const modelButton = page.locator('[data-web-shell-model-button]');
  await modelButton.click();
  const picker = page.locator('[data-web-shell-toolbar-popover]');
  await expect(picker).toBeFocused();
  await expect(picker.getByRole('searchbox')).toHaveCount(0);
  await expect(picker.locator('[data-model-id="qwen-test-alt"]')).toBeVisible();
  const controls = picker.locator('[data-web-shell-model-reasoning]');
  const thinking = controls.locator('[data-web-shell-thinking-toggle]');
  const medium = controls.locator('[data-web-shell-effort="medium"]');
  const xhigh = controls.locator('[data-web-shell-effort="xhigh"]');
  await expect(controls).toBeVisible();
  await expect(modelButton).not.toContainText('Extra High');
  await expect(modelButton).toHaveAttribute('title', /Extra High/);
  await expect(thinking).toBeChecked();
  const thumb = thinking.locator('[data-slot="switch-thumb"]');
  await expect(thinking).toHaveCSS('width', '36px');
  await expect(thinking).toHaveCSS('height', '20px');
  await expect(thinking).toHaveCSS('border-radius', '3px');
  await expect(thumb).toHaveCSS('border-radius', '3px');
  await expect(thumb).toHaveCSS('width', '16px');
  await expect(thumb).toHaveCSS('height', '16px');
  await expect(xhigh).toHaveAttribute('aria-pressed', 'true');
  const activeBackground = await xhigh.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  await xhigh.hover();
  await expect(xhigh).toHaveCSS('background-color', activeBackground);
  await medium.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  expect(
    requestBodyRecord(firstRequest(daemon.configOptionRequests())),
  ).toEqual({
    configId: 'reasoning_effort',
    value: 'medium',
    persistIfUnset: true,
  });
  await expect(page.locator('[data-web-shell-model-picker]')).toBeHidden();
  await expect(modelButton).toHaveAccessibleName(/Medium/);
  await openReasoning(page);
  await expect(medium).toHaveAttribute('aria-pressed', 'true');

  await thinking.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(2);
  expect(requestBodyRecord(daemon.configOptionRequests()[1]!)).toEqual({
    configId: 'reasoning_effort',
    value: 'none',
    persistIfUnset: true,
  });
  await expect(thinking).not.toBeChecked();
  await expect(controls.locator('[data-web-shell-effort]')).toHaveCount(3);
  await expect(medium).toBeEnabled();
  await expect(medium).toHaveAttribute('aria-pressed', 'false');
  await expect(modelButton).toHaveAccessibleName(/Thinking Off/);

  await thinking.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(3);
  expect(requestBodyRecord(daemon.configOptionRequests()[2]!)).toEqual({
    configId: 'reasoning_effort',
    value: 'xhigh',
    persistIfUnset: true,
  });
  await expect(thinking).toBeChecked();
  await expect(xhigh).toHaveAttribute('aria-pressed', 'true');
  await expect(modelButton).toHaveAccessibleName(/Extra High/);
  await closeReasoningPicker(page);
  await modelButton.click();
  const recent = picker.locator('[data-web-shell-recent-model]');
  await expect(recent).toHaveCount(2);
  await recent.filter({ hasText: 'Medium' }).click();
  await expect(picker).toBeHidden();
  await expect(modelButton).toHaveAccessibleName(/Medium/);
  expect(daemon.modelRequests()).toHaveLength(0);
  expect(daemon.configOptionRequests()).toHaveLength(4);
});
