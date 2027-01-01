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
      const mounted = await table.locator('tbody[data-index]').count();
      assert.ok(mounted > 0 && mounted < 120);
      console.log({ name, rows: ids.length, mounted });
    }
  } finally {
    await browser.close();
  }
} finally {
  await daemon.stop();
}
