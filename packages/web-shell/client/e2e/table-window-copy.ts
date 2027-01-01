/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { startRealDaemon } from './utils/real-daemon-server';

const ids = Array.from({ length: 120 }, (_, i) => `Item${i}`);
const markdown = [
  'StartProbe',
  '',
  '| Name | Value |',
  '| --- | --- |',
  ...ids.map((id) => `| **${id}** | [example](https://example.org/) |`),
  '',
  'EndProbe',
].join('\n');
const daemon = await startRealDaemon({ markdown, port: 15842 });
try {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1400 },
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    await page.goto(
      `${daemon.baseUrl}/session/${daemon.sessionId}?theme=light&lang=en`,
    );
    const table = page.locator('[data-selection-copy-table] table');
    await table.waitFor();
    const indexes = await table.evaluate((t) => {
      const list = t.closest('[data-web-shell-message-row]')!.parentElement!;
      return Array.from(list.querySelectorAll('[data-index]'), (node) =>
        node.hasAttribute('data-web-shell-message-row'),
      );
    });
    assert.ok(indexes.length > 0 && indexes.every(Boolean));
    await table.evaluate((t) => {
      const box = t.parentElement!;
      box.scrollTop = box.scrollHeight / 2;
    });
    await table.getByText('Item60', { exact: true }).waitFor();
    for (const name of [
      'Copy content',
      'Copy plain text',
      'Copy Markdown',
      'Native',
    ]) {
      await page.evaluate(() => navigator.clipboard.writeText(''));
      if (name !== 'Copy content') {
        await page.evaluate(() => {
          const paragraphs = Array.from(document.querySelectorAll('p'));
          const start = paragraphs.find((p) => p.textContent === 'StartProbe')!;
          const end = paragraphs.find((p) => p.textContent === 'EndProbe')!;
          const range = document.createRange();
          range.setStartBefore(start);
          range.setEndAfter(end);
          const selection = document.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
          end.dispatchEvent(
            new PointerEvent('pointerup', {
              bubbles: true,
              pointerType: 'mouse',
            }),
          );
        });
      }
      if (name === 'Native') await page.keyboard.press('ControlOrMeta+c');
      else
        await page
          .getByRole('button', { name, exact: true })
          .last()
          .click({ timeout: 5000 });
      await page.waitForFunction(
        async () => !!(await navigator.clipboard.readText()),
      );
      const text = await page.evaluate(() => navigator.clipboard.readText());
      assert.deepEqual(text.match(/Item\d+/g), ids);
      assert.ok(text.startsWith('StartProbe') && text.endsWith('EndProbe'));
      if (name === 'Copy Markdown')
        assert.equal(
          text.match(
            /\*\*Item\d+\*\* \| \[example\]\(https:\/\/example.org\/\)/g,
          )?.length,
          120,
        );
      const mounted = await table
        .locator('tbody[data-table-row-index]')
        .count();
      assert.ok(mounted > 0 && mounted < 120);
      console.log({ name, rows: ids.length, mounted });
    }
    for (const mode of ['bottom gap', 'fullscreen']) {
      if (mode === 'fullscreen') {
        await page
          .getByRole('button', { name: /^full ?screen$/i })
          .last()
          .click();
        await page
          .locator('[data-web-shell-portal-root] [role=dialog] table')
          .waitFor();
      }
      await page.evaluate(() => navigator.clipboard.writeText(''));
      await table.evaluate((t, mode) => {
        const range = document.createRange();
        range.selectNodeContents(t);
        if (mode === 'bottom gap') {
          const start = Array.from(document.querySelectorAll('p')).find(
            (p) => p.textContent === 'StartProbe',
          )!;
          range.setStartBefore(start);
          range.setEnd(
            t.querySelector('tbody:last-child[data-selection-copy-ignore] td')!,
            0,
          );
        }
        const selection = document.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
      }, mode);
      await page.keyboard.press('ControlOrMeta+c');
      await page.waitForFunction(
        async () => !!(await navigator.clipboard.readText()),
      );
      const text = await page.evaluate(() => navigator.clipboard.readText());
      assert.deepEqual(text.match(/Item\d+/g), ids);
      assert.equal(text.includes('StartProbe'), mode === 'bottom gap');
      assert.ok(!text.includes('EndProbe'));
      console.log({ mode, rows: ids.length });
    }
  } finally {
    await browser.close();
  }
} finally {
  await daemon.stop();
}
