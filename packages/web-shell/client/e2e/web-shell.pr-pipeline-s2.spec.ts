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

test('Watch Fleet surfaces verification-failed PRs as Needs Human and runs confirmed sequential batch merge with HEAD SHA guard and retry @smoke', async ({
  page,
}, testInfo: TestInfo) => {
  const pageErrors: Error[] = [];
  page.on('pageerror', (err) => pageErrors.push(err));

  const cwd = '/workspace/acme-widgets';
  const now = new Date().toISOString();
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
  scenario.sessions[0]!.displayName = 'Ready PR #901';
  scenario.sessions[0]!.prs = [
    {
      number: 901,
      url: 'https://github.com/acme/widgets/pull/901',
      state: 'open',
      activity: {
        observedAt: now,
        headSha: HEAD_1,
        isDraft: false,
        reviewDecision: 'approved',
        checks: 'passing',
        commentsObservedAt: now,
        mergeable: 'mergeable',
      },
    },
  ];
  scenario.sessions.push(
    {
      sessionId: 'sess-902',
      displayName: 'Ready PR #902',
      workspaceCwd: cwd,
      createdAt: now,
      updatedAt: now,
      prs: [
        {
          number: 902,
          url: 'https://github.com/acme/widgets/pull/902',
          state: 'open',
          activity: {
            observedAt: now,
            headSha: HEAD_2,
            isDraft: false,
            reviewDecision: 'approved',
            checks: 'passing',
            commentsObservedAt: now,
            mergeable: 'mergeable',
          },
        },
      ],
    },
    {
      sessionId: 'sess-903',
      displayName: 'Verify Failed PR #903',
      workspaceCwd: cwd,
      createdAt: now,
      updatedAt: now,
      prs: [
        {
          number: 903,
          url: 'https://github.com/acme/widgets/pull/903',
          state: 'open',
          activity: {
            observedAt: now,
            headSha: HEAD_3,
            isDraft: false,
            reviewDecision: 'approved',
            checks: 'passing',
            commentsObservedAt: now,
            mergeable: 'mergeable',
            verification: {
              status: 'failed',
              headSha: HEAD_3.slice(0, 7).toUpperCase(),
              updatedAt: now,
            },
          },
        },
      ],
    },
  );

  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.route(/\/autofix-pr\/watches(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { available: true, root: cwd, watches: [] } }),
  );
  await page.route(
    /\/workspaces\/[^/]+\/autofix-pr\/watches(?:\?.*)?$/,
    (route) =>
      route.fulfill({ json: { available: true, root: cwd, watches: [] } }),
  );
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
          baseRefName: 'main',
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
  expect(mergePosts).toEqual([
    {
      pr: 901,
      method: 'merge',
      expectedHeadSha: HEAD_1,
      repo: 'github.com/acme/widgets',
    },
    {
      pr: 902,
      method: 'merge',
      expectedHeadSha: HEAD_2,
      repo: 'github.com/acme/widgets',
    },
  ]);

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

  const now = new Date().toISOString();
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: FEATURES },
    gitHubPrs: {
      v: 1,
      workspaceCwd: '/workspace',
      available: true,
      pullRequests: [
        {
          number: 601,
          title: 'Clean mergeable PR',
          url: 'https://github.com/o/r/pull/601',
          author: 'alice',
          headRefName: 'feat/clean',
          baseRefName: 'main',
          headSha: HEAD_1,
          mergeable: 'mergeable',
          state: 'open',
          reviewDecision: 'approved',
          checks: 'passing',
          updatedAt: 1_800_000_300,
        },
        {
          number: 602,
          title: 'Conflicting PR',
          url: 'https://github.com/o/r/pull/602',
          author: 'bob',
          headRefName: 'feat/conflict',
          baseRefName: 'main',
          headSha: HEAD_2,
          mergeable: 'conflicting',
          state: 'open',
          reviewDecision: 'approved',
          checks: 'passing',
          updatedAt: 1_800_000_200,
        },
        {
          number: 603,
          title: 'Verification failed PR (session-linked, equal-ts tie)',
          url: 'https://github.com/o/r/pull/603',
          author: 'carol',
          headRefName: 'feat/verify-fail',
          baseRefName: 'main',
          headSha: HEAD_3,
          mergeable: 'mergeable',
          state: 'open',
          reviewDecision: 'approved',
          checks: 'passing',
          updatedAt: 1_800_000_100,
        },
        {
          number: 604,
          title: 'Unbound PR enriched from watch store',
          url: 'https://github.com/o/r/pull/604',
          author: 'dave',
          headRefName: 'feat/unbound-verify-fail',
          baseRefName: 'main',
          headSha: '4444444444444444444444444444444444444444',
          mergeable: 'mergeable',
          state: 'open',
          reviewDecision: 'approved',
          checks: 'passing',
          updatedAt: 1_800_000_050,
          verification: {
            status: 'failed',
            headSha: '4444444',
            updatedAt: now,
          },
        },
      ],
    },
  });
  scenario.sessions[0]!.prs = [
    {
      number: 603,
      url: 'https://github.com/o/r/pull/603',
      state: 'open',
      activity: {
        observedAt: now,
        headSha: HEAD_3,
        checks: 'passing',
        mergeable: 'mergeable',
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
            activity: {
              observedAt: now,
              checks: 'passing',
              mergeable: 'mergeable',
            },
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
