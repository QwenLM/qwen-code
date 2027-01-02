/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import { openSideTaskAnswers } from './utils/side-task-quote';

for (const width of [1440, 390]) {
  test(`quote an earlier side-task answer into the parent draft at ${width}px`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    const { parent, child, quote, writes } = await openSideTaskAnswers(
      page,
      String(baseURL),
      width === 390 ? 'dark' : 'light',
    );
    const editor = parent.locator('.cm-content');
    await expect(quote.first().locator('svg')).toHaveCSS('width', '13px');
    if (width === 1440) {
      const beforeCommand = writes();
      await editor.fill('/review');
      await expect(editor).toHaveText('/review');
      await quote.first().click();
      await expect(editor).toHaveText('/review');
      const blockedStatus = page.getByRole('status').filter({
        hasText:
          "Quoting isn't available right now. Clear command or shell drafts in the main chat and try again.",
      });
      await expect(blockedStatus).toBeVisible();
      expect(writes()).toEqual(beforeCommand);
      await editor.fill('Run parent check');
      await expect(blockedStatus).toHaveCount(0);
      await parent.locator('[data-web-shell-composer-submit]').click();
      await expect(
        page.getByRole('button', { name: 'esc to cancel' }).first(),
      ).toBeVisible();
      await editor.click();
      await page.keyboard.type('Keep draft');
      await page.keyboard.press('ControlOrMeta+A');
      await parent
        .locator('input[type=file]')
        .first()
        .setInputFiles({
          name: 'notes.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('Keep'),
        });
      await expect(parent).toContainText('notes.txt');
    }
    const before = writes();
    await quote.first().focus();
    await quote.first().press('Enter');
    await expect(editor).toBeVisible();
    await expect(editor).toContainText('> Side task: Build check');
    await expect(editor).toContainText('> Build passed');
    await expect(editor).toContainText('> /review');
    await expect(editor).not.toContainText('Tests passed');
    if (width === 1440) {
      await expect(
        page.getByRole('button', { name: 'esc to cancel' }).first(),
      ).toBeVisible();
      await expect(editor).toContainText('Keep draft');
      await expect(parent).toContainText('notes.txt');
      await expect(child.locator('.cm-content')).not.toContainText(
        'Build passed',
      );
    } else await expect(child).not.toBeVisible();
    await expect(editor).toBeFocused();
    await page.keyboard.type('edit');
    await expect(editor).toContainText('edit');
    expect(writes()).toEqual(before);
  });
}
