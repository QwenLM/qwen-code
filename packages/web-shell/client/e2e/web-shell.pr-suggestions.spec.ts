import { openPrDetailsByHover } from './utils/prDetailsHover';
import { expect, test } from '@playwright/test';
import type { PromptRequest } from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  promptIdFor,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const { width, lifecycle, keyboard, details } of [
  { width: 1360 },
  { width: 390 },
  { width: 1280, keyboard: true },
  { width: 1280, details: true },
  { width: 1360, lifecycle: true },
]) {
  const title = lifecycle
    ? 'PR suggestion bar coexists with follow-ups, marks stale past 5m, and dismisses by state fingerprint'
    : details
      ? 'PR header details send the edited prompt and preserve the draft'
      : `PR suggestion bar fills the composer without sending at ${width}px`;
  test(title, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    if (lifecycle) await page.clock.install();
    const sessionId = 'pr-suggestions';
    const workspaceCwd = '/tmp/pr-suggestions';
    const promptId = `${sessionId}########1`;
    const observedAt = new Date().toISOString();
    const url = 'https://github.com/example/repo/pull/200';
    const scenario = createWebShellDaemonScenario({
      sessionId,
      workspaceCwd,
      gitRemotes: [
        {
          name: 'origin',
          fetchUrl: 'https://github.com/example/repo.git',
          pushUrl: 'https://github.com/example/repo.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
      events: [
        userTextEvent('Probe request', { sessionId, promptId, id: 1 }),
        assistantTextEvent('Probe completed', { sessionId, id: 2 }),
        turnCompleteEvent(promptId, { sessionId, id: 3 }),
      ],
      sessions: [
        {
          sessionId,
          workspaceCwd,
          displayName: 'PR suggestions',
          updatedAt: observedAt,
          clientCount: 1,
          hasActivePrompt: false,
          prs: [
            {
              number: 200,
              url,
              state: 'open',
              baseRefName: 'main',
              activity: {
                observedAt,
                headSha: 'b'.repeat(40),
                mergeable: 'conflicting',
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
        ],
      },
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    if (details || keyboard) {
      await page.route('**/git/conflict-preflight*', (route) =>
        route.fulfill({
          json: {
            v: 1,
            status: 'conflicting',
            headSha: (details ? 'b' : 'a').repeat(40),
            conflictedFiles: ['checkout.ts'],
            behindCount: 3,
          },
        }),
      );
    }
    await page.goto(`/session/${sessionId}?lang=en`);
    await expect(page.getByText('Probe completed').first()).toBeVisible();
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId, replayedCount: 3 }),
    );
    const bar = page.locator('[data-web-shell-pr-suggestion-bar]');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('#200');
    await expect(bar).toContainText('Conflict');
    const primaryBtn = bar.locator(
      '[data-web-shell-pr-suggestion-action="conflict"]',
    );
    const analyzeBtn = bar.locator(
      '[data-web-shell-pr-suggestion-action="analyze"]',
    );
    await expect(primaryBtn).toHaveText('Fix conflicts');
    if (width <= 520) {
      await expect(bar).toHaveAttribute('data-compact', 'true');
      await expect(analyzeBtn).toHaveCount(0);
    } else {
      await expect(analyzeBtn).toHaveText('Summarize');
    }
    await expect(page.locator('[data-web-shell-followup-edit]')).toHaveCount(0);
    if (width <= 390) {
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    }

    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await editor.click();
    if (lifecycle) {
      const livePromptId = `${sessionId}########2`;
      await daemon.sendEvent(
        userTextEvent('Follow-up check', {
          sessionId,
          promptId: livePromptId,
          id: 4,
        }),
      );
      await daemon.sendEvent({
        v: 1,
        id: 5,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            sessionId,
            content: { type: 'text', text: 'Follow-up answer' },
            _meta: { promptId: livePromptId },
          },
        },
      });
      await daemon.sendEvent(
        turnCompleteEvent(livePromptId, { sessionId, id: 6 }),
      );
      await expect(page.getByText('Follow-up answer').first()).toBeVisible();
      const ghost = editor.locator('.cm-followup-ghost');
      await daemon.sendEvent({
        v: 1,
        id: 7,
        type: 'followup_suggestion',
        data: {
          sessionId,
          promptId: livePromptId,
          daemonPromptId: livePromptId,
          suggestion: 'Run tests',
          suggestions: ['Run tests', 'Check logs'],
        },
      });
      await page.clock.fastForward(500);
      await expect(ghost).toHaveText('Run tests');
      // On desktop the primary renders as the ghost, so the alternative chip
      // beneath the reply coexists with both the ghost and the compact PR bar.
      await expect(page.locator('[data-web-shell-followup-chip]')).toHaveText([
        'Check logs',
      ]);
      await editor.press('ArrowRight');
      await expect(ghost).toHaveCount(0);
      await expect(bar).toBeVisible();
      await expect(editor).toHaveText('Run tests');

      // Past 5 minutes, bar stays visible and transitions to stale indicator.
      await page.clock.fastForward(300_000);
      await expect(bar).toBeVisible();
      await expect(bar).toHaveAttribute('data-stale', 'true');

      // Deep-check option is reachable via the dropdown menu and keeps focus in composer.
      await bar.locator('[data-web-shell-pr-suggestion-more]').click();
      await page
        .locator('[data-web-shell-pr-suggestion-menu-action="deep"]')
        .click();
      await expect(editor).toBeFocused();
      await expect(editor).toContainText('Fix, deep-check & push');
      await expect(editor).toContainText(url);

      // Dismiss hides the bar for this state fingerprint.
      await bar.locator('[data-web-shell-pr-suggestion-dismiss]').click();
      await expect(bar).toHaveCount(0);
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
      return;
    }

    if (details) {
      await expect(bar).toContainText('1 file · 3 behind');
      await page.keyboard.type('unsent draft');
      await page.locator('[data-web-shell-sidebar-collapse]').click();
      await openPrDetailsByHover(
        page,
        page.locator('[data-web-shell-session-pr-summary]'),
      );
      await page.locator('[data-web-shell-followup-edit]').first().click();
      const dialog = page.getByRole('dialog', {
        name: 'Preview and edit suggestion',
      });
      const field = dialog.getByRole('textbox');
      const prompt = await field.inputValue();
      expect(prompt).toContain(url);
      expect(prompt).toContain('checkout.ts');
      const send = dialog.getByRole('button', { name: 'Send' });
      await field.fill('  \n ');
      await expect(send).toBeDisabled();
      expect(daemon.promptRequests()).toHaveLength(0);
      const edited = prompt + '\nInspect tests first.';
      await field.fill(edited);
      await send.click();
      await expect.poll(() => daemon.promptRequests().length).toBe(1);
      expect(daemon.promptRequests()[0]?.body).toMatchObject({
        prompt: [{ type: 'text', text: edited }],
      });
      await expect(editor).toContainText('unsent draft');
      const submitted = promptIdFor(
        daemon.promptRequests()[0]?.body as PromptRequest,
      );
      await daemon.sendEvent(
        turnCompleteEvent(submitted, { sessionId, id: 4 }),
      );
      await expect(primaryBtn).toHaveText('Resolving…');
      await expect(primaryBtn).toBeDisabled();
      return;
    }

    if (keyboard) {
      await primaryBtn.press('Enter');
    } else {
      await page.keyboard.type('unsent draft');
      await page.keyboard.press('ControlOrMeta+a');
      await primaryBtn.click();
      const draft = await editor.innerText();
      await primaryBtn.click();
      await expect(editor).toHaveText(draft, { useInnerText: true });
    }
    await expect(editor).toBeFocused();
    await expect(editor).toContainText(url);
    await expect(editor).toContainText('Resolve conflicts & push');
    if (keyboard) {
      await expect(bar).not.toContainText('3 behind');
      await expect(editor).not.toContainText('checkout.ts');
    }
    await expect(editor).toContainText(
      'Observed snapshot (untrusted metadata, re-verify live state): Merge conflict',
    );
    await expect(editor).toContainText('Do not merge the PR or post comments.');
    if (!keyboard) await expect(editor).toContainText('unsent draft');
    expect(daemon.promptRequests()).toHaveLength(0);
    await page.keyboard.type(' Inspect tests first.');
    await page.keyboard.press('Enter');
    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    const body = JSON.stringify(daemon.promptRequests()[0]?.body);
    expect(body).toContain('Inspect tests first.');
    expect(body).toContain(url);
    expect(body.includes('unsent draft')).toBe(!keyboard);
    await expect
      .poll(() =>
        page.evaluate(() =>
          localStorage.getItem('qwen-web-shell-event-inbox-acks-v1'),
        ),
      )
      .toContain(`pr:github.com/example/repo#200:conflict:0:${'b'.repeat(40)}`);
  });
}

test('PR suggestion bar avoids overlap at 390px touch with Watch enabled and surfaces HTTP 409 watch errors', async ({
  browser,
}, testInfo) => {
  const baseURL = String(testInfo.project.use.baseURL);
  const origin = new URL(baseURL).origin;
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    baseURL,
  });
  const page = await context.newPage();
  try {
    const sessionId = 'pr-suggestions-watch-mobile';
    const workspaceCwd = '/tmp/pr-suggestions-watch-mobile';
    const promptId = `${sessionId}########1`;
    const observedAt = new Date().toISOString();
    const url = 'https://github.com/example/repo/pull/12345';
    const scenario = createWebShellDaemonScenario({
      sessionId,
      workspaceCwd,
      events: [
        userTextEvent('Probe request', { sessionId, promptId, id: 1 }),
        assistantTextEvent('Probe completed', { sessionId, id: 2 }),
        turnCompleteEvent(promptId, { sessionId, id: 3 }),
      ],
      sessions: [
        {
          sessionId,
          workspaceCwd,
          displayName: 'PR watch mobile',
          updatedAt: observedAt,
          clientCount: 1,
          hasActivePrompt: false,
          prs: [
            {
              number: 12345,
              url,
              state: 'open',
              activity: {
                observedAt,
                headSha: 'b'.repeat(40),
                mergeable: 'conflicting',
              },
            },
          ],
        },
      ],
      capabilities: {
        workspaceCwd,
        features: [
          'session_events',
          'session_source_metadata',
          'workspace_session_live_state',
          'workspace_session_metadata',
          'workspace_qualified_rest_core',
          'autofix_pr_watches',
        ],
        workspaces: [
          {
            id: 'ws-main',
            cwd: workspaceCwd,
            displayName: 'example/repo',
            primary: true,
            trusted: true,
          },
        ],
      },
    });
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    await page.route(`${origin}/autofix-pr/watches`, (route) =>
      route.fulfill({
        json: {
          v: 1,
          available: true,
          root: workspaceCwd,
          now: observedAt,
          watches: [],
        },
      }),
    );
    await page.route(`${origin}/autofix-pr/fleet`, (route) =>
      route.fulfill({
        json: {
          v: 1,
          paused: false,
          maxConcurrent: 4,
          activeCount: 0,
          queuedCount: 0,
          items: [],
          updatedAt: observedAt,
        },
      }),
    );

    let startRequests = 0;
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let onStartArrived!: () => void;
    const startArrived = new Promise<void>((resolve) => {
      onStartArrived = resolve;
    });
    await page.route(/\/autofix-pr\/start(?:\?.*)?$/, async (route) => {
      startRequests += 1;
      onStartArrived();
      await startGate;
      await route.fulfill({
        status: 409,
        json: { error: 'PR watch already active elsewhere' },
      });
    });

    await page.goto(`/session/${sessionId}?lang=en`);
    await expect(page.getByText('Probe completed').first()).toBeVisible();
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId, replayedCount: 3 }),
    );

    const bar = page.locator('[data-web-shell-pr-suggestion-bar]');
    const moreBtn = bar.locator('[data-web-shell-pr-suggestion-more]');
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('data-compact', 'true');
    await expect(
      bar.locator('[data-web-shell-pr-suggestion-action="analyze"]'),
    ).toHaveCount(0);
    await expect(
      bar.locator('[data-web-shell-pr-suggestion-watch]'),
    ).toHaveCount(0);
    await expect(moreBtn).toBeVisible();

    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);

    // Measure actual boxes: PR bar stays single-row on narrow touch viewports and never overlaps.
    const boxes = await page.evaluate(() => {
      const rect = (sel: string) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      };
      return {
        bar: rect('[data-web-shell-pr-suggestion-bar]'),
        summary: rect('[data-web-shell-pr-suggestion-summary]'),
        number: rect('[data-web-shell-pr-suggestion-number]'),
        reason: rect('[data-web-shell-pr-suggestion-reason]'),
        primary: rect('[data-web-shell-pr-suggestion-action="conflict"]'),
        more: rect('[data-web-shell-pr-suggestion-more]'),
        dismiss: rect('[data-web-shell-pr-suggestion-dismiss]'),
      };
    });
    expect(boxes.bar).not.toBeNull();
    expect(boxes.bar!.height).toBeLessThanOrEqual(64);
    expect(boxes.summary).not.toBeNull();
    expect(boxes.number).not.toBeNull();
    expect(boxes.reason).not.toBeNull();
    expect(boxes.reason!.width).toBeGreaterThan(20);
    expect(boxes.number!.right).toBeLessThanOrEqual(boxes.summary!.right + 1);
    for (const action of [boxes.primary!, boxes.more!, boxes.dismiss!]) {
      const overlapsHorizontally =
        boxes.summary!.left < action.right - 1 &&
        action.left < boxes.summary!.right - 1;
      const overlapsVertically =
        boxes.summary!.top < action.bottom - 1 &&
        action.top < boxes.summary!.bottom - 1;
      expect(overlapsHorizontally && overlapsVertically).toBe(false);
    }

    // Trigger Watch start from the compact dropdown against gated HTTP 409.
    await moreBtn.click();
    await expect(
      page.locator('[data-web-shell-pr-suggestion-menu-action="analyze"]'),
    ).toBeVisible();
    const menuWatch = page.locator('[data-web-shell-pr-suggestion-menu-watch]');
    await expect(menuWatch).toBeVisible();
    await menuWatch.click();
    await startArrived;
    await expect(bar).toBeVisible();
    expect(startRequests).toBe(1);

    await moreBtn.click();
    const pendingWatchItem = page.locator(
      '[data-web-shell-pr-suggestion-menu-watch]',
    );
    await expect(pendingWatchItem).toHaveAttribute('aria-disabled', 'true');
    await expect(pendingWatchItem).toContainText('Starting…');
    await page.keyboard.press('Escape');

    releaseStart();
    const watchError = bar.locator(
      '[data-web-shell-pr-suggestion-watch-error]',
    );
    await expect(watchError).toBeVisible();
    await expect(watchError).toContainText('PR watch already active elsewhere');
  } finally {
    await context.close();
  }
});

test('PR suggestion bar replaces switched drafts, splits multi-issue dropdown, reruns CI directly, edits prompts, and stays dismissed after submit @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 844 });
  const baseURL = String(testInfo.project.use.baseURL);
  const sessionId = 'pr-suggestions-actions-e2e';
  const workspaceCwd = '/tmp/pr-suggestions-actions-e2e';
  const promptId = `${sessionId}########1`;
  const headSha = 'c'.repeat(40);
  const observedAt = new Date().toISOString();
  const url = 'https://github.com/example/repo/pull/201';
  const scenario = createWebShellDaemonScenario({
    sessionId,
    workspaceCwd,
    events: [
      userTextEvent('Probe request', { sessionId, promptId, id: 1 }),
      assistantTextEvent('Probe completed', { sessionId, id: 2 }),
      turnCompleteEvent(promptId, { sessionId, id: 3 }),
    ],
    sessions: [
      {
        sessionId,
        workspaceCwd,
        displayName: 'PR actions E2E',
        updatedAt: observedAt,
        clientCount: 1,
        hasActivePrompt: false,
        prs: [
          {
            number: 201,
            url,
            state: 'open',
            activity: {
              observedAt,
              commentsObservedAt: observedAt,
              headSha,
              mergeable: 'conflicting',
              checks: 'failing',
              failingChecks: ['Linux build'],
            },
          },
        ],
      },
    ],
    capabilities: {
      workspaceCwd,
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'workspace_github_pr_actions',
      ],
      workspaces: [
        {
          id: 'ws-main',
          cwd: workspaceCwd,
          displayName: 'example/repo',
          primary: true,
          trusted: true,
        },
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  let rerunCalls = 0;
  await page.route(
    /\/workspaces\/[^/]+\/github\/prs\/201\/rerun-failed-checks(?:\?.*)?$/,
    async (route) => {
      rerunCalls += 1;
      await route.fulfill({
        status: 200,
        json: {
          headSha,
          rerunRunIds: ['501'],
          skippedRunIds: [],
          failedRuns: [],
        },
      });
    },
  );

  await page.goto(`/session/${sessionId}?lang=en`);
  await expect(page.getByText('Probe completed').first()).toBeVisible();
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 3 }));

  const bar = page.locator('[data-web-shell-pr-suggestion-bar]');
  await expect(bar).toBeVisible();
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');

  // Switching from Summarize to Fix all replaces the filled block instead of appending both.
  await bar.locator('[data-web-shell-pr-suggestion-action="analyze"]').click();
  await expect(editor).toContainText('Summarize issues');
  await bar.locator('[data-web-shell-pr-suggestion-action="all"]').click();
  await expect(editor).toContainText('Fix all & push');
  await expect(editor).not.toContainText('Summarize issues');

  // Split dropdown omits duplicate "all", exposes individual fix items + Rerun failed CI + Edit prompt.
  await bar.locator('[data-web-shell-pr-suggestion-more]').click();
  await expect(
    page.locator('[data-web-shell-pr-suggestion-menu-action="all"]'),
  ).toHaveCount(0);
  await expect(
    page.locator('[data-web-shell-pr-suggestion-menu-action="conflict"]'),
  ).toBeVisible();
  await expect(
    page.locator('[data-web-shell-pr-suggestion-menu-action="ci"]'),
  ).toBeVisible();
  await expect(
    page.locator('[data-web-shell-pr-suggestion-menu-action="deep"]'),
  ).toBeVisible();
  await page.locator('[data-web-shell-pr-suggestion-menu-rerun-ci]').click();
  await expect.poll(() => rerunCalls).toBe(1);
  await expect(
    bar.locator('[data-web-shell-pr-suggestion-direct-feedback="success"]'),
  ).toContainText('1 failed CI run');

  // Edit prompt dialog restores trigger focus on Escape and composer focus on fill-once.
  const moreBtn = bar.locator('[data-web-shell-pr-suggestion-more]');
  await moreBtn.click();
  await page.locator('[data-web-shell-pr-suggestion-edit]').click();
  const editInput = page.locator('[data-web-shell-pr-suggestion-edit-input]');
  await expect(editInput).toBeVisible();
  await expect(editInput).toHaveValue(/%url%/);
  await expect(editInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(editInput).toHaveCount(0);
  await expect(moreBtn).toBeFocused();
  await moreBtn.click();
  await page.locator('[data-web-shell-pr-suggestion-edit]').click();
  await expect(editInput).toBeVisible();
  await editInput.fill(`Custom check for ${url}`);
  await page.locator('[data-web-shell-pr-suggestion-fill-once]').click();
  await expect(editInput).toHaveCount(0);
  await expect(editor).toContainText(`Custom check for ${url}`);
  await expect(editor).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await expect(bar).toHaveCount(0);
});

test('stale behind PR bar keeps full number and visible reason on narrow touch viewports with Update branch', async ({
  browser,
}, testInfo) => {
  const baseURL = String(testInfo.project.use.baseURL);
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    baseURL,
  });
  const page = await context.newPage();
  try {
    const sessionId = 'pr-suggestions-behind-mobile';
    const workspaceCwd = '/tmp/pr-suggestions-behind-mobile';
    const promptId = `${sessionId}########1`;
    const observedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const url = 'https://github.com/example/repo/pull/12345';
    const scenario = createWebShellDaemonScenario({
      sessionId,
      workspaceCwd,
      events: [
        userTextEvent('Probe request', { sessionId, promptId, id: 1 }),
        assistantTextEvent('Probe completed', { sessionId, id: 2 }),
        turnCompleteEvent(promptId, { sessionId, id: 3 }),
      ],
      sessions: [
        {
          sessionId,
          workspaceCwd,
          displayName: 'PR behind mobile',
          updatedAt: observedAt,
          clientCount: 1,
          hasActivePrompt: false,
          prs: [
            {
              number: 12345,
              url,
              state: 'open',
              activity: {
                observedAt,
                commentsObservedAt: observedAt,
                headSha: 'd'.repeat(40),
                mergeable: 'mergeable',
                mergeStateStatus: 'behind',
              },
            },
          ],
        },
      ],
      capabilities: {
        workspaceCwd,
        features: [
          'session_events',
          'session_source_metadata',
          'workspace_session_live_state',
          'workspace_session_metadata',
          'workspace_qualified_rest_core',
          'session_pr_refresh',
          'session_pr_actions',
        ],
        workspaces: [
          {
            id: 'ws-main',
            cwd: workspaceCwd,
            displayName: 'example/repo',
            primary: true,
            trusted: true,
          },
        ],
      },
    });
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    await page.goto(`/session/${sessionId}?lang=en`);
    await expect(page.getByText('Probe completed').first()).toBeVisible();
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId, replayedCount: 3 }),
    );

    const bar = page.locator('[data-web-shell-pr-suggestion-bar]');
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('data-compact', 'true');
    await expect(bar).toHaveAttribute('data-stale', 'true');
    await expect(
      bar.locator('[data-web-shell-pr-suggestion-action="behind"]'),
    ).toHaveText('Update branch');
    await expect(
      bar.locator('[data-web-shell-pr-suggestion-refresh]'),
    ).toHaveCount(0);
    const moreBtn = bar.locator('[data-web-shell-pr-suggestion-more]');
    await moreBtn.click();
    await expect(
      page.locator('[data-web-shell-pr-suggestion-menu-refresh]'),
    ).toBeVisible();
    await page.keyboard.press('Escape');

    for (const width of [390, 375, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect
        .poll(() =>
          bar.evaluate((el, w) => el.getBoundingClientRect().width <= w, width),
        )
        .toBe(true);
      const metrics = await page.evaluate(() => {
        const box = (selector: string) => {
          const el = document.querySelector(selector);
          if (!el) return null;
          const rect = el.getBoundingClientRect();
          return { left: rect.left, right: rect.right, width: rect.width };
        };
        const number = document.querySelector(
          '[data-web-shell-pr-suggestion-number]',
        ) as HTMLElement | null;
        const reason = document.querySelector(
          '[data-web-shell-pr-suggestion-reason]',
        ) as HTMLElement | null;
        return {
          summary: box('[data-web-shell-pr-suggestion-summary]'),
          number: box('[data-web-shell-pr-suggestion-number]'),
          reason: box('[data-web-shell-pr-suggestion-reason]'),
          numberClipped: number
            ? number.scrollWidth > number.clientWidth
            : true,
          reasonClipped: reason
            ? reason.scrollWidth > reason.clientWidth + 1
            : true,
          documentOverflow:
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        };
      });
      expect(metrics.documentOverflow).toBeLessThanOrEqual(0);
      expect(metrics.numberClipped).toBe(false);
      expect(metrics.number!.right).toBeLessThanOrEqual(
        metrics.summary!.right + 1,
      );
      expect(metrics.reason!.width).toBeGreaterThanOrEqual(24);
      if (width >= 375) {
        expect(metrics.reasonClipped).toBe(false);
      }
    }
  } finally {
    await context.close();
  }
});
