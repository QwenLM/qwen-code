/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import { openSideTaskAnswers } from './utils/side-task-quote';

test('tap a side answer into the parent textarea at 390px', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { parent, child, quote, writes } = await openSideTaskAnswers(
    page,
    String(baseURL),
    'dark',
  );
  expect(
    await page.evaluate(
      () =>
        matchMedia('(pointer: coarse)').matches && navigator.maxTouchPoints > 0,
    ),
  ).toBe(true);
  const before = writes();
  await quote.first().tap();
  await expect(child).not.toBeVisible();
  const editor = parent.locator('textarea[data-web-shell-composer-editor]');
  const text = '> Side task: Build check\n> Build passed\n> /review\n\n';
  await expect(editor).toHaveValue(text);
  await expect(editor).toBeFocused();
  await page.keyboard.type('edit');
  await expect(editor).toHaveValue(text + 'edit');
  expect(writes()).toEqual(before);
});
