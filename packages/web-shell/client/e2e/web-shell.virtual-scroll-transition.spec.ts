/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const reading of [false, true]) {
  test(`keeps the ${reading ? 'reading position' : 'tail'} when streaming enables virtualization`, async ({
    page,
    baseURL,
  }) => {
    let id = 1;
    const table = [
      '| Item | Count |',
      '| --- | --- |',
      ...Array.from({ length: 16 }, (_, n) => `| Item ${n} | ${n} |`),
    ].join('\n');
    const history = Array.from({ length: 99 }, (_, i) => [
      userTextEvent(`Question ${i}`, { id: id++ }),
      assistantTextEvent(`Answer ${i}\n\n${table}`, {
        id: id++,
      }),
      turnCompleteEvent(`prompt-${i}`, { id: id++ }),
    ]).flat();
    const scenario = createWebShellDaemonScenario({ events: history });
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    await page.goto(`/session/${scenario.sessionId}`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: scenario.sessionId,
        replayedCount: history.length,
      }),
    );
    const list = page.locator('[data-web-shell-message-list]');
    const rows = list.locator(':scope > [data-message-row-key]');
    // The threshold counts uncollapsed items. Turn summaries add DOM rows.
    await expect(list).toContainText('Answer 98');
    await daemon.sendEvent(userTextEvent('Next question', { id: id++ }));
    await daemon.sendEvent(assistantTextEvent('Checking', { id: id++ }));
    await expect(list).toContainText('Checking');
    await expect(rows.first()).toBeAttached();
    const gap = () =>
      list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await list.hover();
    await page.mouse.wheel(0, -1500);
    await expect.poll(gap).toBeGreaterThan(1000);
    if (!reading) {
      // A nested table may consume a wheel event. Establish the bottom
      // position before sending the event that enables virtualization.
      await expect
        .poll(async () => {
          const remaining = await gap();
          if (remaining > 1) await page.mouse.wheel(0, 1500);
          return remaining;
        })
        .toBeLessThanOrEqual(1);
    }
    const anchor = await list.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const row = Array.from(
        el.querySelectorAll<HTMLElement>('[data-message-row-key]'),
      ).find((node) => node.getBoundingClientRect().bottom > top)!;
      return {
        key: row.dataset.messageRowKey,
        y: row.getBoundingClientRect().top,
      };
    });

    await daemon.sendEvent(
      toolCallEvent('query', 'query_sql', {}, { id: id++ }),
    );
    await expect(rows).toHaveCount(0);
    await daemon.sendEvent(assistantTextEvent('Query finished', { id: id++ }));
    await daemon.sendEvent(turnCompleteEvent('next', { id: id++ }));
    await expect(list.locator('[data-index]').first()).toBeAttached();
    if (reading) {
      const row = list.locator(`[data-message-row-key="${anchor.key}"]`);
      await expect(row).toBeAttached();
      await expect
        .poll(() =>
          row.evaluate(
            (node, y) => Math.abs(node.getBoundingClientRect().top - y),
            anchor.y,
          ),
        )
        .toBeLessThanOrEqual(2);
    } else {
      await expect(list).toContainText('Query finished');
      await expect.poll(gap).toBeLessThanOrEqual(1);
    }
  });
}
