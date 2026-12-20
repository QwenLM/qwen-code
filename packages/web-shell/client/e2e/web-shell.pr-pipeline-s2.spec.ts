/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from './utils/test';
import type {
  DaemonGitHubPullRequest,
  DaemonSessionPrActivity,
} from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const HEAD_1 = '1111111111111111111111111111111111111111';
const HEAD_2 = '2222222222222222222222222222222222222222';
const HEAD_3 = '3333333333333333333333333333333333333333';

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
  'workspace_github_prs',
  'workspace_github_prs_refresh',
];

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
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

function makeActivity(
  now: string,
  headSha: string,
  extra: Partial<DaemonSessionPrActivity> = {},
): DaemonSessionPrActivity {
  return {
    observedAt: now,
    headSha,
    isDraft: false,
    reviewDecision: 'approved',
    checks: 'passing',
    commentsObservedAt: now,
    mergeable: 'mergeable',
    ...extra,
  };
}

function fleetCapabilities(cwd: string) {
  return {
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
  };
}

test('Watch rows prefer fresh /pr-links verification over stale session cache @smoke', async ({
  page,
}, testInfo: TestInfo) => {
  const pageErrors: Error[] = [];
  page.on('pageerror', (err) => pageErrors.push(err));
  const cwd = '/workspace/acme-widgets';
  const now = new Date().toISOString();
  const staleAt = new Date(Date.parse(now) - 60_000).toISOString();
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    capabilities: fleetCapabilities(cwd),
  });
  scenario.sessions[0]!.displayName = 'Stale cache #904';
  scenario.sessions[0]!.prs = [
    {
      number: 904,
      url: 'https://github.com/acme/widgets/pull/904',
      state: 'open',
      activity: makeActivity(staleAt, HEAD_1),
    },
  ];
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const watches = [
    {
      pr: 904,
      repo: 'acme/widgets',
      host: 'github.com',
      url: 'https://github.com/acme/widgets/pull/904',
      headRefName: 'feat/904',
      headSha: HEAD_1,
      session: scenario.sessionId,
      lastCheck: now,
      watch: { every: 2, reply: true, instructions: '', task: 'task-904' },
      needsHuman: [],
    },
  ];
  for (const pattern of [
    /\/autofix-pr\/watches(?:\?.*)?$/,
    /\/workspaces\/[^/]+\/autofix-pr\/watches(?:\?.*)?$/,
  ]) {
    await page.route(pattern, (route) =>
      route.fulfill({ json: { available: true, root: cwd, watches } }),
    );
  }
  await page.route(/\/autofix-pr\/fleet(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        paused: false,
        maxConcurrent: 2,
        activeCount: 0,
        queuedCount: 0,
        items: [],
      },
    }),
  );
  await page.route(/\/workspaces\/[^/]+\/pr-links(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        partial: false,
        links: [
          {
            url: 'https://github.com/acme/widgets/pull/904',
            sessionId: scenario.sessionId,
            kind: 'binding',
            role: 'fix',
            activity: makeActivity(now, HEAD_1, {
              verification: {
                status: 'failed',
                headSha: HEAD_1.slice(0, 7),
                updatedAt: now,
              },
            }),
          },
        ],
      },
    }),
  );
  await gotoSession(page, scenario, daemon);
  await page
    .getByRole('button', { name: /PR watches/ })
    .first()
    .click();
  const watchesPage = page.getByTestId('pr-watches-page');
  await expect(watchesPage).toBeVisible();
  await watchesPage.getByTestId('watch-fleet-filter-needs_human').click();
  const row904 = watchesPage
    .getByTestId('watch-compact-row')
    .filter({ hasText: '#904' });
  await expect(row904).toContainText('Verification failed');
  await expect(row904.getByTestId('watch-fleet-row-merge')).toHaveCount(0);
  await expect(watchesPage.getByTestId('watch-fleet-batch-merge')).toHaveCount(
    0,
  );
  expect(pageErrors).toEqual([]);
});

test('Watch Fleet surfaces verification-failed PRs as Needs Human and runs confirmed sequential batch merge with HEAD SHA guard and retry @smoke', async ({
  page,
}, testInfo: TestInfo) => {
  const pageErrors: Error[] = [];
  page.on('pageerror', (err) => pageErrors.push(err));

  const cwd = '/workspace/acme-widgets';
  const now = new Date().toISOString();
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    capabilities: fleetCapabilities(cwd),
  });
  const makePr = (
    prNumber: number,
    headSha: string,
    extra: Partial<DaemonSessionPrActivity> = {},
  ) => ({
    number: prNumber,
    url: `https://github.com/acme/widgets/pull/${prNumber}`,
    state: 'open' as const,
    activity: makeActivity(now, headSha, extra),
  });
  const makeSession = (
    sessionId: string,
    displayName: string,
    pr: ReturnType<typeof makePr>,
  ) => ({
    sessionId,
    displayName,
    workspaceCwd: cwd,
    createdAt: now,
    updatedAt: now,
    prs: [pr],
  });

  scenario.sessions[0]!.displayName = 'Ready PR #901';
  scenario.sessions[0]!.prs = [makePr(901, HEAD_1)];
  scenario.sessions.push(
    makeSession('sess-902', 'Ready PR #902', makePr(902, HEAD_2)),
    makeSession(
      'sess-903',
      'Verify Failed PR #903',
      makePr(903, HEAD_3, {
        verification: {
          status: 'failed',
          headSha: HEAD_3.slice(0, 7).toUpperCase(),
          updatedAt: now,
        },
      }),
    ),
  );

  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  for (const pattern of [
    /\/autofix-pr\/watches(?:\?.*)?$/,
    /\/workspaces\/[^/]+\/autofix-pr\/watches(?:\?.*)?$/,
  ]) {
    await page.route(pattern, (route) =>
      route.fulfill({ json: { available: true, root: cwd, watches: [] } }),
    );
  }
  await page.route(/\/workspaces\/[^/]+\/pr-links(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        partial: false,
        links: scenario.sessions.flatMap((s) =>
          (s.prs ?? []).map((pr) => ({
            url: pr.url,
            sessionId: s.sessionId,
            kind: 'binding',
            role: 'fix',
            cwd,
            activity: {
              observedAt: pr.activity?.observedAt,
              checks: pr.activity?.checks,
              mergeable: pr.activity?.mergeable,
            },
          })),
        ),
      },
    }),
  );

  let fleetGets = 0;
  await page.route(/\/autofix-pr\/fleet(?:\?.*)?$/, (route) => {
    fleetGets += 1;
    return route.fulfill({
      json: {
        v: 1,
        paused: false,
        maxConcurrent: 2,
        activeCount: 0,
        queuedCount: 0,
        items: [],
      },
    });
  });

  const mergePosts: Array<{
    pr: number;
    method: string;
    expectedHeadSha: string;
    repo: string | null;
  }> = [];
  let pr902Attempts = 0;
  await page.route(
    /\/workspaces\/[^/]+\/github\/prs\/(\d+)\/merge-info(?:\?.*)?$/,
    (route) => {
      const reqUrl = new URL(route.request().url());
      expect(reqUrl.searchParams.get('repo')).toBeTruthy();
      const pr = Number(reqUrl.pathname.match(/\/prs\/(\d+)\//)?.[1] ?? 0);
      if (pr === 902) pr902Attempts += 1;
      const headSha =
        pr === 901
          ? HEAD_1
          : pr === 902
            ? pr902Attempts === 1
              ? 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
              : HEAD_2
            : HEAD_3;
      return route.fulfill({
        json: {
          prNumber: pr,
          title: `PR #${pr}`,
          state: 'open',
          isDraft: false,
          headSha,
          headRefName: `feat/${pr}`,
          mergeable: 'mergeable',
          mergeStateStatus: 'clean',
          allowedMergeMethods: ['squash', 'merge', 'rebase'],
          autoMergeAllowed: true,
          autoMergeRequest: null,
        },
      });
    },
  );
  await page.route(
    /\/workspaces\/[^/]+\/github\/prs\/(\d+)\/merge(?:\?.*)?$/,
    (route) => {
      const reqUrl = new URL(route.request().url());
      const pr = Number(reqUrl.pathname.match(/\/prs\/(\d+)\//)?.[1] ?? 0);
      const body = (route.request().postDataJSON() ?? {}) as Record<
        string,
        string
      >;
      mergePosts.push({
        pr,
        method: body['method'] ?? '',
        expectedHeadSha: body['expectedHeadSha'] ?? '',
        repo: reqUrl.searchParams.get('repo'),
      });
      return route.fulfill({
        json: {
          merged: true,
          method: body['method'] ?? 'squash',
          sha: `merged-${pr}`,
          message: 'Pull Request successfully merged',
        },
      });
    },
  );

  await gotoSession(page, scenario, daemon);
  await page
    .getByRole('button', { name: /PR watches/ })
    .first()
    .click();
  await expect(page.getByTestId('pr-watches-page')).toBeVisible();

  // PR #903 with current-head verification failure is routed to Needs Human, not Ready to Merge.
  const watchesPage = page.getByTestId('pr-watches-page');
  await watchesPage.getByTestId('watch-fleet-filter-needs_human').click();
  const row903 = watchesPage.getByRole('link', {
    name: 'github.com/acme/widgets#903',
    exact: true,
  });
  await expect(row903).toBeVisible();
  await expect(
    watchesPage.getByTestId('watch-compact-row').filter({ hasText: '#903' }),
  ).toContainText('Verification failed');
  await watchesPage.getByRole('button', { name: /Expand .*#903/ }).click();
  await expect(
    watchesPage.getByTestId('watch-fleet-badge-verification-failed'),
  ).toBeVisible();

  // Ready to Merge contains only #901 & #902 and exposes row-level Merge + toolbar Batch merge (2).
  await page.getByTestId('watch-fleet-filter-ready_to_merge').click();
  await expect(page.getByTestId('watch-fleet-row-merge')).toHaveCount(2);
  const batchBtn = page.getByTestId('watch-fleet-batch-merge');
  await expect(batchBtn).toHaveText('Batch merge (2)');
  await batchBtn.click();

  await expect(
    page.getByTestId('watch-fleet-batch-merge-dialog'),
  ).toBeVisible();
  expect(mergePosts).toHaveLength(0);

  // Switch method to merge commit and confirm.
  await page.getByTestId('batch-merge-method-merge').click();
  await page.getByTestId('batch-merge-confirm').click();

  // #901 merges cleanly; #902 fails closed on HEAD SHA mismatch without calling POST /merge.
  await expect(page.getByTestId('batch-merge-item-901')).toHaveAttribute(
    'data-status',
    'merged',
  );
  await expect(page.getByTestId('batch-merge-item-902')).toHaveAttribute(
    'data-status',
    'failed',
  );
  await expect(page.getByTestId('batch-merge-reason-902')).toContainText(
    'HEAD SHA changed',
  );
  expect(mergePosts).toEqual([
    {
      pr: 901,
      method: 'merge',
      expectedHeadSha: HEAD_1,
      repo: 'github.com/acme/widgets',
    },
  ]);

  // Retry failed retries only #902 and succeeds once HEAD matches.
  await page.getByTestId('batch-merge-retry-failed').click();
  await expect(page.getByTestId('batch-merge-item-902')).toHaveAttribute(
    'data-status',
    'merged',
  );
  expect(mergePosts.map((post) => post.pr)).toEqual([901, 902]);
  expect(mergePosts[1]).toEqual({
    pr: 902,
    method: 'merge',
    expectedHeadSha: HEAD_2,
    repo: 'github.com/acme/widgets',
  });

  const getsBeforeClose = fleetGets;
  await page.getByTestId('batch-merge-close').click();
  await expect(page.getByTestId('watch-fleet-batch-merge-dialog')).toHaveCount(
    0,
  );
  await expect.poll(() => fleetGets).toBeGreaterThan(getsBeforeClose);
  expect(pageErrors).toEqual([]);
});

test('GitHub PRs panel enriches conflicts and verification failures into Needs attention and isolates Ready to merge @smoke', async ({
  page,
}, testInfo: TestInfo) => {
  const pageErrors: Error[] = [];
  page.on('pageerror', (err) => pageErrors.push(err));

  const listPr = (
    number: number,
    headSha: string,
    extra: Partial<DaemonGitHubPullRequest> = {},
  ): DaemonGitHubPullRequest => ({
    number,
    title: `PR #${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    author: 'alice',
    headRefName: `feat/${number}`,
    headSha,
    mergeable: 'mergeable',
    state: 'open',
    reviewDecision: 'approved',
    checks: 'passing',
    updatedAt: 1_800_000_050,
    ...extra,
  });
  const now = new Date().toISOString();
  const shared = {
    observedAt: now,
    checks: 'passing' as const,
    mergeable: 'mergeable' as const,
  };
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: FEATURES },
    gitHubPrs: {
      v: 1,
      workspaceCwd: '/workspace',
      available: true,
      pullRequests: [
        listPr(601, HEAD_1, {
          headRefName: 'feat/clean',
          updatedAt: 1_800_000_300,
        }),
        listPr(602, HEAD_2, {
          headRefName: 'feat/conflict',
          mergeable: 'conflicting',
          updatedAt: 1_800_000_200,
        }),
        listPr(603, HEAD_3, {
          headRefName: 'feat/verify-fail',
          updatedAt: 1_800_000_100,
        }),
        listPr(604, '4444444444444444444444444444444444444444', {
          headRefName: 'feat/unbound-verify-fail',
          updatedAt: 1_800_000_050,
          verification: {
            status: 'failed',
            headSha: '4444444',
            updatedAt: now,
          },
        }),
      ],
    },
  });
  scenario.sessions[0]!.prs = [
    {
      number: 603,
      url: 'https://github.com/o/r/pull/603',
      state: 'open',
      activity: {
        ...shared,
        headSha: HEAD_3,
        verification: {
          status: 'failed',
          headSha: HEAD_3.slice(0, 7),
          updatedAt: now,
        },
      },
    },
  ];

  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // Mirror stripped legacy /pr-links payload sharing identical observedAt with session summary.
  await page.route(/\/workspaces\/[^/]+\/pr-links(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        partial: false,
        links: [
          {
            url: 'https://github.com/o/r/pull/603',
            sessionId: scenario.sessionId,
            kind: 'binding',
            role: 'fix',
            activity: shared,
          },
        ],
      },
    }),
  );

  await gotoSession(page, scenario, daemon);

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type('/prs');
  await page.locator('[data-web-shell-composer-submit]').click();

  await expect(page.getByTestId('github-pr-row-601')).toBeVisible();
  await expect(page.getByTestId('github-pr-conflict-badge-602')).toBeVisible();
  await expect(
    page.getByTestId('github-pr-verification-failed-badge-603'),
  ).toBeVisible();
  await expect(
    page.getByTestId('github-pr-verification-failed-badge-604'),
  ).toBeVisible();

  await page.getByTestId('github-prs-filter-ready_to_merge').click();
  await expect(page.getByTestId('github-pr-row-601')).toBeVisible();
  await expect(page.getByTestId('github-pr-row-602')).toHaveCount(0);
  await expect(page.getByTestId('github-pr-row-603')).toHaveCount(0);
  await expect(page.getByTestId('github-pr-row-604')).toHaveCount(0);

  await page.getByTestId('github-prs-filter-attention').click();
  await expect(page.getByTestId('github-pr-row-602')).toBeVisible();
  await expect(page.getByTestId('github-pr-row-603')).toBeVisible();
  await expect(page.getByTestId('github-pr-row-604')).toBeVisible();
  await expect(page.getByTestId('github-pr-row-601')).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});
