import { expect, test } from '@playwright/test';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/session-pr-header-mobile';
const observedAt = new Date().toISOString();

async function openSession(
  page: Parameters<typeof installMockDaemon>[0],
  baseURL: string,
  sessionId: string,
  displayName: string,
  prs: DaemonSessionPrInfo[],
) {
  const session: DaemonSessionSummary = {
    sessionId,
    displayName,
    workspaceCwd,
    clientCount: 1,
    hasActivePrompt: false,
    updatedAt: observedAt,
    prs,
  };
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId,
    displayName,
    sessions: [session],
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
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${sessionId}?lang=en`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId, replayedCount: scenario.events.length }),
  );
  return daemon;
}

function statusRequestCount(
  daemon: Awaited<ReturnType<typeof installMockDaemon>>,
  sessionId: string,
): number {
  return daemon.requests.filter(
    (request) =>
      request.method === 'GET' &&
      new URL(request.path, 'http://localhost').pathname ===
        `/session/${sessionId}/status`,
  ).length;
}

test('opens complete PR details from the in-session header on touch @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const sessionId = 'session-pr-header-touch';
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
        headSha: 'c'.repeat(40),
        mergeable: 'conflicting',
        checks: 'failing',
        failingChecks: [
          'CI / unit with a long readable check name',
          'CI / lint',
        ],
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 3,
      },
    },
  ];
  const daemon = await openSession(
    page,
    String(testInfo.project.use.baseURL),
    sessionId,
    'A long conversation title whose PR decision stays reachable',
    prs,
  );
  const summary = page.locator('[data-web-shell-session-pr-summary]');
  await expect(summary).toBeVisible();
  await expect(summary).toContainText('#200 +1');
  await expect(summary).toContainText('Merge conflict');
  const primaryLabel = summary.locator('[data-pr-summary-status]');
  await expect(primaryLabel).toBeVisible();
  expect(
    await primaryLabel.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true);
  const lineMetrics = await page.evaluate(() => {
    const workspace = document
      .querySelector('[data-testid="chat-header-workspace"]')!
      .getBoundingClientRect();
    const action = document
      .querySelector('[data-web-shell-environment-toggle]')!
      .getBoundingClientRect();
    const prSummary = document
      .querySelector('[data-web-shell-session-pr-summary]')!
      .getBoundingClientRect();
    return {
      workspaceTop: workspace.top,
      actionTop: action.top,
      primaryBottom: Math.max(workspace.bottom, action.bottom),
      summaryTop: prSummary.top,
    };
  });
  expect(
    Math.abs(lineMetrics.workspaceTop - lineMetrics.actionTop),
  ).toBeLessThan(1);
  expect(lineMetrics.summaryTop).toBeGreaterThanOrEqual(
    lineMetrics.primaryBottom,
  );
  const requestsBefore = statusRequestCount(daemon, sessionId);

  await summary.tap();

  const details = page.locator('[data-web-shell-session-details-content]');
  await expect(details).toBeVisible();
  await expect(details).toContainText('#200');
  await expect(details).toContainText('#100');
  await expect(details).toContainText('CI failing (2)');
  await expect(details).toContainText(
    'CI / unit with a long readable check name',
  );
  await expect(details).toContainText('3 unresolved review threads');
  await expect(
    page.locator('[data-web-shell-session-action-sheet]'),
  ).toHaveCount(0);
  await expect
    .poll(() => statusRequestCount(daemon, sessionId))
    .toBe(requestsBefore + 1);
  await details.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(
    details.locator('[data-web-shell-session-id-copy]'),
  ).toBeVisible();
  const dialogBox = await details.boundingBox();
  expect(dialogBox).not.toBeNull();
  expect(dialogBox!.x).toBeGreaterThanOrEqual(0);
  expect(dialogBox!.y).toBeGreaterThanOrEqual(0);
  expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(390);
  expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(844);
  await expect(details).toHaveCSS('opacity', '1');
  expect(
    await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    })),
  ).toEqual({ width: 390, scrollWidth: 390 });
  const mobileDetailsScreenshot = testInfo.outputPath(
    'mobile-pr-status-details.png',
  );
  await page.screenshot({ path: mobileDetailsScreenshot });
  await testInfo.attach('mobile-pr-status-details', {
    path: mobileDetailsScreenshot,
    contentType: 'image/png',
  });

  await summary.tap();
  await expect(details).toHaveCount(0);
  await expect(summary).toBeFocused();
});

test('keeps pending status reachable across a compact-to-wide resize @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const sessionId = 'session-pr-header-resize';
  const daemon = await openSession(
    page,
    String(testInfo.project.use.baseURL),
    sessionId,
    'Pending checks remain visible at the narrowest supported phone width',
    [
      {
        number: 201,
        url: 'https://github.com/example/repo/pull/201',
        state: 'open',
        activity: {
          observedAt,
          commentsObservedAt: observedAt,
          headSha: 'd'.repeat(40),
          mergeable: 'unknown',
          checks: 'pending',
          reviewDecision: 'review_required',
        },
      },
    ],
  );
  const summary = page.locator('[data-web-shell-session-pr-summary]');
  await expect(summary).toBeVisible();
  await expect(summary).toContainText('#201');
  await expect(summary).toContainText('Checks pending');
  const primaryLabel = summary.locator('[data-pr-summary-status]');
  await expect(primaryLabel).toBeVisible();
  expect(
    await primaryLabel.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true);
  expect(
    await page.evaluate(() =>
      Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    ),
  ).toBe(320);
  const mobile320Screenshot = testInfo.outputPath('mobile-pr-status-320.png');
  await page.screenshot({ path: mobile320Screenshot });
  await testInfo.attach('mobile-pr-status-320', {
    path: mobile320Screenshot,
    contentType: 'image/png',
  });

  const requestsBefore = statusRequestCount(daemon, sessionId);
  await summary.tap();
  const details = page.locator('[data-web-shell-session-details-content]');
  await expect(details).toBeVisible();
  await expect(details).toContainText('Checks pending');
  await expect
    .poll(() => statusRequestCount(daemon, sessionId))
    .toBe(requestsBefore + 1);
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(summary).toBeVisible();
  await expect(summary).toContainText('Checks pending');
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);

  await summary.click();
  await expect(details).toBeVisible();
  await expect(details).toContainText('Checks pending');
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(summary).toBeFocused();
});

test('keeps the original compact header when a session has no bound PR @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const sessionId = 'session-pr-header-none';
  const statusLoaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/session/${sessionId}/status` &&
      response.status() === 200,
  );
  await openSession(
    page,
    String(testInfo.project.use.baseURL),
    sessionId,
    'A session without a PR has an unchanged header',
    [],
  );
  await statusLoaded;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );

  const header = page.getByTestId('chat-context-header');
  await expect(header).toBeVisible();
  await expect(page.locator('[data-web-shell-session-pr-summary]')).toHaveCount(
    0,
  );
  expect(
    await header.evaluate((element) => getComputedStyle(element).marginBottom),
  ).toBe('0px');
  const lineMetrics = await page.evaluate(() => {
    const workspace = document
      .querySelector('[data-testid="chat-header-workspace"]')!
      .getBoundingClientRect();
    const action = document
      .querySelector('[data-web-shell-environment-toggle]')!
      .getBoundingClientRect();
    return { workspaceTop: workspace.top, actionTop: action.top };
  });
  expect(
    Math.abs(lineMetrics.workspaceTop - lineMetrics.actionTop),
  ).toBeLessThan(1);
});
