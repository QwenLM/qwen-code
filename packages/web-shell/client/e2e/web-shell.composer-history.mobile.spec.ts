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
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const COMPOSER_TEXTAREA = 'textarea[data-web-shell-composer-editor]';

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
      replayedCount: 0,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

test('mobile history sends in one tap and Enter only restores @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 700 });
  const longPrompt =
    'first saved prompt that is long enough to need two lines on a phone viewport';
  await page.addInitScript(
    (entries) => {
      localStorage.setItem('qwen-web-shell-history', JSON.stringify(entries));
    },
    [longPrompt, 'second saved prompt with a different tail'],
  );
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('working draft');
  await page.locator('[data-web-shell-mobile-history]').tap();
  const panel = page.locator('[data-web-shell-composer-history-panel]');
  await expect(panel).toBeVisible();

  const row = panel
    .locator('[data-web-shell-history-row]')
    .filter({ hasText: longPrompt });
  const send = row.locator('[data-web-shell-history-send]');
  await expect(send).toBeVisible();
  const sendBox = (await send.boundingBox())!;
  expect(sendBox.width).toBeGreaterThanOrEqual(44);
  expect(sendBox.height).toBeGreaterThanOrEqual(44);
  const more = row.locator('[data-web-shell-history-more]');
  const moreBox = (await more.boundingBox())!;
  expect(moreBox.width).toBeGreaterThanOrEqual(44);
  expect(moreBox.height).toBeGreaterThanOrEqual(44);
  expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(moreBox.x);
  const rowBox = (await row.boundingBox())!;
  const textBox = (await row
    .locator('button')
    .first()
    .locator('span')
    .nth(1)
    .boundingBox())!;
  expect(textBox.width).toBeGreaterThan(rowBox.width * 0.6);

  await more.tap();
  const actions = panel.locator('[data-web-shell-history-actions]');
  await expect(actions).toBeVisible();
  for (const selector of [
    '[data-web-shell-history-pin]',
    '[data-web-shell-history-delete]',
  ]) {
    const box = (await actions.locator(selector).boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
  }

  await actions.locator('[data-web-shell-history-delete]').tap();
  await expect(
    actions.locator('[data-web-shell-history-delete-confirm]'),
  ).toBeVisible();
  await actions.locator('[data-web-shell-history-delete-cancel]').tap();
  await expect(
    actions.locator('[data-web-shell-history-delete]'),
  ).toBeVisible();

  // The software keyboard's search key restores the draft instead of sending.
  const search = panel.locator('[data-web-shell-composer-history-search]');
  await search.fill('first saved');
  await search.press('Enter');
  await expect(panel).toHaveCount(0);
  await expect(textarea).toHaveValue(longPrompt);
  await expect(textarea).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);

  await page.locator('[data-web-shell-mobile-history]').tap();
  await panel
    .getByRole('option')
    .filter({ hasText: 'second saved' })
    .getByRole('button', { name: 'Send now' })
    .tap();
  await expect(panel).toHaveCount(0);
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain(
    'second saved prompt with a different tail',
  );
});
