/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import { openFiles } from './web-shell.files.fixtures';

for (const fallback of [false, true]) {
  test(`keeps Files usable in fullscreen ${fallback ? 'without' : 'with'} moveBefore`, async ({
    page,
    baseURL,
  }, info) => {
    const { browser } = await openFiles(page, baseURL!);
    if (fallback) {
      await page.evaluate(() =>
        Reflect.deleteProperty(Element.prototype, 'moveBefore'),
      );
    }
    await browser.getByRole('treeitem', { name: 'src', exact: true }).click();
    await browser
      .getByRole('textbox', { name: 'Filter files…' })
      .fill('src/long.ts');
    await browser.getByRole('treeitem', { name: 'long.ts' }).click();
    const scroll = browser.getByTestId('pierre-file-preview');
    await expect(scroll).toContainText('export const line0');
    await scroll.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(scroll).toContainText('export const line4999');
    const scrollTop = () => scroll.evaluate((el) => el.scrollTop);
    const position = await scrollTop();
    expect(position).toBeGreaterThan(0);
    const enter = page.getByRole('button', { name: 'Fullscreen', exact: true });
    const exit = page.getByRole('button', { name: 'Exit fullscreen' });
    const dialog = page.getByRole('dialog', { name: 'Right panel' });
    const width = (await browser.boundingBox())!.width;
    await enter.press('Enter');
    await expect(exit).toBeInViewport();
    expect(await dialog.boundingBox()).toEqual({
      x: 0,
      y: 0,
      ...page.viewportSize(),
    });
    expect(
      await dialog.evaluate((el) =>
        Boolean(el.closest('[data-web-shell-portal-root]')),
      ),
    ).toBe(!fallback);
    expect(await dialog.evaluate((el) => el.matches(':focus-within'))).toBe(
      true,
    );
    await page.keyboard.press('Tab');
    await expect(dialog.locator(':focus-within').first()).toBeVisible();
    expect(await scrollTop()).toBe(position);
    await page.screenshot({ path: info.outputPath('files-fullscreen.png') });
    await page.keyboard.press('Escape');
    await expect(enter).toBeVisible();
    await expect(dialog).toBeHidden();
    await expect(
      page.getByRole('button', { name: 'Toggle right panel' }),
    ).toBeVisible();
    await expect
      .poll(async () => (await browser.boundingBox())!.width)
      .toBe(width);
    expect(await scrollTop()).toBe(position);
  });
}
