import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import { completeReplay } from './visuals/harness';

async function setup(page: Page, testInfo: TestInfo, withClock = true) {
  const currentModel = 'qwen3.8-max';
  const scenario = createWebShellDaemonScenario({
    currentModel,
    state: {
      models: {
        currentModelId: currentModel,
        availableModels: [
          ...Array.from({ length: 30 }, (_, i) => ({
            modelId: `model-${i}`,
            name: `Model ${i}`,
          })),
          { modelId: currentModel, name: 'Qwen Max' },
          { modelId: 'qwen-test-alt', name: 'Qwen Test Alt' },
        ],
      },
      configOptions: [
        {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          type: 'select',
          currentValue: 'xhigh',
          options: [
            { value: 'none', name: 'Thinking off' },
            { value: 'medium', name: 'Medium' },
            { value: 'xhigh', name: 'Extra high' },
          ],
          _meta: { 'qwenCode/reasoning': { defaultEffort: 'xhigh' } },
        },
      ],
    },
  });
  scenario.capabilities.features.push('workspace_model_reload');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let reloads = 0;
  await page.route('**/workspaces/*/models/reload', (route) => {
    reloads++;
    return route.fulfill({ json: { status: 'applied' } });
  });
  if (withClock) {
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  }
  await page.goto(`/session/${scenario.sessionId}`);
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );
  const model = page.locator('[data-web-shell-model-button]');
  if (await page.locator('[data-web-shell-composer-expand]').isVisible()) {
    await page.locator('[data-web-shell-composer-expand]').click();
  }
  await expect(model).toBeEnabled();
  if (withClock) {
    await page.clock.pauseAt(new Date('2026-01-01T00:05:00Z'));
  }
  return {
    daemon,
    reloads: () => reloads,
    model,
    effort: page.locator('[data-web-shell-effort-button]'),
    picker: page.locator('[data-web-shell-model-picker]'),
    popup: page.locator('[data-web-shell-toolbar-popover][data-state="open"]'),
  };
}

test('previews the current model without focus or side effects across the portal gap', async ({
  page,
}, testInfo) => {
  const { model, popup, daemon, reloads } = await setup(page, testInfo);
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await model.hover();
  await page.clock.runFor(179);
  await expect(popup).toHaveCount(0);
  await page.mouse.move(1, 1);
  await page.clock.runFor(200);
  await expect(popup).toHaveCount(0);

  await model.hover();
  await page.clock.runFor(180);
  await expect(popup).toBeVisible();
  await page.clock.runFor(50);
  const current = popup.locator('[data-model-id="qwen3.8-max"]');
  await expect(current).toBeInViewport({ ratio: 0.99 });
  const first = popup.locator('[data-model-id="model-0"]');
  await expect(first).toHaveCount(1);
  await expect(first).not.toBeInViewport();
  await expect(editor).toBeFocused();
  await page.mouse.move(1, 1);
  await page.clock.runFor(150);
  await current.hover();
  await page.clock.runFor(350);
  await expect(popup).toBeVisible();
  await page.mouse.move(1, 1);
  await page.clock.runFor(299);
  await expect(popup).toBeVisible();
  await page.clock.runFor(1);
  await expect(popup).toHaveCount(0);
  await expect(editor).toBeFocused();
  expect(reloads()).toBe(0);
  expect(daemon.modelRequests()).toHaveLength(0);
  expect(daemon.configOptionRequests()).toHaveLength(0);
});

test('switches previews and pins the model preview on explicit click until Escape', async ({
  page,
}, testInfo) => {
  const { model, effort, popup, picker, reloads } = await setup(page, testInfo);
  await model.hover();
  await page.clock.runFor(180);
  await expect(picker).toBeVisible();
  await effort.hover();
  await page.clock.runFor(180);
  await expect(popup.locator('[data-web-shell-model-reasoning]')).toBeVisible();
  await expect(popup.locator('[data-model-id]')).toHaveCount(0);
  await model.hover();
  await page.clock.runFor(180);
  await expect(picker).toBeVisible();
  await expect(popup).toHaveCount(1);
  expect(reloads()).toBe(0);
  await model.click();
  await expect(picker.getByRole('searchbox')).toBeFocused();
  await page.mouse.move(1, 1);
  await page.clock.runFor(350);
  await expect(picker).toBeVisible();
  await expect.poll(reloads).toBe(1);
  await page.keyboard.press('Escape');
  await expect(popup).toHaveCount(0);
});

test('continues to effort after selecting a model from the preview', async ({
  page,
}, testInfo) => {
  const { model, picker, daemon } = await setup(page, testInfo);
  await model.hover();
  await page.clock.runFor(230);
  await picker.locator('[data-model-id="qwen-test-alt"]').click();
  await expect.poll(() => daemon.modelRequests().length).toBe(1);
  await page.mouse.move(1, 1);
  await page.clock.runFor(350);
  await picker.locator('[data-web-shell-effort="medium"]').click();
  await expect(model).toHaveAccessibleName(/Medium/);
  await expect(picker).toBeHidden();
});

test('cancels pending hover and applies effort with one click without a reload', async ({
  page,
}, testInfo) => {
  const { model, effort, popup, daemon, reloads } = await setup(page, testInfo);
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await model.hover();
  await page.keyboard.press('Escape');
  await page.clock.runFor(400);
  await expect(popup).toHaveCount(0);
  await effort.hover();
  await page.clock.runFor(300);
  await expect(popup).toBeVisible();
  await expect(editor).toBeFocused();
  await popup.locator('[data-web-shell-effort="medium"]').click();
  await expect(effort).toContainText('Medium');
  await expect(popup).toHaveCount(0);
  expect(daemon.configOptionRequests()).toHaveLength(1);
  expect(daemon.modelRequests()).toHaveLength(0);
  expect(reloads()).toBe(0);
  await model.focus();
  await model.hover();
  await page.clock.runFor(300);
  await expect(popup.getByRole('searchbox')).toBeVisible();
  await expect(model).toBeFocused();
  await page.keyboard.press('Enter');
  await page.clock.runFor(300);
  await expect(popup.getByRole('searchbox')).toBeFocused();
  await expect.poll(reloads).toBe(1);
});

test('ignores mouse hover on a narrow viewport', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 400, height: 800 });
  const { model, popup } = await setup(page, testInfo);
  await model.hover();
  await page.clock.runFor(350);
  await expect(popup).toHaveCount(0);
  await expect(page.locator('[data-web-shell-model-sheet]')).toHaveCount(0);
});

test('pins the effort preview and restores its trigger focus after a cross-menu handoff', async ({
  page,
}, testInfo) => {
  const { model, effort, popup, reloads } = await setup(page, testInfo, false);
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await effort.hover();
  await expect(popup).toBeVisible();
  await model.click();
  await expect(popup.getByRole('searchbox')).toBeVisible();
  await expect.poll(reloads).toBe(1);
  await page.keyboard.press('Escape');
  await expect(popup).toHaveCount(0);
  await page.mouse.move(1, 1);
  await effort.hover();
  await expect(popup).toBeVisible();
  await effort.click();
  await expect(popup).toBeVisible();
  await page.mouse.move(1, 1);
  await page.waitForTimeout(400);
  await expect(popup).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popup).toHaveCount(0);
  await expect(effort).toBeFocused();
});
