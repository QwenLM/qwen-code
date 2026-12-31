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

test('tap batch side answers, remove one, and append both into the parent textarea at 390px @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { parent, writes } = await openSideTaskAnswers(
    page,
    String(baseURL),
    'dark',
    {
      sessionId: 'batch-quote-mobile',
      displayName: 'Batch mobile check',
      clientId: 'batch-mobile-client',
    },
  );
  const editor = parent.locator('textarea[data-web-shell-composer-editor]');
  const select = page.locator('button[data-side-task-quote-select]');
  await expect(select).toHaveCount(2);
  const before = writes();
  await select.nth(1).tap();
  await select.nth(0).tap();
  const order = page.locator('[data-side-task-quote-order]');
  await expect(order).toContainText('1. Tests passed');
  await expect(order).toContainText('2. Build passed /review');

  const remove = page.getByRole('button', {
    name: 'Remove from batch quote 1',
  });
  const box = await remove.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(32);
  await remove.tap();
  await expect(order).toContainText('1. Build passed /review');
  await expect(order).not.toContainText('Tests passed');
  await select.nth(1).tap();
  await expect(order).toContainText('2. Tests passed');

  await page.locator('button[data-side-task-quote-append]').tap();
  await expect.poll(() => editor.inputValue()).toContain('> Build passed');
  await expect.poll(() => editor.inputValue()).toContain('> Tests passed');
  const value = await editor.inputValue();
  expect(value).toContain('> /review');
  expect(value.indexOf('> Build passed')).toBeLessThan(
    value.indexOf('> Tests passed'),
  );
  await expect(page.locator('[data-side-task-quote-selection]')).toHaveCount(0);
  expect(writes()).toEqual(before);
});

test('caps the mobile selection list height and keeps the transcript visible @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const answers = Array.from(
    { length: 18 },
    (_, index) => `Batch answer ${index + 1}`,
  );
  const { writes } = await openSideTaskAnswers(page, String(baseURL), 'dark', {
    sessionId: 'batch-quote-mobile-scroll',
    displayName: 'Batch mobile scroll',
    clientId: 'batch-mobile-scroll-client',
    answers,
  });
  const select = page.locator('button[data-side-task-quote-select]');
  await expect(select).toHaveCount(answers.length);
  const before = writes();
  for (let index = 0; index < answers.length; index += 1) {
    await select.nth(index).tap();
  }
  const order = page.locator('[data-side-task-quote-order]');
  await expect(order).toContainText('18. Batch answer 18');
  const metrics = await order.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    overflowY: getComputedStyle(element).overflowY,
  }));
  expect(metrics.overflowY).toBe('auto');
  expect(metrics.clientHeight).toBeGreaterThan(0);
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  const transcript = page.locator('[data-testid="chat-pane"]:visible');
  const transcriptBox = await transcript.boundingBox();
  expect(transcriptBox?.height ?? 0).toBeGreaterThan(0);
  expect(writes()).toEqual(before);
});
