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

async function openReasoning(page: Page, modelId?: string) {
  await page.locator('[data-web-shell-model-button]').click();
  const picker = page.locator('[data-web-shell-toolbar-popover]').first();
  await expect(picker).toBeVisible();
  const row = modelId
    ? picker.locator(`[data-model-id="${modelId}"]`)
    : picker.locator('[data-model-id][aria-pressed="true"]').first();
  await row.hover();
  await expect(page.locator('[data-web-shell-model-reasoning]')).toBeVisible();
}

async function closeReasoningPicker(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-web-shell-model-reasoning]')).toHaveCount(0);
  await expect(page.locator('[data-web-shell-model-button]')).toBeFocused();
}

test('changes desktop effort from the hover card without sending a model change @smoke', async ({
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

  await expect(page.locator('[data-web-shell-effort-button]')).toHaveCount(0);
  const modelButton = page.locator('[data-web-shell-model-button]');
  await expect(modelButton).toHaveAccessibleName(/Thinking Off/);
  await openReasoning(page, 'qwen3.8-max');
  await expect.poll(() => reloads).toBe(1);
  const popover = page.locator('[data-web-shell-model-picker]');
  const rightEdge = (el: Element) => el.getBoundingClientRect().right;
  await expect
    .poll(async () =>
      Math.abs(
        (await popover.evaluate(rightEdge)) -
          (await modelButton.evaluate(rightEdge)),
      ),
    )
    .toBeLessThanOrEqual(1);
  const controls = page.locator('[data-web-shell-model-reasoning]');
  await controls.locator('[data-web-shell-effort="medium"]').click();
  await expect(controls).toHaveCount(0);
  await expect(modelButton).toHaveAccessibleName(/Medium/);
  expect(daemon.configOptionRequests().map((request) => request.body)).toEqual([
    {
      configId: 'reasoning_effort',
      value: 'medium',
      persistModelPreference: true,
    },
  ]);
  expect(daemon.modelRequests()).toHaveLength(0);
  expect(reloads).toBe(1);

  await openReasoning(page, 'qwen3.8-max');
  await expect.poll(() => reloads).toBe(2);
});

test('keeps a long model name ahead of effort in a narrow desktop pane', async ({
  page,
}, testInfo) => {
  const name =
    'Qwen Test with a very long display name for the desktop composer';
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: {
      configOptions: qwen38ReasoningConfigOptions('medium'),
      models: {
        currentModelId: 'qwen3.8-max',
        availableModels: [{ modelId: 'qwen3.8-max', name }],
      },
    },
  });
  scenario.providers.providers[0]!.models![0]!.name = name;
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const surface = page.locator('[data-web-shell-composer-surface]');
  const model = surface.locator('[data-web-shell-model-button]');
  await expect(model).toHaveText(`${name} · Medium`);
  await surface.evaluate((el) => {
    el.style.width = '300px';
  });
  await expect(model).toHaveText(name);
  await expect(model).toHaveAccessibleName(/desktop composer · Medium/);
  const label = model.getByText(name, { exact: true });
  await expect(label).toBeVisible();
  await expect(label).toHaveCSS('text-overflow', 'ellipsis');
  expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
    true,
  );
  await surface.evaluate((el) => el.style.removeProperty('width'));
  await expect(model).toHaveText(`${name} · Medium`);
});

test('keeps model and approval mode popovers mutually exclusive', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: { configOptions: qwen38ReasoningConfigOptions() },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const model = page.locator('[data-web-shell-model-button]');
  const mode = page.locator('[data-web-shell-mode-button]');
  const popovers = page.locator('[data-web-shell-model-picker]');
  const hoverCard = page.locator('[data-web-shell-model-hover-card]');
  await expect(page.locator('[data-web-shell-effort-button]')).toHaveCount(0);

  await openReasoning(page, 'qwen3.8-max');
  await expect(popovers).toHaveCount(1);
  await expect(hoverCard).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(hoverCard).toHaveCount(0);
  await expect(popovers).toHaveCount(0);
  await expect(model).toBeFocused();

  await openReasoning(page, 'qwen3.8-max');
  await expect(hoverCard).toBeVisible();
  await mode.click();
  await expect(hoverCard).toHaveCount(0);
  await expect(page.locator('[data-web-shell-model-reasoning]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(mode).toBeFocused();

  const originalViewport = page.viewportSize()!;
  await openReasoning(page, 'qwen3.8-max');
  await expect(hoverCard).toBeVisible();
  await page.setViewportSize({ width: 400, height: 800 });
  await expect(hoverCard).toHaveCount(0);
  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('[data-web-shell-effort-slider]')).toBeVisible();
  await page.setViewportSize(originalViewport);
  await expect(sheet).toHaveCount(0);
  await expect(hoverCard).toHaveCount(0);
  await expect(popovers).toHaveCount(1);
});

test('restores a recent model and effort in two clicks', async ({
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
  await openReasoning(page, 'qwen3.8-max');
  await page.locator('[data-web-shell-effort="medium"]').click();
  await expect(picker).toBeHidden();
  await model.click();
  await picker.locator('[data-model-id="qwen-test-alt"]').click();
  await expect(picker).toBeHidden();
  await openReasoning(page, 'qwen-test-alt');
  await page.locator('[data-web-shell-effort="low"]').click();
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
    { modelId: 'qwen-test-alt' },
    { modelId: 'qwen3.8-max' },
  ]);
  expect(
    daemon
      .configOptionRequests()
      .map((request) => requestBodyRecord(request)['value']),
  ).toEqual(['medium', 'low', 'medium']);
});

test('configures qwen3.8-max reasoning from the model hover card', async ({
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
  const picker = page.locator('[data-web-shell-toolbar-popover]').first();
  await expect(picker).toBeFocused();
  await expect(picker.getByRole('searchbox')).toHaveCount(0);
  await expect(picker.locator('[data-model-id="qwen-test-alt"]')).toBeVisible();
  await expect(page.locator('[data-web-shell-model-reasoning]')).toHaveCount(0);
  await expect(
    picker.locator(
      '[data-model-id="qwen3.8-max"] [data-web-shell-model-row-effort]',
    ),
  ).toHaveText('Extra High');
  await picker.locator('[data-model-id="qwen3.8-max"]').hover();
  const controls = page.locator('[data-web-shell-model-reasoning]');
  const off = controls.locator('[data-web-shell-effort="none"]');
  const medium = controls.locator('[data-web-shell-effort="medium"]');
  const xhigh = controls.locator('[data-web-shell-effort="xhigh"]');
  await expect(controls).toBeVisible();
  await expect(controls.getByRole('group', { name: 'Effort' })).toBeVisible();
  await expect(controls.getByText('?', { exact: true })).toHaveCount(0);
  await expect(
    controls.locator('[data-web-shell-effort]').first(),
  ).toHaveAttribute('data-web-shell-effort', 'none');
  await expect(controls.locator('[data-web-shell-effort]')).toHaveCount(4);
  await expect(modelButton).toContainText('Extra High');
  await expect(modelButton).toHaveAttribute('title', /Extra High/);
  await expect(xhigh).toHaveAttribute('aria-pressed', 'true');
  await medium.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  expect(
    requestBodyRecord(firstRequest(daemon.configOptionRequests())),
  ).toEqual({
    configId: 'reasoning_effort',
    value: 'medium',
    persistModelPreference: true,
  });
  await expect(page.locator('[data-web-shell-model-picker]')).toBeHidden();
  await expect(modelButton).toHaveAccessibleName(/Medium/);
  await openReasoning(page, 'qwen3.8-max');
  await expect(
    picker.locator(
      '[data-model-id="qwen3.8-max"] [data-web-shell-model-row-effort]',
    ),
  ).toHaveText('Medium');
  await expect(medium).toHaveAttribute('aria-pressed', 'true');

  await off.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(2);
  expect(requestBodyRecord(daemon.configOptionRequests()[1]!)).toEqual({
    configId: 'reasoning_effort',
    value: 'none',
    persistModelPreference: true,
  });
  await expect(page.locator('[data-web-shell-model-picker]')).toBeHidden();
  await expect(modelButton).toHaveAccessibleName(/Thinking Off/);
  await openReasoning(page, 'qwen3.8-max');
  await expect(
    picker.locator(
      '[data-model-id="qwen3.8-max"] [data-web-shell-model-row-effort]',
    ),
  ).toHaveCount(0);
  await expect(off).toHaveAttribute('aria-pressed', 'true');
  await expect(medium).toBeEnabled();
  await expect(medium).toHaveAttribute('aria-pressed', 'false');

  await xhigh.click();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(3);
  expect(requestBodyRecord(daemon.configOptionRequests()[2]!)).toEqual({
    configId: 'reasoning_effort',
    value: 'xhigh',
    persistModelPreference: true,
  });
  await expect(modelButton).toHaveAccessibleName(/Extra High/);
  await modelButton.click();
  const recent = picker.locator('[data-web-shell-recent-model]');
  await expect(recent).toHaveCount(2);
  await expect(recent.first()).toHaveText('Qwen Test');
  await expect(recent.first()).toHaveAccessibleName('Qwen Test · Thinking Off');
  await recent.filter({ hasText: 'Medium' }).click();
  await expect(picker).toBeHidden();
  await expect(modelButton).toHaveAccessibleName(/Medium/);
  await openReasoning(page, 'qwen3.8-max');
  await closeReasoningPicker(page);
  expect(daemon.modelRequests()).toHaveLength(0);
  expect(daemon.configOptionRequests()).toHaveLength(4);
});

test('keeps all six desktop effort stops on a single row and avoids overlapping the picker', async ({
  page,
}, testInfo) => {
  const sixStopOptions = [
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      type: 'select',
      currentValue: 'max',
      options: [
        { value: 'none', name: 'Thinking off' },
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra high' },
        { value: 'max', name: 'Max' },
      ],
      _meta: {
        'qwenCode/reasoning': { defaultEffort: 'max' },
      },
    },
  ];
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: { configOptions: sixStopOptions },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await openReasoning(page, 'qwen3.8-max');
  const hoverCard = page.locator('[data-web-shell-model-hover-card]');
  const picker = page.locator('[data-web-shell-model-picker]');
  const row = picker.locator('[data-model-id="qwen3.8-max"]');
  const buttons = hoverCard.locator('[data-web-shell-effort]');
  await expect(buttons).toHaveCount(6);

  const layout = await page.evaluate(() => {
    const pickerEl = document.querySelector('[data-web-shell-model-picker]')!;
    const cardEl = document.querySelector('[data-web-shell-model-hover-card]')!;
    const opts = Array.from(
      cardEl.querySelectorAll<HTMLElement>('[data-web-shell-effort]'),
    );
    const rects = opts.map((el) => el.getBoundingClientRect());
    const tops = rects.map((rect) => Math.round(rect.top));
    const extraHigh = cardEl.querySelector<HTMLElement>(
      '[data-web-shell-effort="xhigh"] span',
    )!;
    return {
      pickerRect: pickerEl.getBoundingClientRect().toJSON(),
      cardRect: cardEl.getBoundingClientRect().toJSON(),
      tops,
      minTop: Math.min(...tops),
      maxTop: Math.max(...tops),
      maxColumnGap: Math.max(
        ...rects.slice(1).map((rect, index) => rect.left - rects[index]!.right),
      ),
      extraHighHeight: extraHigh.getBoundingClientRect().height,
      scrollOverflowX: cardEl.scrollWidth > cardEl.clientWidth + 1,
    };
  });

  expect(layout.maxTop - layout.minTop).toBeLessThanOrEqual(1);
  expect(layout.maxColumnGap).toBeLessThanOrEqual(6);
  expect(layout.extraHighHeight).toBeLessThan(28);
  expect(layout.scrollOverflowX).toBe(false);
  const gap = layout.pickerRect.left - layout.cardRect.right;
  expect(gap).toBeGreaterThanOrEqual(-1);
  expect(gap).toBeLessThanOrEqual(10);

  // Resize while the hover card stays mounted where possible: the popover and
  // composer keep transitioning after the resize event, so the card must keep
  // re-syncing until the picker settles instead of latching mid-transition
  // coordinates. A right-aligned picker can slide away from a stationary
  // pointer, and WebKit treats that as pointerleave; re-hover the row so this
  // check holds on every engine.
  await page.setViewportSize({ width: 1024, height: 720 });
  await row.hover();
  await expect(hoverCard).toBeVisible();
  await expect
    .poll(async () => {
      const state = await page.evaluate(() => {
        const pickerEl = document.querySelector(
          '[data-web-shell-model-picker]',
        );
        const cardEl = document.querySelector(
          '[data-web-shell-model-hover-card]',
        );
        if (!pickerEl || !cardEl) return null;
        const p = pickerEl.getBoundingClientRect();
        const c = cardEl.getBoundingClientRect();
        const rightGap = c.left - p.right;
        const leftGap = p.left - c.right;
        return {
          nonOverlapping: rightGap >= -1 || leftGap >= -1,
          anchored: Math.max(rightGap, leftGap) <= 10,
          withinViewport: c.left >= 0 && c.right <= window.innerWidth + 1,
        };
      });
      return (
        state !== null &&
        state.nonOverlapping &&
        state.anchored &&
        state.withinViewport
      );
    })
    .toBe(true);

  // Shrink the desktop viewport (still above the 639px mobile sheet cutoff)
  // so neither side has room for the full single-row width: the hover card
  // must cap its max-width to the remaining side space, stay anchored beside
  // the picker without overlapping it, and remain inside the viewport.
  await page.setViewportSize({ width: 660, height: 720 });
  await row.hover();
  await expect(hoverCard).toBeVisible();
  await expect
    .poll(async () => {
      const state = await page.evaluate(() => {
        const pickerEl = document.querySelector(
          '[data-web-shell-model-picker]',
        );
        const cardEl = document.querySelector(
          '[data-web-shell-model-hover-card]',
        );
        if (!pickerEl || !cardEl) return null;
        const p = pickerEl.getBoundingClientRect();
        const c = cardEl.getBoundingClientRect();
        const rightGap = c.left - p.right;
        const leftGap = p.left - c.right;
        const anchoredSideGap = Math.max(rightGap, leftGap);
        return {
          nonOverlapping: rightGap >= -1 || leftGap >= -1,
          anchored: anchoredSideGap <= 10,
          withinViewport: c.left >= 0 && c.right <= window.innerWidth + 1,
          width: c.width,
        };
      });
      return (
        state !== null &&
        state.nonOverlapping &&
        state.anchored &&
        state.withinViewport &&
        state.width < layout.cardRect.width
      );
    })
    .toBe(true);
});

test('sizes two-stop reasoning-only hover cards compactly instead of pinning 304px', async ({
  page,
}, testInfo) => {
  const toggleOnlyOptions = [
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'none', name: 'Thinking off' },
        { value: 'default', name: 'Thinking on' },
      ],
      _meta: {
        'qwenCode/reasoning': { toggleOnly: true },
      },
    },
  ];
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: { configOptions: toggleOnlyOptions },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await openReasoning(page, 'qwen3.8-max');
  const hoverCard = page.locator('[data-web-shell-model-hover-card]');
  await expect(hoverCard.locator('[data-web-shell-effort]')).toHaveCount(2);
  const width = await hoverCard.evaluate(
    (el) => el.getBoundingClientRect().width,
  );
  expect(width).toBeLessThan(220);
});
