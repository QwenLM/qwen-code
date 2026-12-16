/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';
import { completeReplay } from './visuals/harness';

test('pins favorite models and switches from desktop shortcuts without losing the draft @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const current = scenario.currentModel;
  const second = 'route-b(openai)';
  const other = 'other(openai)';
  scenario.state.models = {
    currentModelId: current,
    availableModels: [
      { modelId: current, name: 'Same' },
      { modelId: second, name: 'Same' },
      { modelId: other, name: 'Other' },
      ...Array.from({ length: 7 }, (_, index) => ({
        modelId: `extra-${index + 1}(openai)`,
        name: `Extra ${index + 1}`,
      })),
    ],
  };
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
  await modelButton.click();
  const picker = page.locator('[data-web-shell-toolbar-popover]').first();
  const rows = picker.locator('[data-model-id]:visible');
  await expect(rows).toHaveCount(10);
  const rowId = (index: number) =>
    rows.nth(index).evaluate((row) => row.getAttribute('data-model-id'));
  expect(await rowId(0)).toBe(current);
  expect(await rowId(1)).toBe(second);
  expect(await rowId(2)).toBe(other);
  const starFor = (id: string) =>
    page
      .locator(`[data-model-id="${id}"]:visible`)
      .locator('xpath=..')
      .locator('[data-model-favorite]');

  await starFor(second).focus();
  await page.keyboard.press('Space');
  await expect(starFor(second)).toHaveAttribute('aria-pressed', 'true');
  await expect(starFor(second)).toBeFocused();
  expect(scenario.currentModel).toBe(current);
  await expect(picker).toBeVisible();

  await starFor(current).click();
  await expect(starFor(current)).toHaveAttribute('aria-pressed', 'true');
  await expect(starFor(other)).toHaveAttribute('aria-pressed', 'false');
  await starFor(other).focus();
  await page.keyboard.press('Enter');
  await expect(starFor(other)).toHaveAttribute('aria-pressed', 'true');
  expect(scenario.currentModel).toBe(current);
  await expect(picker).toBeVisible();
  await starFor(other).focus();
  await page.keyboard.press('Enter');
  await expect(starFor(other)).toHaveAttribute('aria-pressed', 'false');
  expect(await rowId(0)).toBe(second);
  expect(await rowId(1)).toBe(current);
  await page.screenshot({
    path: testInfo.outputPath('desktop-model-favorites.png'),
  });

  const search = picker.locator('input[type="search"]');
  await expect(search).toBeVisible();
  await search.fill('Same');
  await expect(rows).toHaveCount(2);
  expect(await rowId(0)).toBe(second);
  expect(await rowId(1)).toBe(current);
  await expect(picker.getByText('Favorites', { exact: true })).toBeVisible();
  await expect(starFor(second)).toHaveAttribute('aria-pressed', 'true');
  await search.fill('Other');
  await expect(rows).toHaveCount(1);
  expect(await rowId(0)).toBe(other);
  await expect(picker.getByText('Model', { exact: true })).toBeVisible();
  await expect(picker.getByText('Favorites', { exact: true })).toHaveCount(0);
  await search.fill('');
  await expect(rows).toHaveCount(10);
  await page.keyboard.press('Escape');

  const shortcuts = page.locator('[data-model-shortcuts] button');
  await expect(shortcuts).toHaveCount(2);
  await expect(shortcuts).toHaveText(['Same', 'Same']);

  await modelButton.focus();
  let shortcutReachedByTab = false;
  for (let index = 0; index < 20; index += 1) {
    await page.keyboard.press('Tab');
    if (
      await shortcuts
        .nth(0)
        .evaluate((element) => element === document.activeElement)
    ) {
      shortcutReachedByTab = true;
      break;
    }
  }
  expect(shortcutReachedByTab).toBe(true);
  await expect(shortcuts.nth(0)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(shortcuts.nth(1)).toBeFocused();

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type('/');
  const slashMenu = page.locator('[data-web-shell-slash-menu]');
  await expect(slashMenu).toBeVisible();
  await shortcuts.nth(0).click();
  await expect.poll(() => scenario.currentModel).toBe(second);
  await expect(slashMenu).toHaveCount(0);
  await expect(editor).toBeFocused();
  await page.keyboard.press('Backspace');
  await page.keyboard.type('Keep this desktop draft');
  await expect(editor).toHaveText('Keep this desktop draft');

  await shortcuts.nth(1).click();
  await expect.poll(() => scenario.currentModel).toBe(current);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText('Keep this desktop draft');

  await shortcuts.nth(0).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => scenario.currentModel).toBe(second);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText('Keep this desktop draft');

  await shortcuts.nth(0).focus();
  await page.keyboard.press('Tab');
  await expect(shortcuts.nth(1)).toBeFocused();
  await page.keyboard.press('Space');
  await expect.poll(() => scenario.currentModel).toBe(current);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText('Keep this desktop draft');

  let shortcutReachedFromEditor = false;
  for (let index = 0; index < 40; index += 1) {
    await page.keyboard.press('Tab');
    if (
      await shortcuts
        .nth(0)
        .evaluate((element) => element === document.activeElement)
    ) {
      shortcutReachedFromEditor = true;
      break;
    }
  }
  expect(shortcutReachedFromEditor).toBe(true);
  await expect(shortcuts.nth(0)).toBeFocused();

  await modelButton.click();
  await expect(rows).toHaveCount(10);
  await search.fill('Other');
  await expect(rows).toHaveCount(1);
  await picker
    .locator('[data-model-id]:visible')
    .filter({ hasText: 'Other' })
    .click();
  await expect.poll(() => scenario.currentModel).toBe(other);
  await expect(shortcuts).toHaveCount(3);
  await expect(shortcuts).toHaveText(['Same', 'Same', 'Other']);
  await page.screenshot({
    path: testInfo.outputPath('desktop-model-shortcuts-draft.png'),
  });

  const stored = await page.evaluate(() =>
    Object.entries(localStorage).filter(([key]) =>
      key.startsWith('qwen:model-shortcuts:'),
    ),
  );
  expect(stored).toHaveLength(1);
  expect(stored[0]![0]).toMatch(/^qwen:model-shortcuts:daemon:[a-f0-9]{64}$/);
  expect(stored[0]![1]).not.toMatch(/Same|Other|http|route-b/);
  const parsed = JSON.parse(stored[0]![1]);
  expect(parsed.favorites).toHaveLength(2);
  expect(parsed.recent.length).toBeGreaterThan(0);
  for (const id of [...parsed.favorites, ...parsed.recent]) {
    expect(id).toMatch(/^[a-f0-9]{64}$/);
  }
});

test('keeps pinned available rows ahead of unavailable rows without pin controls @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const params = new URLSearchParams({
    sessionId: scenario.sessionId,
    theme: 'light',
    sidebar: 'false',
    unavailableModels: '1',
  });
  await page.goto(`/e2e/settings-harness.html?${params}`);
  await completeReplay(page, daemon, scenario.sessionId);
  const modelButton = page.locator('[data-web-shell-model-button]');
  await expect(modelButton).toBeVisible();
  await modelButton.click();
  const picker = page.locator('[data-web-shell-toolbar-popover]').first();
  const rows = picker.locator('[data-model-id]:visible');
  await expect(rows).toHaveCount(4);
  const rowId = (index: number) =>
    rows.nth(index).evaluate((row) => row.getAttribute('data-model-id'));
  expect(await rowId(0)).toBe('qwen-test');
  expect(await rowId(1)).toBe('qwen-test-alt');
  expect(await rowId(2)).toBe('qwen-max');
  expect(await rowId(3)).toBe('gpt-5');
  const stars = picker.locator('[data-model-favorite]:visible');
  await expect(stars).toHaveCount(2);

  await picker
    .locator('[data-model-id="qwen-test-alt"]')
    .locator('xpath=..')
    .locator('[data-model-favorite]')
    .click();
  await expect(rows).toHaveCount(4);
  expect(await rowId(0)).toBe('qwen-test-alt');
  expect(await rowId(1)).toBe('qwen-test');
  expect(await rowId(2)).toBe('qwen-max');
  expect(await rowId(3)).toBe('gpt-5');
  await expect(stars).toHaveCount(2);
  await expect(picker.getByText('Favorites', { exact: true })).toBeVisible();
  await expect(
    picker.locator('[data-web-shell-unavailable-model]'),
  ).toHaveCount(2);
  await page.screenshot({
    path: testInfo.outputPath('desktop-model-shortcuts-unavailable.png'),
  });
});

test('keeps favorites above recent model and effort presets in one Recently used group @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    currentModel: 'qwen3.8-max',
    state: {
      configOptions: [
        {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          type: 'select',
          currentValue: 'xhigh',
          options: [
            { value: 'none', name: 'Thinking off' },
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'xhigh', name: 'Extra high' },
          ],
          _meta: { 'qwenCode/reasoning': { defaultEffort: 'xhigh' } },
        },
      ],
    },
  });
  scenario.state.models = {
    currentModelId: scenario.currentModel,
    availableModels: [
      { modelId: 'qwen3.8-max', name: 'Qwen 3.8 Max' },
      { modelId: 'qwen-test-alt', name: 'Qwen Test Alt' },
      { modelId: 'qwen-extra', name: 'Qwen Extra' },
    ],
  };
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
  const picker = page.locator('[data-web-shell-toolbar-popover]').first();

  await modelButton.click();
  await picker.locator('[data-model-id="qwen3.8-max"]').hover();
  await page.locator('[data-web-shell-effort="medium"]').click();
  await expect(picker).toBeHidden();
  await modelButton.click();
  await picker.locator('[data-model-id="qwen-test-alt"]').click();
  await expect.poll(() => scenario.currentModel).toBe('qwen-test-alt');
  await expect(picker).toBeHidden();
  await modelButton.click();
  await picker.locator('[data-model-id="qwen-test-alt"]').hover();
  await page.locator('[data-web-shell-effort="low"]').click();
  await expect(picker).toBeHidden();
  await expect(modelButton).toHaveAccessibleName(/Low/);

  await modelButton.click();
  const favoriteRow = picker.locator('[data-model-id="qwen3.8-max"]:visible');
  await favoriteRow
    .locator('xpath=..')
    .locator('[data-model-favorite]')
    .click();
  const favoriteTitle = picker.getByText('Favorites', { exact: true });
  const recentTitle = picker.getByText('Recently used', { exact: true });
  await expect(favoriteTitle).toBeVisible();
  await expect(recentTitle).toHaveCount(1);
  const favoriteTitleBox = await favoriteTitle.boundingBox();
  const recentTitleBox = await recentTitle.boundingBox();
  expect(favoriteTitleBox!.y).toBeLessThan(recentTitleBox!.y);

  const pinnedRow = picker.locator('[data-model-id="qwen3.8-max"]:visible');
  await expect(pinnedRow).toHaveCount(1);
  expect((await pinnedRow.boundingBox())!.y).toBeLessThan(recentTitleBox!.y);

  const recentPreset = picker.locator(
    '[data-web-shell-recent-model="qwen-test-alt"]:visible',
  );
  await expect(recentPreset).toHaveCount(1);
  await expect(recentPreset).toContainText('Medium');
  expect((await recentPreset.boundingBox())!.y).toBeGreaterThan(
    recentTitleBox!.y,
  );
  const recentModelRow = picker.locator(
    '[data-model-id="qwen-test-alt"]:visible',
  );
  await expect(recentModelRow).toHaveCount(1);
  await expect(
    recentModelRow.locator('xpath=..').locator('[data-model-favorite]'),
  ).toHaveAttribute('aria-pressed', 'false');
  await expect(picker.getByText('Model', { exact: true })).toBeVisible();
});
