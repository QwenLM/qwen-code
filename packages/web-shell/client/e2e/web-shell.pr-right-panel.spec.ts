import { expect, test, type Page } from '@playwright/test';
import {
  makeSampleDecisionResponse,
  makeSampleDiscussionResponse,
  makeSampleFilesPayload,
} from '../test/pr-panel-fixtures';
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
  'Thanks for the PR! Template looks good.',
  ...Array.from(
    { length: 10 },
    (_, i) => `Line ${i + 2}: verification detail.`,
  ),
  'Line 12: FINAL_EXPANDED_SENTINEL_LINE verified across all 283 tests.',
].join('\n');

async function setupPrPanelScenario(
  page: Page,
  baseURL: string,
  viewport: { width: number; height: number },
  extraQuery = '',
) {
  await page.setViewportSize(viewport);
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
            activity: { observedAt, headSha: HEAD_SHA, mergeable: 'mergeable' },
          },
        ],
      },
    ],
    capabilities: {
      features: `session_events session_source_metadata
        workspace_session_live_state workspace_session_metadata
        workspace_qualified_rest_core workspace_github_prs
        workspace_github_pr_files workspace_github_pr_decision
        workspace_github_pr_actions workspace_github_pr_discussion`
        .split(/\s+/)
        .filter(Boolean),
    },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const hits = {
    decision: [] as string[],
    discussion: [] as string[],
    files: [] as string[],
    commentsPost: [] as Array<{ url: string; body: Record<string, unknown> }>,
  };

  const fulfillJson = (
    route: Parameters<Parameters<Page['route']>[1]>[0],
    body: unknown,
    status = 200,
  ) =>
    route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });

  await page.route('**/github/prs/21419/decision*', async (route) => {
    hits.decision.push(route.request().url());
    await fulfillJson(
      route,
      makeSampleDecisionResponse(
        { workspaceCwd },
        {
          number: 21419,
          url: PR_URL,
          title: 'test(core): tolerate the fallback binary field',
          additions: 11,
          deletions: 7,
          changedFiles: 1,
        },
      ),
    );
  });
  await page.route('**/github/prs/21419/discussion*', async (route) => {
    hits.discussion.push(route.request().url());
    await fulfillJson(
      route,
      makeSampleDiscussionResponse({
        number: 21419,
        url: PR_URL,
        title: 'test(core): tolerate the fallback binary field',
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
      }),
    );
  });
  await page.route('**/github/prs/21419/comments*', async (route) => {
    const payload = route.request().postDataJSON() as Record<string, unknown>;
    hits.commentsPost.push({ url: route.request().url(), body: payload });
    await fulfillJson(
      route,
      {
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
      },
      201,
    );
  });
  await page.route('**/github/prs/21419/files*', async (route) => {
    hits.files.push(route.request().url());
    await fulfillJson(
      route,
      makeSampleFilesPayload({
        additions: 11,
        deletions: 7,
        files: [
          {
            path: 'packages/core/src/utils/github-pr-decision.test.ts',
            additions: 11,
            deletions: 7,
          },
        ],
      }),
    );
  });

  await page.goto(
    `/session/${sessionId}?lang=en${extraQuery ? `&${extraQuery}` : ''}`,
  );
  await expect(page.getByText('结论：未发现阻塞问题。').first()).toBeVisible();
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 3 }));
  return { daemon, hits };
}

const openPrFromChat = (page: Page) =>
  page
    .getByTestId('chat-surface')
    .getByRole('link', { name: '#21419', exact: true })
    .click();

test('opens PR in docked right panel from chat link, expands comments, adds to chat, comments inline, and lazy-loads Changes', async ({
  page,
}, testInfo) => {
  const { hits } = await setupPrPanelScenario(
    page,
    String(testInfo.project.use.baseURL),
    { width: 1440, height: 900 },
  );
  expect([
    hits.decision.length,
    hits.discussion.length,
    hits.files.length,
  ]).toEqual([0, 0, 0]);

  await openPrFromChat(page);
  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('pr-panel-title')).toContainText(
    'test(core): tolerate the fallback binary field',
  );
  await expect(panel.getByTestId('pr-panel-automation-reports')).toContainText(
    'merge-ready',
  );
  expect(hits.files).toHaveLength(0);

  await panel.getByTestId('pr-discussion-expand-ic-501').click();
  await expect(panel).toContainText('FINAL_EXPANDED_SENTINEL_LINE');
  await expect(panel).toContainText(
    'Could we also assert binary is omitted when resolved from PATH?',
  );

  await panel.getByTestId('pr-discussion-add-to-chat-ic-501').click();
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toContainText('PR #21419 — @qwen-code-review-bot');

  await panel
    .getByTestId('pr-discussion-composer-input')
    .fill('Verified locally, merging shortly.');
  await panel.getByTestId('pr-discussion-composer-submit').click();
  await expect(panel).toContainText('Verified locally, merging shortly.');
  expect(hits.commentsPost).toHaveLength(1);
  expect(hits.commentsPost[0]).toMatchObject({
    body: { body: 'Verified locally, merging shortly.' },
  });
  expect(hits.commentsPost[0]?.url).toContain(
    'repo=github.com%2FQwenLM%2Fqwen-code',
  );

  await panel.getByTestId('pr-panel-tab-changes').click();
  await expect(panel.getByTestId('pr-panel-files-list')).toContainText(
    'packages/core/src/utils/github-pr-decision.test.ts',
  );
  expect(hits.files[0]).toContain('repo=github.com%2FQwenLM%2Fqwen-code');
});

test('opens PR right panel on mobile with 0px overflow and closes drawer on Add to chat', async ({
  page,
}, testInfo) => {
  await setupPrPanelScenario(page, String(testInfo.project.use.baseURL), {
    width: 390,
    height: 844,
  });
  await openPrFromChat(page);
  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBeLessThanOrEqual(1);

  await panel.getByTestId('pr-discussion-add-to-chat-ic-501').click();
  await expect(panel).toBeHidden();
  // Touch hosts render a textarea carrying the attribute itself, while desktop
  // hosts render CodeMirror inside the marked container. Read whichever is
  // present so this case also holds under a touch device profile.
  await expect
    .poll(() =>
      page
        .locator('[data-web-shell-composer-editor]:visible')
        .evaluate((el) =>
          el instanceof HTMLTextAreaElement ? el.value : (el.textContent ?? ''),
        ),
    )
    .toContain('PR #21419 — @qwen-code-review-bot');
});

test('opens PR right panel from session header PR entry through the PR dialog', async ({
  page,
}, testInfo) => {
  await setupPrPanelScenario(page, String(testInfo.project.use.baseURL), {
    width: 1440,
    height: 900,
  });
  await page.locator('[data-web-shell-sidebar-collapse]').click();
  await page.locator('[data-web-shell-session-pr-summary]').click();
  // The header PR entry opens the PR dialog; its detail view carries the
  // "open in panel" action.
  await page.getByTestId('pr-detail-open-in-panel').click();
  await expect(page.getByTestId('pr-panel-view')).toBeVisible();
});

test('derives Add to chat leading break from text before the caret on CodeMirror', async ({
  page,
}, testInfo) => {
  const baseURL = String(testInfo.project.use.baseURL);

  await setupPrPanelScenario(page, baseURL, { width: 1440, height: 900 });
  const cmContent = page.locator(
    '[data-web-shell-composer-editor] .cm-content',
  );
  const readCodeMirrorText = () =>
    page
      .locator('[data-web-shell-composer-editor] .cm-line')
      .evaluateAll((lines) =>
        lines
          .map((line) => (line.textContent ?? '').replace(/\u200b/g, ''))
          .join('\n'),
      );

  // Draft is "line one\n" with caret parked at end of "line one" (before "\n").
  await cmContent.click();
  await page.keyboard.type('line one');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.press('ArrowLeft');
  await expect.poll(readCodeMirrorText).toBe('line one\n');

  await openPrFromChat(page);
  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();
  await panel.getByTestId('pr-discussion-add-to-chat-ic-501').click();

  await expect
    .poll(readCodeMirrorText)
    .toMatch(/^line one\nPR #21419 — @qwen-code-review-bot[\s\S]*\n\n\n$/);

  // Move caret to offset 0 (start of non-empty draft): no stray leading newline.
  await cmContent.click();
  await page.keyboard.press('ControlOrMeta+Home');
  await panel.getByTestId('pr-discussion-add-to-chat-ic-501').click();

  await expect
    .poll(readCodeMirrorText)
    .toMatch(
      /^PR #21419 — @qwen-code-review-bot[\s\S]*\n\nline one\nPR #21419 — @qwen-code-review-bot[\s\S]*\n\n\n$/,
    );
});

test('derives Add to chat leading break from text before the caret on touch textarea', async ({
  page,
}, testInfo) => {
  const baseURL = String(testInfo.project.use.baseURL);

  await setupPrPanelScenario(
    page,
    baseURL,
    { width: 390, height: 844 },
    'composer=textarea',
  );
  const textarea = page.locator(
    'textarea[data-web-shell-composer-editor]:visible',
  );
  await expect(textarea).toBeVisible();
  await textarea.fill('line one\n');
  await textarea.evaluate((el) => {
    (el as HTMLTextAreaElement).setSelectionRange(8, 8);
  });

  await openPrFromChat(page);
  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();
  await panel.getByTestId('pr-discussion-add-to-chat-ic-501').click();
  await expect(panel).toBeHidden();

  await expect
    .poll(() => textarea.inputValue())
    .toMatch(/^line one\nPR #21419 — @qwen-code-review-bot[\s\S]*\n\n\n$/);

  // Move caret to offset 0 (start of non-empty draft): no stray leading newline.
  await textarea.evaluate((el) => {
    (el as HTMLTextAreaElement).setSelectionRange(0, 0);
  });
  await openPrFromChat(page);
  await expect(panel).toBeVisible();
  await panel.getByTestId('pr-discussion-add-to-chat-ic-501').click();
  await expect(panel).toBeHidden();

  await expect
    .poll(() => textarea.inputValue())
    .toMatch(
      /^PR #21419 — @qwen-code-review-bot[\s\S]*\n\nline one\nPR #21419 — @qwen-code-review-bot[\s\S]*\n\n\n$/,
    );
});
