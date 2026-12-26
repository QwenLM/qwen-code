/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const events = [
  { type: 'task', outcome: 'future', reason: 'unknown_reason' },
  {
    type: 'inbound',
    outcome: 'skipped',
    reason: 'sender_denied',
    actor: 'guest',
    detail: { body: 'private-body' },
  },
  { type: 'poll', outcome: 'degraded', reason: 'watch_budget_low' },
  { type: 'poll', outcome: 'degraded', reason: 'watch_budget_recovered' },
  { type: 'task', outcome: 'reply_pending', sessionId: 'session-123' },
].map((event, i) => ({
  ...event,
  channel: 'bot',
  at: new Date(i * 1000).toISOString(),
}));

for (const width of [1440, 390]) {
  test.describe(`Channel event results at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width === 390 });
    test('filters the loaded window and keeps recovery separate from failure', async ({
      page,
      baseURL,
    }) => {
      await installMockDaemon(
        page,
        createWebShellDaemonScenario({
          capabilities: {
            features: [
              'channel_management',
              'session_events',
              'workspace_settings',
            ],
          },
        }),
        { baseURL: baseURL! },
      );
      await page.route('**/channels', (route) =>
        route.fulfill({ json: { instances: {}, revision: '1' } }),
      );
      await page.route('**/channels/events*', (route) => {
        const url = new URL(route.request().url());
        const type = url.searchParams.get('type');
        return route.fulfill({
          json: {
            events: events.filter((e) => !type || type === e.type),
            truncated: true,
          },
        });
      });
      await page.goto('/channel-events?language=en-US');
      const rows = page
        .getByTestId('channel-events-list')
        .getByRole('listitem');
      await expect(rows).toHaveCount(events.length);
      await expect(rows.last()).toContainText('future');
      await expect(page.getByText(/private-body/)).toHaveCount(0);
      await expect(page.getByText(/up to 200/)).toBeVisible();
      expect(
        await rows.evaluateAll((items) =>
          items.every((item) => item.scrollWidth <= item.clientWidth),
        ),
      ).toBe(true);
      const result = page.getByRole('combobox', { name: 'Result' });
      async function select(name: string) {
        await result.click();
        await page.getByRole('option', { name, exact: true }).click();
      }
      await select('Failed');
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText('quota to reset');
      await select('Successful');
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText('Recovered');
      await expect(rows).not.toContainText('quota to reset');
      await select('Filtered');
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText('sender allowlist');
      await expect(
        rows.getByRole('button', { name: /copy sender/i }),
      ).toBeVisible();
      await select('Pending');
      await expect(rows).toHaveCount(1);
      await expect(
        rows.getByRole('button', { name: /open session/i }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Poll', exact: true }).click();
      await expect(page.getByText(/No matching results/)).toBeVisible();
      await expect(
        page.getByText('Older events are not shown.', { exact: true }),
      ).toBeVisible();
      await select('All results');
      await expect(rows).toHaveCount(2);
    });
  });
}
