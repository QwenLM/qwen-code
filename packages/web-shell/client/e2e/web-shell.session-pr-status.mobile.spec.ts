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

test('renders a single-row compact PR action button on touch with zero extra header height and opens bottom sheet @smoke', async ({
  page,
}, testInfo) => {
  // A phone's usable height once browser chrome is excluded, so the sheet
  // genuinely overflows and the scroll step below is load-bearing.
  await page.setViewportSize({ width: 390, height: 600 });
  const sessionId = 'session-pr-header-touch';
  const prs: DaemonSessionPrInfo[] = [
    // Enough bindings that the sheet content genuinely overflows, so the
    // scroll-to-the-copy-button step below exercises a real scroll.
    ...[100, 101, 102, 103, 104, 105, 106, 107, 108].map((number) => ({
      number,
      url: `https://github.com/example/repo/pull/${number}`,
      state: 'closed' as const,
    })),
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
  const summary = page.locator(
    '[data-testid="chat-context-header"] [data-web-shell-session-pr-summary]',
  );
  await expect(summary).toBeVisible();
  await expect(summary).not.toHaveAttribute('data-web-shell-pr-badge');
  await expect(summary).toHaveAttribute('data-pr-attention-tone', 'danger');
  await expect(summary).toHaveAttribute('aria-label', /#200/);
  await expect(summary).toHaveAttribute('aria-label', /Merge conflict/);
  await expect(summary).toHaveAttribute('aria-label', /CI failing \(2\)/);
  await expect(summary).toHaveAttribute(
    'aria-label',
    /3 unresolved review threads/,
  );
  await expect(
    summary.locator('[data-pr-attention-dot][data-pr-attention-tone="danger"]'),
  ).toBeVisible();

  // The compact PR trigger sits inline in the existing header action row with
  // zero extra vertical header height and stays centered with sibling controls.
  const lineMetrics = await page.evaluate(() => {
    const header = document
      .querySelector('[data-testid="chat-context-header"]')!
      .getBoundingClientRect();
    const hamburger = document
      .querySelector('button[aria-label="Toggle menu"]')!
      .getBoundingClientRect();
    const workspace = document
      .querySelector('[data-testid="chat-header-workspace"]')!
      .getBoundingClientRect();
    const prAction = document
      .querySelector('[data-web-shell-session-pr-summary]')!
      .getBoundingClientRect();
    const action = document
      .querySelector('[data-web-shell-environment-toggle]')!
      .getBoundingClientRect();
    // The mobile-access QR entry must survive alongside the PR trigger in the
    // compact leading-action fragment (R3-4).
    const qr = document
      .querySelector('button[aria-label="Mobile access"]')!
      .getBoundingClientRect();
    const centerY = (rect: DOMRect) => rect.top + rect.height / 2;
    return {
      headerHeight: header.height,
      prWidth: prAction.width,
      prHeight: prAction.height,
      hamburgerCenterY: centerY(hamburger),
      workspaceCenterY: centerY(workspace),
      prActionCenterY: centerY(prAction),
      actionCenterY: centerY(action),
      qrCenterY: centerY(qr),
      qrWidth: qr.width,
      qrHeight: qr.height,
      hamburgerWidth: hamburger.width,
      hamburgerHeight: hamburger.height,
      actionWidth: action.width,
      actionHeight: action.height,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    };
  });
  expect(lineMetrics.headerHeight).toBeLessThanOrEqual(56);
  expect(lineMetrics.prWidth).toBeLessThanOrEqual(34);
  expect(lineMetrics.prHeight).toBeLessThanOrEqual(34);
  // Upper bounds alone would still pass if a control shrank below the design's
  // 30x30 touch floor, so every header control is bounded from both sides.
  for (const [width, height] of [
    [lineMetrics.prWidth, lineMetrics.prHeight],
    [lineMetrics.qrWidth, lineMetrics.qrHeight],
    [lineMetrics.hamburgerWidth, lineMetrics.hamburgerHeight],
    [lineMetrics.actionWidth, lineMetrics.actionHeight],
  ]) {
    expect(width).toBeGreaterThanOrEqual(30);
    expect(height).toBeGreaterThanOrEqual(30);
  }
  expect(
    Math.abs(lineMetrics.hamburgerCenterY - lineMetrics.workspaceCenterY),
  ).toBeLessThan(2);
  expect(
    Math.abs(lineMetrics.workspaceCenterY - lineMetrics.prActionCenterY),
  ).toBeLessThan(2);
  expect(
    Math.abs(lineMetrics.prActionCenterY - lineMetrics.qrCenterY),
  ).toBeLessThan(2);
  expect(
    Math.abs(lineMetrics.qrCenterY - lineMetrics.actionCenterY),
  ).toBeLessThan(2);
  expect(lineMetrics.scrollWidth).toBe(lineMetrics.clientWidth);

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
  // Terminal bindings start collapsed behind the shared summary toggle, so the
  // older PR is only listed once the reviewer opens that group.
  const terminalToggle = sheet.locator(
    '[data-web-shell-session-pr-terminal-toggle]',
  );
  await expect(terminalToggle).toContainText('Merged / closed PRs (9)');
  await expect(sheet).not.toContainText('#100');
  await terminalToggle.tap();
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
  expect(sheetBox!.y + sheetBox!.height).toBeLessThanOrEqual(600);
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

  // The content must really overflow, otherwise a scroll assertion would pass
  // vacuously on a container that never scrolls.
  expect(
    await scroller.evaluate(
      (element) => element.scrollHeight > element.clientHeight,
    ),
  ).toBe(true);
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect
    .poll(async () => scroller.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  const copyButton = sheet.locator('[data-web-shell-session-id-copy]');
  await expect(copyButton).toBeVisible();
  await expect(copyButton).toBeInViewport();

  await sheet.getByRole('button', { name: /^close$/i }).tap();
  await expect(sheet).toHaveCount(0);
  await expect(summary).toBeFocused();
});

test('keeps single-row compact PR action and readable title at 320px and hands off cleanly to desktop sidebar/collapsed rules @smoke', async ({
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
  await expect(summary).toBeVisible();
  await expect(summary).toHaveAttribute('aria-label', /#201/);
  await expect(summary).toHaveAttribute('aria-label', /Checks pending/);
  await expect(
    summary.locator(
      '[data-pr-attention-dot][data-pr-attention-tone="muted"][data-pr-attention-pulse]',
    ),
  ).toBeVisible();
  const narrowMetrics = await page.evaluate(() => {
    const header = document
      .querySelector('[data-testid="chat-context-header"]')!
      .getBoundingClientRect();
    const title = document
      .querySelector(
        '[data-testid="chat-context-header"] [class*="primaryContent"]',
      )!
      .getBoundingClientRect();
    const prAction = document
      .querySelector('[data-web-shell-session-pr-summary]')!
      .getBoundingClientRect();
    const hamburger = document
      .querySelector('button[aria-label="Toggle menu"]')!
      .getBoundingClientRect();
    const qr = document
      .querySelector('button[aria-label="Mobile access"]')!
      .getBoundingClientRect();
    const action = document
      .querySelector('[data-web-shell-environment-toggle]')!
      .getBoundingClientRect();
    return {
      headerHeight: header.height,
      titleWidth: title.width,
      prLeft: prAction.left,
      prRight: prAction.right,
      controlSizes: [prAction, hamburger, qr, action].map((rect) => ({
        width: rect.width,
        height: rect.height,
      })),
      scrollWidth: Math.max(
        document.documentElement.scrollWidth,
        document.body.scrollWidth,
      ),
    };
  });
  expect(narrowMetrics.headerHeight).toBeLessThanOrEqual(56);
  expect(narrowMetrics.titleWidth).toBeGreaterThanOrEqual(30);
  for (const size of narrowMetrics.controlSizes) {
    expect(size.width).toBeGreaterThanOrEqual(30);
    expect(size.height).toBeGreaterThanOrEqual(30);
  }
  expect(narrowMetrics.prLeft).toBeGreaterThanOrEqual(0);
  expect(narrowMetrics.prRight).toBeLessThanOrEqual(320);
  expect(narrowMetrics.scrollWidth).toBe(320);
  const mobile320Screenshot = testInfo.outputPath('mobile-pr-status-320.png');
  await page.screenshot({ path: mobile320Screenshot });
  await testInfo.attach('mobile-pr-status-320', {
    path: mobile320Screenshot,
    contentType: 'image/png',
  });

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

  // Resizing to desktop with the sidebar expanded dismisses the mobile sheet
  // and hides the header PR entry because the sidebar already displays it.
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(sheet).toHaveCount(0);
  const details = page.locator('[data-web-shell-session-details-content]');
  await expect(details).toHaveCount(0);
  await expect(summary).toHaveCount(0);

  // Collapsing the desktop sidebar brings back the desktop header pill.
  await page.locator('[data-web-shell-sidebar-collapse]').click();
  await expect(summary).toBeVisible();
  await expect(summary).toContainText('#201');
  await expect(summary).toContainText('Checks pending');
  await summary.click();
  await expect(details).toBeVisible();
  await expect(details).toContainText('Checks pending');
  await expect(sheet).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(summary).toBeFocused();
});

test('keeps the exact same single-row compact header height whether or not a PR is bound @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const baseURL = String(testInfo.project.use.baseURL);

  // First measure a PR-bound session at 320 px.
  await openSession(
    page,
    baseURL,
    'session-pr-header-with-pr',
    'A session with a PR keeps the same single-row header height',
    [
      {
        number: 202,
        url: 'https://github.com/example/repo/pull/202',
        state: 'open',
      },
    ],
  );
  await expect(
    page.locator('[data-web-shell-session-pr-summary]'),
  ).toBeVisible();
  const heightWithPr = await page.evaluate(
    () =>
      document
        .querySelector('[data-testid="chat-context-header"]')!
        .getBoundingClientRect().height,
  );

  // Then measure a no-PR session at the same 320 px viewport and compare directly.
  const sessionId = 'session-pr-header-none';
  const statusLoaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/session/${sessionId}/status` &&
      response.status() === 200,
  );
  await openSession(
    page,
    baseURL,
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
  const lineMetrics = await page.evaluate(() => {
    const headerBox = document
      .querySelector('[data-testid="chat-context-header"]')!
      .getBoundingClientRect();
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
      headerHeight: headerBox.height,
      hamburgerCenterY: centerY(hamburger),
      workspaceCenterY: centerY(workspace),
      actionCenterY: centerY(action),
    };
  });
  expect(lineMetrics.headerHeight).toBeLessThanOrEqual(56);
  expect(heightWithPr).toBe(lineMetrics.headerHeight);
  expect(
    Math.abs(lineMetrics.hamburgerCenterY - lineMetrics.workspaceCenterY),
  ).toBeLessThan(2);
  expect(
    Math.abs(lineMetrics.workspaceCenterY - lineMetrics.actionCenterY),
  ).toBeLessThan(2);
});
