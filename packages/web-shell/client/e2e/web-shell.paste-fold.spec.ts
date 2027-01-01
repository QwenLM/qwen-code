/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Oversized pastes fold into an attachment card. The card is exercised here in
// a real browser; the send path it feeds is covered at the actions layer, where
// the mock daemon has no attachment store.

import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const COMPOSER_EDITOR = '[data-web-shell-composer-editor] .cm-content';
const COMPOSER_ATTACHMENTS = '[data-web-shell-composer-attachments]';

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

async function pasteText(editor: Locator, text: string): Promise<void> {
  await editor.evaluate((element, pasted) => {
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', pasted);
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  }, text);
}

function longText(lines: number): string {
  return `${Array.from({ length: lines }, (_, i) => `line ${i}`).join('\n')}\n`;
}

test('distinguishes copied image URLs from PPT text and command arguments', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const editor = page.locator(COMPOSER_EDITOR);

  for (const { draft, text } of [
    { draft: '', text: 'https://example.com/image.png' },
    { draft: '', text: 'PPT editable text\nSecond line' },
    { draft: '/fork ', text: 'https://example.com/image.png' },
  ]) {
    await editor.fill(draft);
    await editor.evaluate((element, pasted) => {
      const clipboard = new DataTransfer();
      const bytes = Uint8Array.from(
        atob(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=',
        ),
        (c) => c.charCodeAt(0),
      );
      clipboard.items.add(
        new File([bytes], 'image.png', { type: 'image/png' }),
      );
      clipboard.setData('text/plain', pasted);
      element.dispatchEvent(
        new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: clipboard,
        }),
      );
    }, text);
    const images = page.locator('[data-web-shell-composer-images] img');
    if (!draft && text.startsWith('https:')) {
      await expect(images).toHaveCount(1);
      await expect(editor).not.toContainText(text);
      await page.screenshot({
        path: testInfo.outputPath('image-url-paste.png'),
      });
      await page
        .getByRole('button', { name: 'Remove image', exact: true })
        .click();
    } else if (draft) {
      await expect(editor).toContainText(draft + text);
      await expect(images).toHaveCount(0);
    } else {
      await expect(editor).toContainText('PPT editable text');
      await expect(editor).toContainText('Second line');
      await expect(images).toHaveCount(0);
    }
  }
});

test('attaches a long image data URL and rejects corrupt image bytes @paste-fold', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const editor = page.locator(COMPOSER_EDITOR);
  const url = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    const context = canvas.getContext('2d')!;
    const image = context.createImageData(128, 128);
    crypto.getRandomValues(image.data);
    context.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png');
  });
  expect(url.length).toBeGreaterThan(8000);
  await editor.fill('Check this');
  await pasteText(editor, url);
  const images = page.locator('[data-web-shell-composer-images] img');
  await expect(images).toHaveCount(1);
  await expect(images).toHaveAttribute('src', url);
  await expect(page.locator(COMPOSER_ATTACHMENTS)).toHaveCount(0);
  await expect(editor).toHaveText('Check this');
  await page.getByRole('button', { name: 'Remove image', exact: true }).click();
  await pasteText(editor, 'data:image/png;base64,iVBORw0KGgoAAAAN');
  await expect(page.getByText('1 file(s) could not be read.')).toBeVisible();
  await expect(images).toHaveCount(0);
  await expect(editor).toHaveText('Check this');
});

test('keeps attachment remove buttons round under host button sizing', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const editor = page.locator(COMPOSER_EDITOR);
  await page.addStyleTag({ content: 'button { min-height: 36px; }' });

  await editor.evaluate((element) => {
    const clipboard = new DataTransfer();
    const bytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=',
      ),
      (c) => c.charCodeAt(0),
    );
    clipboard.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  });

  await pasteText(editor, longText(250));

  const images = page.locator('[data-web-shell-composer-images]');
  const attachments = page.locator(COMPOSER_ATTACHMENTS);
  const imageRemove = images.getByRole('button', { name: 'Remove image' });
  const fileRemove = attachments.getByRole('button', { name: /^Remove / });

  await expect(imageRemove).toBeEnabled();
  await expect(fileRemove).toBeEnabled();
  await expect(imageRemove).toHaveCSS('width', '16px');
  await expect(imageRemove).toHaveCSS('height', '16px');
  await expect(fileRemove).toHaveCSS('width', '20px');
  await expect(fileRemove).toHaveCSS('height', '20px');
  await imageRemove.click();
  await fileRemove.click();
  await expect(images).toHaveCount(0);
  await expect(attachments).toHaveCount(0);
});

test('warns for an advertised file paste with no available files', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await page.locator(COMPOSER_EDITOR).evaluate((element) => {
    const clipboard = new DataTransfer();
    Object.defineProperty(clipboard, 'types', { value: ['Files'] });
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  });
  await expect(
    page.getByText('1 file(s) were unavailable and skipped.', { exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-web-shell-composer-images]')).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('unavailable-file-paste.png'),
  });
});

test('folds a long paste into a card and keeps the editor empty @paste-fold @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const editor = page.locator(COMPOSER_EDITOR);
  const text = longText(250);
  await pasteText(editor, text);

  const attachments = page.locator(COMPOSER_ATTACHMENTS);
  await expect(attachments).toBeVisible();
  // The card is titled by the content's first line; the attachment's name is
  // that same title with a .txt suffix, which the card does not show, and only
  // a size sits beside the action.
  await expect(attachments).toContainText('line 0');
  await expect(attachments).not.toContainText('.txt');
  await expect(attachments).not.toContainText('lines');
  await expect(attachments).toContainText(/\d+(\.\d+)? (B|KB|MB)/);
  await expect(page.getByRole('button', { name: 'Show inline' })).toBeVisible();
  // The placeholder lives inside `.cm-content`, so assert on the pasted text.
  await expect(editor).not.toContainText('line 249');
});

test('keeps a short paste inline @paste-fold', async ({ page }, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const editor = page.locator(COMPOSER_EDITOR);
  await pasteText(editor, 'short line\nsecond line\n');

  await expect(editor).toContainText('short line');
  await expect(page.locator(COMPOSER_ATTACHMENTS)).toHaveCount(0);
});

test('moves the folded paste into the editor on request @paste-fold', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const editor = page.locator(COMPOSER_EDITOR);
  const text = longText(250);
  await pasteText(editor, text);
  await expect(page.locator(COMPOSER_ATTACHMENTS)).toBeVisible();

  await page.getByRole('button', { name: 'Show inline' }).click();

  await expect(page.locator(COMPOSER_ATTACHMENTS)).toHaveCount(0);
  await expect(editor).toContainText('line 249');
});
