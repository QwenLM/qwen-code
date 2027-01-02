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

test('retains the reviewed before image when the first prompt creates the session', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario({ sessions: [] });
  const daemon = await installMockDaemon(page, scenario, { baseURL: baseURL! });
  await page.route('http://localhost:38891/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'Preview' }),
  );
  await page.goto('/?language=en');
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await button('Toggle right panel').click();
  await page.getByTestId('right-panel-open-web-preview').click();
  await page
    .getByRole('textbox', { name: 'Development URL' })
    .fill('http://localhost:38891');
  await button('Open').click();
  await button('Capture preview').click();
  const dialog = page.getByRole('dialog', { name: 'Capture preview' });
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'before.png',
    mimeType: 'image/png',
    buffer: await page.screenshot(),
  });
  await dialog.getByRole('spinbutton').nth(2).fill('50');
  await dialog.getByRole('spinbutton').nth(3).fill('40');
  await button('Crop').click();
  await button('Set as before').click();
  const before = dialog.getByRole('img', { name: 'Before' });
  await expect(before).toBeVisible();
  const src = await before.getAttribute('src');
  await page.keyboard.press('Escape');
  await page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .fill('Keep preview');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await expect(page).toHaveURL(/\/session\//);
  await button('Capture preview').click();
  await expect(dialog).toBeVisible();
  await expect(before).toHaveAttribute('src', src!);
});

test('@smoke compares reviewed crops without changing the draft until saved', async ({
  page,
  baseURL,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, { baseURL: baseURL! });
  await page.route('http://localhost:38891/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'Preview' }),
  );
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const thumbnail = page.locator('[data-web-shell-composer-images] img');
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await editor.fill('Keep draft');
  await button('Toggle right panel').click();
  await page.getByTestId('right-panel-open-web-preview').click();
  await page
    .getByRole('textbox', { name: 'Development URL' })
    .fill('http://localhost:38891');
  await button('Open').click();
  const screenshot = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'blue';
    ctx.fillRect(40, 20, 100, 80);
    return canvas.toDataURL().split(',')[1]!;
  });
  const choose = async (open = true) => {
    if (open) await button('Capture preview').click();
    await page.locator('[role=dialog] input[type=file]').setInputFiles({
      name: 'preview.png',
      mimeType: 'image/png',
      buffer: Buffer.from(screenshot, 'base64'),
    });
    await expect(button('Crop')).toBeDisabled();
    await expect(button('Save to local draft')).toHaveCount(0);
  };
  await choose();
  await page.keyboard.press('Escape');
  await expect(thumbnail).toHaveCount(0);
  await choose();
  const region = async (values: number[]) => {
    for (const [index, value] of values.entries())
      await page.getByRole('spinbutton').nth(index).fill(String(value));
  };
  await region([40, 20, 100, 80]);
  await button('Crop').click();
  await expect(button('Save to local draft')).toBeVisible();
  await button('Set as before').click();
  const dialog = page.getByRole('dialog', {
    name: 'Capture preview',
    exact: true,
  });
  const before = dialog.getByRole('img', { name: 'Before' });
  await expect(before).toBeVisible();
  await page.keyboard.press('Escape');
  await editor.fill('/help');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await editor.fill('Keep draft');
  await button('Capture preview').click();
  await expect(before).toBeVisible();
  await page.evaluate(() => {
    const decode = window.createImageBitmap;
    window.createImageBitmap = async (source: ImageBitmapSource) => {
      window.createImageBitmap = decode;
      const bitmap = await decode(source);
      const close = bitmap.close.bind(bitmap);
      bitmap.close = () => {
        close();
        document.body.dataset.decoding = 'closed';
      };
      await new Promise<void>((resolve) => {
        window.addEventListener('finish-decode', () => resolve(), {
          once: true,
        });
        document.body.dataset.decoding = 'true';
      });
      return bitmap;
    };
  });
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'late.png',
    mimeType: 'image/png',
    buffer: Buffer.from(screenshot, 'base64'),
  });
  await expect(page.locator('body')).toHaveAttribute('data-decoding', 'true');
  await page.route('**/list?path=.', (route) =>
    route.fulfill({
      json: { kind: 'list', path: '.', entries: [], truncated: false },
    }),
  );
  await button('Add panel').click();
  await page.getByRole('menuitem', { name: 'Files' }).click();
  await editor.focus();
  await page.evaluate(() => window.dispatchEvent(new Event('finish-decode')));
  await expect(page.locator('body')).toHaveAttribute('data-decoding', 'closed');
  await expect(dialog).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect(thumbnail).toHaveCount(0);
  await page.getByRole('tab', { selected: false }).first().click();
  await button('Capture preview').click();
  await expect(before).toBeVisible();
  await choose(false);
  await region([65, 20, 100, 80]);
  await button('Crop').click();
  await button('Set as after').click();
  const after = dialog.getByRole('img', { name: 'After' });
  await expect(after).toBeVisible();
  expect((await before.boundingBox())!.x).toBeLessThan(
    (await after.boundingBox())!.x,
  );
  await dialog.screenshot({ path: testInfo.outputPath('desktop.png') });
  await dialog.getByRole('checkbox', { name: 'Comparison slider' }).check();
  const slider = dialog.getByRole('slider');
  await slider.press('ArrowRight');
  await expect(slider).toHaveValue('51');
  await expect(before).toHaveCSS('clip-path', 'inset(0px 49% 0px 0px)');
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(dialog).toHaveCount(0);
  await button('Capture preview').click();
  await expect(before).toHaveCount(0);
  await expect(after).toHaveCount(0);
  for (const side of ['before', 'after']) {
    await choose(false);
    await region([side === 'before' ? 40 : 65, 20, 100, 80]);
    await button('Crop').click();
    await button(`Set as ${side}`).click();
  }
  await dialog.getByRole('checkbox', { name: 'Comparison slider' }).check();
  await expect(slider).toBeInViewport();
  await slider.press('Home');
  await expect(slider).toHaveValue('0');
  await slider.press('ArrowRight');
  await slider.press('PageUp');
  await dialog.screenshot({ path: testInfo.outputPath('narrow.png') });
  await choose(false);
  await region([40, 20, 80, 80]);
  await button('Crop').click();
  await button('Replace after').click();
  await expect(dialog.getByRole('status')).toContainText(
    'Different dimensions',
  );
  await expect(slider).toHaveCount(0);
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await dialog.screenshot({ path: testInfo.outputPath('mismatch.png') });
  await button('Clear Before').click();
  await expect(before).toHaveCount(0);
  await expect(after).toBeVisible();
  await button('Clear After').click();
  await expect(after).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.setViewportSize(desktop);
  await expect(thumbnail).toHaveCount(0);
  await expect(editor).toHaveText('Keep draft');
  expect(daemon.promptRequests()).toHaveLength(0);
  await choose();
  const canvas = dialog.locator('canvas');
  await canvas.evaluate((el: HTMLCanvasElement) => {
    const ctx = el.getContext('2d')!;
    ctx.drawImage = new Proxy(ctx.drawImage, {
      apply(target, receiver, args) {
        el.dataset['redrawn'] = 'true';
        return Reflect.apply(target, receiver, args);
      },
    });
  });
  await canvas.hover({ position: { x: 140, y: 100 } });
  const bounds = (await canvas.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(bounds.x + 40, bounds.y + 20, { steps: 8 });
  await page.mouse.up();
  await expect(dialog.locator('svg rect[stroke]')).toHaveAttribute('x', '40');
  expect(await canvas.getAttribute('data-redrawn')).toBeNull();
  await button('Crop').click();
  await region([10, 10, 60, 40]);
  await button('Add box').click();
  await region([25, 15, 30, 30]);
  await expect(thumbnail).toHaveCount(0);
  await button('Save to local draft').click();
  await expect(thumbnail).toHaveCount(1);
  await expect(editor).toHaveText('Keep draft');
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(
    await thumbnail.evaluate(async (element: HTMLImageElement) => {
      await element.decode();
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.drawImage(element, 0, 0);
      return [
        element.naturalWidth,
        element.naturalHeight,
        ...[2, 10, 25].map((x) =>
          Array.from(ctx.getImageData(x, 20, 1, 1).data),
        ),
      ];
    }),
  ).toEqual([
    100,
    80,
    [0, 0, 255, 255],
    [239, 34, 34, 255],
    [239, 34, 34, 255],
  ]);
});
