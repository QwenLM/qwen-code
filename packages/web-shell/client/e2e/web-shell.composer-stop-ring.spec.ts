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

test('desktop stop ring stays inside the button @smoke', async ({
  page,
}, testInfo) => {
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
  const editor = page
    .locator(
      'textarea[data-web-shell-composer-editor]:visible,.cm-content:visible',
    )
    .first();
  await editor.click();
  await page.keyboard.type('start a turn');
  await page.locator('[data-web-shell-composer-submit]').click();
  const submit = page.locator('[data-web-shell-composer-submit]');
  const icon = submit.locator('span[class*=stopIcon]');
  const ring = icon.locator('svg');
  await expect(icon).toBeVisible();
  await expect(ring).toBeVisible();
  await expect(ring.locator('circle')).toHaveAttribute(
    'stroke-opacity',
    '0.22',
  );
  await expect(ring.locator('path')).toHaveAttribute('stroke-linecap', 'round');
  const ringStyle = () =>
    ring.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        animation: style.animationName,
        width: style.width,
        height: style.height,
        strokeWidth: style.strokeWidth,
      };
    });
  const running = await ringStyle();
  expect(running.animation).not.toBe('none');
  expect(running.width).toBe('32px');
  expect(running.height).toBe('32px');
  expect(running.strokeWidth).toBe('1.5px');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(async () => (await ringStyle()).animation).toBe('none');
  expect(
    await ring.locator('path').evaluate((el) => getComputedStyle(el).stroke),
  ).toBe(await icon.evaluate((el) => getComputedStyle(el).backgroundColor));
  await page.emulateMedia({ forcedColors: 'active' });
  const buttonBackground = await submit.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  await expect(icon).not.toHaveCSS('background-color', buttonBackground);
  const forcedStroke = await ring
    .locator('path')
    .evaluate((el) => getComputedStyle(el).stroke);
  expect(forcedStroke).not.toBe(buttonBackground);
  expect(forcedStroke).not.toBe('rgba(0, 0, 0, 0)');
  await page.emulateMedia({
    forcedColors: 'none',
    reducedMotion: 'no-preference',
  });
  await page.keyboard.press('Escape');
  await expect(submit).toHaveClass(/sendBtnArmed/);
  await expect(submit.locator('span[class*=stopIcon]')).toHaveCount(0);
  await expect(submit.locator('span[class*=escLabel]')).toHaveText('Esc');
  const armed = await submit.evaluate((el) => {
    const style = getComputedStyle(el, '::after');
    return { animation: style.animationName, content: style.content };
  });
  expect(armed.animation).toContain('escCountdown');
  expect(armed.content).not.toBe('none');
});
