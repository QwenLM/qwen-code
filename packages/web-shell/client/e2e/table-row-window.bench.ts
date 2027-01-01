/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { loadavg } from 'node:os';
import { chromium, devices, webkit } from '@playwright/test';
import { startRealDaemon } from './utils/real-daemon-server';

const label = process.argv[2];
assert(label === 'before' || label === 'after');
const columns = Array.from({ length: 10 }, (_, i) => `Field${i}`);
for (const count of [10, 100, 500]) {
  const markdown = [
    columns,
    columns.map(() => '---'),
    ...Array.from({ length: count }, (_, row) =>
      columns.map((_, col) =>
        col === 3 && row % 7 === 0
          ? 'A wrapped sentence. '.repeat(18)
          : `R${String(row).padStart(3, '0')}C${col}`,
      ),
    ),
  ]
    .map((cells) => `| ${cells.join(' | ')} |`)
    .join('\n');
  const daemon = await startRealDaemon({ markdown, port: 15842 });
  try {
    for (const name of ['Desktop Chrome', 'iPad Pro 11', 'iPhone 13']) {
      const browser = await (
        name.startsWith('Desktop') ? chromium : webkit
      ).launch();
      try {
        const page = await browser.newPage(devices[name]);
        const start = performance.now();
        await page.goto(
          `${daemon.baseUrl}/session/${daemon.sessionId}?theme=light&lang=en`,
          { waitUntil: 'domcontentloaded' },
        );
        const table = page.locator('[data-selection-copy-table] table').first();
        await table.locator('td[data-row-index="0"]').first().waitFor();
        const loadMs = Math.round(performance.now() - start);
        const cells = await table.locator('td[data-row-index]').count();
        const dom = await table.locator('*').count();
        assert.equal(cells < count * 10, label === 'after' && count >= 100);
        await page.screenshot({
          path: `.qwen/e2e-tests/${label}-${name}-${count}.png`,
        });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const scroll = await table.evaluate(async (el) => {
          const box = el.parentElement!;
          const samples = [];
          for (const jump of [false, true]) {
            box.scrollTop = 0;
            await new Promise((resolve) => setTimeout(resolve, 250));
            let added = 0;
            const observer = new MutationObserver((records) => {
              for (const record of records)
                for (const node of record.addedNodes) {
                  if (
                    node instanceof HTMLTableSectionElement &&
                    node.hasAttribute('data-table-row-index')
                  )
                    added++;
                }
            });
            observer.observe(el, { childList: true });
            const intervals = [];
            let previous = await new Promise<number>((resolve) =>
              requestAnimationFrame(resolve),
            );
            for (let i = 1; i <= 20; i++) {
              box.scrollTop = jump
                ? ((box.scrollHeight - box.clientHeight) * i) / 20
                : i * 32;
              const now = await new Promise<number>((resolve) =>
                requestAnimationFrame(resolve),
              );
              intervals.push(now - previous);
              previous = now;
            }
            observer.disconnect();
            samples.push({
              ms: Math.round(intervals.reduce((a, b) => a + b)),
              p95: Math.round(intervals.sort((a, b) => a - b)[18]!),
              added,
            });
          }
          return samples;
        });
        const last = table.locator(
          `td[data-row-index="${count - 1}"][data-column-index="0"]`,
        );
        await last.waitFor();
        assert.equal(
          await last.textContent(),
          `R${String(count - 1).padStart(3, '0')}C0`,
        );
        if (count === 500 && label === 'after') {
          const box = table.locator('..');
          await table.locator('tbody button').last().focus();
          await box.evaluate((el) => {
            el.scrollTop = 0;
          });
          await table.locator('td[data-row-index="0"]').first().waitFor();
          assert.ok(await box.evaluate((el) => el.matches(':focus')));
          await box.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
          });
          await last.waitFor();
          const detail = table.getByRole('button', {
            name: 'View details for row 500',
          });
          await last.scrollIntoViewIfNeeded();
          if (devices[name]!.hasTouch) await detail.tap();
          else await detail.click();
          await table.locator('tr[aria-rowindex="502"]').waitFor();
          await table
            .locator('button[aria-expanded="true"][aria-controls]')
            .last()
            .click();
          await box.focus();
          await page.keyboard.press('ArrowDown');
          const first = table.locator(
            'td[data-row-index="0"][data-column-index="0"]',
          );
          await first.waitFor();
          if (name === 'Desktop Chrome') {
            await page.locator('[data-table-freeze-toggle]').click();
            await box.evaluate((el) => {
              el.scrollLeft = 250;
            });
            assert.equal(
              await first.evaluate((el) => getComputedStyle(el).position),
              'sticky',
            );
            await box.evaluate((el) => {
              el.scrollLeft = 0;
            });
            const beforeHeight = await first.evaluate((el) => el.clientHeight);
            await page.getByRole('button', { name: 'Expand text' }).click();
            assert.ok(
              (await first.evaluate((el) => el.clientHeight)) > beforeHeight,
            );
            await page.getByRole('button', { name: 'Collapse text' }).click();
            await box.focus();
            await page.keyboard.press('Escape');
            await page.keyboard.press('ArrowDown');
            for (let i = 0; i < 40; i++)
              await page.keyboard.press('Shift+ArrowDown');
            const copied = await box.evaluate((el) => {
              const data = new DataTransfer();
              el.dispatchEvent(
                new ClipboardEvent('copy', {
                  clipboardData: data,
                  bubbles: true,
                  cancelable: true,
                }),
              );
              return data.getData('text/plain');
            });
            assert.equal(
              copied,
              Array.from(
                { length: 41 },
                (_, i) => `R${String(i).padStart(3, '0')}C0`,
              ).join('\n'),
            );
            await page.keyboard.press('Escape');
            const sort = page.getByRole('button', { name: 'Sort by Field0' });
            await sort.click();
            await sort.click();
            await box.evaluate((el) => {
              el.scrollTop = 0;
            });
            await box.evaluate(async () => {
              for (let i = 0; i < 4; i++)
                await new Promise(requestAnimationFrame);
            });
            assert.equal(await box.evaluate((el) => el.scrollTop), 0);
            assert.equal(await first.textContent(), 'R499C0');
          }
          const search = page.locator('[data-table-search-input]');
          if (!(await search.isVisible()))
            await page.locator('[data-table-search-toggle]').click();
          await search.fill('R275C0');
          await table.getByText('R275C0', { exact: true }).waitFor();
          assert.equal(await table.locator('td[data-row-index]').count(), 10);
        }
        console.log(
          JSON.stringify({
            label,
            name,
            count,
            cells,
            dom,
            loadMs,
            scroll,
            load: loadavg()[0],
          }),
        );
      } finally {
        await browser.close();
      }
    }
  } finally {
    await daemon.stop();
  }
}
