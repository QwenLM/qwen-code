import { expect, test, type Page } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/21419';

const LONG_BOT_COMMENT = [
  'Thanks for the PR!',
  '',
  'Template looks good.',
  '',
  'Problem: observed, not theoretical — the three exact-object assertions in the decision failure suite compare whole result objects, while production attaches an optional `binary` diagnostic whenever `resolveGhBinary` resolves outside PATH.',
  '',
  'Line 6: verified fallback resolution on self-hosted Linux runners.',
  'Line 7: verified fallback resolution on macOS Homebrew hosts.',
  'Line 8: verified zero regressions on PATH-only hosts.',
  'Line 9: confirmed assertion diff matches author before/after.',
  'Line 10: confirmed test-only scope with zero production lines changed.',
  'Line 11: FINAL_EXPANDED_SENTINEL_LINE verified across all 283 tests.',
].join('\n');

async function setupPrPanelScenario(
  page: Page,
  baseURL: string,
  options: { width: number; height: number },
) {
  await page.setViewportSize(options);
  const sessionId = 'pr-right-panel-e2e';
  const workspaceCwd = '/tmp/pr-right-panel';
  const promptId = `${sessionId}########1`;
  const observedAt = '2026-12-19T12:00:00Z';

  const scenario = createWebShellDaemonScenario({
    sessionId,
    workspaceCwd,
    events: [
      userTextEvent('评审 PR 21419 发布评论', { sessionId, promptId, id: 1 }),
      assistantTextEvent(
        `已完成 PR [#21419](${PR_URL}) 评审并发布评论。\n\n结论：未发现阻塞问题。`,
        { sessionId, id: 2 },
      ),
      turnCompleteEvent(promptId, { sessionId, id: 3 }),
    ],
    sessions: [
      {
        sessionId,
        workspaceCwd,
        displayName: '评审 PR 21419 发布评论',
        updatedAt: observedAt,
        clientCount: 1,
        hasActivePrompt: false,
        prs: [
          {
            number: 21419,
            url: PR_URL,
            state: 'open',
            activity: {
              observedAt,
              headSha: HEAD_SHA,
              mergeable: 'mergeable',
            },
          },
        ],
      },
    ],
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'workspace_github_prs',
        'workspace_github_pr_files',
        'workspace_github_pr_decision',
        'workspace_github_pr_actions',
        'workspace_github_pr_discussion',
      ],
    },
  });

  const daemon = await installMockDaemon(page, scenario, { baseURL });

  const hits = {
    decision: [] as string[],
    discussion: [] as string[],
    files: [] as string[],
    commentsPost: [] as Array<{ url: string; body: Record<string, unknown> }>,
  };

  await page.route('**/github/prs/21419/decision*', async (route) => {
    hits.decision.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        v: 1,
        workspaceCwd,
        fetchedAt: Date.parse(observedAt),
        decision: {
          viewerPermission: 'maintain',
          viewerLogin: 'wenshao',
          viewerCanMergeAsAdmin: false,
          number: 21419,
          url: PR_URL,
          title: 'test(core): tolerate the fallback binary field',
          state: 'open',
          isDraft: false,
          author: 'wenshao',
          headSha: HEAD_SHA,
          headRefName: 'test/fallback-binary',
          baseRefName: 'main',
          isCrossRepository: false,
          additions: 11,
          deletions: 7,
          changedFiles: 1,
          updatedAt: observedAt,
          labels: [{ name: 'tests', color: '0e8a16' }],
          mergeable: 'mergeable',
          mergeStateStatus: 'clean',
          allowedMergeMethods: ['squash', 'merge'],
          autoMergeAllowed: true,
          autoMergeRequest: null,
          checks: {
            overall: 'passing',
            passingCount: 12,
            failingCount: 0,
            pendingCount: 0,
            skippedCount: 0,
            totalCount: 12,
            items: [
              {
                name: 'Linux Unit Tests',
                status: 'passing',
                conclusion: 'SUCCESS',
                workflowName: 'CI',
                detailsUrl:
                  'https://github.com/QwenLM/qwen-code/actions/runs/1/job/2',
                isRerunnableActionsRun: false,
              },
            ],
            truncated: false,
          },
          reviewDecision: 'approved',
          approvedBy: ['reviewer-a'],
          approvedByTotal: 1,
          blockingReviews: [],
          blockingReviewsTruncated: false,
          unresolvedReviewThreads: 1,
          bodyExcerpt: 'Make failure suite host-layout independent.',
          recentComments: [],
        },
        automationReports: [
          {
            id: 'verify-bot',
            name: 'Sandboxed Verify',
            source: 'bot_comment',
            status: 'passed',
            rawStatus: 'passed',
            verdict: 'merge-ready',
            summary: 'All 283 tests passed cleanly on Linux and macOS.',
            headSha: HEAD_SHA,
            currentHeadSha: HEAD_SHA,
            isStale: false,
            url: `${PR_URL}#issuecomment-501`,
          },
        ],
      }),
    });
  });

  await page.route('**/github/prs/21419/discussion*', async (route) => {
    hits.discussion.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        v: 1,
        workspaceCwd,
        fetchedAt: Date.parse(observedAt),
        discussion: {
          number: 21419,
          url: PR_URL,
          title: 'test(core): tolerate the fallback binary field',
          author: 'wenshao',
          createdAt: '2026-12-19T11:00:00Z',
          updatedAt: observedAt,
          headSha: HEAD_SHA,
          body: 'Makes the three decision failure tests tolerate optional `binary` diagnostic metadata.',
          comments: [
            {
              id: 'ic-501',
              kind: 'issue_comment',
              author: 'qwen-code-review-bot',
              createdAt: '2026-12-19T11:05:00Z',
              body: LONG_BOT_COMMENT,
              url: `${PR_URL}#issuecomment-501`,
            },
          ],
          commentsHasMore: false,
          reviewThreads: [
            {
              id: 'rt-1',
              isResolved: false,
              isOutdated: false,
              path: 'packages/core/src/utils/github-pr-decision.test.ts',
              line: 42,
              diffSide: 'RIGHT',
              comments: [
                {
                  id: 'rtc-1',
                  author: 'maintainer-b',
                  createdAt: '2026-12-19T11:10:00Z',
                  body: 'Could we also assert `binary` is omitted when resolved from PATH?',
                  url: `${PR_URL}#discussion_r901`,
                },
              ],
            },
          ],
        },
      }),
    });
  });

  await page.route('**/github/prs/21419/comments*', async (route) => {
    const payload = route.request().postDataJSON() as Record<string, unknown>;
    hits.commentsPost.push({ url: route.request().url(), body: payload });
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        v: 1,
        workspaceCwd,
        prNumber: 21419,
        comment: {
          id: 'ic-new-1',
          author: 'wenshao',
          createdAt: '2026-12-19T12:01:00Z',
          body: String(payload['body'] ?? ''),
          url: `${PR_URL}#issuecomment-999`,
        },
      }),
    });
  });

  await page.route('**/github/prs/21419/files*', async (route) => {
    hits.files.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        available: true,
        number: 21419,
        headSha: HEAD_SHA,
        additions: 11,
        deletions: 7,
        files: [
          {
            path: 'packages/core/src/utils/github-pr-decision.test.ts',
            additions: 11,
            deletions: 7,
          },
        ],
        hiddenCount: 0,
      }),
    });
  });

  await page.goto(`/session/${sessionId}?lang=en`);
  await expect(page.getByText('结论：未发现阻塞问题。').first()).toBeVisible();
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 3 }));

  return { daemon, hits };
}

test('opens PR in docked right panel from chat link, expands comments, adds to chat, comments inline, and lazy-loads Changes', async ({
  page,
}, testInfo) => {
  const { hits } = await setupPrPanelScenario(
    page,
    String(testInfo.project.use.baseURL),
    { width: 1440, height: 900 },
  );

  // Zero prefetch before clicking the PR link.
  expect(hits.decision).toHaveLength(0);
  expect(hits.discussion).toHaveLength(0);
  expect(hits.files).toHaveLength(0);

  // Click the PR link inside the assistant message.
  await page
    .getByTestId('chat-surface')
    .getByRole('link', { name: '#21419', exact: true })
    .click();

  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('pr-panel-title')).toContainText(
    'test(core): tolerate the fallback binary field',
  );
  await expect(panel.getByTestId('pr-panel-automation-reports')).toContainText(
    'merge-ready',
  );

  // Files must not have been fetched while on Summary.
  expect(hits.decision.length).toBeGreaterThanOrEqual(1);
  expect(hits.discussion.length).toBeGreaterThanOrEqual(1);
  expect(hits.files).toHaveLength(0);

  // Long bot comment is clamped with Expand toggle.
  const expandBtn = panel.getByTestId('pr-discussion-expand-ic-501');
  await expect(expandBtn).toBeVisible();
  await expandBtn.click();
  await expect(panel).toContainText('FINAL_EXPANDED_SENTINEL_LINE');

  // Unresolved review thread is visible.
  await expect(panel).toContainText(
    'Could we also assert binary is omitted when resolved from PATH?',
  );

  // Add to chat inserts a bounded quote into the composer without leaving the session.
  await panel.getByTestId('pr-discussion-add-to-chat-ic-501').click();
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await expect(editor).toContainText('PR #21419 — @qwen-code-review-bot');

  // Inline comment submission posts to /comments and appends immediately.
  const commentBox = panel.getByTestId('pr-discussion-composer-input');
  await commentBox.fill('Verified locally, merging shortly.');
  await panel.getByTestId('pr-discussion-composer-submit').click();
  await expect(panel).toContainText('Verified locally, merging shortly.');
  expect(hits.commentsPost).toHaveLength(1);
  expect(hits.commentsPost[0]?.body).toEqual({
    body: 'Verified locally, merging shortly.',
  });
  expect(hits.commentsPost[0]?.url).toContain('repo=QwenLM%2Fqwen-code');

  // Switch to Changes tab lazily fetches /files with repo selector.
  await panel.getByTestId('pr-panel-tab-changes').click();
  await expect(panel.getByTestId('pr-panel-files-list')).toContainText(
    'packages/core/src/utils/github-pr-decision.test.ts',
  );
  expect(hits.files.length).toBeGreaterThanOrEqual(1);
  expect(hits.files[0]).toContain('repo=QwenLM%2Fqwen-code');
});

test('opens PR right panel from chat link on mobile and closes drawer cleanly on Add to chat', async ({
  page,
}, testInfo) => {
  await setupPrPanelScenario(page, String(testInfo.project.use.baseURL), {
    width: 390,
    height: 844,
  });

  // Click PR link in chat on mobile viewport -> opens right-panel drawer.
  await page
    .getByTestId('chat-surface')
    .getByRole('link', { name: '#21419', exact: true })
    .click();
  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('pr-panel-title')).toContainText(
    'test(core): tolerate the fallback binary field',
  );

  // No horizontal overflow at 390px.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);

  // Tapping Add to chat closes the mobile drawer and populates the composer.
  await panel.getByTestId('pr-discussion-add-to-chat-ic-501').click();
  await expect(panel).toBeHidden();
  const composerText = await page.evaluate(() => {
    const cm = document.querySelector(
      '[data-web-shell-composer-editor] .cm-content',
    );
    if (cm) return cm.textContent ?? '';
    const ta = document.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor] textarea',
    );
    return ta?.value ?? '';
  });
  expect(composerText).toContain('PR #21419 — @qwen-code-review-bot');
});

test('opens PR right panel from session header PR popover entry on desktop', async ({
  page,
}, testInfo) => {
  await setupPrPanelScenario(page, String(testInfo.project.use.baseURL), {
    width: 1440,
    height: 900,
  });

  await page.locator('[data-web-shell-sidebar-collapse]').click();
  await page.locator('[data-web-shell-session-pr-summary]').click();
  await page.locator('[data-web-shell-session-pr-open-panel="21419"]').click();

  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('pr-panel-title')).toContainText(
    'test(core): tolerate the fallback binary field',
  );
});
