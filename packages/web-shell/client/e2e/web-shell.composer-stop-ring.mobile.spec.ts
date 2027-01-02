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
} from './utils/mockDaemon';

async function openSession(page: Page, testInfo: TestInfo) {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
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
  return { daemon };
}

test('mobile Esc confirmation pauses the stop activity ring @smoke', async ({
  page,
}, testInfo) => {
  const { daemon } = await openSession(page, testInfo);
  const textarea = page.locator('textarea[data-web-shell-composer-editor]');
  await textarea.fill('start a turn');
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  const submit = page.locator('[data-web-shell-composer-submit]');
  const ring = submit.locator('[data-running-ring]');
  await expect(ring).toBeVisible();
  expect(
    await ring.evaluate((el) => getComputedStyle(el).animationName),
  ).not.toBe('none');
  expect(await ring.evaluate((el) => getComputedStyle(el).width)).toBe('40px');
  await page.keyboard.press('Escape');
  await expect(submit).toHaveClass(/sendBtnArmed/);
  await expect(ring).toBeHidden();
  await page.keyboard.press('Escape');
  await expect
    .poll(() =>
      daemon.requests.some((request) => request.path.endsWith('/cancel')),
    )
    .toBe(true);
});

test('mobile queued draft pauses its stop ring during Esc confirmation @smoke', async ({
  page,
}, testInfo) => {
  const { daemon } = await openSession(page, testInfo);
  const textarea = page.locator('textarea[data-web-shell-composer-editor]');
  await textarea.fill('start a turn');
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await textarea.fill('keep this follow-up');
  const stop = page.locator('[data-web-shell-composer-stop]');
  const ring = stop.locator('[data-running-ring]');
  await expect(stop).toBeVisible();
  await expect(ring).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(ring).toBeHidden();
  await page.keyboard.press('Escape');
  await expect
    .poll(() =>
      daemon.requests.some((request) => request.path.endsWith('/cancel')),
    )
    .toBe(true);
  await expect(textarea).toHaveValue('keep this follow-up');
});
