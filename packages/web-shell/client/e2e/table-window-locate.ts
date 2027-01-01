/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { startRealDaemon } from './utils/real-daemon-server';

const markdown = [
  '|Name|Info|',
  '|---|---|',
  ...Array.from({ length: 120 }, (_, i) =>
    i === 60
      ? `|Item60|TallStart ${'wrapped content '.repeat(300)}TallEnd|`
      : `|Item${i}|value|`,
  ),
].join('\n');
const daemon = await startRealDaemon({ markdown, port: 15842 });
try {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 1450, height: 1100 },
    });
    const url = `${daemon.baseUrl}/session/${daemon.sessionId}?lang=en`;
    const check = async (word: string) => {
      await page.waitForFunction(() =>
        CSS.highlights.has('qwen-conversation-search'),
      );
      await page.waitForTimeout(450);
      const result = await page.evaluate(() => {
        const [range] = Array.from(
          CSS.highlights.get('qwen-conversation-search')!,
        ) as Range[];
        const cell = range!.startContainer.parentElement!.closest('td')!;
        const rect = Array.from(range!.getClientRects()).find(
          (r) => r.height > 0,
        )!;
        const scroller = cell.closest('[data-row-window]')!;
        const innerTop =
          scroller.getBoundingClientRect().top + scroller.clientTop;
        const innerBottom = innerTop + scroller.clientHeight;
        const header = scroller
          .querySelector('thead th')!
          .getBoundingClientRect();
        let outer = scroller.parentElement!;
        while (!['auto', 'scroll'].includes(getComputedStyle(outer).overflowY))
          outer = outer.parentElement!;
        const outerTop = outer.getBoundingClientRect().top + outer.clientTop;
        const outerBottom = outerTop + outer.clientHeight;
        return {
          text: range!.toString(),
          index: cell.dataset.rowIndex,
          hit: [rect.top, rect.bottom],
          cellHeight: cell.clientHeight,
          inner: [innerTop, innerBottom],
          stickyBottom: header.bottom,
          outer: [outerTop, outerBottom],
          visible:
            rect.top >= Math.max(0, innerTop, header.bottom, outerTop) &&
            rect.bottom <= Math.min(innerHeight, innerBottom, outerBottom),
        };
      });
      console.log(result);
      assert.equal(result.text, word);
      if (word.startsWith('Tall')) {
        assert.equal(result.index, '60');
        assert.ok(result.cellHeight > result.inner[1]! - result.inner[0]!);
        assert.ok(result.stickyBottom > result.inner[0]!);
        assert.ok(
          Math.abs(
            result.hit[0]! +
              result.hit[1]! -
              result.stickyBottom -
              result.inner[1]!,
          ) <= 2,
          'Center in the usable space below the sticky header',
        );
      } else assert.equal(result.index, word.slice(4));
      return result.visible;
    };
    await page.goto(url);
    const box = page.locator('[data-row-window]');
    await box.evaluate((x) => {
      x.scrollTop = x.scrollHeight;
    });
    const hit = box.getByText('Item119', { exact: true });
    await hit.waitFor();
    await page.waitForTimeout(400);
    await hit.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      el.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }),
      );
    });
    await page.locator('[data-selection-quote-action]').click();
    await box.evaluate((x) => {
      x.scrollTop = 0;
    });
    await hit.waitFor({ state: 'detached' });
    await page.locator('[data-reply-quote-chip] button').first().click();
    assert.ok(await check('Item119'));
    await page.goto('about:blank');
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      const response = await fetch(
        `${daemon.baseUrl}/session/${daemon.sessionId}/prompt`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: [{ type: 'text', text: `More table ${i}` }],
          }),
        },
      );
      assert.equal(response.status, 202);
    }
    await page.goto(url);
    await box.first().waitFor();
    assert.equal(await hit.count(), 0);
    const dialog = page.locator('[data-conversation-search]');
    const missed: string[] = [];
    for (const word of ['Item119', 'Item1', 'TallStart', 'TallEnd']) {
      if (word === 'TallStart')
        await page
          .getByRole('button', { name: 'Expand text', exact: true })
          .first()
          .click();
      await page
        .getByRole('button', {
          name: /Search this conversation|Search & outline/,
        })
        .first()
        .click();
      await dialog.locator('input').fill(word);
      await dialog.locator('mark').first().click();
      if (!(await check(word))) missed.push(word);
      await page.waitForFunction(
        () => !CSS.highlights.has('qwen-conversation-search'),
      );
    }
    assert.deepEqual(missed, []);
  } finally {
    await browser.close();
  }
} finally {
  await daemon.stop();
}
