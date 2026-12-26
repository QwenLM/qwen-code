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

const longOutcome =
  'future_outcome_with_a_very_long_unrecognized_token_0123456789';
const longActor = `guest_${'0123456789'.repeat(8)}`;

const events = [
  { type: 'task', outcome: longOutcome, reason: 'unknown_reason' },
  {
    type: 'inbound',
    outcome: 'skipped',
    reason: 'sender_denied',
    actor: longActor,
    repository: 'owner/repo',
    detail: { body: 'private-body' },
  },
  { type: 'poll', outcome: 'degraded', reason: 'watch_budget_low' },
  { type: 'poll', outcome: 'degraded', reason: 'watch_budget_recovered' },
  {
    type: 'outbound',
    outcome: 'failed_ambiguous',
    error: 'socket hang up',
  },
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
      context,
    }) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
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
      await page.addInitScript(() => {
        window.addEventListener('qwen:open-session', (event) => {
          const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
          document.documentElement.dataset.openedSession =
            detail?.sessionId ?? '';
        });
      });
      await page.goto('/channel-events?language=en-US');
      const rows = page
        .getByTestId('channel-events-list')
        .getByRole('listitem');
      await expect(rows).toHaveCount(events.length);
      await expect(rows.last()).toContainText(longOutcome);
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
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: 'watch_budget_low' })).toContainText(
        'quota to reset',
      );
      await expect(
        rows.filter({ hasText: 'Failed (may have posted)' }),
      ).toContainText('before retrying');
      await select('Successful');
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText('Recovered');
      await expect(rows).not.toContainText('quota to reset');
      await select('Filtered');
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText('sender allowlist');
      const targetText = rows.getByText('owner/repo', { exact: true });
      await expect(targetText).toBeVisible();
      const targetBox = await targetText.boundingBox();
      expect(targetBox?.width ?? 0).toBeGreaterThan(20);
      await rows.getByRole('button', { name: /copy sender/i }).click();
      await expect(
        rows.locator('button[data-copy-state="copied"]'),
      ).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        longActor,
      );
      await select('Pending');
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText('Reply pending');
      await expect(
        rows.getByRole('button', { name: /open session/i }),
      ).toBeVisible();
      await select('Filtered');
      await expect(rows).toHaveCount(1);
      await expect(
        rows.locator('button[data-copy-state="copied"]'),
      ).toHaveCount(0);
      await expect(
        rows.getByRole('button', { name: /copy sender/i }),
      ).toBeVisible();
      await select('Pending');
      await expect(rows).toHaveCount(1);
      await page.getByRole('button', { name: 'Poll', exact: true }).click();
      await expect(rows).toHaveCount(0);
      await expect(page.getByText(/No matching results/)).toBeVisible();
      await expect(
        page.getByText('Older events are not shown.', { exact: true }),
      ).toBeVisible();
      await select('All results');
      await expect(rows).toHaveCount(2);
      await page.getByRole('button', { name: 'All', exact: true }).click();
      await expect(rows).toHaveCount(events.length);
      await select('Pending');
      await expect(rows).toHaveCount(1);
      await rows.getByRole('button', { name: /open session/i }).click();
      await expect(page.locator('html')).toHaveAttribute(
        'data-opened-session',
        'session-123',
      );
    });

    test('distinguishes a truncated empty window from an empty journal', async ({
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
      await page.route('**/channels/events*', (route) =>
        route.fulfill({ json: { events: [], truncated: true } }),
      );
      await page.goto('/channel-events?language=en-US');
      await expect(
        page.getByText('No events in this loaded window.', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(/up to 200/)).toBeVisible();
      await expect(
        page.getByText('Older events are not shown.', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('No events yet')).toHaveCount(0);
    });
  });
}
