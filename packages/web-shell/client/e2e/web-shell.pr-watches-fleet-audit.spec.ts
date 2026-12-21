/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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

interface AuditMockState {
  fleetGets: number;
  auditPosts: Array<Record<string, unknown>>;
}

async function setupAuditFleetScenario(
  page: Page,
  testInfo: TestInfo,
  options: {
    legacySlice3?: boolean;
    auditPostStatus?: number;
  } = {},
): Promise<{
  scenario: WebShellDaemonScenario;
  daemon: MockDaemonController;
  state: AuditMockState;
}> {
  const cwd = '/workspace/acme-widgets';
  const now = new Date().toISOString();
  const sha401 = '1'.repeat(40);
  const sha402 = '2'.repeat(40);
  const sha403 = '3'.repeat(40);
  const sha404 = '4'.repeat(40);

  const readyActivity = {
    observedAt: now,
    isDraft: false,
    reviewDecision: 'approved' as const,
    checks: 'passing' as const,
    commentsObservedAt: now,
    mergeable: 'mergeable' as const,
  };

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

  scenario.sessions[0]!.displayName = 'Clean audited PR #401';
  scenario.sessions[0]!.prs = [
    {
      number: 401,
      url: 'https://github.com/acme/widgets/pull/401',
      state: 'open',
      activity: readyActivity,
    },
  ];
  scenario.sessions.push(
    {
      sessionId: 'sess-402',
      displayName: 'Open-ended audit PR #402',
      workspaceCwd: cwd,
      createdAt: now,
      updatedAt: now,
      prs: [
        {
          number: 402,
          url: 'https://github.com/acme/widgets/pull/402',
          state: 'open',
          activity: readyActivity,
        },
      ],
    },
    {
      sessionId: 'sess-403',
      displayName: 'Audit findings PR #403',
      workspaceCwd: cwd,
      createdAt: now,
      updatedAt: now,
      prs: [
        {
          number: 403,
          url: 'https://github.com/acme/widgets/pull/403',
          state: 'open',
          activity: readyActivity,
        },
      ],
    },
    {
      sessionId: 'sess-404',
      displayName: 'Adversarial audit PR #404',
      workspaceCwd: cwd,
      createdAt: now,
      updatedAt: now,
      prs: [
        {
          number: 404,
          url: 'https://github.com/acme/widgets/pull/404',
          state: 'open',
          activity: readyActivity,
        },
      ],
    },
    {
      sessionId: 'audit-sess-402',
      displayName: 'Post-fix audit session #402',
      workspaceCwd: cwd,
      createdAt: now,
      updatedAt: now,
    },
  );

  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const origin = new URL(String(testInfo.project.use.baseURL)).origin;
  const state: AuditMockState = { fleetGets: 0, auditPosts: [] };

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
            repo: 'acme/widgets',
            host: 'github.com',
            url: 'https://github.com/acme/widgets/pull/401',
            headRefName: 'feat/audited-clean',
            headSha: sha401,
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
              task: 'task-401',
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
            headRefName: 'feat/open-ended-audit',
            headSha: sha402,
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
              task: 'task-402',
            },
            ended: null,
            needsHuman: [],
            worktreeExists: true,
            fix: null,
          },
          {
            pr: 403,
            repo: 'acme/widgets',
            host: 'github.com',
            url: 'https://github.com/acme/widgets/pull/403',
            headRefName: 'fix/findings-dispatched',
            headSha: sha403,
            pushes: 2,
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
              task: 'task-403',
            },
            ended: null,
            needsHuman: [],
            worktreeExists: true,
            fix: null,
          },
          {
            pr: 404,
            repo: 'acme/widgets',
            host: 'github.com',
            url: 'https://github.com/acme/widgets/pull/404',
            headRefName: 'fix/adversarial-audit',
            headSha: sha404,
            pushes: 2,
            maxPushes: 10,
            session: 'sess-404',
            preparedAt: now,
            lastCheck: now,
            checkedRecently: true,
            lastRound: now,
            stopped: null,
            watch: {
              every: 2,
              reply: true,
              instructions: '',
              task: 'task-404',
            },
            ended: null,
            needsHuman: [],
            worktreeExists: true,
            fix: null,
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
            activity: readyActivity,
          },
          {
            url: 'https://github.com/acme/widgets/pull/402',
            sessionId: 'sess-402',
            kind: 'binding',
            role: 'fix',
            activity: readyActivity,
          },
          {
            url: 'https://github.com/acme/widgets/pull/403',
            sessionId: 'sess-403',
            kind: 'binding',
            role: 'fix',
            activity: readyActivity,
          },
          {
            url: 'https://github.com/acme/widgets/pull/404',
            sessionId: 'sess-404',
            kind: 'binding',
            role: 'fix',
            activity: readyActivity,
          },
        ],
      },
    }),
  );

  await page.route(`${origin}/autofix-pr/fleet`, (route) => {
    state.fleetGets += 1;
    if (options.legacySlice3) {
      return route.fulfill({
        json: {
          v: 1,
          paused: false,
          maxConcurrentRounds: 4,
          centralDriverEnabled: true,
          running: [],
          queued: [],
        },
      });
    }
    const openEnded402 = {
      prKey: 'github.com/acme/widgets#402',
      prNumber: 402,
      prUrl: 'https://github.com/acme/widgets/pull/402',
      sessionId: 'sess-402',
      workspaceCwd: cwd,
      phase: 'open_ended',
      targetHeadSha: sha402,
      openEndedCleanRounds: 1,
      requiredCleanRounds: 2,
      totalRounds: 2,
      maxAuditRounds: 6,
      adversarialPassed: false,
      auditSessionId: 'audit-sess-402',
      modelServiceId: 'deepseek-v4.1-flash-1217',
      reasoningEffort: 'max',
      updatedAt: now,
    };
    const adversarial404 = {
      prKey: 'github.com/acme/widgets#404',
      prNumber: 404,
      prUrl: 'https://github.com/acme/widgets/pull/404',
      sessionId: 'sess-404',
      workspaceCwd: cwd,
      phase: 'adversarial',
      targetHeadSha: sha404,
      openEndedCleanRounds: 2,
      requiredCleanRounds: 2,
      totalRounds: 3,
      maxAuditRounds: 6,
      adversarialPassed: false,
      modelServiceId: 'qwen3.6-plus',
      reasoningEffort: 'high',
      updatedAt: now,
    };
    return route.fulfill({
      json: {
        v: 1,
        paused: false,
        maxConcurrentRounds: 4,
        centralDriverEnabled: true,
        running: [],
        queued: [],
        auditing: [openEnded402, adversarial404],
        auditStates: {
          'github.com/acme/widgets#401': {
            prKey: 'github.com/acme/widgets#401',
            prNumber: 401,
            prUrl: 'https://github.com/acme/widgets/pull/401',
            sessionId: scenario.sessionId,
            workspaceCwd: cwd,
            phase: 'clean',
            targetHeadSha: sha401,
            auditedHeadSha: sha401,
            openEndedCleanRounds: 2,
            requiredCleanRounds: 2,
            totalRounds: 3,
            maxAuditRounds: 6,
            adversarialPassed: true,
            modelServiceId: 'deepseek-v4.1-flash-1217',
            reasoningEffort: 'max',
            lastVerdict: 'clean',
            updatedAt: now,
          },
          'github.com/acme/widgets#402': openEnded402,
          'github.com/acme/widgets#403': {
            prKey: 'github.com/acme/widgets#403',
            prNumber: 403,
            prUrl: 'https://github.com/acme/widgets/pull/403',
            sessionId: 'sess-403',
            workspaceCwd: cwd,
            phase: 'findings_dispatched',
            targetHeadSha: sha403,
            openEndedCleanRounds: 0,
            requiredCleanRounds: 2,
            totalRounds: 1,
            maxAuditRounds: 6,
            adversarialPassed: false,
            modelServiceId: 'deepseek-v4.1-flash-1217',
            reasoningEffort: 'max',
            lastVerdict: 'findings',
            lastFindingsSummary:
              'Missing fail-closed guard on untrusted workspace.',
            updatedAt: now,
          },
          'github.com/acme/widgets#404': adversarial404,
        },
        collisionGroups: [
          {
            groupKey: 'cluster-routes',
            prKeys: [
              'github.com/acme/widgets#402',
              'github.com/acme/widgets#403',
            ],
            sharedFiles: [
              'packages/cli/src/serve/routes/autofix-pr-fleet.ts',
              'packages/web-shell/client/components/autofixPr/watch-fleet-model.ts',
            ],
            activePrKey: 'github.com/acme/widgets#402',
          },
        ],
      },
    });
  });

  await page.route(`${origin}/autofix-pr/fleet/audit`, (route) => {
    const body = (route.request().postDataJSON() ?? {}) as Record<
      string,
      unknown
    >;
    state.auditPosts.push(body);
    if (options.auditPostStatus === 501) {
      return route.fulfill({
        status: 501,
        json: {
          code: 'audit_disabled',
          error: 'Post-fix audit is not enabled on this daemon',
        },
      });
    }
    if (options.auditPostStatus === 404) {
      return route.fulfill({
        status: 404,
        body: 'Cannot POST /autofix-pr/fleet/audit',
      });
    }
    return route.fulfill({
      status: 202,
      json: {
        ok: true,
        status: 'started',
        auditSessionId: 'audit-sess-402',
        prKey: String(body['prKey'] ?? 'github.com/acme/widgets#402'),
      },
    });
  });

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

test('desktop post-fix audit badges, Auditing filter, conservative ready_to_merge gating, and Re-audit trigger', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 800 });
  const { scenario, daemon, state } = await setupAuditFleetScenario(
    page,
    testInfo,
  );
  await openPrWatchesPage(page, scenario, daemon, false);

  const fleetBar = page.getByTestId('autofix-pr-fleet-bar');
  await expect(fleetBar).toBeVisible();
  await expect(
    fleetBar.getByTestId('watch-fleet-auditing-count'),
  ).toContainText('Auditing 2');
  await expect(
    fleetBar.getByTestId('watch-fleet-filter-auditing'),
  ).toContainText('2');
  // Only PR #401 (clean) is Ready to Merge; #402 (open_ended), #403 (findings_dispatched), #404 (adversarial) are blocked.
  await expect(
    fleetBar.getByTestId('watch-fleet-filter-ready_to_merge'),
  ).toContainText('1');

  const pageView = page.getByTestId('pr-watches-page');
  await expect(
    pageView
      .locator('[data-pr-link="github.com/acme/widgets#401"]')
      .getByTestId('autofix-audit-phase-badge'),
  ).toHaveText('Audited ✓');
  await expect(
    pageView
      .locator('[data-pr-link="github.com/acme/widgets#403"]')
      .getByTestId('autofix-audit-phase-badge'),
  ).toHaveText('Audit Findings');
  await expect(
    pageView
      .locator('[data-pr-link="github.com/acme/widgets#403"]')
      .getByTestId('autofix-audit-findings-summary'),
  ).toContainText('Missing fail-closed guard');

  // Filter to Auditing -> shows #402 (Open-ended 1/2 + collision) and #404 (Adversarial Audit).
  await fleetBar.getByTestId('watch-fleet-filter-auditing').click();
  await expect(pageView.locator('[data-pr-link]')).toHaveCount(2);

  const card402 = pageView.locator(
    '[data-pr-link="github.com/acme/widgets#402"]',
  );
  await expect(card402.getByTestId('autofix-audit-phase-badge')).toHaveText(
    'Auditing (Open-ended 1/2)',
  );
  await expect(card402.getByTestId('autofix-audit-model-tag')).toHaveText(
    'deepseek-v4.1-flash-1217 · max',
  );
  await expect(card402.getByTestId('autofix-audit-collision-badge')).toHaveText(
    'Shared files: 2 (2 PRs)',
  );

  const card404 = pageView.locator(
    '[data-pr-link="github.com/acme/widgets#404"]',
  );
  await expect(card404.getByTestId('autofix-audit-phase-badge')).toHaveText(
    'Adversarial Audit',
  );
  await expect(card404.getByTestId('autofix-audit-model-tag')).toHaveText(
    'qwen3.6-plus · high',
  );

  // Trigger Re-audit on PR #402.
  const getsBefore = state.fleetGets;
  await card402.getByTestId('autofix-audit-reaudit-btn').click();
  await expect.poll(() => state.auditPosts.length).toBe(1);
  expect(state.auditPosts[0]).toEqual({
    sessionId: 'sess-402',
    prKey: 'github.com/acme/widgets#402',
    workspaceId: 'ws-main',
    workspaceCwd: '/workspace/acme-widgets',
    force: true,
  });
  await expect(fleetBar.getByTestId('watch-fleet-notice')).toContainText(
    'Post-fix audit started.',
  );
  await expect.poll(() => state.fleetGets).toBeGreaterThan(getsBefore);

  // Clicking Audit session opens the dedicated audit session.
  await card402.getByTestId('autofix-audit-open-session').click();
  await expect(page).toHaveURL(/\/session\/audit-sess-402/);

  expect(errors).toEqual([]);
});

test('mobile viewport renders >= 44px Re-audit touch target with zero horizontal overflow', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  await page.setViewportSize({ width: 390, height: 844 });
  const { scenario, daemon } = await setupAuditFleetScenario(page, testInfo);
  await openPrWatchesPage(page, scenario, daemon, true);

  const reauditButtons = page.getByTestId('autofix-audit-reaudit-btn');
  await expect(reauditButtons.first()).toBeVisible();
  const count = await reauditButtons.count();
  expect(count).toBe(4);

  for (let i = 0; i < count; i += 1) {
    const btn = reauditButtons.nth(i);
    await btn.scrollIntoViewIfNeeded();
    const box = await btn.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThanOrEqual(43.5);
    expect(box!.width).toBeGreaterThanOrEqual(43.5);
  }

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  expect(errors).toEqual([]);
});

test('legacy Slice 3 daemon and 501 audit_disabled degrade silently with zero console errors @smoke', async ({
  page,
}, testInfo) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 800 });

  // Sub-case A: Legacy Slice 3 daemon omits auditing/auditStates -> Re-audit hidden immediately, 0 POSTs, 0 console errors.
  const armA = await setupAuditFleetScenario(page, testInfo, {
    legacySlice3: true,
  });
  await openPrWatchesPage(page, armA.scenario, armA.daemon, false);
  await expect(page.getByTestId('autofix-pr-fleet-bar')).toBeVisible();
  await expect(page.getByTestId('autofix-audit-reaudit-btn')).toHaveCount(0);
  await expect(page.getByTestId('autofix-pr-audit-badge')).toHaveCount(0);
  expect(armA.state.auditPosts).toHaveLength(0);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);

  // Sub-case B: Daemon reports auditStates but POST /autofix-pr/fleet/audit returns 501 -> silent hide.
  const armB = await setupAuditFleetScenario(page, testInfo, {
    auditPostStatus: 501,
  });
  await openPrWatchesPage(page, armB.scenario, armB.daemon, false);
  const firstReaudit = page.getByTestId('autofix-audit-reaudit-btn').first();
  await expect(firstReaudit).toBeVisible();
  await firstReaudit.click();
  await expect(page.getByTestId('autofix-audit-reaudit-btn')).toHaveCount(0);
  await expect(page.getByTestId('watch-fleet-notice')).toHaveText('');
  expect(pageErrors).toEqual([]);
  expect(
    consoleErrors.filter(
      (line) => !line.includes('status of 501 (Not Implemented)'),
    ),
  ).toEqual([]);
});
