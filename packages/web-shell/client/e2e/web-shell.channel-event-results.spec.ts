/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Locator } from '@playwright/test';
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const longOutcome =
  'future_outcome_with_a_very_long_unrecognized_token_0123456789';
const longActor = `guest_${'0123456789'.repeat(8)}`;
const longMarker =
  'bound_session_action_template_missing_with_extra_diagnostic_context_0123456789';
const channelName = 'github-monitor-production';
const githubConfig = { type: 'github', baseUrl: 'https://github.com' };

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
  {
    type: 'inbound',
    outcome: 'skipped',
    reason: 'group_sender_denied',
    actor: 'group-guest',
    repository: 'owner/repo',
  },
  {
    type: 'inbound',
    outcome: 'skipped',
    reason: 'document_sender_pairing_required',
    repository: 'owner/repo',
  },
  {
    type: 'inbound',
    outcome: 'skipped',
    reason: longMarker,
    repository: 'owner/repo',
  },
  { type: 'poll', outcome: 'degraded', reason: 'watch_budget_low' },
  { type: 'poll', outcome: 'degraded', reason: 'watch_budget_recovered' },
  { type: 'poll', outcome: 'repo_failed' },
  { type: 'poll', outcome: 'cursor_aged_out' },
  {
    type: 'outbound',
    outcome: 'failed_ambiguous',
    reason: 'review_requested',
    error: 'socket hang up',
    repository: 'owner/repo',
    number: 42,
    thread: 'pr:42',
    sessionId: 'session-456',
  },
  {
    type: 'task',
    outcome: 'reply_pending',
    sessionId: 'web-shell-e2e-session',
  },
].map((event, i) => ({
  ...event,
  channel: channelName,
  at: new Date(i * 1000).toISOString(),
}));

type EmptyWindow = false | 'truncated' | 'journal';

async function expectRowsFit(rows: Locator) {
  expect(
    await rows.evaluateAll((items) =>
      items.every((item) => item.scrollWidth <= item.clientWidth),
    ),
  ).toBe(true);
}

async function expectRowButtonsInViewport(
  rows: Locator,
  viewportWidth: number,
) {
  const boxes = await rows.locator('button').evaluateAll((buttons) =>
    buttons.map((button) => {
      const box = button.getBoundingClientRect();
      return { left: box.left, right: box.right, width: box.width };
    }),
  );
  expect(boxes.length).toBeGreaterThan(0);
  for (const box of boxes) {
    expect(box.width).toBeGreaterThan(0);
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(viewportWidth);
  }
}

async function expectBadgeRowsSeparated(rows: Locator) {
  const pairs = await rows.evaluateAll((items) =>
    items.map((item) =>
      Array.from(item.querySelectorAll('[data-slot="badge"]'))
        .slice(0, 2)
        .map((badge) => {
          const box = badge.getBoundingClientRect();
          return { left: box.left, right: box.right, width: box.width };
        }),
    ),
  );
  for (const pair of pairs) {
    expect(pair).toHaveLength(2);
    expect(pair[0].width).toBeGreaterThan(20);
    expect(pair[1].width).toBeGreaterThan(10);
    expect(pair[1].left - pair[0].right).toBeGreaterThanOrEqual(8);
  }
}

async function installResultEventsPage(
  page: Parameters<typeof installMockDaemon>[0],
  baseURL: string,
  empty: EmptyWindow = false,
) {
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
    { baseURL },
  );
  await page.route('**/channels', (route) =>
    route.fulfill({ json: { instances: {}, revision: '1' } }),
  );
  await page.route('**/channels/events*', (route) => {
    if (empty === 'truncated') {
      return route.fulfill({ json: { events: [], truncated: true } });
    }
    if (empty === 'journal') {
      return route.fulfill({ json: { events: [], truncated: false } });
    }
    const url = new URL(route.request().url());
    const type = url.searchParams.get('type');
    return route.fulfill({
      json: {
        events: events.filter((e) => !type || type === e.type),
        truncated: true,
        channelLinkMeta: { [channelName]: githubConfig },
      },
    });
  });
}

for (const width of [1440, 390, 320]) {
  test.describe(`Channel event results at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 768 });
    const resultSmoke = width === 1440 ? ' @smoke' : '';

    test(`filters the loaded window and keeps recovery separate from failure${resultSmoke}`, async ({
      page,
      baseURL,
      context,
    }) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await installResultEventsPage(page, baseURL!);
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
      await expectRowsFit(rows);
      await expectBadgeRowsSeparated(rows);
      const result = page.getByRole('combobox', { name: 'Result' });
      async function select(name: string) {
        await result.click();
        await page.getByRole('option', { name, exact: true }).click();
      }
      await select('Failed');
      await expect(rows).toHaveCount(4);
      await expect(rows.filter({ hasText: 'watch_budget_low' })).toContainText(
        'quota to reset',
      );
      await expect(rows.locator('[data-outcome="repo_failed"]')).toHaveText(
        'Repository poll failed',
      );
      await expect(rows.locator('[data-outcome="cursor_aged_out"]')).toHaveText(
        'Cursor expired',
      );
      const failedRow = rows.filter({ hasText: 'socket hang up' });
      await expect(failedRow).toContainText('before retrying');
      const targetLink = failedRow.getByRole('link', {
        name: /owner\/repo#42/,
      });
      await expect(targetLink).toBeVisible();
      expect((await targetLink.boundingBox())?.width ?? 0).toBeGreaterThan(20);
      await targetLink.click({ trial: true });
      await select('Successful');
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText('Recovered');
      await expect(rows).not.toContainText('quota to reset');
      await select('Filtered');
      await expect(rows).toHaveCount(4);
      const senderRow = rows.filter({
        has: page.getByText('sender_denied', { exact: true }),
      });
      const groupSenderRow = rows.filter({
        has: page.getByText('group_sender_denied', { exact: true }),
      });
      await expect(senderRow).toContainText('channel’s sender allowlist');
      await expect(groupSenderRow).toContainText(
        'group or repository member allowlist',
      );
      await expect(
        rows.filter({ hasText: 'document_sender_pairing_required' }),
      ).toContainText('pairing request');
      await expect(rows.filter({ hasText: longMarker })).toBeVisible();
      const targetText = senderRow.getByText('owner/repo', { exact: true });
      await expect(targetText).toBeVisible();
      expect((await targetText.boundingBox())?.width ?? 0).toBeGreaterThan(20);
      expect(
        await targetText.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      await senderRow.getByRole('button', { name: /copy sender/i }).click();
      await expect(
        senderRow.locator('button[data-copy-state="copied"]'),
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
      await expect(rows).toHaveCount(4);
      await expect(
        rows.locator('button[data-copy-state="copied"]'),
      ).toHaveCount(0);
      await expect(
        rows
          .filter({ has: page.getByText('sender_denied', { exact: true }) })
          .getByRole('button', { name: /copy sender/i }),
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
      await expect(rows).toHaveCount(4);
      await page.getByRole('button', { name: 'All', exact: true }).click();
      await expect(rows).toHaveCount(events.length);
      await select('Pending');
      await expect(rows).toHaveCount(1);
      await rows.getByRole('button', { name: /open session/i }).click();
      await expect(page).toHaveURL(/\/session\/web-shell-e2e-session/);
      await expect(page.locator('html')).toHaveAttribute(
        'data-opened-session',
        'web-shell-e2e-session',
      );
      await expect(page.getByTestId('channel-events-list')).toHaveCount(0);
    });

    const emptySmoke = width === 390 ? ' @smoke' : '';
    test(`shows a truncated empty window instead of an empty journal${emptySmoke}`, async ({
      page,
      baseURL,
    }) => {
      await installResultEventsPage(page, baseURL!, 'truncated');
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

    test('shows an empty journal without a loaded-window caption', async ({
      page,
      baseURL,
    }) => {
      await installResultEventsPage(page, baseURL!, 'journal');
      await page.goto('/channel-events?language=en-US');
      await expect(page.getByText('No events yet')).toBeVisible();
      await expect(page.getByText(/up to 200/)).toHaveCount(0);
      await expect(
        page.getByText('No events in this loaded window.'),
      ).toHaveCount(0);
      await expect(
        page.getByText('Older events are not shown.', { exact: true }),
      ).toHaveCount(0);
    });
  });
}

for (const width of [320, 360, 1300]) {
  test.describe(`Channel event Russian layout at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 768 });

    test('keeps channel and type badges separate and the target link clickable', async ({
      page,
      baseURL,
    }) => {
      await installResultEventsPage(page, baseURL!);
      await page.goto('/channel-events?language=ru-RU');
      await expect(
        page.getByRole('combobox', { name: 'Результат', exact: true }),
      ).toBeVisible();
      const rows = page
        .getByTestId('channel-events-list')
        .getByRole('listitem');
      await expect(rows).toHaveCount(events.length);
      await expectBadgeRowsSeparated(rows);
      await expectRowsFit(rows);
      await expect(rows.locator('[data-outcome="repo_failed"]')).toHaveText(
        'Ошибка опроса репозитория',
      );
      await expect(rows.locator('[data-outcome="cursor_aged_out"]')).toHaveText(
        'Курсор устарел',
      );
      await expect(
        rows.filter({ hasText: 'document_sender_pairing_required' }),
      ).toContainText('запрос на сопряжение');
      await expect(rows.filter({ hasText: longMarker })).toBeVisible();
      await expect(
        rows
          .getByRole('button', { name: 'Скопировать ID отправителя' })
          .first(),
      ).toBeVisible();
      await expect(
        rows.getByRole('button', { name: 'Открыть сессию' }).first(),
      ).toBeVisible();
      if (width < 768) {
        await expectRowButtonsInViewport(rows, width);
      }
      if (width === 1300) {
        const containerWidth = await page.evaluate(() => {
          const list = document.querySelector(
            '[data-testid="channel-events-list"]',
          );
          let node = list?.parentElement;
          while (node) {
            const style = getComputedStyle(node);
            if (
              style.containerName === 'panel-body' &&
              style.containerType === 'inline-size'
            ) {
              return (
                node.clientWidth -
                parseFloat(style.paddingLeft || '0') -
                parseFloat(style.paddingRight || '0')
              );
            }
            node = node.parentElement;
          }
          return 0;
        });
        expect(containerWidth).toBeGreaterThan(820);
      }
      const targetLink = rows.getByRole('link', { name: /owner\/repo#42/ });
      await expect(targetLink).toBeVisible();
      expect((await targetLink.boundingBox())?.width ?? 0).toBeGreaterThan(20);
      await targetLink.click({ trial: true });
      await expect(targetLink).toHaveAttribute(
        'href',
        'https://github.com/owner/repo/pull/42',
      );
    });
  });
}
