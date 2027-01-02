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
import { completeReplay } from './visuals/harness';

const longOutcome =
  'future_outcome_with_a_very_long_unrecognized_token_0123456789';
const longActor = `guest_${'0123456789'.repeat(8)}`;
const longMarker =
  'bound_session_action_template_missing_with_extra_diagnostic_context_0123456789';
const channelName = 'github-monitor-production';
const workspaceCwd = '/tmp/qwen-web-shell-e2e';
const githubConfig = { type: 'github', baseUrl: 'https://github.com' };

interface ResultEventFixture {
  type: string;
  outcome: string;
  reason?: string;
  actor?: string;
  error?: string;
  repository?: string;
  number?: number;
  thread?: string;
  sessionId?: string;
  sessionWorkspaceCwd?: string;
  detail?: { body?: string };
  channel: string;
  at: string;
}

const events: ResultEventFixture[] = [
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
    sessionWorkspaceCwd: workspaceCwd,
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
  fixtureEvents: ResultEventFixture[] = events,
) {
  const daemon = await installMockDaemon(
    page,
    createWebShellDaemonScenario({
      workspaceCwd,
      capabilities: {
        workspaces: [
          { id: 'primary', cwd: workspaceCwd, trusted: true, primary: true },
        ],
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
        events: fixtureEvents.filter((e) => !type || type === e.type),
        truncated: true,
        channelLinkMeta: { [channelName]: githubConfig },
      },
    });
  });
  return daemon;
}

for (const width of [1440, 390, 320]) {
  test.describe(`Channel event results at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 768 });
    const resultSmoke = width === 390 ? ' @smoke' : '';

    test(`filters the loaded window and keeps recovery separate from failure${resultSmoke}`, async ({
      page,
      baseURL,
      context,
    }) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      const daemon = await installResultEventsPage(page, baseURL!);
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
      await completeReplay(page, daemon, 'web-shell-e2e-session');
      await expect(page.getByTestId('channel-events-list')).toHaveCount(0);
      await page
        .getByRole('button', {
          name: `Channel logs: ${channelName} · ${workspaceCwd}`,
        })
        .click();
      await expect(page).toHaveURL(/\/channel-events/);
      await expect(
        page.getByRole('combobox', { name: 'Channel', exact: true }),
      ).toHaveText(channelName);
      await expect(rows).toHaveCount(events.length);
      await expect(
        rows.getByRole('button', { name: /open session/i }),
      ).toHaveCount(1);
    });

    test('shows a truncated empty window instead of an empty journal', async ({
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

const fontScaleEvents: ResultEventFixture[] = [
  {
    type: 'inbound',
    outcome: 'skipped',
    reason: 'sender_denied',
    actor: 'alice',
    channel: 'git-ops',
    at: new Date(0).toISOString(),
  },
  {
    type: 'outbound',
    outcome: 'failed_ambiguous',
    reason: 'review_requested',
    error: 'socket hang up',
    repository: 'owner/repo',
    number: 42,
    thread: 'pr:42',
    channel: channelName,
    at: new Date(1000).toISOString(),
  },
];

for (const { width, language } of [
  { width: 390, language: 'en-US' },
  { width: 1024, language: 'zh-CN' },
  { width: 1440, language: 'zh-CN' },
]) {
  test(`keeps channel badge text unclipped at maximum font scale (${width}px ${language})`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await installResultEventsPage(page, baseURL!, false, fontScaleEvents);
    await page.goto(`/channel-events?language=${language}`);
    await page.evaluate(() => {
      window.localStorage.setItem('qwen-code-web-shell-font-scale', 'xxlarge');
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'qwen-code-web-shell-font-scale',
          newValue: 'xxlarge',
        }),
      );
    });
    const rows = page.getByTestId('channel-events-list').getByRole('listitem');
    await expect(rows).toHaveCount(2);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const badge = document.querySelector(
            '[data-testid="channel-events-list"] [data-slot="badge"]',
          );
          return badge ? parseFloat(getComputedStyle(badge).fontSize) : 0;
        }),
      )
      .toBeGreaterThan(17);
    await expectBadgeRowsSeparated(rows);
    await expectRowsFit(rows);

    const metrics = await rows.evaluateAll((items) =>
      items.flatMap((item) =>
        Array.from(
          item.querySelectorAll<HTMLElement>('[data-slot="badge"]'),
        ).map((badge) => {
          const range = document.createRange();
          range.selectNodeContents(badge);
          const text = range.getBoundingClientRect();
          const box = badge.getBoundingClientRect();
          const style = getComputedStyle(badge);
          return {
            text: badge.textContent?.trim() ?? '',
            display: style.display,
            overflowX: style.overflowX,
            textOverflow: style.textOverflow,
            fontSize: parseFloat(style.fontSize),
            textLeft: text.left,
            textRight: text.right,
            textTop: text.top,
            textBottom: text.bottom,
            badgeLeft: box.left,
            badgeRight: box.right,
            badgeTop: box.top,
            badgeBottom: box.bottom,
            badgeHeight: box.height,
            scrollWidth: badge.scrollWidth,
            clientWidth: badge.clientWidth,
          };
        }),
      ),
    );
    expect(metrics).toHaveLength(4);
    for (const chip of metrics) {
      expect(chip.fontSize).toBeGreaterThan(17);
      expect(chip.textTop).toBeGreaterThanOrEqual(chip.badgeTop - 0.5);
      expect(chip.textBottom).toBeLessThanOrEqual(chip.badgeBottom + 0.5);
    }
    const heights = metrics.map((chip) => chip.badgeHeight);
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);

    for (const label of ['git-ops', channelName]) {
      const chip = metrics.find((entry) => entry.text === label);
      expect(chip).toBeDefined();
      expect(chip!.display).toBe('block');
      expect(chip!.overflowX).toBe('hidden');
      expect(chip!.textOverflow).toBe('ellipsis');
      if (label === 'git-ops') {
        expect(chip!.textLeft).toBeGreaterThanOrEqual(chip!.badgeLeft - 0.5);
        expect(chip!.textRight).toBeLessThanOrEqual(chip!.badgeRight + 0.5);
      } else {
        expect(chip!.scrollWidth).toBeGreaterThan(chip!.clientWidth);
      }
    }
  });
}

for (const width of [320, 360, 1300]) {
  test.describe(`Channel event Russian layout at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 768 });
    const russianSmoke = width === 320 ? ' @smoke' : '';

    test(`keeps channel and type badges separate and the target link clickable${russianSmoke}`, async ({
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
      const trackCount = await rows.first().evaluate((row) => {
        const columns = getComputedStyle(row).gridTemplateColumns.trim();
        return columns ? columns.split(/\s+/).length : 0;
      });
      expect(trackCount).toBe(width === 1300 ? 6 : 3);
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

const compactActor = 'alexander_petrovich_smirnov_01';

test('keeps a fitting sender id beside a short target in the compact layout', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installResultEventsPage(page, baseURL!, false, [
    {
      type: 'inbound',
      outcome: 'skipped',
      reason: 'sender_denied',
      actor: compactActor,
      thread: 'pr:42',
      channel: 'git-ops',
      at: new Date(0).toISOString(),
    },
  ]);
  await page.goto('/channel-events?language=en-US');
  const rows = page.getByTestId('channel-events-list').getByRole('listitem');
  await expect(rows).toHaveCount(1);
  const actor = rows.getByText(`@${compactActor}`, { exact: true });
  await expect(actor).toBeVisible();
  const widths = await actor.evaluate((node) => ({
    scrollWidth: node.scrollWidth,
    clientWidth: node.clientWidth,
  }));
  expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth);
  await expect(rows.getByText('pr:42', { exact: true })).toBeVisible();
  await expectBadgeRowsSeparated(rows);
  await expectRowsFit(rows);
});

const longRepository = 'acme/notifications-service-for-international-customers';

test('keeps short sender ids visible beside a long repository target', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installResultEventsPage(page, baseURL!, false, [
    {
      type: 'task',
      outcome: 'accepted',
      actor: 'alice',
      repository: longRepository,
      number: 243,
      thread: 'pr:243',
      channel: channelName,
      at: new Date(0).toISOString(),
    },
    {
      type: 'task',
      outcome: 'accepted',
      actor: 'bob',
      repository: longRepository,
      number: 243,
      thread: 'pr:243',
      channel: channelName,
      at: new Date(1000).toISOString(),
    },
  ]);
  await page.goto('/channel-events?language=en-US');
  const rows = page.getByTestId('channel-events-list').getByRole('listitem');
  await expect(rows).toHaveCount(2);
  for (const actorName of ['alice', 'bob']) {
    const actor = rows.getByText(`@${actorName}`, { exact: true });
    await expect(actor).toBeVisible();
    const widths = await actor.evaluate((node) => ({
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
    }));
    expect(widths.clientWidth).toBeGreaterThan(20);
    expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth);
  }
  const targetLink = rows
    .filter({ hasText: '@alice' })
    .getByRole('link')
    .first();
  await expect(targetLink).toBeVisible();
  expect((await targetLink.boundingBox())?.width ?? 0).toBeGreaterThan(20);
  await targetLink.click({ trial: true });
  await expect(targetLink).toHaveAttribute(
    'href',
    `https://github.com/${longRepository}/pull/243`,
  );
  await expectRowsFit(rows);
});
