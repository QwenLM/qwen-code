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

for (const { width, order, fallback } of [
  { width: 1440, order: 'preview first' },
  { width: 390, order: 'preview first' },
  { width: 1440, order: 'fullscreen first' },
  { width: 390, order: 'fullscreen first' },
  { width: 1440, order: 'preview first', fallback: true },
  { width: 1440, order: 'fullscreen first', fallback: true },
  { width: 390, order: 'fullscreen first', fallback: true },
]) {
  test(`preserves live preview and drafts across fullscreen at ${width}: ${order}${fallback ? ' without moveBefore' : ''}`, async ({
    page,
    baseURL,
  }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const scenario = createWebShellDaemonScenario({
      capabilities: { features: ['session_events', 'session_artifacts'] },
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: baseURL!,
    });
    const url = 'https://focus.example/';
    let loads = 0;
    await page.route(url, (route) => {
      loads++;
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><input>',
      });
    });
    await page.goto(`/session/${scenario.sessionId}?language=en`);
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    const draft = page.locator('[data-web-shell-composer-editor] .cm-content');
    await draft.fill('unsent draft');
    if (width === 390) {
      await button('More actions').first().click();
      await page.getByText('Toggle right panel', { exact: true }).click();
    } else await button('Toggle right panel').click();
    if (fallback) {
      await page.evaluate(() =>
        Reflect.deleteProperty(Element.prototype, 'moveBefore'),
      );
    }
    if (order === 'fullscreen first') {
      await expect(page.locator('[data-web-shell-web-preview]')).toHaveCount(0);
      await button('Fullscreen').click();
      await expect(button('Exit fullscreen')).toBeVisible();
    }
    await page.getByTestId('right-panel-open-web-preview').click();
    const panel = page.locator('[data-web-shell-web-preview]:visible');
    const address = panel.getByRole('textbox');
    await address.fill(url);
    await address.press('Enter');
    const input = panel
      .frameLocator('iframe')
      .frameLocator('iframe')
      .getByRole('textbox');
    await input.fill('retain');
    await address.fill('not submitted');
    const originalInput = await input.elementHandle();
    const expectPreserved = async () => {
      await expect(input).toHaveValue('retain', { timeout: 2000 });
      expect(
        await input.evaluate((el, original) => el === original, originalInput),
      ).toBe(true);
      expect(loads).toBe(1);
      await expect(address).toHaveValue('not submitted');
      await expect(draft).toHaveText('unsent draft');
      expect(daemon.promptRequests()).toHaveLength(0);
    };
    if (order === 'fullscreen first') {
      await button('Exit fullscreen').click();
      await expect(button('Fullscreen')).toBeVisible();
      await expectPreserved();
      return;
    }
    const summary = panel.locator('summary');
    const hint = panel.getByText(/Live page\./);
    await expect(hint).toBeHidden();
    await summary.press('Enter');
    await expect(hint).toBeVisible();
    await summary.press('Space');
    await expect(hint).toBeHidden();
    const size = await panel.boundingBox();
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({
        animations: 'disabled',
        path: info.outputPath(`${colorScheme}.png`),
      });
      await button('Fullscreen').press('Enter');
      await expect(button('Exit fullscreen')).toBeVisible();
      await page.screenshot({
        path: info.outputPath(`${colorScheme}-focus.png`),
      });
      await expect(input).toHaveValue('retain', { timeout: 2000 });
      if (width === 1440)
        expect((await panel.boundingBox())!.width).toBeGreaterThan(size!.width);
      if (colorScheme === 'light') await button('Exit fullscreen').click();
      else await button('Exit fullscreen').press('Escape');
      await expect(button('Fullscreen')).toBeVisible();
      await expect
        .poll(async () => (await panel.boundingBox())?.width)
        .toBe(size!.width);
      await expectPreserved();
      expect(
        await panel.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBe(0);
    }
  });
}
