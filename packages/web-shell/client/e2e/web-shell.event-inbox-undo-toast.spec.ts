import { expect, test } from './utils/test';
import type { Locator, Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/event-inbox-undo-e2e/project';

function createScenario(extraErrors = 0) {
  const extraErrorSessions = Array.from(
    { length: extraErrors },
    (_, index) => ({
      sessionId: `extra-error-${index + 1}`,
      displayName: `Extra failed turn ${index + 1}`,
      hasTurnError: true,
      hasActivePrompt: false,
      workspaceCwd,
      clientCount: 1,
      updatedAt: `2026-12-14T09:5${index}:00.000Z`,
      branch: { name: `fix/extra-${index + 1}`, baseBranch: 'main' },
    }),
  );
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
      ...extraErrorSessions,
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
      ],
    },
  });
}

async function centerPoint(locator: Locator) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return {
    x: box!.x + box!.width / 2,
    y: box!.y + box!.height / 2,
    box: box!,
  };
}

async function expectElementAtPoint(page: Page, locator: Locator) {
  const { x, y } = await centerPoint(locator);
  const hits = await locator.evaluate(
    (target, point) => {
      const hit = document.elementFromPoint(point.x, point.y);
      return Boolean(hit && (target === hit || target.contains(hit)));
    },
    { x, y },
  );
  expect(hits).toBe(true);
  return { x, y };
}

function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

const fixCard = (page: Page) =>
  page
    .locator('[data-testid="event-inbox-card"]')
    .filter({ hasText: 'Fix flaky parser' });

async function openInbox(
  page: Page,
  baseURL: string,
  width: number,
  height: number,
  extraErrors = 0,
) {
  await page.setViewportSize({ width, height });
  await installMockDaemon(page, createScenario(extraErrors), { baseURL });
  await page.route('**/daemon/inbox/agent', (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.goto('/event-inbox?lang=en');
  await expect(page.getByTestId('event-inbox-workbench')).toBeVisible();
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(
    3 + extraErrors,
  );
}

test('undo toast stays clear of the desktop composer and model picker opens @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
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
    'wide',
  );
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(3);

  await fixCard(page).click();
  const sidePane = page.getByTestId('event-inbox-side-pane');
  await expect(sidePane).toBeVisible();
  await expect(page.getByTestId('event-inbox-side-title')).toContainText(
    'Fix flaky parser',
  );
  const modelButton = page.locator('[data-web-shell-model-button]').first();
  const addButton = page.getByTestId('composer-add-menu-trigger').first();
  await expect(modelButton).toBeVisible();
  await expect(addButton).toBeVisible();

  await page.getByTestId('event-inbox-done-and-next').click();
  const undoToast = page.getByTestId('event-inbox-undo-toast');
  await expect(undoToast).toBeVisible();
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(2);
  const leftBox = await page.getByTestId('event-inbox-list-pane').boundingBox();
  const rightBox = await page
    .getByTestId('event-inbox-right-column')
    .boundingBox();
  const toastBox = await undoToast.boundingBox();
  expect(leftBox).not.toBeNull();
  expect(rightBox).not.toBeNull();
  expect(toastBox).not.toBeNull();
  expect(toastBox!.x).toBeGreaterThanOrEqual(leftBox!.x - 1);
  expect(toastBox!.x + toastBox!.width).toBeLessThanOrEqual(
    leftBox!.x + leftBox!.width + 1,
  );
  expect(toastBox!.x + toastBox!.width).toBeLessThanOrEqual(rightBox!.x + 1);
  expect(overlaps(toastBox!, (await centerPoint(modelButton)).box)).toBe(false);
  expect(overlaps(toastBox!, (await centerPoint(addButton)).box)).toBe(false);

  await expect(undoToast).toBeVisible();
  const modelPoint = await expectElementAtPoint(page, modelButton);
  await page.mouse.click(modelPoint.x, modelPoint.y);
  const modelPicker = page.locator('[data-web-shell-model-picker]').first();
  await expect(modelPicker).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(modelPicker).toBeHidden();
});

test('undo toast stays clear of the narrow composer and model picker opens @smoke', async ({
  page,
}, testInfo) => {
  await openInbox(page, String(testInfo.project.use.baseURL), 390, 844);
  await fixCard(page).click();
  const narrowOverlay = page.getByTestId('event-inbox-narrow-overlay');
  await expect(narrowOverlay).toBeVisible();
  await expect(page.getByTestId('event-inbox-side-title')).toContainText(
    'Fix flaky parser',
  );
  const modelButton = page.locator('[data-web-shell-model-button]').first();
  const addButton = page.getByTestId('composer-add-menu-trigger').first();
  await expect(modelButton).toBeVisible();
  await expect(addButton).toBeVisible();

  await page.getByTestId('event-inbox-done-and-next').click();
  const undoToast = page.getByTestId('event-inbox-undo-toast');
  await expect(undoToast).toBeVisible();
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(2);
  const overlayBox = await narrowOverlay.boundingBox();
  const toastBox = await undoToast.boundingBox();
  const footerBox = await page.evaluate(() => {
    const surface = document.querySelector(
      '[data-testid="event-inbox-narrow-overlay"] [data-testid="chat-surface"]',
    );
    const footer = surface?.lastElementChild;
    if (!(footer instanceof HTMLElement)) return null;
    const rect = footer.getBoundingClientRect();
    return {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    };
  });
  expect(overlayBox).not.toBeNull();
  expect(toastBox).not.toBeNull();
  expect(footerBox).not.toBeNull();
  expect(toastBox!.y + toastBox!.height).toBeLessThanOrEqual(footerBox!.y + 1);
  expect(toastBox!.x).toBeGreaterThanOrEqual(0);
  expect(toastBox!.x + toastBox!.width).toBeLessThanOrEqual(390);
  expect(overlaps(toastBox!, (await centerPoint(modelButton)).box)).toBe(false);
  expect(overlaps(toastBox!, (await centerPoint(addButton)).box)).toBe(false);

  await expect(undoToast).toBeVisible();
  const modelPoint = await expectElementAtPoint(page, modelButton);
  await page.mouse.click(modelPoint.x, modelPoint.y);
  const modelSheet = page
    .locator('[data-web-shell-model-picker], [data-web-shell-model-sheet]')
    .first();
  await expect(modelSheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(modelSheet).toBeHidden();
});

test('undo toast Undo button restores the acknowledged item in narrow overlay @smoke', async ({
  page,
}, testInfo) => {
  await openInbox(page, String(testInfo.project.use.baseURL), 390, 844);
  await fixCard(page).click();
  await expect(page.getByTestId('event-inbox-narrow-overlay')).toBeVisible();
  await page.getByTestId('event-inbox-done-and-next').click();
  const undoToast = page.getByTestId('event-inbox-undo-toast');
  await expect(undoToast).toBeVisible();
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(2);
  const undoPoint = await expectElementAtPoint(
    page,
    page.getByTestId('event-inbox-undo'),
  );
  await page.mouse.click(undoPoint.x, undoPoint.y);
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(3);
  await expect(undoToast).toBeHidden();
  await expect(page.getByTestId('event-inbox-side-title')).toContainText(
    'Fix flaky parser',
  );
});

test('undo toast keeps the side-pane Add menu clickable in narrow overlay @smoke', async ({
  page,
}, testInfo) => {
  await openInbox(page, String(testInfo.project.use.baseURL), 390, 844);
  await fixCard(page).click();
  await expect(page.getByTestId('event-inbox-narrow-overlay')).toBeVisible();
  const addButton = page.getByTestId('composer-add-menu-trigger').first();
  await expect(addButton).toBeVisible();
  await page.getByTestId('event-inbox-done-and-next').click();
  const undoToast = page.getByTestId('event-inbox-undo-toast');
  await expect(undoToast).toBeVisible();
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(2);
  await expect(undoToast).toBeVisible();
  const addPoint = await expectElementAtPoint(page, addButton);
  await page.mouse.click(addPoint.x, addPoint.y);
  const addMenu = page
    .locator(
      '[data-web-shell-mobile-add-menu], [data-slot="dropdown-menu-content"][data-state="open"]',
    )
    .first();
  await expect(addMenu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(addMenu).toBeHidden();
});

test('undo toast dedicated row keeps short-viewport Done controls clickable @smoke', async ({
  page,
}, testInfo) => {
  await openInbox(page, String(testInfo.project.use.baseURL), 390, 844);
  await fixCard(page).click();
  const narrowOverlay = page.getByTestId('event-inbox-narrow-overlay');
  await expect(narrowOverlay).toBeVisible();
  await page.getByTestId('event-inbox-done-and-next').click();
  const undoToast = page.getByTestId('event-inbox-undo-toast');
  await expect(undoToast).toBeVisible();
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(2);
  await expect(page.getByTestId('event-inbox-side-title')).toContainText(
    'PR #20433 CI triage',
  );

  // Shrink the viewport while the toast is visible: the dedicated row must keep
  // both the action bar and the Undo control hit-testable.
  await page.setViewportSize({ width: 390, height: 320 });
  await page.waitForTimeout(150);
  await expect(undoToast).toBeVisible();
  const toastBox = await undoToast.boundingBox();
  expect(toastBox).not.toBeNull();
  expect(toastBox!.y).toBeGreaterThanOrEqual(0);
  expect(toastBox!.y + toastBox!.height).toBeLessThanOrEqual(320);

  const doneNext = page.getByTestId('event-inbox-done-and-next');
  const done = page.getByTestId('event-inbox-side-ack');
  await expect(doneNext).toBeVisible();
  await expect(done).toBeVisible();
  const doneNextPoint = await expectElementAtPoint(page, doneNext);
  const donePoint = await expectElementAtPoint(page, done);
  await expectElementAtPoint(page, page.getByTestId('event-inbox-undo'));
  expect(overlaps(toastBox!, (await centerPoint(doneNext)).box)).toBe(false);
  expect(overlaps(toastBox!, (await centerPoint(done)).box)).toBe(false);

  // The footer stays user-reachable via a real wheel gesture on the nested
  // narrow ChatPane without moving the toast row or action bar.
  const sidePane = page.getByTestId('event-inbox-side-pane');
  const chatPane = sidePane.locator('[data-testid="chat-pane"]').first();
  await expect(chatPane).toBeVisible();
  const scrollBefore = await chatPane.evaluate((el) => el.scrollTop);
  const paneBox = await chatPane.boundingBox();
  expect(paneBox).not.toBeNull();
  await page.mouse.move(
    paneBox!.x + paneBox!.width / 2,
    paneBox!.y + paneBox!.height / 2,
  );
  await page.mouse.wheel(0, 300);
  await expect
    .poll(() => chatPane.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(scrollBefore);
  const modelButton = sidePane.locator('[data-web-shell-model-button]').first();
  const addButton = sidePane.getByTestId('composer-add-menu-trigger').first();
  await expectElementAtPoint(page, modelButton);
  await expectElementAtPoint(page, addButton);
  await expect(undoToast).toBeVisible();

  // A real click on Done acknowledges the current item instead of triggering Undo.
  await page.mouse.click(donePoint.x, donePoint.y);
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(1);
  await expect(page.getByTestId('event-inbox-side-title')).toContainText(
    'PR #20433 CI triage',
  );
  expect(doneNextPoint).toBeTruthy();
});

test('undo toast dedicated row stays clear of Done & Next with an expanded composer @smoke', async ({
  page,
}, testInfo) => {
  await openInbox(page, String(testInfo.project.use.baseURL), 568, 320);
  await fixCard(page).click();
  const sidePane = page.getByTestId('event-inbox-side-pane');
  await expect(sidePane).toBeVisible();
  await expect(page.getByTestId('event-inbox-narrow-overlay')).toBeVisible();

  await page.getByTestId('event-inbox-done-and-next').click();
  const undoToast = page.getByTestId('event-inbox-undo-toast');
  await expect(undoToast).toBeVisible();
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(2);
  await expect(page.getByTestId('event-inbox-side-title')).toContainText(
    'PR #20433 CI triage',
  );

  const editor = sidePane
    .locator('.cm-content, [contenteditable="true"], textarea')
    .first();
  await editor.fill('line one\nline two\nline three\nline four');
  const editorText = await editor.evaluate((el) =>
    el instanceof HTMLTextAreaElement ? el.value : (el.textContent ?? ''),
  );
  expect(editorText).toContain('line four');

  await expect(undoToast).toBeVisible();
  const doneNext = page.getByTestId('event-inbox-done-and-next');
  const done = page.getByTestId('event-inbox-side-ack');
  await expect(doneNext).toBeVisible();
  await expect(done).toBeVisible();
  const toastBox = await undoToast.boundingBox();
  expect(toastBox).not.toBeNull();
  const doneNextPoint = await expectElementAtPoint(page, doneNext);
  await expectElementAtPoint(page, done);
  await expectElementAtPoint(page, page.getByTestId('event-inbox-undo'));
  expect(overlaps(toastBox!, (await centerPoint(doneNext)).box)).toBe(false);
  expect(doneNextPoint).toBeTruthy();
});

test('undo toast stays visible for bulk Done with filters expanded at 390x320 @smoke', async ({
  page,
}, testInfo) => {
  await openInbox(page, String(testInfo.project.use.baseURL), 390, 320, 1);
  const filters = page.locator('details').first();
  if ((await filters.getAttribute('open')) === null) {
    await filters.locator('summary').click();
  }
  await expect(filters).toHaveAttribute('open', '');

  const bulkDone = page.getByTestId('event-inbox-ack-visible');
  await expect(bulkDone).toBeVisible();
  await expect(bulkDone).toContainText('3');
  await bulkDone.click();

  const undoToast = page.getByTestId('event-inbox-undo-toast');
  await expect(undoToast).toBeVisible();
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(1);
  const toastBox = await undoToast.boundingBox();
  expect(toastBox).not.toBeNull();
  expect(toastBox!.y).toBeGreaterThanOrEqual(0);
  expect(toastBox!.y + toastBox!.height).toBeLessThanOrEqual(320);

  const undoPoint = await expectElementAtPoint(
    page,
    page.getByTestId('event-inbox-undo'),
  );
  await page.mouse.click(undoPoint.x, undoPoint.y);
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(4);
  await expect(undoToast).toBeHidden();
  await expect(filters).toHaveAttribute('open', '');
});
