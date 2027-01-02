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

async function openRunning(page: Page, testInfo: TestInfo) {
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
  const ring = icon.locator('[data-running-ring]');
  await expect(icon).toBeVisible();
  await expect(ring).toBeVisible();
  return { submit, icon, ring };
}

test('desktop stop ring stays centered on the button @smoke', async ({
  page,
}, testInfo) => {
  const { submit, icon, ring } = await openRunning(page, testInfo);
  const ringStyle = () =>
    ring.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        animation: style.animationName,
        animationDuration: style.animationDuration,
        width: style.width,
        height: style.height,
        strokeWidth: style.strokeWidth,
      };
    });
  const running = await ringStyle();
  expect(running.animation).not.toBe('none');
  expect(running.animationDuration).toBe('2.2s');
  expect(running.width).toBe('32px');
  expect(running.height).toBe('32px');
  expect(running.strokeWidth).toBe('1.5px');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(async () => (await ringStyle()).animation).toBe('none');
  const shapes = ring.locator(
    'circle, ellipse, line, path, polygon, polyline, rect',
  );
  const strokeOpacities = await shapes.evaluateAll((nodes) =>
    nodes.map((el) => Number(getComputedStyle(el).strokeOpacity)),
  );
  expect(strokeOpacities.length).toBeGreaterThan(0);
  expect(strokeOpacities.every((opacity) => opacity > 0)).toBe(true);
  const strokeColors = () =>
    shapes.evaluateAll((nodes) =>
      nodes.map((el) => getComputedStyle(el).stroke),
    );
  const strokeAlphas = () =>
    shapes.evaluateAll((nodes) =>
      nodes.map((el) => {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext('2d')!;
        context.fillStyle = getComputedStyle(el).stroke;
        context.fillRect(0, 0, 1, 1);
        return context.getImageData(0, 0, 1, 1).data[3] ?? 0;
      }),
    );
  const iconColor = await icon.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  const strokes = await strokeColors();
  expect(strokes.length).toBeGreaterThan(0);
  expect(strokes.every((stroke) => stroke === iconColor)).toBe(true);
  expect((await strokeAlphas()).every((alpha) => alpha > 0)).toBe(true);
  await page.emulateMedia({ forcedColors: 'active' });
  const buttonBackground = await submit.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  await expect(icon).not.toHaveCSS('background-color', buttonBackground);
  const forcedStrokes = await strokeColors();
  expect(forcedStrokes.length).toBeGreaterThan(0);
  expect(
    forcedStrokes.every(
      (stroke) =>
        stroke !== 'none' &&
        stroke !== buttonBackground &&
        stroke !== 'rgba(0, 0, 0, 0)',
    ),
  ).toBe(true);
  expect((await strokeAlphas()).every((alpha) => alpha > 0)).toBe(true);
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

test('desktop stop ring stays centered in the compact composer @smoke', async ({
  page,
}, testInfo) => {
  const { icon, ring } = await openRunning(page, testInfo);
  const shell = page.locator('[data-web-shell-composer]');
  await shell.evaluate((el) =>
    el.setAttribute('data-web-shell-compact-composer', ''),
  );
  const compactStyle = await ring.evaluate((el) => {
    const style = getComputedStyle(el);
    return { width: style.width, height: style.height };
  });
  expect(compactStyle).toEqual({ width: '32px', height: '32px' });
  const compactRing = await ring.boundingBox();
  const square = await icon.boundingBox();
  expect(compactRing).not.toBeNull();
  expect(square).not.toBeNull();
  expect(
    Math.abs(
      compactRing!.x + compactRing!.width / 2 - (square!.x + square!.width / 2),
    ),
  ).toBeLessThan(0.5);
  expect(
    Math.abs(
      compactRing!.y +
        compactRing!.height / 2 -
        (square!.y + square!.height / 2),
    ),
  ).toBeLessThan(0.5);
});
