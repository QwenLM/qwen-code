import { expect, test, type Locator } from '@playwright/test';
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
  let statusRequests = 0;
  let legacyCatalogRequests = 0;
  page.on('request', (request) => {
    if (request.method() !== 'GET') return;
    const url = new URL(request.url());
    if (url.pathname === `/session/${sessionId}/status`) {
      statusRequests += 1;
    }
    if (
      url.pathname.endsWith('/sessions') &&
      url.searchParams.get('size') === '200'
    ) {
      legacyCatalogRequests += 1;
    }
  });
  await page.goto(`/session/${sessionId}?lang=en`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId, replayedCount: scenario.events.length }),
  );
  return {
    daemon,
    statusRequestCount: () => statusRequests,
    legacyCatalogRequestCount: () => legacyCatalogRequests,
  };
}

async function waitForStableY(locator: Locator): Promise<void> {
  let previousY: number | undefined;
  await expect
    .poll(async () => {
      const box = await locator.boundingBox();
      if (!box) return false;
      const stable = previousY !== undefined && Math.abs(box.y - previousY) < 1;
      previousY = box.y;
      return stable;
    })
    .toBe(true);
}

test('opens complete PR details in the bottom sheet from the in-session header on touch @smoke', async ({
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
  const session = await openSession(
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
  await expect(summary).not.toHaveAttribute('data-web-shell-pr-badge');
  const primaryLabel = summary.locator('[data-pr-summary-status]');
  await expect(primaryLabel).toBeVisible();
  expect(
    await primaryLabel.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true);

  // Primary row controls — including the leading hamburger button — must stay
  // vertically aligned on the first row while the PR strip sits in flow below.
  const lineMetrics = await page.evaluate(() => {
    const hamburger = document
      .querySelector('button[aria-label="Toggle menu"]')!
      .getBoundingClientRect();
    const workspace = document
      .querySelector('[data-testid="chat-header-workspace"]')!
      .getBoundingClientRect();
    const action = document
      .querySelector('[data-web-shell-environment-toggle]')!
      .getBoundingClientRect();
    const prRow = document
      .querySelector('[data-web-shell-chat-header-pr-row]')!
      .getBoundingClientRect();
    const centerY = (rect: DOMRect) => rect.top + rect.height / 2;
    return {
      hamburgerCenterY: centerY(hamburger),
      workspaceCenterY: centerY(workspace),
      actionCenterY: centerY(action),
      primaryBottom: Math.max(
        hamburger.bottom,
        workspace.bottom,
        action.bottom,
      ),
      prRowTop: prRow.top,
    };
  });
  expect(
    Math.abs(lineMetrics.hamburgerCenterY - lineMetrics.workspaceCenterY),
  ).toBeLessThan(2);
  expect(
    Math.abs(lineMetrics.workspaceCenterY - lineMetrics.actionCenterY),
  ).toBeLessThan(2);
  expect(lineMetrics.prRowTop).toBeGreaterThanOrEqual(
    lineMetrics.primaryBottom - 1,
  );

  await expect
    .poll(() => session.statusRequestCount())
    .toBeGreaterThanOrEqual(1);
  await expect
    .poll(() => session.legacyCatalogRequestCount())
    .toBeGreaterThanOrEqual(1);
  const requestsBefore = session.statusRequestCount();
  const catalogBefore = session.legacyCatalogRequestCount();

  await summary.tap();

  const sheet = page.locator('[data-web-shell-session-action-sheet]');
  await expect(sheet).toBeVisible();
  await waitForStableY(sheet);
  await expect(sheet).toContainText('#200');
  await expect(sheet).toContainText('#100');
  await expect(sheet).toContainText('CI failing (2)');
  await expect(sheet).toContainText(
    'CI / unit with a long readable check name',
  );
  await expect(sheet).toContainText('3 unresolved review threads');
  await expect(
    page.locator('[data-web-shell-session-details-content]'),
  ).toHaveCount(0);
  await expect
    .poll(() => session.statusRequestCount())
    .toBe(requestsBefore + 1);
  expect(session.legacyCatalogRequestCount()).toBe(catalogBefore);

  // Opening the bottom sheet must keep the top PR conclusion visible instead
  // of auto-scrolling down to the session-ID copy button.
  const scroller = sheet.locator(
    '[data-web-shell-session-action-sheet-scroll]',
  );
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0);

  const sheetBox = await sheet.boundingBox();
  expect(sheetBox).not.toBeNull();
  expect(sheetBox!.x).toBeGreaterThanOrEqual(0);
  expect(sheetBox!.y).toBeGreaterThanOrEqual(0);
  expect(sheetBox!.x + sheetBox!.width).toBeLessThanOrEqual(390);
  expect(sheetBox!.y + sheetBox!.height).toBeLessThanOrEqual(844);
  await expect(sheet).toHaveCSS('opacity', '1');
  expect(
    await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    })),
  ).toEqual({ width: 390, scrollWidth: 390 });

  const mobileSheetScreenshot = testInfo.outputPath(
    'mobile-pr-status-sheet.png',
  );
  await page.screenshot({ path: mobileSheetScreenshot });
  await testInfo.attach('mobile-pr-status-sheet', {
    path: mobileSheetScreenshot,
    contentType: 'image/png',
  });

  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(sheet.locator('[data-web-shell-session-id-copy]')).toBeVisible();

  await sheet.getByRole('button', { name: /^close$/i }).tap();
  await expect(sheet).toHaveCount(0);
  await expect(summary).toBeFocused();
});

test('keeps pending status readable at 320px, hides when keyboard occludes, and switches cleanly to desktop popover @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const sessionId = 'session-pr-header-resize';
  const session = await openSession(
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
  const prRow = page.locator('[data-web-shell-chat-header-pr-row]');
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

  // Soft-keyboard occlusion hides the compact PR subrow to preserve space and
  // restores the primary row's bottom border; dismissing restores the subrow.
  const headerRow = page.locator('[class*="chatHeaderRow"]').first();
  await expect(headerRow).toHaveCSS('border-bottom-color', 'rgba(0, 0, 0, 0)');
  await page.evaluate(() => {
    document
      .querySelector('[data-web-shell-root]')!
      .setAttribute('data-visual-viewport-occluded', '');
  });
  await expect(prRow).toBeHidden();
  await expect(headerRow).not.toHaveCSS(
    'border-bottom-color',
    'rgba(0, 0, 0, 0)',
  );
  await page.evaluate(() => {
    document
      .querySelector('[data-web-shell-root]')!
      .removeAttribute('data-visual-viewport-occluded');
  });
  await expect(prRow).toBeVisible();
  await expect(headerRow).toHaveCSS('border-bottom-color', 'rgba(0, 0, 0, 0)');

  await expect
    .poll(() => session.statusRequestCount())
    .toBeGreaterThanOrEqual(1);
  const requestsBefore = session.statusRequestCount();
  await summary.tap();
  const sheet = page.locator('[data-web-shell-session-action-sheet]');
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText('Checks pending');
  await expect
    .poll(() => session.statusRequestCount())
    .toBe(requestsBefore + 1);

  // Resizing across the compact boundary dismisses the sheet and never leaves
  // both overlays mounted together.
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(sheet).toHaveCount(0);
  await expect(prRow).toHaveCount(0);
  const details = page.locator('[data-web-shell-session-details-content]');
  await expect(details).toHaveCount(0);

  await expect(summary).toBeVisible();
  await summary.click();
  await expect(details).toBeVisible();
  await expect(details).toContainText('Checks pending');
  await expect(sheet).toHaveCount(0);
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
  await expect(page.locator('[data-web-shell-chat-header-pr-row]')).toHaveCount(
    0,
  );
  await expect(page.locator('[data-web-shell-session-pr-summary]')).toHaveCount(
    0,
  );
  const lineMetrics = await page.evaluate(() => {
    const hamburger = document
      .querySelector('button[aria-label="Toggle menu"]')!
      .getBoundingClientRect();
    const workspace = document
      .querySelector('[data-testid="chat-header-workspace"]')!
      .getBoundingClientRect();
    const action = document
      .querySelector('[data-web-shell-environment-toggle]')!
      .getBoundingClientRect();
    const centerY = (rect: DOMRect) => rect.top + rect.height / 2;
    return {
      hamburgerCenterY: centerY(hamburger),
      workspaceCenterY: centerY(workspace),
      actionCenterY: centerY(action),
    };
  });
  expect(
    Math.abs(lineMetrics.hamburgerCenterY - lineMetrics.workspaceCenterY),
  ).toBeLessThan(2);
  expect(
    Math.abs(lineMetrics.workspaceCenterY - lineMetrics.actionCenterY),
  ).toBeLessThan(2);
});
