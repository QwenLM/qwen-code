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

function watch(sessionId: string, over: Record<string, unknown> = {}) {
  return {
    pr: 12,
    repo: 'acme/widgets',
    host: 'github.com',
    url: 'https://github.com/acme/widgets/pull/12',
    headRefName: 'feat/cache',
    headSha: 'a'.repeat(40),
    pushes: 3,
    maxPushes: 10,
    session: sessionId,
    preparedAt: '2026-10-27T08:00:00.000Z',
    lastCheck: new Date(Date.now() - 60_000).toISOString(),
    checkedRecently: true,
    lastRound: new Date(Date.now() - 9 * 60_000).toISOString(),
    stopped: null,
    watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
    ended: null,
    needsHuman: [
      {
        sha: 'a'.repeat(40),
        at: '2026-10-27T08:30:00.000Z',
        text: 'Should the cache key include the locale? The reviewer and the issue disagree.',
      },
    ],
    worktreeExists: true,
    fix: {
      attempt: '0123456789ab',
      startedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
      fresh: true,
    },
    ...over,
  };
}

function task(sessionId: string) {
  return {
    id: 'watch-task',
    name: null,
    cron: '*/2 * * * *',
    prompt: 'Run /autofix-pr tick acme/widgets#12 --task feedc0ffee12',
    gate: '"${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot 12 --gate --repo acme/widgets --host github.com --session web-shell-e2e-session --task feedc0ffee12',
    gateStatus: {
      lastAt: Date.now() - 60_000,
      lastOutcome: 'quiet',
      quietSinceDelivery: 4,
      lastDeliveredAt: Date.now() - 9 * 60_000,
      consecutiveFailures: 0,
    },
    recurring: true,
    enabled: true,
    createdAt: Date.now() - 3_600_000,
    lastFiredAt: Date.now() - 60_000,
    nextRunAt: Date.now() + 60_000,
    sessionId,
    sessionMode: 'persistent',
    modelServiceId: null,
    groupId: null,
    runs: [],
  };
}

async function setup(
  page: Page,
  testInfo: TestInfo,
): Promise<{
  scenario: WebShellDaemonScenario;
  daemon: MockDaemonController;
}> {
  const cwd = '/workspace/acme-widgets';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    capabilities: {
      features: FEATURES,
      workspaceCwd: cwd,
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
  scenario.sessions[0]!.displayName = 'Cache strategy';
  scenario.sessions[0]!.prs = [
    {
      number: 12,
      url: 'https://github.com/acme/widgets/pull/12',
      state: 'open',
      activity: {
        observedAt: new Date().toISOString(),
        checks: 'failing',
        reviewDecision: 'approved',
      },
    },
  ];
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const origin = new URL(String(testInfo.project.use.baseURL)).origin;
  // Registered after the mock daemon, so these answer first.
  await page.route(`${origin}/workspaces/*/pr-links`, (route) =>
    route.fulfill({ json: { links: [], partial: false } }),
  );
  await page.route(`${origin}/autofix-pr/fleet`, (route) =>
    route.fulfill({ status: 404, body: 'Cannot GET fleet' }),
  );
  await page.route(`${origin}/autofix-pr/watches`, (route) =>
    route.fulfill({
      json: {
        v: 1,
        available: true,
        root: scenario.capabilities.workspaceCwd,
        now: new Date().toISOString(),
        watches: [
          watch(scenario.sessionId),
          watch('a-terminal-session', {
            pr: 40,
            url: 'https://github.com/acme/widgets/pull/40',
            pushes: 0,
            needsHuman: [],
            fix: null,
            lastRound: null,
            watch: {
              every: 5,
              reply: true,
              instructions: '',
              task: 'abcdefabcdef',
            },
          }),
          watch('gone-session', {
            pr: 7,
            url: 'https://github.com/acme/widgets/pull/7',
            needsHuman: [],
            fix: null,
            stopped: 'merged',
            checkedRecently: false,
          }),
        ],
      },
    }),
  );
  // `?*`: the client reads the list through `?view=tasks` (and the 30 s
  // poll through `?view=wakeups`); a bare-URL glob no longer matches.
  await page.route(`${origin}/scheduled-tasks?*`, (route) =>
    route.fulfill({ json: { v: 1, tasks: [task(scenario.sessionId)] } }),
  );
  return { scenario, daemon };
}

async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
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
}

for (const width of [390, 1280]) {
  test.describe(`watch health at ${width}px`, () => {
    test.use({ hasTouch: width === 390, isMobile: width === 390 });
    test('owner-only recovery', async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      const { scenario, daemon } = await setup(page, testInfo);
      const labels = {
        stalled: 'Interrupted',
        degraded: 'Degraded',
        initializing: 'First round',
        watching: 'Watching',
        fixing: 'Fixing',
        needs_human: 'Needs your decision',
        paused: 'Paused',
        completed: 'Completed',
      };
      const watches = [...Object.keys(labels), undefined].map((health, i) =>
        watch(i === 0 ? scenario.sessionId : 'other', {
          pr: 12 + i,
          url: `https://github.com/acme/widgets/pull/${12 + i}`,
          health,
          checkedRecently: false,
          lastCheck:
            health === 'initializing' || !health
              ? null
              : new Date().toISOString(),
          fix: null,
          needsHuman: [],
        }),
      );
      await page.route('**/autofix-pr/watches', (route) =>
        route.fulfill({
          json: {
            v: 1,
            available: true,
            root: scenario.capabilities.workspaceCwd,
            watches,
          },
        }),
      );
      await gotoSession(page, scenario, daemon);
      if (width < 600) {
        await page
          .getByRole('button', { name: 'Toggle menu', exact: true })
          .click();
        const trigger = page.locator('[data-web-shell-navigation-trigger]');
        if (await trigger.isVisible()) await trigger.click();
      }
      await page
        .getByRole('button', { name: /PR watches/ })
        .first()
        .click();
      const rows = page
        .getByTestId('pr-watches-page')
        .locator('[data-testid="watch-compact-row"][data-kind="watch"]');
      await expect(rows).toHaveCount(9);
      const detailGroups = page
        .getByTestId('pr-watches-page')
        .locator('details');
      const detailCount = await detailGroups.count();
      for (let i = 0; i < detailCount; i += 1) {
        const detail = detailGroups.nth(i);
        if (!(await detail.evaluate((el) => (el as HTMLDetailsElement).open))) {
          await detail.locator('summary').first().click();
        }
      }
      const toggles = page
        .getByTestId('pr-watches-page')
        .getByTestId('watch-compact-toggle');
      const toggleCount = await toggles.count();
      for (let i = 0; i < toggleCount; i += 1) await toggles.nth(i).click();
      for (const [i, label] of [
        ...Object.values(labels),
        'Not checked recently',
      ].entries()) {
        const row = rows.filter({ hasText: `widgets#${12 + i}` });
        await expect(row.locator('[data-phase]').first()).toHaveText(label, {
          timeout: 5000,
        });
        await expect(
          row.getByTestId('autofix-pr-watch').locator('[data-phase]'),
        ).toHaveText(label, {
          timeout: 5000,
        });
        await expect(row).toContainText(
          i === 2 || i === 8 ? 'Not checked yet' : 'Last check',
        );
      }
      await expect(
        page.locator('[data-pr-link="github.com/acme/widgets#13"]'),
      ).toContainText('original session');
      const resume = rows.getByRole('button', { name: 'Resume watch' });
      await expect(resume).toHaveCount(1);
      await expect(resume).toBeEnabled();
      await resume.scrollIntoViewIfNeeded();
      if (width === 390)
        expect((await resume.boundingBox())?.height).toBeGreaterThanOrEqual(
          43.5,
        );
      expect(
        await rows.evaluateAll((nodes) =>
          nodes.every((n) => n.scrollWidth <= n.clientWidth + 1),
        ),
      ).toBe(true);
      await page.screenshot({
        path: testInfo.outputPath(`health-${width}.png`),
      });
      await resume.evaluate((button) => {
        (button as HTMLButtonElement).click();
        (button as HTMLButtonElement).click();
      });
      await expect.poll(() => daemon.promptRequests().length).toBe(1);
      expect(daemon.promptRequests()[0]?.path).toContain(scenario.sessionId);
      expect(daemon.promptRequests()[0]?.body).toMatchObject({
        prompt: [{ text: '/autofix-pr resume 12' }],
      });
    });
  });
}

test('inspects an active watch without leaving the session @smoke', async ({
  page,
}, testInfo) => {
  const { scenario, daemon } = await setup(page, testInfo);
  await gotoSession(page, scenario, daemon);
  await page.getByText('Cache strategy', { exact: true }).first().hover();
  const tooltip = page.locator('[data-web-shell-session-details-content]');
  const trigger = tooltip.getByTestId('autofix-pr-action');
  await trigger.press('Enter');
  const details = page.getByTestId('watch-details');
  await expect(details.getByText(/Should the cache key/)).toBeVisible();
  const tooltipBox = await tooltip.boundingBox();
  const detailsBox = await details.boundingBox();
  expect(tooltipBox).not.toBeNull();
  expect(detailsBox).not.toBeNull();
  const outsidePoint = {
    x: detailsBox!.x + detailsBox!.width - 12,
    y: detailsBox!.y + detailsBox!.height - 12,
  };
  expect(
    outsidePoint.x < tooltipBox!.x ||
      outsidePoint.x > tooltipBox!.x + tooltipBox!.width ||
      outsidePoint.y < tooltipBox!.y ||
      outsidePoint.y > tooltipBox!.y + tooltipBox!.height,
  ).toBe(true);
  await page.mouse.move(
    tooltipBox!.x + tooltipBox!.width / 2,
    tooltipBox!.y + 12,
  );
  await page.mouse.move(outsidePoint.x, outsidePoint.y);
  await page.waitForTimeout(250);
  await expect(details).toBeVisible();
  await expect(details).toContainText('Every 2 min');
  await expect(
    details.getByRole('button', { name: 'Stop watch' }),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('watch-popover.png') });
  await page.keyboard.press('Escape');
  await expect(details).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('lists the PR watches and stops one in the session that owns it @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const { scenario, daemon } = await setup(page, testInfo);
  await gotoSession(page, scenario, daemon);

  await page.getByRole('button', { name: 'PR watches' }).first().click();
  const pageView = page.getByTestId('pr-watches-page');
  await expect(pageView).toBeVisible();
  const watches = pageView.locator('article[data-kind="watch"]');
  await expect(watches).toHaveCount(3);
  await expect(pageView.getByTestId('watch-compact-details')).toHaveCount(0);
  await expect(watches.nth(0)).toContainText('acme/widgets#12');
  await expect(watches.nth(0)).toContainText(
    'Fixing in the background (6 min)',
  );
  await expect(watches.nth(0)).toContainText('Needs your decision (1)');
  await watches.nth(0).getByTestId('watch-compact-toggle').click();
  await watches.nth(1).getByTestId('watch-compact-toggle').click();
  await expect(watches.nth(1)).toContainText(
    'Owned by a session outside this Web Shell',
  );
  await expect(
    watches.nth(1).getByRole('button', { name: 'Stop watch' }),
  ).toHaveCount(0);
  await expect(pageView).toContainText('PR merged');
  await expect(watches.nth(0).getByText(/Should the cache key/)).toBeVisible();
  await expect(watches.nth(2)).toBeHidden();
  await expect(pageView).toContainText('CI failing');
  await expect(pageView).toContainText('Approved');
  const search = pageView.getByRole('searchbox');
  await search.fill('strategy');
  await expect(watches).toHaveCount(1);
  await search.fill('#7');
  await expect(watches.first()).toContainText('PR merged');
  await expect(watches.first()).toBeVisible();
  await search.clear();
  await pageView.getByRole('button', { name: /Watching 1/ }).click();
  await expect(watches).toHaveCount(1);
  await expect(watches.first()).toContainText('widgets#40');
  await pageView.getByRole('button', { name: /All 3/ }).click();
  await expect(watches.nth(0)).toContainText('acme/widgets#12');
  await watches.nth(0).getByTestId('watch-compact-toggle').click();
  await page.screenshot({
    path: testInfo.outputPath('01-pr-watches-page.png'),
    fullPage: true,
  });

  await watches.nth(0).getByRole('button', { name: 'Stop watch' }).click();
  await expect
    .poll(() =>
      daemon
        .promptRequests()
        .map((request) => JSON.stringify(request.body ?? null)),
    )
    .toEqual([expect.stringContaining('/autofix-pr stop 12')]);
  expect(daemon.promptRequests()[0]?.path).toContain(
    encodeURIComponent(scenario.sessionId),
  );
});

test("shows a watch's state on its scheduled task's card", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  const { scenario, daemon } = await setup(page, testInfo);
  await gotoSession(page, scenario, daemon);

  await page.getByRole('button', { name: 'Scheduled tasks' }).first().click();
  const card = page.getByTestId('autofix-pr-watch');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('acme/widgets#12');
  await expect(card).toContainText('Pushes 3/10');
  await expect(card.getByRole('button', { name: 'Stop watch' })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('02-scheduled-task-card.png'),
    fullPage: true,
  });
});

test('shows observation diagnostics on the PR watches page only when abnormal', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { scenario, daemon } = await setup(page, testInfo);
  const now = Date.now();
  await page.route('**/autofix-pr/watch-diagnostics', (route) =>
    route.fulfill({
      json: {
        v: 1,
        now: new Date(now).toISOString(),
        watches: [
          {
            key: 'github.com/acme/widgets#12',
            observedAt: new Date(now - 4 * 60_000).toISOString(),
            detailObservedAt: new Date(now - 2 * 60_000).toISOString(),
            state: 'open',
            checks: 'pending',
            eval: {
              awaitingBaseline: 'checks',
              checksPending: true,
              checksAwaitedSince: new Date(now - 6 * 60_000).toISOString(),
              conflicting: false,
            },
            ended: false,
            pendingCount: 2,
            pendingKinds: ['checks_passed', 'no_checks'],
          },
        ],
        unreadableCount: 1,
        invalidCount: 1,
        truncated: false,
      },
    }),
  );
  await gotoSession(page, scenario, daemon);
  await page
    .getByRole('button', { name: /PR watches/ })
    .first()
    .click();
  await expect(page.getByTestId('pr-watch-diagnostics-toggle')).toContainText(
    '2 pending',
  );
  await page.getByTestId('pr-watch-diagnostics-toggle').click();
  const details = page.getByTestId('pr-watch-diagnostics-details');
  await expect(details).toContainText('github.com/acme/widgets#12');
  await expect(details).toContainText('checks not confirmed');
  await expect(
    page.getByTestId('watch-diagnostic-badge').first(),
  ).toBeVisible();
});
