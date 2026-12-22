import { expect, test } from '@playwright/test';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';
import {
  closePrDetailsByMovingAway,
  openPrDetailsByHover,
} from './utils/prDetailsHover';

const workspaceCwd = '/tmp/session-pr-header-desktop';

test('hides desktop header PR summary while sidebar is open and reveals it when collapsed @smoke', async ({
  page,
}, testInfo) => {
  const observedAt = new Date().toISOString();
  const prs: DaemonSessionPrInfo[] = [
    {
      number: 100,
      url: 'https://github.com/example/repo/pull/100',
      state: 'closed',
    },
    {
      number: 200,
      url: 'https://github.com/example/repo/pull/200',
      state: 'open',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'b'.repeat(40),
        mergeable: 'conflicting',
        checks: 'failing',
        failingChecks: ['CI / unit', 'CI / lint'],
        reviewDecision: 'changes_requested',
      },
    },
  ];
  const sessionId = 'session-pr-header-desktop';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId,
    displayName: 'Desktop session PR status',
    sessions: [
      {
        sessionId,
        displayName: 'Desktop session PR status',
        workspaceCwd,
        clientCount: 1,
        hasActivePrompt: false,
        updatedAt: observedAt,
        prs,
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
  let statusRequestCount = 0;
  let legacyCatalogRequestCount = 0;
  page.on('request', (request) => {
    if (request.method() !== 'GET') return;
    const url = new URL(request.url());
    if (url.pathname === `/session/${sessionId}/status`) {
      statusRequestCount += 1;
    }
    if (
      url.pathname.endsWith('/sessions') &&
      url.searchParams.get('size') === '200'
    ) {
      legacyCatalogRequestCount += 1;
    }
  });
  let failStatusRequests = false;
  let updatedStatusPrs: DaemonSessionPrInfo[] | undefined = undefined;
  await page.route(`**/session/${sessionId}/status*`, async (route) => {
    if (failStatusRequests) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Injected refresh-only failure' }),
      });
      return;
    }
    if (updatedStatusPrs) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sessionId,
          workspaceCwd,
          displayName: 'Desktop session PR status',
          prs: updatedStatusPrs,
        }),
      });
      return;
    }
    await route.fallback();
  });
  await page.goto(`/session/${sessionId}?lang=en`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId,
      replayedCount: scenario.events.length,
    }),
  );

  // Wait for initial session-load status + catalog settle before sampling.
  await expect.poll(() => statusRequestCount).toBeGreaterThanOrEqual(1);
  await expect.poll(() => legacyCatalogRequestCount).toBeGreaterThanOrEqual(1);
  await expect(page.getByTestId('chat-context-header')).toContainText(
    'Desktop session PR status',
  );

  // Desktop sidebar is expanded by default and already shows the PR badge, so
  // the conversation header must stay uncluttered and omit the duplicate pill.
  const summary = page.locator('[data-web-shell-session-pr-summary]');
  await expect(
    page.locator('[data-sidebar-shell] [data-web-shell-pr-badge]').first(),
  ).toBeVisible();
  await expect(summary).toHaveCount(0);

  // Collapsing the sidebar immediately surfaces the header PR summary pill
  // without issuing another 200-row catalog scan.
  const collapseToggle = page.locator('[data-web-shell-sidebar-collapse]');
  await expect(collapseToggle).toBeVisible();
  const statusRequestsBefore = statusRequestCount;
  const legacyCatalogBefore = legacyCatalogRequestCount;
  await collapseToggle.click();
  // The pill lands under the cursor; move off it so no hover-open (and its
  // refresh) is spent before the assertions below drive their own open.
  await closePrDetailsByMovingAway(page);

  await expect(summary).toBeVisible();
  await expect(summary).toContainText('#200 +1');
  await expect(summary).toContainText('Merge conflict');
  await expect(summary).not.toHaveAttribute('data-web-shell-pr-badge');
  const primaryLabel = summary.locator('[data-pr-summary-status]');
  await expect(primaryLabel).toBeVisible();
  expect(
    await primaryLabel.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true);
  expect(await summary.evaluate((element) => element.tagName)).toBe('BUTTON');
  expect(legacyCatalogRequestCount).toBe(legacyCatalogBefore);

  // Move off the pill first so the next hover is a fresh open that refreshes.
  await closePrDetailsByMovingAway(page);
  failStatusRequests = true;
  const failedRefresh = page.waitForResponse(
    (response) =>
      response.url().includes(`/session/${sessionId}/status`) &&
      response.status() === 503,
  );
  await openPrDetailsByHover(page, summary);
  await failedRefresh;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  failStatusRequests = false;

  const details = page.locator('[data-web-shell-session-details-content]');
  await expect(details).toBeVisible();
  await expect(
    details.locator('[data-web-shell-session-pr-group]'),
  ).toHaveCount(2);
  expect(
    await details
      .locator('[data-web-shell-session-pr-group]')
      .evaluateAll((groups) =>
        groups.map((group) =>
          group.getAttribute('data-web-shell-session-pr-group'),
        ),
      ),
  ).toEqual(['200', '100']);
  await expect(details).toContainText('CI failing (2)');
  await expect(details).toContainText('CI / unit, CI / lint');
  await expect(details).toContainText('Changes requested');
  await expect(
    page.locator('[data-web-shell-session-action-sheet]'),
  ).toHaveCount(0);
  await expect.poll(() => statusRequestCount).toBe(statusRequestsBefore + 1);
  expect(legacyCatalogRequestCount).toBe(legacyCatalogBefore);
  const desktopScreenshot = testInfo.outputPath('desktop-pr-status.png');
  await page.screenshot({ path: desktopScreenshot });
  await testInfo.attach('desktop-pr-status', {
    path: desktopScreenshot,
    contentType: 'image/png',
  });

  await closePrDetailsByMovingAway(page);
  const laterObservedAt = new Date(Date.now() + 60_000).toISOString();
  updatedStatusPrs = [
    prs[0]!,
    {
      ...prs[1]!,
      activity: {
        observedAt: laterObservedAt,
        commentsObservedAt: laterObservedAt,
        headSha: 'c'.repeat(40),
        mergeable: 'mergeable',
        mergeStateStatus: 'clean',
        checks: 'passing',
        reviewDecision: 'approved',
        unresolvedReviewThreads: 0,
      },
    },
  ];
  await openPrDetailsByHover(page, summary);
  await expect.poll(() => statusRequestCount).toBe(statusRequestsBefore + 2);
  await expect(summary).toContainText('Ready to merge');
  await expect(details).toContainText('Ready to merge');
  // Opening details must not trigger extra 200-row legacy catalog scans.
  expect(legacyCatalogRequestCount).toBe(legacyCatalogBefore);

  // Expanding the desktop sidebar again removes the duplicate header pill and
  // dismisses its open popover cleanly.
  await collapseToggle.click();
  await expect(summary).toHaveCount(0);
  await expect(details).toHaveCount(0);
});

test('keeps each conversation on its own bindings when switching sessions @smoke', async ({
  page,
}, testInfo) => {
  const observedAt = new Date().toISOString();
  const binding = (number: number): DaemonSessionPrInfo => ({
    number,
    url: `https://github.com/example/repo/pull/${number}`,
    state: 'open',
    activity: { observedAt, commentsObservedAt: observedAt },
  });
  const sessionA = 'session-pr-cross-a';
  const sessionB = 'session-pr-cross-b';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: sessionA,
    displayName: 'Cross session A',
    sessions: [
      {
        sessionId: sessionA,
        displayName: 'Cross session A',
        workspaceCwd,
        clientCount: 1,
        hasActivePrompt: false,
        updatedAt: observedAt,
        prs: [binding(200)],
      },
      {
        sessionId: sessionB,
        displayName: 'Cross session B',
        workspaceCwd,
        clientCount: 0,
        hasActivePrompt: false,
        updatedAt: observedAt,
        prs: [binding(300)],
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
  await page.goto(`/session/${sessionA}?lang=en`);
  await daemon.sse.waitForConnection(sessionA);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: sessionA,
      replayedCount: scenario.events.length,
    }),
  );
  const summary = page.locator('[data-web-shell-session-pr-summary]');
  const collapseToggle = page.locator('[data-web-shell-sidebar-collapse]');
  await collapseToggle.click();
  await expect(summary).toContainText('#200');

  // Switching conversations must answer /status with the addressed session's
  // own identity; a primary-identity answer carrying the other session's
  // bindings trips the cross-session guard and loses the pill entirely.
  await collapseToggle.click();
  await page
    .locator('[data-sidebar-shell]')
    .getByText('Cross session B', { exact: true })
    .first()
    .click();
  await daemon.sse.waitForConnection(sessionB);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: sessionB,
      replayedCount: scenario.events.length,
    }),
  );
  await collapseToggle.click();
  await expect(summary).toContainText('#300');
  await expect(summary).not.toContainText('#200');
  const details = await openPrDetailsByHover(page, summary);
  await expect(details).toContainText('#300');
  await expect(details).not.toContainText('#200');
});

test('mock status answers allocated and listed sessions with their own identity', async ({
  page,
}, testInfo) => {
  const workspaceCwd = '/tmp/session-pr-header-desktop';
  const secondaryCwd = '/tmp/session-pr-header-secondary';
  const listedId = 'session-pr-listed-secondary';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'session-pr-header-desktop',
    displayName: 'Primary identity',
    sessions: [
      {
        sessionId: 'session-pr-header-desktop',
        displayName: 'Primary identity',
        workspaceCwd,
        clientCount: 1,
        hasActivePrompt: false,
        updatedAt: new Date().toISOString(),
      },
      {
        sessionId: listedId,
        displayName: 'Listed secondary',
        workspaceCwd: secondaryCwd,
        clientCount: 0,
        hasActivePrompt: false,
        updatedAt: new Date().toISOString(),
      },
    ],
    capabilities: {
      workspaces: [
        { id: 'ws-primary', cwd: workspaceCwd, primary: true, trusted: true },
        {
          id: 'ws-secondary',
          cwd: secondaryCwd,
          primary: false,
          trusted: true,
        },
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/?lang=en');
  const result = await page.evaluate(
    async ({ cwd, secondarySessionId }) => {
      const created = await fetch('/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd }),
      });
      const allocation = (await created.json()) as { sessionId: string };
      const allocatedStatus = (await (
        await fetch(`/session/${allocation.sessionId}/status`)
      ).json()) as {
        sessionId: string;
        workspaceCwd: string;
        displayName: string | null;
      };
      const listedStatus = (await (
        await fetch(`/session/${secondarySessionId}/status`)
      ).json()) as {
        sessionId: string;
        workspaceCwd: string;
        displayName: string | null;
      };
      return { allocatedStatus, listedStatus };
    },
    { cwd: secondaryCwd, secondarySessionId: listedId },
  );
  // A null displayName is legitimate for a freshly allocated session; falling
  // through to the scenario name would label it with another session's title.
  expect(result.allocatedStatus.sessionId).toBe('sess-alloc-1');
  expect(result.allocatedStatus.workspaceCwd).toBe(secondaryCwd);
  expect(result.allocatedStatus.displayName).toBeNull();
  // A listed non-primary session must likewise answer its own identity rather
  // than the scenario's primary fields.
  expect(result.listedStatus.sessionId).toBe(listedId);
  expect(result.listedStatus.workspaceCwd).toBe(secondaryCwd);
  expect(result.listedStatus.displayName).toBe('Listed secondary');
});

test('offers on-demand PR refresh from the conversation header details @smoke', async ({
  page,
}, testInfo) => {
  const observedAt = new Date().toISOString();
  const pr: DaemonSessionPrInfo = {
    number: 200,
    url: 'https://github.com/example/repo/pull/200',
    state: 'open',
    activity: {
      observedAt,
      commentsObservedAt: observedAt,
      headSha: 'b'.repeat(40),
      mergeable: 'conflicting',
      checks: 'failing',
      failingChecks: ['CI / unit'],
      reviewDecision: 'changes_requested',
    },
  };
  const sessionId = 'session-pr-header-refresh';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId,
    displayName: 'Header PR refresh',
    sessions: [
      {
        sessionId,
        displayName: 'Header PR refresh',
        workspaceCwd,
        clientCount: 1,
        hasActivePrompt: false,
        updatedAt: observedAt,
        prs: [pr],
      },
    ],
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'session_pr_refresh',
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let refreshCalls = 0;
  await page.route(
    `**/workspaces/*/session/${sessionId}/prs/200/refresh`,
    async (route) => {
      refreshCalls += 1;
      expect(route.request().method()).toBe('POST');
      const refreshedAt = new Date(Date.now() + 60_000).toISOString();
      const refreshedPr: DaemonSessionPrInfo = {
        ...pr,
        activity: {
          observedAt: refreshedAt,
          commentsObservedAt: refreshedAt,
          headSha: 'c'.repeat(40),
          mergeable: 'mergeable',
          mergeStateStatus: 'clean',
          checks: 'passing',
          reviewDecision: 'approved',
        },
      };
      scenario.sessions[0]!.prs = [refreshedPr];
      await route.fulfill({ json: { pr: refreshedPr } });
    },
  );
  await page.goto(`/session/${sessionId}?lang=en`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByTestId('chat-context-header')).toContainText(
    'Header PR refresh',
  );

  // The header pill only appears once the sidebar stops showing the badge.
  await page.locator('[data-web-shell-sidebar-collapse]').click();
  const summary = page.locator('[data-web-shell-session-pr-summary]');
  await expect(summary).toBeVisible();
  const details = await openPrDetailsByHover(page, summary);
  await expect(details).toContainText('Merge conflict');

  const refreshButton = details.locator(
    '[data-web-shell-session-pr-refresh="https://github.com/example/repo/pull/200"]',
  );
  await expect(refreshButton).toBeVisible();
  const refreshResponse = page.waitForResponse(
    (response) =>
      response.url().includes(`/session/${sessionId}/prs/200/refresh`) &&
      response.status() === 200,
  );
  await refreshButton.click();
  await refreshResponse;
  expect(refreshCalls).toBe(1);
  await expect(details).toContainText('Ready to merge');
  await expect(details).not.toContainText('Merge conflict');
  const screenshot = testInfo.outputPath('header-pr-refresh.png');
  await page.screenshot({ path: screenshot });
  await testInfo.attach('header-pr-refresh', {
    path: screenshot,
    contentType: 'image/png',
  });
});
