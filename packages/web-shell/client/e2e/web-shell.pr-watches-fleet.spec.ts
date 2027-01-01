import { join } from 'node:path';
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

interface FleetMockState {
  paused: boolean;
  fleetGets: number;
  pausePosts: number;
  resumePosts: number;
  startPosts: Array<{ path: string; body: Record<string, unknown> }>;
}

async function setupFleetScenario(
  page: Page,
  testInfo: TestInfo,
  options: {
    legacy404?: boolean;
    staleReadyComments?: boolean;
    fail405Once?: boolean;
    strict?: boolean;
    rejectStart?: boolean;
  } = {},
): Promise<{
  scenario: WebShellDaemonScenario;
  daemon: MockDaemonController;
  state: FleetMockState;
}> {
  const cwd = '/workspace/acme-widgets';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    capabilities: {
      workspaceCwd: cwd,
      features: FEATURES,
      workspaces: [
        {
          id: 'ws-main',
          cwd,
          displayName: 'acme/widgets',
          primary: true,
          trusted: true,
        },
      ],
    },
  });
  const now = new Date().toISOString();
  const commentsObservedAt = options.staleReadyComments
    ? new Date(Date.parse(now) - 60_000).toISOString()
    : now;
  scenario.sessions[0]!.displayName = 'Ready PR session';
  scenario.sessions[0]!.prs = [
    {
      number: 401,
      url: 'https://github.com/acme/widgets/pull/401',
      state: 'open',
      // The wire omits a zero unresolved-thread count, so Ready to Merge
      // depends on a fresh commentsObservedAt rather than a literal 0.
      activity: {
        observedAt: now,
        isDraft: false,
        reviewDecision: 'approved',
        checks: 'passing',
        commentsObservedAt,
        mergeable: 'mergeable',
      },
    },
  ];
  scenario.sessions.push(
    {
      sessionId: 'sess-405',
      displayName: 'Fix auth retry',
      workspaceCwd: cwd,
      createdAt: now,
      updatedAt: now,
      prs: [
        {
          number: 405,
          url: 'https://github.com/acme/widgets/pull/405',
          state: 'open',
          activity: {
            observedAt: now,
            checks: 'failing',
            mergeable: 'mergeable',
          },
        },
      ],
    },
    {
      sessionId: 'sess-406',
      displayName: 'Add fleet queue metrics',
      workspaceCwd: cwd,
      createdAt: now,
      updatedAt: now,
      prs: [
        {
          number: 406,
          url: 'https://github.com/acme/widgets/pull/406',
          state: 'open',
          activity: {
            observedAt: now,
            checks: 'pending',
            mergeable: 'mergeable',
          },
        },
      ],
    },
  );
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const origin = new URL(String(testInfo.project.use.baseURL)).origin;

  const state: FleetMockState = {
    paused: false,
    fleetGets: 0,
    pausePosts: 0,
    resumePosts: 0,
    startPosts: [],
  };

  await page.route(`${origin}/autofix-pr/watches`, (route) =>
    route.fulfill({
      json: {
        v: 1,
        available: true,
        root: cwd,
        now,
        watches: [
          {
            pr: 401,
            strict: options.strict,
            repo: 'acme/widgets',
            host: 'github.com',
            url: 'https://github.com/acme/widgets/pull/401',
            headRefName: 'feat/ready',
            headSha: 'a'.repeat(40),
            pushes: 1,
            maxPushes: 10,
            session: scenario.sessionId,
            preparedAt: now,
            lastCheck: now,
            checkedRecently: true,
            lastRound: now,
            stopped: null,
            watch: {
              every: 2,
              reply: true,
              instructions: '',
              task: 'aaaa00001111',
            },
            ended: null,
            needsHuman: [],
            worktreeExists: true,
            fix: null,
          },
          {
            pr: 402,
            repo: 'acme/widgets',
            host: 'github.com',
            url: 'https://github.com/acme/widgets/pull/402',
            headRefName: 'fix/conflict',
            headSha: 'b'.repeat(40),
            pushes: 2,
            maxPushes: 10,
            session: 'sess-402',
            preparedAt: now,
            lastCheck: now,
            checkedRecently: true,
            lastRound: now,
            stopped: null,
            watch: {
              every: 2,
              reply: true,
              instructions: '',
              task: 'bbbb00002222',
            },
            ended: null,
            needsHuman: [
              {
                sha: 'b'.repeat(40),
                at: now,
                text: 'Rebase conflict in config schema needs maintainer choice.',
              },
            ],
            worktreeExists: true,
            fix: null,
          },
          {
            pr: 403,
            repo: 'acme/widgets',
            host: 'github.com',
            url: 'https://github.com/acme/widgets/pull/403',
            headRefName: 'fix/flaky-ci',
            headSha: 'c'.repeat(40),
            pushes: 1,
            maxPushes: 10,
            session: 'sess-403',
            preparedAt: now,
            lastCheck: now,
            checkedRecently: true,
            lastRound: now,
            stopped: null,
            watch: {
              every: 2,
              reply: true,
              instructions: '',
              task: 'cccc00003333',
            },
            ended: null,
            needsHuman: [],
            worktreeExists: true,
            fix: { attempt: '1', startedAt: now, fresh: true },
          },
        ],
      },
    }),
  );

  await page.route(`${origin}/scheduled-tasks`, (route) =>
    route.fulfill({ json: { v: 1, tasks: [] } }),
  );

  await page.route(/\/workspaces\/[^/]+\/channels\/events(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { events: [], channelLinkMeta: {} } }),
  );

  await page.route(/\/workspaces\/[^/]+\/pr-links(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        partial: false,
        links: [
          {
            url: 'https://github.com/acme/widgets/pull/401',
            sessionId: scenario.sessionId,
            kind: 'binding',
            role: 'fix',
            activity: {
              observedAt: now,
              isDraft: false,
              reviewDecision: 'approved',
              checks: 'passing',
              commentsObservedAt,
              mergeable: 'mergeable',
            },
          },
          {
            url: 'https://github.com/acme/widgets/pull/402',
            sessionId: 'sess-402',
            kind: 'binding',
            role: 'fix',
            activity: {
              observedAt: now,
              checks: 'failing',
              mergeable: 'conflicting',
            },
          },
          {
            url: 'https://github.com/acme/widgets/pull/405',
            sessionId: 'sess-405',
            kind: 'binding',
            role: 'fix',
            activity: {
              observedAt: now,
              checks: 'failing',
              mergeable: 'mergeable',
            },
          },
          {
            url: 'https://github.com/acme/widgets/pull/406',
            sessionId: 'sess-406',
            kind: 'binding',
            role: 'fix',
            activity: {
              observedAt: now,
              checks: 'pending',
              mergeable: 'mergeable',
            },
          },
        ],
      },
    }),
  );

  const fleetBody = () => ({
    strictSupported: options.strict,
    auditStates: options.strict
      ? {
          'github.com/acme/widgets#402': {
            strict: true,
            sessionId: scenario.sessionId,
            phase: 'real_verification',
            realEnv: { status: 'blocked', evidence: 'Chromium unavailable' },
          },
        }
      : undefined,
    paused: state.paused,
    running: state.paused ? 0 : 2,
    maxConcurrent: 4,
    queued: 1,
    updatedAt: now,
    items: [
      {
        prUrl: 'https://github.com/acme/widgets/pull/403',
        prNumber: 403,
        state: 'fixing',
        autonomous: true,
        sessionId: 'sess-403',
      },
      {
        prUrl: 'https://github.com/acme/widgets/pull/404',
        prNumber: 404,
        state: 'queued',
        queuePosition: 1,
        autonomous: true,
        sessionId: 'sess-404',
      },
    ],
  });

  await page.route(`${origin}/autofix-pr/fleet`, (route) => {
    state.fleetGets += 1;
    if (options.legacy404) {
      return route.fulfill({
        status: 404,
        body: 'Cannot GET /autofix-pr/fleet',
      });
    }
    return route.fulfill({ json: fleetBody() });
  });

  await page.route(`${origin}/autofix-pr/fleet/pause`, (route) => {
    state.pausePosts += 1;
    if (options.legacy404) {
      return route.fulfill({ status: 404, body: 'Not found' });
    }
    state.paused = true;
    return route.fulfill({ json: fleetBody() });
  });

  await page.route(`${origin}/autofix-pr/fleet/resume`, (route) => {
    state.resumePosts += 1;
    if (options.legacy404) {
      return route.fulfill({ status: 404, body: 'Not found' });
    }
    state.paused = false;
    return route.fulfill({ json: fleetBody() });
  });

  await page.route(
    /\/workspaces\/[^/]+\/sessions\/[^/]+\/autofix-pr\/start(?:\?.*)?$/,
    (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
      const fail =
        options.fail405Once &&
        body['prNumber'] === 405 &&
        !state.startPosts.some((p) => p.body['prNumber'] === 405);
      state.startPosts.push({ path: url.pathname, body });
      if (fail) {
        return route.fulfill({ status: 409, json: { error: 'Session busy' } });
      }
      if (options.legacy404 || options.rejectStart) {
        return route.fulfill({ status: 404, body: 'Cannot POST start' });
      }
      return route.fulfill({
        status: 202,
        json: {
          ok: true,
          status: body['prNumber'] === 406 ? 'queued' : 'running',
          queued: body['prNumber'] === 406,
        },
      });
    },
  );

  return { scenario, daemon, state };
}

async function openPrWatchesPage(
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

  if (mobile) {
    await page
      .getByRole('button', { name: 'Toggle menu', exact: true })
      .click();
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
}

async function selectBoth(page: Page) {
  const bar = page.getByTestId('autofix-pr-fleet-bar');
  const start = bar.getByTestId('watch-fleet-start-selected');
  await expect(start).toBeDisabled();
  const select = bar.getByRole('checkbox', {
    name: 'Select all (2)',
    exact: true,
  });
  await select.check();
  await expect(start).toHaveText('Watch selected (2)');
  await expect(start).toBeEnabled();
  return start;
}

test('Strict gates an unaudited watch and posts independently of Ask in a batch', async ({
  page,
}, testInfo) => {
  const { scenario, daemon, state } = await setupFleetScenario(page, testInfo, {
    strict: true,
  });
  await openPrWatchesPage(page, scenario, daemon, false);
  const toggle = page.getByTestId('watch-fleet-strict-toggle');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(
    page.getByTestId('watch-fleet-filter-ready_to_merge'),
  ).toContainText('0');
  await expect(
    page.getByText('Verifying in a real environment').first(),
  ).toBeVisible();
  await expect(
    page.getByText('Chromium unavailable', { exact: false }).first(),
  ).toBeVisible();
  await toggle.click();
  await expect(page.getByTestId('autofix-pr-add-watch')).toBeDisabled();
  expect(
    await page.evaluate(() =>
      localStorage.getItem('qwen-web-shell:autofix-pr-fleet-prefs:v1'),
    ),
  ).toContain('"strict":true');
  await page.getByTestId('watch-fleet-mode-ask').click();
  const start = await selectBoth(page);
  await start.click();
  await expect.poll(() => state.startPosts.length).toBe(2);
  for (const post of state.startPosts)
    expect(post.body).toMatchObject({
      strict: true,
      autonomous: false,
      auditOnStart: false,
    });
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('desktop fleet controls: filters, non-preemptive batch watch, mode persistence, and pause/resume', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { scenario, daemon, state } = await setupFleetScenario(page, testInfo);
  await openPrWatchesPage(page, scenario, daemon, false);

  const fleetBar = page.getByTestId('autofix-pr-fleet-bar');
  await expect(fleetBar).toBeVisible();
  await expect(fleetBar.getByTestId('watch-fleet-queue-status')).toContainText(
    'Running 2/4 · Queued 1',
  );
  await expect(
    fleetBar.getByTestId('watch-fleet-filter-ready_to_merge'),
  ).toContainText('1');
  await expect(
    fleetBar.getByTestId('watch-fleet-filter-needs_human'),
  ).toContainText('1');

  const captureDir = process.env['WATCH_FLEET_CAPTURE_DIR'];
  if (captureDir) {
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    await page.screenshot({ path: join(captureDir, 'after-desktop.png') });
  }

  // Filter Ready to Merge
  await fleetBar.getByTestId('watch-fleet-filter-ready_to_merge').click();
  const pageView = page.getByTestId('pr-watches-page');
  await expect(pageView.locator('[data-pr-link]')).toHaveCount(1);
  await expect(pageView.locator('[data-pr-link]').first()).toContainText('401');

  // Filter Needs Human
  await fleetBar.getByTestId('watch-fleet-filter-needs_human').click();
  await expect(pageView.locator('[data-pr-link]')).toHaveCount(1);
  await expect(pageView.locator('[data-pr-link]').first()).toContainText('402');

  // Return to All open
  await fleetBar.getByTestId('watch-fleet-filter-all').click();

  // Switch mode to Ask + enable Audit on start and verify persistence
  await fleetBar.getByTestId('watch-fleet-mode-ask').click();
  await fleetBar.getByTestId('watch-fleet-audit-toggle').click();
  const persisted = await page.evaluate(() =>
    window.localStorage.getItem('qwen-web-shell:autofix-pr-fleet-prefs:v1'),
  );
  expect(JSON.parse(persisted ?? '{}')).toEqual({
    mode: 'ask',
    auditOnStart: true,
  });

  // Starting all selected PRs must not take over the current session.
  const start = await selectBoth(page);
  await start.click();
  await expect(fleetBar.getByTestId('watch-fleet-notice')).toContainText(
    'Started watching 2 open PRs (1 queued)',
  );
  await expect(page.getByTestId('pr-watches-page')).toBeVisible();
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(state.startPosts).toHaveLength(2);
  expect(state.startPosts.map((p) => p.body['prNumber']).sort()).toEqual([
    405, 406,
  ]);
  for (const post of state.startPosts) {
    expect(post.body).not.toHaveProperty('strict');
    expect(post.body).toMatchObject({
      mode: 'auto',
      autonomous: false,
      auditOnStart: true,
    });
  }

  // Pause all -> Paused badge -> Resume all
  await fleetBar.getByTestId('watch-fleet-pause-resume').click();
  await expect(fleetBar.getByTestId('watch-fleet-paused-badge')).toBeVisible();
  await expect(fleetBar.getByTestId('watch-fleet-pause-resume')).toContainText(
    'Resume all',
  );
  expect(state.pausePosts).toBe(1);

  await fleetBar.getByTestId('watch-fleet-pause-resume').click();
  await expect(fleetBar.getByTestId('watch-fleet-paused-badge')).toBeHidden();
  expect(state.resumePosts).toBe(1);
});

test('only dispatches PRs still visible after filtering a selection', async ({
  page,
}, testInfo) => {
  const { scenario, daemon, state } = await setupFleetScenario(page, testInfo);
  await openPrWatchesPage(page, scenario, daemon);
  const view = page.getByTestId('pr-watches-page');
  const start = await selectBoth(page);
  for (const pr of [405, 406]) {
    await expect(
      view.locator(`[data-pr-key$="#${pr}"]`).getByRole('checkbox'),
    ).toBeChecked();
  }
  await view.getByRole('searchbox').fill('#405');
  await expect(view.locator('[data-pr-key]')).toHaveCount(1);
  await expect(view.locator('[data-pr-key]')).toContainText('#405');
  await expect(start).toHaveText('Watch selected (1)');
  await start.click();
  await expect(view.getByTestId('watch-fleet-notice')).toContainText(
    'Started watching 1 open PR.',
  );
  expect(state.startPosts.map((p) => p.body['prNumber'])).toEqual([405]);
  expect(state.startPosts[0]!.path).toContain('/sessions/sess-405/');
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('retries only the failed PR after a partial batch', async ({
  page,
}, testInfo) => {
  const { scenario, daemon, state } = await setupFleetScenario(page, testInfo, {
    fail405Once: true,
  });
  await openPrWatchesPage(page, scenario, daemon);
  await page.getByTestId('watch-fleet-filter-unwatched').click();
  const start = await selectBoth(page);
  await start.click();
  const notice = page.getByTestId('watch-fleet-notice');
  await expect(notice).toContainText('Started 1/2 PRs; 1 failed.');
  await expect(notice.getByTestId('watch-fleet-notice-failures')).toContainText(
    '#405',
  );
  expect(state.startPosts.map((p) => p.body['prNumber']).sort()).toEqual([
    405, 406,
  ]);
  await page.getByRole('button', { name: /Retry failed.*1/ }).click();
  await expect(notice).toContainText('Started watching 1 open PR.');
  expect(state.startPosts.slice(2).map((p) => p.body['prNumber'])).toEqual([
    405,
  ]);
  await expect(page.getByTestId('watch-fleet-retry-failed')).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('stale comment observation keeps wire-omitted threads out of Ready to Merge', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { scenario, daemon } = await setupFleetScenario(page, testInfo, {
    staleReadyComments: true,
  });
  await openPrWatchesPage(page, scenario, daemon, false);

  const fleetBar = page.getByTestId('autofix-pr-fleet-bar');
  await expect(fleetBar).toBeVisible();
  await expect(
    fleetBar
      .getByTestId('watch-fleet-filter-ready_to_merge')
      .locator('span')
      .last(),
  ).toHaveText('0');
  await expect(
    fleetBar
      .getByTestId('watch-fleet-filter-needs_human')
      .locator('span')
      .last(),
  ).toHaveText('1');

  await fleetBar.getByTestId('watch-fleet-filter-ready_to_merge').click();
  await expect(
    page.getByText('No open PRs match this decision view.'),
  ).toBeVisible();
  await expect(
    page.getByTestId('pr-watches-page').locator('[data-pr-link]'),
  ).toHaveCount(0);
});

test('manual refresh retains the last good list on failure and retries', async ({
  page,
}, testInfo) => {
  const { scenario, daemon, state } = await setupFleetScenario(page, testInfo);
  await openPrWatchesPage(page, scenario, daemon);
  const status = page.getByTestId('watch-refresh-status');
  const refresh = page.getByTestId('watch-refresh-button');
  await expect(status).toContainText('List synced');
  await expect(refresh).toHaveText('Refresh');
  const watched = page.locator('article[data-kind="watch"]');
  await expect(watched).toHaveCount(3);
  await page.route(
    '**/autofix-pr/watches',
    (route) =>
      route.fulfill({ status: 503, json: { error: 'List unavailable' } }),
    { times: 1 },
  );
  await refresh.click();
  await expect(status).toHaveText(/Refresh failed: .+Last synced/);
  await expect(watched).toHaveCount(3);
  await expect(refresh).toHaveText('Retry');
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/autofix-pr/watches' && r.ok(),
  );
  await refresh.click();
  await response;
  await expect(status).toContainText('List synced');
  await expect(refresh).toHaveText('Refresh');
  await expect(watched).toHaveCount(3);
  expect(state.startPosts).toHaveLength(0);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('1440px shows all three compact row kinds without horizontal overflow', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { scenario, daemon } = await setupFleetScenario(page, testInfo);
  await openPrWatchesPage(page, scenario, daemon);
  const view = page.getByTestId('pr-watches-page');
  await expect(view.locator('article[data-kind="watch"]')).toHaveCount(3);
  await expect(view.locator('article[data-kind="link-only"]')).toHaveCount(2);
  await expect(view.locator('article[data-kind="catalog-only"]')).toHaveCount(
    1,
  );
  await expect(view.locator('article[data-expanded="false"]')).toHaveCount(6);
  await expect(view.getByTestId('watch-compact-details')).toHaveCount(0);
  expect(
    await view.evaluate((el) =>
      Math.max(
        document.documentElement.scrollWidth - window.innerWidth,
        ...[
          el,
          ...el.querySelectorAll(
            'article[data-pr-key], [data-testid="autofix-pr-fleet-bar"]',
          ),
        ].map((node) => node.scrollWidth - node.clientWidth),
      ),
    ),
  ).toBeLessThanOrEqual(1);
  const queued = view.locator('article[data-kind="catalog-only"]');
  await expect(queued).toContainText('#404');
  await queued.getByTestId('watch-compact-toggle').click();
  await expect(queued.getByTestId('watch-compact-details')).toContainText(
    'Queued #1',
  );
});

test('mobile viewport keeps every fleet interactive control >= 44px with zero horizontal overflow', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { scenario, daemon } = await setupFleetScenario(page, testInfo);
  await openPrWatchesPage(page, scenario, daemon, true);
  await page.mouse.move(0, 0);

  const fleetBar = page.getByTestId('autofix-pr-fleet-bar');
  await expect(fleetBar).toBeVisible();

  const rows = page
    .getByTestId('pr-watches-page')
    .locator('article[data-pr-key][data-expanded="false"]');
  await expect(rows).toHaveCount(6);
  for (let i = 0; i < 6; i++) {
    if (i < 5) {
      await expect(rows.nth(i)).toBeVisible();
      await expect(rows.nth(i)).toBeInViewport({ ratio: 0.999 });
    }
    const toggle = rows.nth(i).getByTestId('watch-compact-toggle');
    expect(
      await toggle.evaluate((el) => el.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(43.5);
    const prLink = rows.nth(i).locator('a').first();
    await expect(prLink).toHaveCount(1);
    expect(
      await prLink.evaluate((el) => el.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(43.5);
    if (i < 5) {
      const box = await prLink.boundingBox();
      const href = await prLink.getAttribute('href');
      const hitHref = await page.evaluate(
        ({ x, y }) =>
          document.elementFromPoint(x, y)?.closest('a')?.getAttribute('href') ??
          null,
        { x: box!.x + 8, y: box!.y + box!.height - 2 },
      );
      expect(hitHref).toBe(href);
    }
  }

  const buttons = fleetBar.locator('button:visible');
  const count = await buttons.count();
  expect(count).toBeGreaterThanOrEqual(8);
  for (let i = 0; i < count; i++) {
    const box = await buttons.nth(i).boundingBox();
    expect(box, `button #${i} bounding box`).not.toBeNull();
    expect(box!.height, `button #${i} height`).toBeGreaterThanOrEqual(43.5);
  }

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);

  const captureDir = process.env['WATCH_FLEET_CAPTURE_DIR'];
  if (captureDir) {
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    await page.screenshot({ path: join(captureDir, 'after-mobile.png') });
  }
});

test('gracefully degrades when legacy daemon returns 404 on fleet and direct-start endpoints', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const { scenario, daemon, state } = await setupFleetScenario(page, testInfo, {
    legacy404: true,
  });
  await openPrWatchesPage(page, scenario, daemon, false);

  const fleetBar = page.getByTestId('autofix-pr-fleet-bar');
  await expect(fleetBar).toBeVisible();
  // Queue indicator and Pause/Resume stay hidden cleanly on 404.
  await expect(fleetBar.getByTestId('watch-fleet-queue-status')).toHaveCount(0);
  await expect(fleetBar.getByTestId('watch-fleet-pause-resume')).toHaveCount(0);
  expect(state.fleetGets).toBe(1);

  // Triggering a single PR start hits the Slice 1 route once (404), then degrades
  // cleanly to session fallback without leaving the PR Watches view or crashing.
  const unwatchedCard = page
    .getByTestId('pr-watches-page')
    .locator('[data-pr-link="github.com/acme/widgets#405"]');
  await expect(unwatchedCard).toBeVisible();
  await unwatchedCard.getByTestId('watch-compact-toggle').click();
  await unwatchedCard.getByTestId('autofix-pr-action').click();
  await expect.poll(() => state.startPosts.length).toBe(1);
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  const promptText = (index: number) =>
    (
      daemon.promptRequests()[index]!.body as {
        prompt: Array<{ text: string }>;
      }
    ).prompt
      .map((block) => block.text)
      .join('');
  expect(promptText(0)).toContain(
    '/autofix-pr https://github.com/acme/widgets/pull/405 --in-place --watch',
  );
  await expect(page.getByTestId('pr-watches-page')).toBeVisible();
  await expect(fleetBar.getByTestId('watch-fleet-notice')).toContainText(
    'started PR #405 via session fallback',
  );

  // The already-started PR is locally admitted and must not be dispatched a
  // second time while the legacy daemon has not yet reported a watch.
  const selectRemaining = fleetBar.getByRole('checkbox', {
    name: 'Select all (1)',
    exact: true,
  });
  await expect(selectRemaining).toBeVisible();
  await selectRemaining.check();
  const start = fleetBar.getByTestId('watch-fleet-start-selected');
  await expect(start).toHaveText('Watch selected (1)');
  await start.click();
  await expect.poll(() => daemon.promptRequests().length).toBe(2);
  expect(state.startPosts.length).toBe(1);
  expect(promptText(1)).toContain(
    '/autofix-pr https://github.com/acme/widgets/pull/406 --in-place --watch',
  );
  expect(promptText(1)).not.toContain(
    '/autofix-pr https://github.com/acme/widgets/pull/405 --in-place --watch',
  );
  await expect(fleetBar.getByTestId('watch-fleet-notice')).toContainText(
    'dispatched 1/1 PRs sequentially via session fallback',
  );
  await expect(page.getByTestId('pr-watches-page')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('mobile dark-theme empty PR watches avoids clipped scrollbar, bright disabled primary, inconsistent controls, and mid-command wrap', async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 390, height: 844 });

  const cwd = '/workspace/acme-widgets';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    capabilities: {
      workspaceCwd: cwd,
      features: FEATURES,
      workspaces: [
        {
          id: 'ws-main',
          cwd,
          displayName: 'acme/widgets',
          primary: true,
          trusted: true,
        },
      ],
    },
  });
  const now = new Date().toISOString();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const origin = new URL(String(testInfo.project.use.baseURL)).origin;

  await page.route(`${origin}/autofix-pr/watches`, (route) =>
    route.fulfill({
      json: { v: 1, available: true, root: cwd, now, watches: [] },
    }),
  );
  await page.route(/\/workspaces\/[^/]+\/pr-links(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { links: [], partial: false } }),
  );
  await page.route(/\/workspaces\/[^/]+\/channels\/events(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { events: [], channelLinkMeta: {} } }),
  );
  await page.route(`${origin}/scheduled-tasks`, (route) =>
    route.fulfill({ json: { v: 1, tasks: [] } }),
  );
  await page.route(
    /\/workspaces\/[^/]+\/github\/pull-requests(?:\?.*)?$/,
    (route) =>
      route.fulfill({
        json: { v: 1, workspaceCwd: cwd, available: true, pullRequests: [] },
      }),
  );
  await page.route(`${origin}/autofix-pr/fleet`, (route) =>
    route.fulfill({
      json: {
        strictSupported: false,
        paused: false,
        running: 0,
        maxConcurrent: 2,
        queued: 0,
        updatedAt: now,
        items: [],
      },
    }),
  );

  await openPrWatchesPage(page, scenario, daemon, true);
  await page.mouse.move(0, 0);

  const fleetBar = page.getByTestId('autofix-pr-fleet-bar');
  await expect(fleetBar).toBeVisible();

  // 1. Filter chips: identical height & alignment, hidden scrollbar, end scroll-fade affordance.
  const filterMetrics = await fleetBar.evaluate((bar) => {
    const group = bar.querySelector<HTMLElement>('[data-scroll-fade]')!;
    const style = getComputedStyle(group);
    const chips = Array.from(group.querySelectorAll<HTMLElement>('button')).map(
      (chip) => {
        const r = chip.getBoundingClientRect();
        return { y: Math.round(r.y), height: Math.round(r.height) };
      },
    );
    return {
      fade: group.getAttribute('data-scroll-fade'),
      scrollbarWidth: style.scrollbarWidth,
      maskImage: style.maskImage || style.webkitMaskImage,
      scrollWidth: group.scrollWidth,
      clientWidth: group.clientWidth,
      chips,
    };
  });
  expect(filterMetrics.scrollbarWidth).toBe('none');
  expect(filterMetrics.scrollWidth).toBeGreaterThan(filterMetrics.clientWidth);
  expect(filterMetrics.fade).toBe('end');
  expect(filterMetrics.maskImage).not.toBe('none');
  const firstChip = filterMetrics.chips[0]!;
  for (const chip of filterMetrics.chips) {
    expect(chip.height).toBe(firstChip.height);
    expect(chip.y).toBe(firstChip.y);
  }

  // 2. Disabled Watch selected button: muted dark surface (not bright primary) on same line as counter.
  const selectionMetrics = await fleetBar.evaluate((bar) => {
    const startBtn = bar.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-start-selected"]',
    )!;
    const countEl = bar.querySelector<HTMLElement>(
      '[data-testid="watch-fleet-selection-count"]',
    )!;
    const rootStyle = getComputedStyle(bar);
    const btnStyle = getComputedStyle(startBtn);
    const btnRect = startBtn.getBoundingClientRect();
    const countRect = countEl.getBoundingClientRect();
    return {
      disabled: startBtn.disabled,
      backgroundColor: btnStyle.backgroundColor,
      primaryToken: rootStyle.getPropertyValue('--primary').trim(),
      sameRow: Math.abs(btnRect.y - countRect.y) < 16,
      gapPx: btnRect.left - countRect.right,
      wrappedCleanly:
        btnRect.top >= countRect.bottom - 1 &&
        btnRect.left <= countRect.left + 8,
    };
  });
  expect(selectionMetrics.disabled).toBe(true);
  expect(selectionMetrics.backgroundColor).not.toBe(
    selectionMetrics.primaryToken,
  );
  expect(
    (selectionMetrics.sameRow && selectionMetrics.gapPx >= 8) ||
      selectionMetrics.wrappedCleanly,
  ).toBe(true);

  // 3. Controls row: unavailable Strict hidden when off; Audit on start & Pause all match height/border/fill/width.
  await expect(fleetBar.getByTestId('watch-fleet-strict-toggle')).toHaveCount(
    0,
  );
  await expect
    .poll(async () => {
      const controlMetrics = await fleetBar.evaluate((bar) => {
        const audit = bar.querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-audit-toggle"]',
        )!;
        const pause = bar.querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-pause-resume"]',
        )!;
        const read = (el: HTMLButtonElement) => {
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return {
            width: Math.round(r.width),
            height: Math.round(r.height),
            borderColor: s.borderColor,
            backgroundColor: s.backgroundColor,
            hasSvg: el.querySelector('svg') !== null,
          };
        };
        const a = read(audit);
        const p = read(pause);
        return {
          hasIcons: a.hasSvg && p.hasSvg,
          sameHeight: a.height === p.height,
          sameWidth: Math.abs(a.width - p.width) <= 2,
          sameBorder: a.borderColor === p.borderColor,
          sameBackground: a.backgroundColor === p.backgroundColor,
        };
      });
      return controlMetrics;
    })
    .toEqual({
      hasIcons: true,
      sameHeight: true,
      sameWidth: true,
      sameBorder: true,
      sameBackground: true,
    });

  // 4. Empty state: `/autofix-pr <PR>` never splits across lines even at 340px width.
  await page.setViewportSize({ width: 340, height: 800 });
  const commandLines = await page
    .getByTestId('autofix-pr-empty-message')
    .evaluate((el) => {
      const code = Array.from(el.querySelectorAll('code')).find(
        (node) => node.textContent === '/autofix-pr <PR>',
      );
      if (!code) return 0;
      const range = document.createRange();
      range.selectNodeContents(code);
      return range.getClientRects().length;
    });
  expect(commandLines).toBe(1);

  const captureDir = process.env['WATCH_FLEET_CAPTURE_DIR'];
  if (captureDir) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: join(captureDir, 'after-mobile-dark-empty.png'),
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.screenshot({
      path: join(captureDir, 'after-desktop-dark-empty.png'),
    });
  }
});
