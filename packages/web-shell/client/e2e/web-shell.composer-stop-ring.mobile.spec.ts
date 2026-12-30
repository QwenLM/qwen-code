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
  return { daemon, page };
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
  const ringContent = () =>
    submit
      .locator('span')
      .evaluate((icon) => getComputedStyle(icon, '::after').content);
  expect(await ringContent()).not.toBe('none');
  await page.keyboard.press('Escape');
  await expect(submit).toHaveClass(/sendBtnArmed/);
  await expect.poll(ringContent).toBe('none');
  await page.keyboard.press('Escape');
  await expect
    .poll(() =>
      daemon.requests.some((request) => request.path.endsWith('/cancel')),
    )
    .toBe(true);
});

test('emitted stop ring CSS keeps the -webkit-mask fallback @smoke', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo);
  const cssText = await page.evaluate(async () => {
    const chunks = Array.from(document.querySelectorAll('style')).map(
      (style) => style.textContent ?? '',
    );
    for (const link of Array.from(
      document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
    )) {
      if (link.href) {
        chunks.push(await (await fetch(link.href)).text());
      }
    }
    return chunks.join('\n');
  });
  const stopRingRules = Array.from(
    cssText.matchAll(/\._?stopIcon[^,{}]*:{1,2}after\s*\{([^}]*)\}/g),
    (match) => match[1],
  );
  expect(
    stopRingRules.some(
      (declarations) =>
        /;\s*-webkit-mask\s*:/.test(declarations) &&
        /;\s*mask\s*:/.test(declarations),
    ),
  ).toBe(true);
});
