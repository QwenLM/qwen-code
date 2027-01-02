/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('fits real breakpoints and preserves the live document across zoom and rotation @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: ['session_events', 'session_artifacts'] },
  });
  await installMockDaemon(page, scenario, { baseURL: baseURL! });
  const url = 'https://viewport.example/';
  await page.route(url, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><input><button style="position:absolute;left:300px;top:100px;width:80px;height:60px" onclick="this.textContent=1">0</button>',
    }),
  );
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await button('Toggle right panel').click();
  await page.getByTestId('right-panel-open-web-preview').click();
  const panel = page.locator('[data-web-shell-web-preview]:visible');
  await panel.getByRole('textbox').fill(url);
  await panel.getByRole('button', { name: 'Open', exact: true }).click();
  const frame = panel.locator('iframe');
  const app = frame.contentFrame().frameLocator('iframe');
  const input = app.getByRole('textbox');
  await input.fill('retain');
  await page.getByRole('button', { name: /^Viewport/ }).click();
  await button('1280 px').click();
  expect(
    await input.evaluate(() => matchMedia('(width: 1280px)').matches),
  ).toBe(true);
  await expect
    .poll(() => frame.evaluate((node) => node.getBoundingClientRect().width))
    .toBeCloseTo(
      await frame.evaluate(
        (node) => node.parentElement!.parentElement!.clientWidth,
      ),
      0,
    );
  await button('Rotate').click();
  expect(await input.evaluate(() => [innerWidth, innerHeight])).toEqual([
    720, 1280,
  ]);
  await button('50%').click();
  await page.keyboard.press('Escape');
  await expect(button('Rotate')).toHaveCount(0);
  await expect(input).toHaveValue('retain');
  const rect = await frame.boundingBox();
  expect(rect?.width).toBe(360);
  await page.mouse.click(rect!.x + 170, rect!.y + 65);
  await expect(app.getByRole('button')).toHaveText('1');
  await page.reload();
  await expect(page.getByRole('button', { name: /^Viewport/ })).toHaveText(
    /720 × 1280 · 50%/,
  );
  expect(await input.evaluate(() => innerWidth)).toBe(720);
});
