import { expect, test, type Page } from '@playwright/test';
import {
  makeSampleDecisionResponse,
  makeSampleDiscussionResponse,
  makeSampleFileDiffResponse,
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

const LONG_DIFF_LINE = `export const VERY_LONG_VERIFICATION_IDENTIFIER = '${'segment_'.repeat(32)}end';`;
const SAMPLE_FILE_PATH = 'packages/core/src/utils/github-pr-decision.test.ts';
const SAMPLE_PATCH = [
  '@@ -38,4 +38,6 @@ describe("fallback binary", () => {',
  '   const result = await fetchDecision();',
  '-  expect(result.binary).toBeUndefined();',
  '+  expect(result.binary ?? undefined).toBeUndefined();',
  `+  ${LONG_DIFF_LINE}`,
  '+  expect(result.ok).toBe(true);',
].join('\n');

async function setupPrPanelScenario(
  page: Page,
  baseURL: string,
  viewport: { width: number; height: number },
  extraQuery = '',
  options: {
    includeFileDiffCapability?: boolean;
    includeDiscussionActionsCapability?: boolean;
    holdReplyPosts?: boolean;
    holdCommentPosts?: boolean;
    holdResolutionPosts?: boolean;
  } = {},
) {
  const includeFileDiffCapability = options.includeFileDiffCapability ?? true;
  const includeDiscussionActionsCapability =
    options.includeDiscussionActionsCapability ?? true;
  const replyGates: Array<() => void> = [];
  const commentGates: Array<() => void> = [];
  const resolutionGates: Array<() => void> = [];
  let discussionThreadResolved = false;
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
        workspace_github_pr_actions workspace_github_pr_discussion
        ${includeDiscussionActionsCapability ? 'workspace_github_pr_discussion_actions' : ''}
        ${includeFileDiffCapability ? 'workspace_github_pr_file_diff' : ''}`
        .split(/\s+/)
        .filter(Boolean),
    },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const hits = {
    decision: [] as string[],
    discussion: [] as string[],
    files: [] as string[],
    fileDiff: [] as string[],
    commentsPost: [] as Array<{ url: string; body: Record<string, unknown> }>,
    threadRepliesPost: [] as Array<{
      url: string;
      body: Record<string, unknown>;
    }>,
    threadResolutionPost: [] as Array<{
      url: string;
      body: Record<string, unknown>;
    }>,
    reactionsPost: [] as Array<{ url: string; body: Record<string, unknown> }>,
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
        id: 'PR_21419',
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
            reactionGroups: [
              { content: 'THUMBS_UP', count: 1, viewerHasReacted: false },
            ],
          },
        ],
        commentsHasMore: false,
        reviewThreads: [
          {
            id: 'rt-1',
            isResolved: discussionThreadResolved,
            isOutdated: false,
            viewerCanReply: true,
            viewerCanResolve: !discussionThreadResolved,
            viewerCanUnresolve: discussionThreadResolved,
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
          {
            id: 'rt-2',
            isResolved: false,
            isOutdated: false,
            viewerCanReply: false,
            viewerCanResolve: false,
            viewerCanUnresolve: true,
            path: 'packages/core/src/utils/github-pr-decision.ts',
            line: 88,
            diffSide: 'RIGHT',
            comments: [
              {
                id: 'rtc-2',
                author: 'maintainer-c',
                createdAt: '2026-12-19T11:12:00Z',
                body: 'Read-only thread with no reply permission.',
                url: `${PR_URL}#discussion_r903`,
              },
            ],
          },
          {
            id: 'rt-3',
            isResolved: true,
            isOutdated: false,
            viewerCanReply: false,
            viewerCanResolve: false,
            viewerCanUnresolve: false,
            path: 'packages/core/src/utils/github-pr-decision.ts',
            line: 91,
            diffSide: 'RIGHT',
            comments: [
              {
                id: 'rtc-3',
                author: 'maintainer-d',
                createdAt: '2026-12-19T11:15:00Z',
                body: 'Resolved thread that cannot be reopened.',
                url: `${PR_URL}#discussion_r904`,
              },
            ],
          },
        ],
      }),
    );
  });
  await page.route(
    '**/github/prs/21419/review-threads/*/replies*',
    async (route) => {
      const payload = route.request().postDataJSON() as Record<string, unknown>;
      hits.threadRepliesPost.push({
        url: route.request().url(),
        body: payload,
      });
      if (options.holdReplyPosts) {
        await new Promise<void>((resolve) => {
          replyGates.push(resolve);
        });
      }
      if (String(payload['body'] ?? '').startsWith('FAIL_REPLY')) {
        await fulfillJson(
          route,
          { error: 'Reply failed through mocked service' },
          503,
        );
        return;
      }
      await fulfillJson(
        route,
        {
          v: 1,
          workspaceCwd,
          prNumber: 21419,
          threadId: 'rt-1',
          comment: {
            id: 'rtc-new-1',
            author: 'wenshao',
            createdAt: '2026-12-19T12:02:00Z',
            body: String(payload['body'] ?? ''),
            url: `${PR_URL}#discussion_r902`,
          },
        },
        201,
      );
    },
  );
  await page.route(
    '**/github/prs/21419/review-threads/*/resolution*',
    async (route) => {
      const payload = route.request().postDataJSON() as Record<string, unknown>;
      hits.threadResolutionPost.push({
        url: route.request().url(),
        body: payload,
      });
      if (options.holdResolutionPosts) {
        await new Promise<void>((resolve) => {
          resolutionGates.push(resolve);
        });
      }
      const resolved = payload['resolved'] === true;
      discussionThreadResolved = resolved;
      await fulfillJson(route, {
        v: 1,
        workspaceCwd,
        prNumber: 21419,
        thread: {
          id: 'rt-1',
          isResolved: resolved,
          viewerCanResolve: !resolved,
          viewerCanUnresolve: resolved,
        },
      });
    },
  );
  await page.route('**/github/prs/21419/reactions*', async (route) => {
    const payload = route.request().postDataJSON() as Record<string, unknown>;
    hits.reactionsPost.push({ url: route.request().url(), body: payload });
    const subjectId = String(payload['subjectId'] ?? '');
    const content = String(payload['content'] ?? 'THUMBS_UP');
    const adding = payload['action'] === 'add';
    await fulfillJson(route, {
      v: 1,
      workspaceCwd,
      prNumber: 21419,
      subjectId,
      content,
      viewerHasReacted: adding,
      reactionGroups: adding
        ? [
            {
              content,
              count: subjectId === 'ic-501' ? 2 : 1,
              viewerHasReacted: true,
            },
          ]
        : subjectId === 'ic-501'
          ? [{ content, count: 1, viewerHasReacted: false }]
          : [],
    });
  });
  await page.route('**/github/prs/21419/comments*', async (route) => {
    const payload = route.request().postDataJSON() as Record<string, unknown>;
    hits.commentsPost.push({ url: route.request().url(), body: payload });
    if (options.holdCommentPosts) {
      await new Promise<void>((resolve) => {
        commentGates.push(resolve);
      });
    }
    if (String(payload['body'] ?? '').startsWith('FAIL_COMMENT')) {
      await fulfillJson(
        route,
        { error: 'Comment failed through mocked service' },
        503,
      );
      return;
    }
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
  await page.route(/\/github\/prs\/21419\/files(\?|$)/, async (route) => {
    hits.files.push(route.request().url());
    await fulfillJson(
      route,
      makeSampleFilesPayload({
        additions: 11,
        deletions: 7,
        files: [
          {
            path: SAMPLE_FILE_PATH,
            additions: 11,
            deletions: 7,
          },
        ],
      }),
    );
  });
  await page.route(/\/github\/prs\/21419\/files\/diff(\?|$)/, async (route) => {
    hits.fileDiff.push(route.request().url());
    await fulfillJson(
      route,
      makeSampleFileDiffResponse(
        {
          path: SAMPLE_FILE_PATH,
          additions: 11,
          deletions: 7,
          changes: 18,
          patch: SAMPLE_PATCH,
          truncated: true,
          blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_SHA}/${encodeURIComponent(SAMPLE_FILE_PATH)}`,
        },
        {
          workspaceCwd,
          prNumber: 21419,
          headSha: HEAD_SHA,
        },
      ),
    );
  });

  await page.goto(
    `/session/${sessionId}?lang=en${extraQuery ? `&${extraQuery}` : ''}`,
  );
  await expect(page.getByText('结论：未发现阻塞问题。').first()).toBeVisible();
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 3 }));
  return {
    daemon,
    hits,
    releaseReply: () => replyGates.shift()?.(),
    releaseComment: () => commentGates.shift()?.(),
    releaseResolution: () => resolutionGates.shift()?.(),
    setDiscussionThreadResolved: (resolved: boolean) => {
      discussionThreadResolved = resolved;
    },
  };
}

const openPrFromChat = (page: Page) =>
  page
    .getByTestId('chat-surface')
    .getByRole('link', { name: '#21419', exact: true })
    .click();

test('opens PR in docked right panel from chat link, expands comments, adds to chat, comments inline, and lazy-loads Changes @smoke', async ({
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
    SAMPLE_FILE_PATH,
  );
  expect(hits.files[0]).toContain('repo=github.com%2FQwenLM%2Fqwen-code');
  expect(hits.fileDiff).toHaveLength(0);

  // Clicking Add to chat on a file must not expand its diff.
  await panel.getByTestId('pr-panel-file-add-to-chat').click();
  expect(hits.fileDiff).toHaveLength(0);
  await expect(panel.getByTestId('pr-panel-file-diff')).toHaveCount(0);

  // Clicking the file toggle lazily loads and expands the unified diff.
  await panel.getByTestId('pr-panel-file-toggle').click();
  const diffBox = panel.getByTestId('pr-panel-file-diff');
  await expect(diffBox).toBeVisible();
  await expect(diffBox).toContainText('@@ -38,4 +38,6 @@');
  await expect(diffBox).toContainText('VERY_LONG_VERIFICATION_IDENTIFIER');
  await expect(panel.getByTestId('pr-panel-file-diff-truncated')).toBeVisible();
  expect(hits.fileDiff).toHaveLength(1);
  expect(hits.fileDiff[0]).toContain('repo=github.com%2FQwenLM%2Fqwen-code');
  expect(hits.fileDiff[0]).toContain(`headSha=${HEAD_SHA}`);

  // Long diff line scrolls strictly inside the diff scroll container, keeping 0px page overflow.
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(desktopOverflow).toBeLessThanOrEqual(1);
  const diffScrollMetrics = await panel
    .getByTestId('pr-panel-file-diff-scroll')
    .evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
  expect(diffScrollMetrics.scrollWidth).toBeGreaterThan(
    diffScrollMetrics.clientWidth,
  );

  // Collapsing and re-expanding reuses the cached client diff without a second fetch.
  await panel.getByTestId('pr-panel-file-toggle').click();
  await expect(diffBox).toHaveCount(0);
  await panel.getByTestId('pr-panel-file-toggle').click();
  await expect(diffBox).toBeVisible();
  expect(hits.fileDiff).toHaveLength(1);
});

test('opens PR right panel on mobile with 0px overflow (including expanded long diff) and closes drawer on Add to chat @smoke', async ({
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

  await panel.getByTestId('pr-panel-tab-changes').click();
  await panel.getByTestId('pr-panel-file-toggle').click();
  await expect(panel.getByTestId('pr-panel-file-diff')).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBeLessThanOrEqual(1);
  const mobileDiffScroll = await panel
    .getByTestId('pr-panel-file-diff-scroll')
    .evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
  expect(mobileDiffScroll.scrollWidth).toBeGreaterThan(
    mobileDiffScroll.clientWidth,
  );

  await panel.getByTestId('pr-panel-tab-summary').click();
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

test('degrades Changes tab to plain file list without diff requests when daemon lacks file-diff capability @smoke', async ({
  page,
}, testInfo) => {
  const { hits } = await setupPrPanelScenario(
    page,
    String(testInfo.project.use.baseURL),
    { width: 1440, height: 900 },
    '',
    { includeFileDiffCapability: false },
  );
  await openPrFromChat(page);
  const panel = page.getByTestId('pr-panel-view');
  await panel.getByTestId('pr-panel-tab-changes').click();
  await expect(panel.getByTestId('pr-panel-files-list')).toContainText(
    SAMPLE_FILE_PATH,
  );
  await expect(panel.getByTestId('pr-panel-file-toggle')).toHaveCount(0);
  expect(hits.fileDiff).toHaveLength(0);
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

test('supports inline review-thread reply, resolve/unresolve, and emoji reactions on desktop and 390px mobile', async ({
  page,
}, testInfo) => {
  const { hits } = await setupPrPanelScenario(
    page,
    String(testInfo.project.use.baseURL),
    { width: 1440, height: 900 },
  );
  await openPrFromChat(page);
  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();

  // Toggle existing 👍 reaction on comment ic-501 (1 -> 2, pressed=true).
  const thumbPill = panel.getByTestId('pr-reaction-pill-ic-501-THUMBS_UP');
  await expect(thumbPill).toContainText('1');
  await thumbPill.click();
  await expect(thumbPill).toContainText('2');
  await expect(thumbPill).toHaveAttribute('aria-pressed', 'true');
  expect(hits.reactionsPost).toHaveLength(1);
  expect(hits.reactionsPost[0]?.body).toEqual({
    subjectId: 'ic-501',
    content: 'THUMBS_UP',
    action: 'add',
  });

  // rt-2 denies reply and resolve permissions: those controls must be absent.
  await expect(panel.getByTestId('pr-review-thread-rt-2')).toBeVisible();
  await expect(
    panel.getByTestId('pr-review-thread-reply-open-rt-2'),
  ).toHaveCount(0);
  await expect(panel.getByTestId('pr-review-thread-resolve-rt-2')).toHaveCount(
    0,
  );
  // rt-3 is resolved with viewerCanUnresolve=false: Unresolve must be absent.
  await expect(panel.getByTestId('pr-review-thread-rt-3')).toBeVisible();
  await expect(
    panel.getByTestId('pr-review-thread-unresolve-rt-3'),
  ).toHaveCount(0);

  // Reply inline to review thread rt-1.
  await panel.getByTestId('pr-review-thread-reply-open-rt-1').click();
  await panel
    .getByTestId('pr-review-thread-reply-input-rt-1')
    .fill('Added assertion in latest commit.');
  await panel.getByTestId('pr-review-thread-reply-submit-rt-1').click();
  await expect(panel).toContainText('Added assertion in latest commit.');
  expect(hits.threadRepliesPost).toHaveLength(1);
  expect(hits.threadRepliesPost[0]?.url).toContain(
    'repo=github.com%2FQwenLM%2Fqwen-code',
  );

  // Resolve thread rt-1, then unresolve it.
  await panel.getByTestId('pr-review-thread-resolve-rt-1').click();
  await expect(panel.getByTestId('pr-review-thread-rt-1')).toHaveAttribute(
    'data-resolved',
    'true',
  );
  await expect(
    panel.getByTestId('pr-review-thread-unresolve-rt-1'),
  ).toBeVisible();
  await panel.getByTestId('pr-review-thread-unresolve-rt-1').click();
  await expect(panel.getByTestId('pr-review-thread-rt-1')).toHaveAttribute(
    'data-resolved',
    'false',
  );
  expect(hits.threadResolutionPost.map((h) => h.body)).toEqual([
    { resolved: true },
    { resolved: false },
  ]);

  // Leave an unsubmitted inline reply draft open before the layout switch.
  await panel.getByTestId('pr-review-thread-reply-open-rt-1').click();
  const replyInput = panel.getByTestId('pr-review-thread-reply-input-rt-1');
  await expect(replyInput).toBeVisible();
  await replyInput.fill('draft across layout switch');

  // Resize to a 390px mobile viewport: the desktop dock is replaced by the
  // mobile drawer, and the draft must survive that remount.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toBeVisible();
  const replyAfterResize = panel.getByTestId(
    'pr-review-thread-reply-input-rt-1',
  );
  await expect(replyAfterResize).toBeVisible();
  await expect(replyAfterResize).toHaveValue('draft across layout switch');
  // With the reply form open the page stays at 0px horizontal overflow.
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBeLessThanOrEqual(1);

  // Open the reaction picker and assert 0px overflow while it is open.
  await panel.getByTestId('pr-reaction-add-ic-501').click();
  const picker = panel.getByTestId('pr-reaction-picker-ic-501');
  await expect(picker).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBeLessThanOrEqual(1);

  // Escape inside the reaction picker closes only the picker: the drawer stays
  // open, focus returns to the trigger, and the inline reply draft survives.
  await panel.getByTestId('pr-reaction-option-ic-501-HEART').focus();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('pr-reaction-add-ic-501')).toBeFocused();
  await expect(replyAfterResize).toBeVisible();
  await expect(replyAfterResize).toHaveValue('draft across layout switch');
});

test('degrades S4 inline discussion actions cleanly on older daemons without issuing action requests', async ({
  page,
}, testInfo) => {
  const { hits } = await setupPrPanelScenario(
    page,
    String(testInfo.project.use.baseURL),
    { width: 390, height: 844 },
    '',
    { includeDiscussionActionsCapability: false },
  );
  await openPrFromChat(page);
  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBeLessThanOrEqual(1);
  await expect(panel.getByTestId('pr-review-thread-rt-1')).toBeVisible();
  await expect(panel.getByTestId('pr-review-thread-resolve-rt-1')).toHaveCount(
    0,
  );
  await expect(
    panel.getByTestId('pr-review-thread-reply-open-rt-1'),
  ).toHaveCount(0);
  await expect(panel.getByTestId('pr-reaction-add-ic-501')).toHaveCount(0);
  await expect(
    panel.getByTestId('pr-reaction-pill-ic-501-THUMBS_UP'),
  ).toContainText('1');
  expect([
    hits.threadRepliesPost.length,
    hits.threadResolutionPost.length,
    hits.reactionsPost.length,
  ]).toEqual([0, 0, 0]);
});

test('keeps pending submission state across layout switches and prevents duplicate POSTs', async ({
  page,
}, testInfo) => {
  const { hits, releaseReply, releaseComment } = await setupPrPanelScenario(
    page,
    String(testInfo.project.use.baseURL),
    { width: 1440, height: 900 },
    '',
    { holdReplyPosts: true, holdCommentPosts: true },
  );
  await openPrFromChat(page);
  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();

  // Reply: send at 1440, switch to the 390 drawer while the POST is in flight.
  await panel.getByTestId('pr-review-thread-reply-open-rt-1').click();
  await panel
    .getByTestId('pr-review-thread-reply-input-rt-1')
    .fill('pending reply across layout switch');
  await panel.getByTestId('pr-review-thread-reply-submit-rt-1').click();
  await expect.poll(() => hits.threadRepliesPost.length).toBe(1);
  await expect(
    panel.getByTestId('pr-review-thread-reply-submit-rt-1'),
  ).toBeDisabled();
  await expect(
    panel.getByTestId('pr-review-thread-reply-input-rt-1'),
  ).toBeDisabled();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toBeVisible();
  const replyInput = panel.getByTestId('pr-review-thread-reply-input-rt-1');
  await expect(replyInput).toBeVisible();
  await expect(replyInput).toHaveValue('pending reply across layout switch');
  await expect(replyInput).toBeDisabled();
  await expect(
    panel.getByTestId('pr-review-thread-reply-submit-rt-1'),
  ).toBeDisabled();
  expect(hits.threadRepliesPost).toHaveLength(1);

  releaseReply();
  await expect(
    panel.getByTestId('pr-review-thread-reply-form-rt-1'),
  ).toHaveCount(0);
  await expect(panel).toContainText('pending reply across layout switch');
  await panel.getByTestId('pr-review-thread-reply-open-rt-1').click();
  await expect(
    panel.getByTestId('pr-review-thread-reply-input-rt-1'),
  ).toHaveValue('');
  await expect(
    panel.getByTestId('pr-review-thread-reply-submit-rt-1'),
  ).toBeDisabled();
  expect(hits.threadRepliesPost).toHaveLength(1);

  // Bottom comment: send at 390, switch back to 1440 while the POST is in flight.
  const composer = panel.getByTestId('pr-discussion-composer-input');
  await composer.fill('pending comment across layout switch');
  await panel.getByTestId('pr-discussion-composer-submit').click();
  await expect.poll(() => hits.commentsPost.length).toBe(1);
  await expect(composer).toBeDisabled();

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(panel).toBeVisible();
  const composerAfter = panel.getByTestId('pr-discussion-composer-input');
  await expect(composerAfter).toBeVisible();
  await expect(composerAfter).toHaveValue(
    'pending comment across layout switch',
  );
  await expect(composerAfter).toBeDisabled();
  await expect(
    panel.getByTestId('pr-discussion-composer-submit'),
  ).toBeDisabled();

  releaseComment();
  await expect(composerAfter).toHaveValue('');
  await expect(composerAfter).toBeEnabled();
  await expect(
    panel.getByTestId('pr-discussion-composer-submit'),
  ).toBeDisabled();
  await expect(panel).toContainText('pending comment across layout switch');
  expect(hits.commentsPost).toHaveLength(1);

  // Reply failure: send at 1440, switch to 390, then fail the held POST.
  const replyInputForFailure = panel.getByTestId(
    'pr-review-thread-reply-input-rt-1',
  );
  await replyInputForFailure.fill('FAIL_REPLY draft kept on failure');
  await panel.getByTestId('pr-review-thread-reply-submit-rt-1').click();
  await expect.poll(() => hits.threadRepliesPost.length).toBe(2);
  await expect(replyInputForFailure).toBeDisabled();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toBeVisible();
  const replyInputAfterResize = panel.getByTestId(
    'pr-review-thread-reply-input-rt-1',
  );
  await expect(replyInputAfterResize).toBeDisabled();
  releaseReply();
  await expect(
    panel.getByTestId('pr-review-thread-reply-error-rt-1'),
  ).toContainText('Reply failed through mocked service');
  await expect(replyInputAfterResize).toBeEnabled();
  await expect(replyInputAfterResize).toHaveValue(
    'FAIL_REPLY draft kept on failure',
  );

  // Bottom comment failure: send at 390, switch back to 1440, then fail it.
  const composerForFailure = panel.getByTestId('pr-discussion-composer-input');
  await composerForFailure.fill('FAIL_COMMENT draft kept on failure');
  await panel.getByTestId('pr-discussion-composer-submit').click();
  await expect.poll(() => hits.commentsPost.length).toBe(2);
  await expect(composerForFailure).toBeDisabled();

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(panel).toBeVisible();
  const composerAfterFailure = panel.getByTestId(
    'pr-discussion-composer-input',
  );
  await expect(composerAfterFailure).toHaveValue(
    'FAIL_COMMENT draft kept on failure',
  );
  await expect(composerAfterFailure).toBeDisabled();
  releaseComment();
  await expect(panel.getByTestId('pr-discussion-composer-error')).toContainText(
    'Comment failed through mocked service',
  );
  await expect(composerAfterFailure).toBeEnabled();
  await expect(composerAfterFailure).toHaveValue(
    'FAIL_COMMENT draft kept on failure',
  );
  expect(hits.threadRepliesPost).toHaveLength(2);
  expect(hits.commentsPost).toHaveLength(2);
});

test('keeps a reopened discussion GET authoritative over writes completed while the mobile drawer was closed', async ({
  page,
}, testInfo) => {
  const { hits, releaseReply, releaseResolution, setDiscussionThreadResolved } =
    await setupPrPanelScenario(
      page,
      String(testInfo.project.use.baseURL),
      { width: 390, height: 844 },
      '',
      { holdReplyPosts: true, holdResolutionPosts: true },
    );
  const flushPage = () =>
    page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  await openPrFromChat(page);
  const panel = page.getByTestId('pr-panel-view');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('pr-review-thread-rt-1')).toBeVisible();

  // Inline reply completes only after the drawer has been closed.
  const replyResponse = page.waitForResponse(
    (res) =>
      res.url().includes('/review-threads/rt-1/replies') &&
      res.request().method() === 'POST',
  );
  await panel.getByTestId('pr-review-thread-reply-open-rt-1').click();
  await panel
    .getByTestId('pr-review-thread-reply-input-rt-1')
    .fill('reply completed while drawer closed');
  await panel.getByTestId('pr-review-thread-reply-submit-rt-1').click();
  await expect.poll(() => hits.threadRepliesPost.length).toBe(1);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  releaseReply();
  await replyResponse;
  await flushPage();

  // The reopened GET returns the authoritative discussion without the reply
  // (deleted on GitHub); the stale completed write must not be replayed.
  await openPrFromChat(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('pr-review-thread-rt-1')).toBeVisible();
  await expect(
    panel.getByTestId('pr-review-thread-comment-rtc-new-1'),
  ).toHaveCount(0);
  await expect(panel).not.toContainText('reply completed while drawer closed');
  await expect(
    panel.getByTestId('pr-review-thread-comment-rtc-1'),
  ).toBeVisible();

  // Thread resolution completes only after the drawer has been closed.
  const resolutionResponse = page.waitForResponse(
    (res) =>
      res.url().includes('/review-threads/rt-1/resolution') &&
      res.request().method() === 'POST',
  );
  await panel.getByTestId('pr-review-thread-resolve-rt-1').click();
  await expect.poll(() => hits.threadResolutionPost.length).toBe(1);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  releaseResolution();
  await resolutionResponse;
  await flushPage();

  // Another reviewer reopened the thread; the reopened GET is authoritative.
  setDiscussionThreadResolved(false);
  await openPrFromChat(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('pr-review-thread-rt-1')).toHaveAttribute(
    'data-resolved',
    'false',
  );
  await expect(
    panel.getByTestId('pr-review-thread-resolve-rt-1'),
  ).toBeVisible();
  await expect(
    panel.getByTestId('pr-review-thread-unresolve-rt-1'),
  ).toHaveCount(0);
  expect(hits.discussion.length).toBeGreaterThanOrEqual(3);
  expect(hits.threadRepliesPost).toHaveLength(1);
  expect(hits.threadResolutionPost).toHaveLength(1);
});
