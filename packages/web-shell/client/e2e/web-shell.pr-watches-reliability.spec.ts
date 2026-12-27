/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import type { DaemonAutofixPrWatch } from '@qwen-code/web-shell/daemon-react-sdk';
import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const FEATURES = [
  'session_events',
  'permission_vote',
  'session_permission_vote',
  'session_scope_override',
  'session_source_metadata',
  'workspace_settings',
  'workspace_voice',
  'scheduled_task_gate',
  'autofix_pr_watches',
];

async function openPrWatches(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
  mobile = false,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);

  const toggleMenu = page.getByRole('button', {
    name: 'Toggle menu',
    exact: true,
  });
  if (mobile && (await toggleMenu.isVisible())) {
    await toggleMenu.click();
    const navTrigger = page.locator('[data-web-shell-navigation-trigger]');
    if (await navTrigger.isVisible()) {
      await navTrigger.click();
    }
  }
  await page
    .getByRole('button', { name: /PR watches/ })
    .first()
    .click();
  await expect(page.getByTestId('pr-watches-page')).toBeVisible();
  await expect(page.getByTestId('watch-refresh-button')).toBeVisible();
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
  const body = page
    .locator('[data-testid="pr-watches-page"] [class*="fullPageBody"]')
    .first();
  await expect(body).toBeVisible();
  const bodyOverflow = await body.evaluate(
    (element) => element.scrollWidth - element.clientWidth,
  );
  expect(bodyOverflow).toBeLessThanOrEqual(1);
}

async function setupReliabilityScenario(
  page: Page,
  testInfo: TestInfo,
  options: {
    failTasksInitially?: boolean;
    unavailable?: boolean;
    unavailableWithoutReason?: boolean;
  } = {},
) {
  const cwd = '/workspace/acme-widgets';
  const cwdSecond = '/workspace/acme-billing';
  const now = new Date().toISOString();
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    capabilities: {
      workspaceCwd: cwd,
      features: FEATURES,
      workspaces: options.unavailable
        ? [
            {
              id: 'ws-main',
              cwd,
              displayName: 'scratch-notes',
              primary: true,
              trusted: true,
            },
          ]
        : [
            {
              id: 'ws-main',
              cwd,
              displayName: 'acme-widgets',
              primary: true,
              trusted: true,
            },
            {
              id: 'ws-second',
              cwd: cwdSecond,
              displayName: 'acme-billing',
              primary: false,
              trusted: true,
            },
          ],
    },
  });

  if (!options.unavailable) {
    scenario.sessions[0]!.displayName = 'Fix retry backoff';
    scenario.sessions[0]!.prs = [
      {
        number: 501,
        url: 'https://github.com/acme/widgets/pull/501',
        state: 'open',
        activity: {
          observedAt: now,
          checks: 'passing',
          reviewDecision: 'approved',
          commentsObservedAt: now,
          mergeable: 'mergeable',
        },
      },
    ];
    scenario.sessions.push({
      sessionId: 'sess-catalog-502',
      displayName: 'Unwatched catalog PR #502',
      workspaceCwd: cwd,
      createdAt: now,
      updatedAt: now,
      prs: [
        {
          number: 502,
          url: 'https://github.com/acme/widgets/pull/502',
          state: 'open',
          activity: {
            observedAt: now,
            checks: 'passing',
            mergeable: 'mergeable',
          },
        },
      ],
    });
  }

  const daemon = await installMockDaemon(page, scenario, {
    baseURL: testInfo.project.use.baseURL,
  });
  let failTasks = options.failTasksInitially === true;
  let fleetGets = 0;
  let taskGets = 0;

  await page.route(
    (url) =>
      url.pathname === '/autofix-pr/watches' ||
      /^\/workspaces\/[^/]+\/autofix-pr\/watches$/.test(url.pathname),
    async (route) => {
      if (options.unavailable) {
        return route.fulfill({
          status: 200,
          json: {
            available: false,
            ...(options.unavailableWithoutReason
              ? {}
              : { reason: 'not-a-repository' }),
            watches: [],
          },
        });
      }
      const isSecond = route.request().url().includes('/workspaces/ws-second/');
      const watchFixture: DaemonAutofixPrWatch = {
        pr: 501,
        repo: 'acme/widgets',
        host: 'github.com',
        url: 'https://github.com/acme/widgets/pull/501',
        session: scenario.sessionId,
        headRefName: 'feat/test',
        headSha: 'a'.repeat(40),
        preparedAt: null,
        worktreeExists: true,
        stopped: null,
        ended: null,
        watch: {
          every: 2,
          reply: false,
          instructions: '',
          task: 'abcdef012345',
        },
        fix: null,
        lastCheck: now,
        checkedRecently: true,
        pushes: 0,
        maxPushes: 5,
        lastRound: null,
        needsHuman: [],
      };
      return route.fulfill({
        status: 200,
        json: {
          available: true,
          root: isSecond ? cwdSecond : cwd,
          now,
          watches: isSecond ? [] : [watchFixture],
        },
      });
    },
  );

  await page.route(
    (url) =>
      url.pathname === '/scheduled-tasks' ||
      /^\/workspaces\/[^/]+\/scheduled-tasks$/.test(url.pathname),
    async (route) => {
      taskGets += 1;
      if (failTasks) {
        return route.fulfill({
          status: 500,
          json: { error: 'scheduled tasks unavailable' },
        });
      }
      const isSecond = route.request().url().includes('/workspaces/ws-second/');
      if (options.unavailable) {
        return route.fulfill({ status: 200, json: { tasks: [] } });
      }
      return route.fulfill({
        status: 200,
        json: {
          tasks: isSecond
            ? [
                {
                  id: 'verify-509',
                  cron: '*/2 * * * *',
                  prompt: 'verify',
                  recurring: true,
                  enabled: true,
                  sessionId: 'sess-verify-509',
                  createdAt: 0,
                  lastFiredAt: null,
                  lifecycle: {
                    role: 'verify',
                    repo: 'acme/billing',
                    pr: 509,
                    state: 'active',
                    revision: 'r1',
                  },
                },
              ]
            : [
                {
                  id: 'abcdef012345',
                  cron: '*/2 * * * *',
                  prompt:
                    'Run /autofix-pr tick acme/widgets#501 --task abcdef012345',
                  recurring: true,
                  enabled: true,
                  sessionId: scenario.sessionId,
                  createdAt: 0,
                  lastFiredAt: null,
                },
                {
                  id: 'verify-501',
                  cron: '*/2 * * * *',
                  prompt: 'verify',
                  recurring: true,
                  enabled: true,
                  sessionId: scenario.sessionId,
                  createdAt: 0,
                  lastFiredAt: null,
                  lifecycle: {
                    role: 'verify',
                    repo: 'acme/widgets',
                    pr: 501,
                    state: 'active',
                    revision: 'r1',
                  },
                },
              ],
        },
      });
    },
  );

  await page.route(
    (url) => url.pathname === '/autofix-pr/fleet',
    async (route) => {
      fleetGets += 1;
      return route.fulfill({
        status: 200,
        json: {
          v: 1,
          paused: false,
          running: 0,
          queued: 0,
          maxConcurrent: 2,
          items: [],
          strictSupported: true,
        },
      });
    },
  );

  await page.route(
    (url) =>
      url.pathname === '/pr-links' ||
      /^\/workspaces\/[^/]+\/pr-links$/.test(url.pathname),
    async (route) => {
      const isSecond = decodeURIComponent(route.request().url()).includes(
        cwdSecond,
      );
      return route.fulfill({
        status: 200,
        json: {
          links: options.unavailable
            ? [
                {
                  kind: 'binding',
                  sessionId: 'sess-linked-599',
                  url: 'https://github.com/acme/widgets/pull/599',
                },
              ]
            : isSecond
              ? []
              : [
                  {
                    kind: 'verify',
                    sessionId: scenario.sessionId,
                    url: 'https://github.com/acme/widgets/pull/501',
                  },
                ],
          partial: false,
        },
      });
    },
  );

  await page.route(
    (url) =>
      url.pathname === '/channels/events' ||
      /^\/workspaces\/[^/]+\/channels\/events$/.test(url.pathname),
    async (route) => route.fulfill({ status: 200, json: { events: [] } }),
  );

  return {
    scenario,
    daemon,
    setFailTasks: (next: boolean) => {
      failTasks = next;
    },
    counts: () => ({ fleetGets, taskGets }),
  };
}

test('protects unknown ownership on task error, recovers via coordinated refresh, merges verify controls, and opens catalog-only sessions @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const env = await setupReliabilityScenario(page, testInfo, {
    failTasksInitially: true,
  });
  await openPrWatches(page, env.scenario, env.daemon);

  // 1. Task failure shows banner and unknown-owner hint rather than mislabeling external daemon.
  await expect(page.getByTestId('autofix-pr-tasks-error')).toBeVisible();
  const row501 = page.locator('[data-pr-key="github.com/acme/widgets#501"]');
  await row501.getByTestId('watch-compact-toggle').click();
  await expect(row501.getByTestId('autofix-pr-owner-unknown')).toBeVisible();
  await expect(row501).not.toContainText('outside this Web Shell');
  await expect(row501.getByRole('button', { name: 'Stop watch' })).toHaveCount(
    0,
  );

  const captureDir = process.env['PR_WATCH_CAPTURE_DIR'];
  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'desktop-tasks-error-owner-unknown.png'),
    });
  }

  // 2. Recover scheduled tasks and click manual refresh -> reloads fleet + tasks and clears error.
  env.setFailTasks(false);
  const before = env.counts();
  await page.getByTestId('watch-refresh-button').click();
  await expect(page.getByTestId('autofix-pr-tasks-error')).toHaveCount(0);
  await expect(row501.getByTestId('autofix-pr-owner-unknown')).toHaveCount(0);
  await expect(
    row501.getByRole('button', { name: 'Stop watch' }),
  ).toBeVisible();
  expect(env.counts().fleetGets).toBeGreaterThan(before.fleetGets);
  expect(env.counts().taskGets).toBeGreaterThan(before.taskGets);

  // 3. PR #501 merges verify-501 inline inside its details; PR #509 stays standalone with friendly workspace label.
  await expect(row501.getByTestId('pr-verify-lifecycle-inline')).toContainText(
    'verify-501',
  );
  const standalone = page.getByTestId('pr-verify-lifecycle-standalone');
  await expect(standalone).toHaveCount(1);
  await expect(standalone).toContainText('acme-billing');
  await expect(standalone).not.toContainText('/workspace/acme-billing');
  await expect(row501).not.toContainText('/workspace/acme-billing');

  // 4. Filter Unwatched hides redundant second filter row and opens catalog-only PR #502 session.
  await page.getByTestId('watch-fleet-filter-unwatched').click();
  const row502 = page.locator('[data-pr-key="github.com/acme/widgets#502"]');
  await expect(row502).toBeVisible();
  await row502.getByTestId('watch-compact-toggle').click();
  const catalogOpenSession = row502.getByTestId('watch-catalog-open-session');
  await expect(catalogOpenSession).toBeVisible();
  await expect(catalogOpenSession).toHaveAttribute(
    'aria-label',
    'Open session github.com/acme/widgets#502',
  );

  await page.getByTestId('watch-fleet-filter-all').click();
  await assertNoHorizontalOverflow(page);

  if (captureDir) {
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
    await page.screenshot({
      path: join(captureDir, 'desktop-recovered-merged-verify.png'),
    });
  }
});

test('renders non-git unavailable state cleanly without misleading add-watch button @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const env = await setupReliabilityScenario(page, testInfo, {
    unavailable: true,
  });
  await openPrWatches(page, env.scenario, env.daemon);

  // A PR-link card is present content, yet the workspace-wide unavailable
  // explanation must still render while add-watch stays hidden.
  await expect(
    page.locator('[data-pr-key="github.com/acme/widgets#599"]'),
  ).toBeVisible();
  const message = page.getByTestId('autofix-pr-unavailable-message');
  await expect(message).toBeVisible();
  await expect(message).toContainText('not a Git repository');
  await expect(page.getByTestId('autofix-pr-empty-message')).toHaveCount(0);
  await expect(page.getByTestId('autofix-pr-add-watch')).toHaveCount(0);
  await assertNoHorizontalOverflow(page);

  const captureDir = process.env['PR_WATCH_CAPTURE_DIR'];
  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'desktop-unavailable-non-git.png'),
    });
  }
});

test('renders generic unavailable state when the non-Git reason is missing', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const env = await setupReliabilityScenario(page, testInfo, {
    unavailable: true,
    unavailableWithoutReason: true,
  });
  await openPrWatches(page, env.scenario, env.daemon);

  await expect(
    page.locator('[data-pr-key="github.com/acme/widgets#599"]'),
  ).toBeVisible();
  const message = page.getByTestId('autofix-pr-unavailable-message');
  await expect(message).toBeVisible();
  await expect(message).toContainText('temporarily unavailable');
  await expect(message).not.toContainText('not a Git repository');
  await expect(page.getByTestId('autofix-pr-add-watch')).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
});

test('keeps unavailable explanation and hides create entry while refresh waits on PR links', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const env = await setupReliabilityScenario(page, testInfo, {
    unavailable: true,
  });
  await openPrWatches(page, env.scenario, env.daemon);
  const message = page.getByTestId('autofix-pr-unavailable-message');
  await expect(message).toBeVisible();
  await expect(page.getByTestId('autofix-pr-add-watch')).toHaveCount(0);

  let intercepted = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) =>
      url.pathname === '/pr-links' ||
      /^\/workspaces\/[^/]+\/pr-links$/.test(url.pathname),
    async (route) => {
      intercepted = true;
      await gate;
      await route.fallback();
    },
  );
  await page.getByTestId('watch-refresh-button').click();
  await expect.poll(() => intercepted).toBe(true);
  await expect(message).toBeVisible();
  await expect(page.getByTestId('autofix-pr-add-watch')).toHaveCount(0);
  release();
  await expect(page.getByTestId('autofix-pr-loading')).toHaveCount(0);
  await expect(message).toBeVisible();
  await expect(page.getByTestId('autofix-pr-add-watch')).toHaveCount(0);
});

test('overflow probe detects horizontal overflow inside the PR watches scroll body', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const env = await setupReliabilityScenario(page, testInfo);
  await openPrWatches(page, env.scenario, env.daemon);
  const overflow = await page.evaluate(() => {
    const body = document.querySelector<HTMLElement>(
      '[data-testid="pr-watches-page"] [class*="fullPageBody"]',
    );
    if (!body) return -1;
    const probe = document.createElement('div');
    probe.style.width = '2000px';
    probe.style.height = '1px';
    body.appendChild(probe);
    return body.scrollWidth - body.clientWidth;
  });
  expect(overflow).toBeGreaterThan(1);
});

test('iPad and iPhone touch viewports render merged verify controls, catalog open-session, and >=44px targets with zero overflow', async ({
  browser,
}, testInfo) => {
  const captureDir = process.env['PR_WATCH_CAPTURE_DIR'];
  for (const device of [
    { name: 'ipad', width: 820, height: 1180, mobile: true },
    { name: 'iphone', width: 390, height: 844, mobile: true },
  ]) {
    const context = await browser.newContext({
      viewport: { width: device.width, height: device.height },
      hasTouch: true,
      isMobile: device.name === 'iphone',
    });
    const page = await context.newPage();
    const env = await setupReliabilityScenario(page, testInfo);
    await openPrWatches(page, env.scenario, env.daemon, device.mobile);

    const row501 = page.locator('[data-pr-key="github.com/acme/widgets#501"]');
    await row501.getByTestId('watch-compact-toggle').click();
    await expect(
      row501.getByTestId('pr-verify-lifecycle-inline'),
    ).toBeVisible();

    const row502 = page.locator('[data-pr-key="github.com/acme/widgets#502"]');
    await row502.getByTestId('watch-compact-toggle').click();
    const openSessionBtn = row502.getByTestId('watch-catalog-open-session');
    await expect(openSessionBtn).toBeVisible();

    const openBox = await openSessionBtn.boundingBox();
    expect(openBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    const pauseBtn = page
      .getByTestId('pr-verify-lifecycle-standalone')
      .getByRole('button', { name: 'Pause task' });
    const pauseBox = await pauseBtn.boundingBox();
    expect(pauseBox?.height ?? 0).toBeGreaterThanOrEqual(44);

    await assertNoHorizontalOverflow(page);
    if (captureDir) {
      await page.evaluate(() =>
        (document.activeElement as HTMLElement)?.blur(),
      );
      await page.screenshot({
        path: join(captureDir, `${device.name}-pr-watches.png`),
      });
    }
    await context.close();
  }
});
