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
import { completeReplay } from './visuals/harness';

const CHANNELS_SCENARIO_FEATURES = [
  'session_events',
  'session_source_metadata',
  'channel_management',
  'workspace_settings',
];

interface ChannelsMockOptions {
  workspaceName?: string;
  startupGate?: Promise<void>;
  onStartupRequest?: (
    name: string,
    body: { expectedRevision?: string; enabled?: boolean },
  ) => void;
}

async function installChannelsMock(
  page: Parameters<typeof installMockDaemon>[0],
  baseURL: string,
  options: ChannelsMockOptions = {},
) {
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: CHANNELS_SCENARIO_FEATURES },
    channelTypes: [
      { type: 'github', displayName: 'GitHub', manageable: true, fields: [] },
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
    ],
  });
  if (options.workspaceName) {
    scenario.capabilities.workspaces = [
      {
        id: 'primary',
        cwd: '/tmp/qwen-web-shell-e2e',
        displayName: options.workspaceName,
        primary: true,
        trusted: true,
      },
      {
        id: 'secondary',
        cwd: '/tmp/qwen-channel-secondary',
        displayName: 'Beta',
        primary: false,
        trusted: true,
      },
    ];
  }
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const snapshot: {
    revision: string;
    instances: Record<
      string,
      {
        name: string;
        config: Record<string, unknown>;
        secrets: Record<string, unknown>;
        startsWithServe: boolean;
        runtime: { state: string };
      }
    >;
  } = {
    revision: 'rev-1',
    instances: {
      'gh-bot': {
        name: 'gh-bot',
        config: { type: 'github', repository: 'QwenLM/qwen-code' },
        secrets: {},
        startsWithServe: true,
        runtime: { state: 'connected' },
      },
      'dingtalk-ops': {
        name: 'dingtalk-ops',
        config: { type: 'dingtalk' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'stopped' },
      },
    },
  };
  const eventRequests: Array<{
    channel: string | null;
    at: number;
    type: string | null;
    limit: string | null;
  }> = [];

  await page.route('**/channels/events*', async (route) => {
    const url = new URL(route.request().url());
    const channel =
      url.searchParams.get('channels') ?? url.searchParams.get('channel');
    eventRequests.push({
      channel,
      at: Date.now(),
      type: url.searchParams.get('type'),
      limit: url.searchParams.get('limit'),
    });
    const allEvents = [
      {
        at: '2026-12-17T08:10:00.000Z',
        channel: 'gh-bot',
        type: 'inbound',
        outcome: 'accepted',
        triggerKind: 'mention',
        repository: 'QwenLM/qwen-code',
        thread: 'pr:20999',
        number: 20999,
        actor: 'wenshao',
      },
      {
        at: '2026-12-17T08:12:00.000Z',
        channel: 'dingtalk-ops',
        type: 'poll',
        outcome: 'ok',
        durationMs: 42,
      },
    ];
    await route.fulfill({
      json: {
        truncated: false,
        channelLinkMeta: {
          'gh-bot': { type: 'github', baseUrl: 'https://github.com' },
        },
        events: channel
          ? allEvents.filter((entry) => entry.channel === channel)
          : allEvents,
      },
    });
  });

  await page.route('**/channels', async (route) => {
    if (route.request().isNavigationRequest()) {
      await route.continue();
      return;
    }
    await route.fulfill({ json: snapshot });
  });

  await page.route('**/channels/*/startup', async (route) => {
    const url = new URL(route.request().url());
    const name = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
    const body = route.request().postDataJSON() as {
      expectedRevision?: string;
      enabled?: boolean;
    };
    options.onStartupRequest?.(name, body);
    if (options.startupGate) await options.startupGate;
    const instance = snapshot.instances[name];
    if (!instance) {
      await route.fulfill({ status: 404, json: { error: 'Not found' } });
      return;
    }
    instance.startsWithServe = Boolean(body.enabled);
    snapshot.revision = `rev-${Number(snapshot.revision.split('-')[1]) + 1}`;
    await route.fulfill({ json: { snapshot, instance } });
  });

  return { daemon, eventRequests };
}

test.describe('Channels hub (Configuration + Activity logs tabs)', () => {
  test('folds Channel events out of the sidebar into Channels tabs with card deep-filter and /channel-events route', async ({
    page,
    context,
    baseURL,
  }) => {
    const { eventRequests } = await installChannelsMock(page, baseURL!);
    await page.goto('/?language=en-US');

    const rail = page.locator('[data-web-shell-navigation-rail]');
    await expect(
      rail.getByRole('button', { name: 'Channels', exact: true }),
    ).toBeVisible();
    await expect(
      rail.getByRole('button', { name: 'Channel events', exact: true }),
    ).toHaveCount(0);

    await rail.getByRole('button', { name: 'Channels', exact: true }).click();
    await expect(page).toHaveURL(/\/channels$/);
    await expect(page.getByTestId('channels-hub-page')).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Channels', level: 1 }),
    ).toBeVisible();
    await expect(
      page.getByRole('tab', { name: 'Configuration', selected: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('tab', { name: 'Activity logs' }),
    ).toBeVisible();
    await expect(page.locator('[data-slot="card"] time')).toHaveCount(2);
    expect(eventRequests.length).toBeGreaterThanOrEqual(1);
    expect(eventRequests.every(({ channel }) => channel === null)).toBe(true);
    expect(
      eventRequests.every(
        ({ type, limit }) =>
          type === 'inbound,outbound,poll,task' && limit === '500',
      ),
    ).toBe(true);
    expect(
      eventRequests.filter(({ at }) => at - eventRequests[0]!.at < 3000),
    ).toHaveLength(1);

    // Clicking "Logs" on gh-bot jumps directly to Activity logs filtered to gh-bot.
    const initialRequests = eventRequests.length;
    await page
      .getByRole('button', { name: 'View activity logs for gh-bot' })
      .click();
    await expect(page).toHaveURL(/\/channel-events$/);
    await expect(
      page.getByRole('tab', { name: 'Activity logs', selected: true }),
    ).toBeVisible();
    const list = page.getByTestId('channel-events-list');
    await expect(list).toBeVisible();
    await expect(list.locator('li')).toHaveCount(1);
    const logRequests = eventRequests.slice(initialRequests);
    expect(logRequests.length).toBeGreaterThanOrEqual(1);
    expect(logRequests.every(({ channel }) => channel === 'gh-bot')).toBe(true);
    // Only one h1 (no double panel header) and desktop channel column remains visible.
    await expect(page.locator('h1')).toHaveCount(1);
    await expect(page.locator('[data-web-shell-home-column]')).toBeVisible();

    // Direct cold navigation to /channel-events opens ChannelsHubPage on Activity logs.
    const deepLinkPage = await context.newPage();
    await installChannelsMock(deepLinkPage, baseURL!);
    await deepLinkPage.goto('/channel-events?language=en-US');
    await expect(deepLinkPage.getByTestId('channels-hub-page')).toBeVisible();
    await expect(
      deepLinkPage.getByRole('tab', { name: 'Activity logs', selected: true }),
    ).toBeVisible();
    await expect(
      deepLinkPage.getByTestId('channel-events-list').locator('li'),
    ).toHaveCount(2);
    await expect(deepLinkPage.locator('h1')).toHaveCount(1);
    await deepLinkPage.close();
  });

  test('opens a delivered task and returns to the literal __all__ channel in the other workspace', async ({
    page,
    baseURL,
  }) => {
    const owner = '/work/owner';
    const journal = '/work/journal';
    const channel = '__all__';
    const scenario = createWebShellDaemonScenario({
      workspaceCwd: owner,
      capabilities: {
        features: CHANNELS_SCENARIO_FEATURES,
        workspaces: [
          { id: 'owner', cwd: owner, trusted: true, primary: true },
          { id: 'journal', cwd: journal, trusted: true, primary: false },
        ],
      },
      channels: {
        revision: '1',
        instances: {
          [channel]: {
            name: channel,
            config: { type: 'github' },
            secrets: {},
            startsWithServe: false,
            runtime: { state: 'connected' },
          },
        },
      },
    });
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    const events = ['accepted', 'running', 'delivered'].map((outcome, i) => ({
      at: new Date(i * 1000).toISOString(),
      type: 'task',
      outcome,
      channel,
      sessionId: scenario.sessionId,
      sessionWorkspaceCwd: owner,
    }));
    for (let i = 0; i < 210; i++) {
      events.push({
        ...events[i % 3]!,
        channel: 'other',
        at: new Date((i + 3) * 1000).toISOString(),
      });
    }
    const path = `/workspaces/${encodeURIComponent(journal)}/channels/events`;
    await page.route(`**${path}*`, (route) => {
      const query = new URL(route.request().url()).searchParams;
      const types = query.get('type')?.split(',');
      const rows = events.filter(
        (event) =>
          (!types || types.includes(event.type)) &&
          (!query.has('channel') || query.get('channel') === event.channel),
      );
      const limit = Number(query.get('limit'));
      return route.fulfill({
        json: { events: rows.slice(-limit), truncated: rows.length > limit },
      });
    });
    await page.goto('/channels?language=en-US');
    await page.getByRole('combobox', { name: 'Workspace' }).click();
    await page.getByRole('option', { name: 'journal', exact: true }).click();
    await page.getByRole('button', { name: 'Recent session: __all__' }).click();
    await expect(page).toHaveURL(new RegExp(`/session/${scenario.sessionId}`));
    await completeReplay(page, daemon, scenario.sessionId);
    await page
      .getByRole('button', { name: `Channel logs: ${channel} · ${journal}` })
      .click();
    const rows = page.getByTestId('channel-events-list').getByRole('listitem');
    const picker = page.getByRole('combobox', { name: 'Channel', exact: true });
    await expect(picker).toHaveText(channel);
    await expect(
      rows.getByRole('button', { name: 'Open session' }),
    ).toHaveCount(3);
    await picker.click();
    await page.getByRole('option', { name: 'All channels' }).click();
    await expect(rows).toHaveCount(200);
    await picker.click();
    await page.getByRole('option', { name: channel, exact: true }).click();
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: 'other' })).toHaveCount(0);
  });

  test('keeps keyboard focus on More while startup update is pending', async ({
    page,
    baseURL,
  }) => {
    let releaseStartup!: () => void;
    const startupGate = new Promise<void>((resolve) => {
      releaseStartup = resolve;
    });
    let startupSeen = false;
    const startupCalls: Array<{
      name: string;
      expectedRevision?: string;
      enabled?: boolean;
    }> = [];
    await installChannelsMock(page, baseURL!, {
      startupGate,
      onStartupRequest: (name, body) => {
        startupSeen = true;
        startupCalls.push({ name, ...body });
      },
    });
    await page.goto('/channels?language=en-US');
    const more = page.getByRole('button', {
      name: 'More actions for gh-bot',
      exact: true,
    });
    await expect(more).toBeVisible();
    await more.focus();
    await page.keyboard.press('Enter');
    const checkbox = page.getByRole('menuitemcheckbox', {
      name: 'Connect when Qwen Code starts: gh-bot',
      exact: true,
    });
    await expect(checkbox).toBeVisible();
    await checkbox.focus();
    await page.keyboard.press('Space');
    await expect(page.getByRole('menuitemcheckbox')).toHaveCount(0);
    await expect.poll(() => startupSeen).toBe(true);
    await expect
      .poll(() => startupCalls)
      .toEqual([{ name: 'gh-bot', expectedRevision: 'rev-1', enabled: false }]);
    const activeLabel = () =>
      page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    await expect.poll(activeLabel).toBe('More actions for gh-bot');
    await expect(more).toBeEnabled();
    const reload = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname.endsWith('/channels'),
    );
    releaseStartup();
    await reload;
    await expect.poll(activeLabel).toBe('More actions for gh-bot');
    await more.click();
    await expect(checkbox).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('Escape');
    await expect.poll(activeLabel).toBe('More actions for gh-bot');
    await page.keyboard.press('Tab');
    const next = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      label: document.activeElement?.getAttribute('aria-label'),
      testId: document.activeElement?.getAttribute('data-testid'),
      inNav: Boolean(
        document.activeElement?.closest('[data-web-shell-navigation-rail]'),
      ),
    }));
    expect(next.tag).toBe('INPUT');
    expect(next.label).toBe('Search platforms or connections');
    expect(next.inNav).toBe(false);
    await page.keyboard.press('Tab');
    const firstPlatform = await page.evaluate(() => ({
      testId: document.activeElement?.getAttribute('data-testid'),
    }));
    expect(firstPlatform.testId).toMatch(/^channel-platform-/);
  });

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    test(`keeps the configuration toolbar usable at ${viewport.width}px`, async ({
      page,
      baseURL,
    }) => {
      const workspaceName = `Release-${'ExtraLongWorkspace'.repeat(10)}`;
      await page.setViewportSize(viewport);
      await installChannelsMock(page, baseURL!, { workspaceName });
      await page.goto('/channels?language=en-US');
      const hub = page.getByTestId('channels-hub-page');
      const picker = hub.getByRole('combobox');
      const refresh = hub.getByRole('button', { name: 'Refresh', exact: true });
      for (const name of [workspaceName, 'Beta']) {
        await expect(picker).toContainText(name);
        await expect(refresh).toBeEnabled();
        const label = await refresh.evaluate((button) => {
          const text = Array.from(button.childNodes).find(
            (node) => node.textContent?.trim() === 'Refresh',
          );
          const range = document.createRange();
          range.selectNodeContents(text!);
          const { x, y, width, height } = range.getBoundingClientRect();
          return { x, y, width, height };
        });
        for (const box of [
          await picker.boundingBox(),
          await refresh.boundingBox(),
          label,
        ]) {
          expect(box!.width).toBeGreaterThan(0);
          expect(box!.height).toBeGreaterThan(0);
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.y).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
          expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
        }
        const reload = page.waitForResponse('**/channels');
        await refresh.click();
        expect((await reload).ok()).toBe(true);
        await picker.click();
        await page
          .getByRole('option', {
            name: name === 'Beta' ? workspaceName : 'Beta',
          })
          .click();
      }
      await expect(picker).toContainText(workspaceName);
    });
  }

  test('renders Channels hub tabs cleanly on mobile without horizontal overflow', async ({
    browser,
    baseURL,
  }) => {
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      baseURL,
    });
    const page = await mobileContext.newPage();
    try {
      await installChannelsMock(page, baseURL!);
      await page.goto('/channels?language=en-US');
      await expect(page.getByTestId('channels-hub-page')).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'View activity logs for gh-bot' }),
      ).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth,
        ),
      ).toBe(false);

      await page.getByRole('tab', { name: 'Activity logs' }).click();
      await expect(
        page.getByTestId('channel-events-list').locator('li'),
      ).toHaveCount(2);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth,
        ),
      ).toBe(false);
    } finally {
      await mobileContext.close();
    }
  });
});
