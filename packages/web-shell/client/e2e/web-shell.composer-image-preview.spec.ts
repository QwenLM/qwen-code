/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Locator, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

async function pasteImage(editor: Locator, color: string) {
  await editor.evaluate((element, color) => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'white';
    ctx.font = '32px sans-serif';
    ctx.fillText('Sample screenshot', 40, 70);
    const bytes = Uint8Array.from(
      atob(canvas.toDataURL('image/png').split(',')[1]!),
      (char) => char.charCodeAt(0),
    );
    const clipboard = new DataTransfer();
    clipboard.items.add(
      new File([bytes], 'screenshot.png', { type: 'image/png' }),
    );
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  }, color);
}

async function openSession(page: Page, baseURL: string) {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  return daemon;
}

const imagePreview = (page: Page) =>
  page.getByRole('img', {
    name: 'Image Preview',
    exact: true,
    includeHidden: true,
  });

const draftPreview = (page: Page) =>
  page.locator('[data-web-shell-draft-image-preview]');

const closePreview = (page: Page) =>
  draftPreview(page).getByRole('button', { name: 'close', exact: true });

test('keeps the draft editable while inspecting an attachment on a narrow host @smoke', async ({
  page,
  baseURL,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const daemon = await openSession(page, baseURL!);
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const send = page.locator('[data-web-shell-composer-submit]');
  const thumbs = page.locator('[data-web-shell-composer-images] img');
  await pasteImage(editor, '#244db3');
  await expect(thumbs).toHaveCount(1);
  await pasteImage(editor, '#a33e33');
  await expect(thumbs).toHaveCount(2);
  await editor.fill('Inspect this detail');
  await editor.press('Shift+Home');
  const selection = () =>
    editor.evaluate(() => document.getSelection()?.toString());
  await expect.poll(selection).toBe('Inspect this detail');

  // Start with a pointer action so the same baseline can open the legacy drawer.
  await thumbs.first().click();
  const image = imagePreview(page);
  await expect(image).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('preview-open.png') });
  await editor.click({ trial: true, timeout: 3000 });
  await send.click({ trial: true, timeout: 3000 });
  const imageBox = (await image.boundingBox())!;
  const editorBox = (await editor.boundingBox())!;
  expect(imageBox.y + imageBox.height).toBeLessThanOrEqual(editorBox.y);
  await expect.poll(selection).toBe('Inspect this detail');

  const buttons = page
    .locator('[data-web-shell-composer-images]')
    .getByRole('button', { name: 'Image Preview', exact: true });
  await buttons.nth(1).focus();
  await page.keyboard.press('Enter');
  await expect(image).toHaveAttribute(
    'src',
    (await thumbs.nth(1).getAttribute('src'))!,
  );
  const close = closePreview(page);
  await close.click();
  await expect(editor).toBeFocused();
  await expect.poll(selection).toBe('Inspect this detail');
  await expect(image).toHaveCount(0);

  await thumbs.first().click();
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('Another line');
  await expect(editor).toContainText('Another line');
  await editor.dispatchEvent('keydown', {
    key: 'Escape',
    isComposing: true,
    keyCode: 229,
    bubbles: true,
  });
  await expect(image).toBeVisible();
  await page.setViewportSize({ width: 350, height: 520 });
  await expect(image).toBeInViewport();
  await editor.click({ trial: true });
  await send.click({ trial: true });
  await close.focus();
  await page.keyboard.press('Enter');
  await expect(editor).toBeFocused();
  await expect(editor).toContainText('Another line');
  await expect(thumbs).toHaveCount(2);
  expect(daemon.promptRequests()).toHaveLength(0);

  await page.setViewportSize({ width: 1280, height: 760 });
  await thumbs.first().click();
  await expect(image).toBeVisible();
  await expect(draftPreview(page)).toHaveCount(0);
  await editor.click({ trial: true });
});

test.describe('touch composer', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 760 },
  });

  test('keeps the textarea usable and dismisses a removed attachment', async ({
    page,
    baseURL,
  }) => {
    const daemon = await openSession(page, baseURL!);
    const editor = page.locator('textarea[data-web-shell-composer-editor]');
    const image = draftPreview(page).locator('img');
    await editor.tap();
    await editor.fill('Inspect this detail');
    await pasteImage(editor, '#244db3');
    await page
      .getByRole('button', { name: 'Image Preview', exact: true })
      .tap();
    await expect(image).toBeInViewport();
    await editor.tap();
    await editor.fill('Inspect this detail\nAnother line');
    await expect(image).toBeInViewport();
    await page.locator('[data-web-shell-composer-submit]').tap({ trial: true });
    await closePreview(page).tap();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue('Inspect this detail\nAnother line');
    await expect(image).toHaveCount(0);
    await page
      .getByRole('button', { name: 'Image Preview', exact: true })
      .tap();
    await page.getByRole('button', { name: 'Remove image', exact: true }).tap();
    await expect(image).toHaveCount(0);
    await expect(editor).toHaveValue('Inspect this detail\nAnother line');
    expect(daemon.promptRequests()).toHaveLength(0);
  });
});
