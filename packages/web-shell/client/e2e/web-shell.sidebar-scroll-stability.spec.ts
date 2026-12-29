import type { Page } from '@playwright/test';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

const primaryCwd = '/tmp/qwen-code-primary';
const secondaryCwd = '/tmp/qwen-code-secondary';

function makeIso(minutesOffset: number): string {
  return new Date(
    Date.UTC(2026, 11, 1, 12, 0) - minutesOffset * 60_000,
  ).toISOString();
}

function buildPrimarySessions(): DaemonSessionSummary[] {
  const sessions: DaemonSessionSummary[] = [];
  for (let i = 0; i < 28; i += 1) {
    const stamp = makeIso(i * 10);
    if (i === 14) {
      sessions.push({
        sessionId: 'parent-mid',
        workspaceCwd: primaryCwd,
        createdAt: stamp,
        updatedAt: stamp,
        recencyAt: stamp,
        displayName: 'Parent Mid',
        clientCount: 0,
        hasActivePrompt: false,
      });
      sessions.push({
        sessionId: 'child-a1',
        parentSessionId: 'parent-mid',
        workspaceCwd: primaryCwd,
        createdAt: makeIso(i * 10 + 1),
        updatedAt: makeIso(i * 10 + 1),
        recencyAt: makeIso(i * 10 + 1),
        displayName: 'Child A1',
        clientCount: 0,
        hasActivePrompt: false,
      });
      sessions.push({
        sessionId: 'child-a2',
        parentSessionId: 'parent-mid',
        workspaceCwd: primaryCwd,
        createdAt: makeIso(i * 10 + 2),
        updatedAt: makeIso(i * 10 + 2),
        recencyAt: makeIso(i * 10 + 2),
        displayName: 'Child A2',
        clientCount: 0,
        hasActivePrompt: false,
      });
      continue;
    }
    sessions.push({
      sessionId: `root-${String(i).padStart(2, '0')}`,
      workspaceCwd: primaryCwd,
      createdAt: stamp,
      updatedAt: stamp,
      recencyAt: stamp,
      displayName: `Task ${String(i).padStart(2, '0')}`,
      clientCount: i === 0 ? 1 : 0,
      hasActivePrompt: false,
    });
  }
  return sessions;
}

async function expandWorkspaceListFully(page: Page, cwd: string) {
  const workspace = page.locator(`[data-sidebar-workspace="${cwd}"]`);
  for (let clicks = 0; clicks < 10; clicks += 1) {
    const showMore = workspace.getByRole('button', { name: /^Show \d+ more$/ });
    if ((await showMore.count()) === 0) break;
    await showMore.first().click();
  }
}

async function visibleTitlesInWorkspace(
  page: Page,
  cwd: string,
): Promise<string[]> {
  return page
    .locator(`[data-sidebar-workspace="${cwd}"] [data-web-shell-session-title]`)
    .allTextContents();
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 700 });
});

test('keeps scroll position and session order stable while scrolled into a workspace, then unfreezes at top', async ({
  page,
}, testInfo) => {
  const sessions = buildPrimarySessions();
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: primaryCwd,
    sessionId: 'root-00',
    displayName: 'Task 00',
    sessions,
    sessionCatalogVersion: { generation: 'scroll-stability', revision: 1 },
    capabilities: {
      sessionLiveStatePollIntervalMs: 150,
      features: [
        'session_events',
        'session_source_metadata',
        'session_recency_sort',
        'workspace_session_metadata',
        'workspace_session_live_state',
        'workspace_qualified_rest_core',
      ],
      workspaces: [
        { id: 'primary', cwd: primaryCwd, primary: true, trusted: true },
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 0 }),
  );

  await expandWorkspaceListFully(page, primaryCwd);
  const workspace = page.locator(`[data-sidebar-workspace="${primaryCwd}"]`);
  const parentRow = workspace
    .locator('[data-web-shell-session-title]')
    .filter({ hasText: 'Parent Mid' })
    .locator('..');
  await expect(parentRow).toBeVisible();
  // Expand Parent Mid so Child A1 and Child A2 are visible in the middle of the list.
  await workspace.locator('[data-web-shell-session-tree-count]').click();
  await expect(
    workspace
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: 'Child A1' }),
  ).toBeVisible();

  const body = page.locator('[data-web-shell-sidebar-body]');
  // P0 contract: the session list disables browser scroll anchoring so live
  // reorders cannot pull the sidebar viewport back to the top of the workspace.
  const listOverflowAnchor = await workspace
    .locator('[data-web-shell-session-title]')
    .first()
    .evaluate((title) => {
      let node: HTMLElement | null = title.parentElement;
      while (node) {
        if (getComputedStyle(node).overflowAnchor === 'none') return 'none';
        node = node.parentElement;
      }
      return 'auto';
    });
  expect(listOverflowAnchor).toBe('none');
  const targetScrollTop = await body.evaluate((el) => {
    const mid = Math.min(480, Math.max(200, el.scrollHeight - el.clientHeight));
    el.scrollTop = mid;
    el.dispatchEvent(new Event('scroll'));
    return el.scrollTop;
  });
  expect(targetScrollTop).toBeGreaterThanOrEqual(200);

  const titlesBefore = await visibleTitlesInWorkspace(page, primaryCwd);
  const parentIndexBefore = titlesBefore.indexOf('Parent Mid');
  const childA1IndexBefore = titlesBefore.indexOf('Child A1');
  const childA2IndexBefore = titlesBefore.indexOf('Child A2');
  expect(parentIndexBefore).toBeGreaterThan(10);
  expect(childA1IndexBefore).toBe(parentIndexBefore + 1);
  expect(childA2IndexBefore).toBe(parentIndexBefore + 2);

  // User clicks Child A1, then quickly switches to Child A2 while live-state
  // promotes Child A1 (and therefore Parent Mid's whole family) to newest.
  await workspace
    .locator('[data-web-shell-session-title]')
    .filter({ hasText: 'Child A1' })
    .click();
  await workspace
    .locator('[data-web-shell-session-title]')
    .filter({ hasText: 'Child A2' })
    .click();

  const promotedStamp = '2026-12-30T00:00:00.000Z';
  await page.route(
    /\/workspaces\/[^/]+\/sessions\/live-state\/?$/,
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          v: 1,
          catalogVersion: { generation: 'scroll-stability', revision: 1 },
          sessions: [
            {
              sessionId: 'child-a1',
              clientCount: 1,
              hasActivePrompt: true,
              isWaitingForPermission: false,
              isWaitingForUserQuestion: false,
              updatedAt: promotedStamp,
              recencyAt: promotedStamp,
            },
          ],
        }),
      });
    },
  );

  // Confirm live-state updated Child A1's running indicator in place.
  await expect(
    workspace.locator('[data-web-shell-session-running]'),
  ).toHaveCount(1);

  // Scroll position did NOT jump back to the workspace top, and the family stayed frozen.
  const scrollAfterPromote = await body.evaluate((el) => el.scrollTop);
  expect(Math.abs(scrollAfterPromote - targetScrollTop)).toBeLessThanOrEqual(2);
  const titlesWhileFrozen = await visibleTitlesInWorkspace(page, primaryCwd);
  expect(titlesWhileFrozen.indexOf('Parent Mid')).toBe(parentIndexBefore);
  expect(titlesWhileFrozen.indexOf('Child A1')).toBe(childA1IndexBefore);
  expect(titlesWhileFrozen.indexOf('Child A2')).toBe(childA2IndexBefore);

  // Scrolling back to the top releases the freeze so Parent Mid + children move to top.
  await body.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect
    .poll(async () => (await visibleTitlesInWorkspace(page, primaryCwd))[0])
    .toBe('Parent Mid');
  const titlesAfterUnfreeze = await visibleTitlesInWorkspace(page, primaryCwd);
  expect(titlesAfterUnfreeze.slice(0, 3)).toEqual([
    'Parent Mid',
    'Child A1',
    'Child A2',
  ]);
  expect(await body.evaluate((el) => el.scrollTop)).toBe(0);
});

test('freezes and unfreezes a secondary workspace independently of an earlier workspace above it', async ({
  page,
}, testInfo) => {
  const primarySessions: DaemonSessionSummary[] = Array.from(
    { length: 5 },
    (_, i) => {
      const stamp = makeIso(i * 10);
      return {
        sessionId: `prim-${i}`,
        workspaceCwd: primaryCwd,
        createdAt: stamp,
        updatedAt: stamp,
        recencyAt: stamp,
        displayName: `Primary ${i}`,
        clientCount: i === 0 ? 1 : 0,
        hasActivePrompt: false,
      };
    },
  );
  const secondarySessions: DaemonSessionSummary[] = Array.from(
    { length: 26 },
    (_, i) => {
      const stamp = makeIso(i * 10);
      return {
        sessionId: `sec-${String(i).padStart(2, '0')}`,
        workspaceCwd: secondaryCwd,
        createdAt: stamp,
        updatedAt: stamp,
        recencyAt: stamp,
        displayName: `Secondary ${String(i).padStart(2, '0')}`,
        clientCount: 0,
        hasActivePrompt: false,
      };
    },
  );

  const scenario = createWebShellDaemonScenario({
    workspaceCwd: primaryCwd,
    sessionId: 'prim-0',
    displayName: 'Primary 0',
    sessions: [...primarySessions, ...secondarySessions],
    sessionCatalogVersion: { generation: 'secondary-stability', revision: 1 },
    capabilities: {
      sessionLiveStatePollIntervalMs: 150,
      features: [
        'session_events',
        'session_source_metadata',
        'session_recency_sort',
        'workspace_session_metadata',
        'workspace_session_live_state',
        'workspace_qualified_rest_core',
      ],
      workspaces: [
        { id: 'primary', cwd: primaryCwd, primary: true, trusted: true },
        { id: 'secondary', cwd: secondaryCwd, primary: false, trusted: true },
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 0 }),
  );

  await expandWorkspaceListFully(page, secondaryCwd);
  const secondaryWs = page.locator(
    `[data-sidebar-workspace="${secondaryCwd}"]`,
  );
  await expect(
    secondaryWs
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: 'Secondary 25' }),
  ).toBeAttached();

  const body = page.locator('[data-web-shell-sidebar-body]');
  const { midScrollTop, secondaryTopScrollTop } = await page.evaluate((cwd) => {
    const scroller = document.querySelector<HTMLElement>(
      '[data-web-shell-sidebar-body]',
    )!;
    const ws = document.querySelector<HTMLElement>(
      `[data-sidebar-workspace="${cwd}"]`,
    )!;
    const scrollerRect = scroller.getBoundingClientRect();
    const wsRect = ws.getBoundingClientRect();
    const topOfWs = Math.round(
      scroller.scrollTop + wsRect.top - scrollerRect.top,
    );
    const mid = Math.min(
      topOfWs + 420,
      scroller.scrollHeight - scroller.clientHeight,
    );
    scroller.scrollTop = mid;
    scroller.dispatchEvent(new Event('scroll'));
    return {
      midScrollTop: scroller.scrollTop,
      secondaryTopScrollTop: topOfWs,
    };
  }, secondaryCwd);
  expect(secondaryTopScrollTop).toBeGreaterThan(80);
  expect(midScrollTop).toBeGreaterThan(secondaryTopScrollTop + 200);

  const titlesBefore = await visibleTitlesInWorkspace(page, secondaryCwd);
  const sec16Index = titlesBefore.indexOf('Secondary 16');
  expect(sec16Index).toBe(16);

  const promotedStamp = '2026-12-30T00:00:00.000Z';
  await page.route(
    /\/workspaces\/[^/]+\/sessions\/live-state\/?$/,
    async (route) => {
      const url = route.request().url();
      const isSecondary = url.includes(encodeURIComponent(secondaryCwd));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          v: 1,
          catalogVersion: { generation: 'secondary-stability', revision: 1 },
          sessions: isSecondary
            ? [
                {
                  sessionId: 'sec-16',
                  clientCount: 1,
                  hasActivePrompt: true,
                  isWaitingForPermission: false,
                  isWaitingForUserQuestion: false,
                  updatedAt: promotedStamp,
                  recencyAt: promotedStamp,
                },
              ]
            : [],
        }),
      });
    },
  );

  await expect(
    secondaryWs.locator('[data-web-shell-session-running]'),
  ).toHaveCount(1);
  expect(
    Math.abs((await body.evaluate((el) => el.scrollTop)) - midScrollTop),
  ).toBeLessThanOrEqual(2);
  expect(
    (await visibleTitlesInWorkspace(page, secondaryCwd)).indexOf(
      'Secondary 16',
    ),
  ).toBe(16);

  // Scroll back only to the top of the secondary workspace (scrollTop still > 0).
  await body.evaluate((el, top) => {
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll'));
  }, secondaryTopScrollTop);
  await expect
    .poll(async () => (await visibleTitlesInWorkspace(page, secondaryCwd))[0])
    .toBe('Secondary 16');
});
