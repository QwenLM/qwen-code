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
  await expect(icon).toBeVisible();
  const ring = () =>
    icon.evaluate((el) => {
      const style = getComputedStyle(el, '::after');
      return {
        animation: style.animationName,
        width: style.width,
        mask: style.getPropertyValue('mask-image'),
        background: style.backgroundColor,
      };
    });
  const running = await ring();
  expect(running.animation).not.toBe('none');
  expect(running.width).toBe('24px');
  expect(running.mask).toContain('radial-gradient');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(async () => (await ring()).animation).toBe('none');
  expect((await ring()).background).toBe(
    await icon.evaluate((el) => getComputedStyle(el).backgroundColor),
  );
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const buttonBackground = await submit.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  await page.emulateMedia({ forcedColors: 'active' });
  const forced = await ring();
  expect(forced.background).not.toBe(buttonBackground);
  expect(forced.background).not.toBe('rgba(0, 0, 0, 0)');
  await page.emulateMedia({ forcedColors: 'none' });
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
