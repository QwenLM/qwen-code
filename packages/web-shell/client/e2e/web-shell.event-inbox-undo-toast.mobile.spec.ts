import { expect, test } from './utils/test';
import type { Locator, Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/event-inbox-undo-mobile-e2e/project';

function createScenario() {
  return createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'idle-session',
    displayName: 'Baseline chat',
    sessions: [
      {
        sessionId: 'approval-session',
        displayName: 'Approve deployment',
        isWaitingForPermission: true,
        hasActivePrompt: true,
        workspaceCwd,
        clientCount: 1,
        updatedAt: '2026-12-14T10:05:00.000Z',
        branch: { name: 'feat/deploy-guard', baseBranch: 'main' },
      },
      {
        sessionId: 'error-session',
        displayName: 'Fix flaky parser',
        hasTurnError: true,
        hasActivePrompt: false,
        workspaceCwd,
        clientCount: 1,
        updatedAt: '2026-12-14T10:04:00.000Z',
        branch: { name: 'fix/parser-edge', baseBranch: 'main' },
      },
      {
        sessionId: 'pr-failing-session',
        displayName: 'PR #20433 CI triage',
        hasActivePrompt: false,
        workspaceCwd,
        clientCount: 1,
        updatedAt: '2026-12-14T10:03:00.000Z',
        branch: { name: 'feat/pr-triage', baseBranch: 'main' },
        prs: [
          {
            number: 20433,
            url: 'https://github.com/QwenLM/qwen-code/pull/20433',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:03:00.000Z',
              checks: 'failing',
              failingChecksTotal: 2,
            },
          },
        ],
      },
      {
        sessionId: 'idle-session',
        displayName: 'Baseline chat',
        hasActivePrompt: false,
        workspaceCwd,
        clientCount: 1,
        updatedAt: '2026-12-14T10:00:00.000Z',
        branch: { name: 'main', baseBranch: 'main' },
      },
    ],
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'session_archive',
        'workspace_session_metadata',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    },
  });
}

const fixCard = (page: Page) =>
  page
    .locator('[data-testid="event-inbox-card"]')
    .filter({ hasText: 'Fix flaky parser' });

async function centerPoint(locator: Locator) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return {
    x: box!.x + box!.width / 2,
    y: box!.y + box!.height / 2,
  };
}

test('undo toast leaves a swipeable composer area for a tall touch PR header @smoke', async ({
  page,
  browserName,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installMockDaemon(page, createScenario(), {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/daemon/inbox/agent', (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.goto('/event-inbox?lang=en');
  await expect(page.getByTestId('event-inbox-workbench')).toBeVisible();
  await expect(page.getByTestId('event-inbox-workbench')).toHaveAttribute(
    'data-layout',
    'narrow',
  );
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(3);

  await fixCard(page).tap();
  const narrowOverlay = page.getByTestId('event-inbox-narrow-overlay');
  const sidePane = page.getByTestId('event-inbox-side-pane');
  await expect(narrowOverlay).toBeVisible();
  await expect(page.getByTestId('event-inbox-side-title')).toContainText(
    'Fix flaky parser',
  );
  const summary = sidePane.getByTestId('event-inbox-side-summary');
  await expect(summary).toBeVisible();
  expect(await summary.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(
    180,
  );
  await page.getByTestId('event-inbox-done-and-next').tap();
  const undoToast = page.getByTestId('event-inbox-undo-toast');
  await expect(undoToast).toBeVisible();
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(2);
  await expect(page.getByTestId('event-inbox-side-title')).toContainText(
    'PR #20433 CI triage',
  );
  await expect(summary).toBeVisible();
  expect(await summary.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(
    180,
  );
  const summaryHeadline = sidePane.getByTestId(
    'event-inbox-side-summary-headline',
  );
  await expect(summaryHeadline).toHaveText('PR #20433 needs action');
  const headlineVisibleRatio = await summaryHeadline.evaluate((el) => {
    const container = el.closest('[data-testid="event-inbox-side-summary"]');
    if (!(container instanceof HTMLElement)) return 0;
    const rect = el.getBoundingClientRect();
    const clip = container.getBoundingClientRect();
    const visible = Math.max(
      0,
      Math.min(rect.right, clip.right) - Math.max(rect.left, clip.left),
    );
    return rect.width > 0 ? visible / rect.width : 0;
  });
  expect(headlineVisibleRatio).toBeGreaterThan(0.9);
  const ops = sidePane.getByTestId('event-inbox-side-ops');
  const doneButton = sidePane.getByTestId('event-inbox-side-ack');
  await expect(ops).toBeVisible();
  await expect(doneButton).toBeVisible();
  await ops.evaluate((el) => {
    el.scrollLeft = el.scrollWidth - el.clientWidth;
  });
  const doneReachable = await doneButton.evaluate((target) => {
    const rect = target.getBoundingClientRect();
    const hit = document.elementFromPoint(
      rect.x + rect.width / 2,
      rect.y + rect.height / 2,
    );
    return Boolean(hit && (target === hit || target.contains(hit)));
  });
  expect(doneReachable).toBe(true);
  await ops.evaluate((el) => {
    el.scrollLeft = 0;
  });

  // Short touch viewport with the taller PR header and the toast row visible.
  await page.setViewportSize({ width: 390, height: 320 });
  await page.waitForTimeout(150);
  await expect(undoToast).toBeVisible();
  const headerBox = await page
    .locator('[data-testid="event-inbox-side-pane"] header')
    .boundingBox();
  expect(headerBox).not.toBeNull();
  expect(headerBox!.height).toBeLessThanOrEqual(200);
  const undoBox = await undoToast.boundingBox();
  expect(undoBox).not.toBeNull();
  expect(undoBox!.y).toBeGreaterThanOrEqual(0);
  expect(undoBox!.y + undoBox!.height).toBeLessThanOrEqual(320);

  const chatPane = sidePane.locator('[data-testid="chat-pane"]').first();
  const dims = await chatPane.evaluate((el) => ({
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
  expect(dims.clientHeight).toBeGreaterThanOrEqual(48);
  expect(dims.scrollHeight).toBeGreaterThan(dims.clientHeight);

  // Swipe upward on the nested chat pane to reveal the composer controls
  // while the Undo toast remains visible.
  const paneBox = await chatPane.boundingBox();
  expect(paneBox).not.toBeNull();
  const centerX = paneBox!.x + paneBox!.width / 2;
  const startY = paneBox!.y + paneBox!.height - 10;
  const endY = paneBox!.y + 10;
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: centerX, y: startY }],
    });
    for (const step of [0.25, 0.5, 0.75, 1]) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: centerX, y: startY + (endY - startY) * step }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
  } else {
    // Playwright 1.61 rejects wheel input under mobile WebKit and exposes no
    // CDP touch drag; verify scrollable overflow and position the pane for the
    // layout and tap checks (this fallback cannot verify a native swipe).
    expect(
      await chatPane.evaluate((el) => getComputedStyle(el).overflowY),
    ).toBe('auto');
    await chatPane.evaluate((el) => {
      el.scrollTop = Math.min(80, el.scrollHeight - el.clientHeight);
    });
  }
  await expect
    .poll(() => chatPane.evaluate((el) => el.scrollTop), { timeout: 3000 })
    .toBeGreaterThan(0);
  await page.waitForTimeout(150);
  await expect(undoToast).toBeVisible();

  const addButton = sidePane.getByTestId('composer-add-menu-trigger').first();
  const modelButton = sidePane.locator('[data-web-shell-model-button]').first();
  await expect(addButton).toBeVisible();
  await expect(modelButton).toBeVisible();
  for (const control of [addButton, modelButton]) {
    const point = await centerPoint(control);
    const hit = await control.evaluate((target, p) => {
      const el = document.elementFromPoint(p.x, p.y);
      return Boolean(el && (target === el || target.contains(el)));
    }, point);
    expect(hit).toBe(true);
  }

  await expect(undoToast).toBeVisible();
  await addButton.tap();
  await expect(undoToast).toBeVisible();
  const addMenu = page
    .locator(
      '[data-web-shell-mobile-add-menu], [data-slot="dropdown-menu-content"][data-state="open"]',
    )
    .first();
  await expect(addMenu).toBeVisible();
});
