import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const WORKSPACE_CWD = '/tmp/qwen-web-shell-e2e';
const MAIN = 'split-main-session';
const SESSION_A = 'split-session-a';
const SESSION_B = 'split-session-b';
const SESSION_C = 'split-session-c';

test('keeps keyboard focus on the moved pane drag handle across columns reorders @smoke', async ({
  page,
}, testInfo) => {
  // Four sequential StrictMode pane placements each re-mount the displaced
  // composer's effects; on a cold Vite server the chain exceeds 60s while
  // remaining normal UI work, so budget 120s rather than retrying a partial chain.
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1600, height: 960 });
  const at = '2026-07-03T00:00:00.000Z';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: WORKSPACE_CWD,
    sessionId: MAIN,
    sessions: [
      {
        sessionId: MAIN,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Main Session',
        clientCount: 1,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_A,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Session A',
        clientCount: 0,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_B,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Session B',
        clientCount: 0,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_C,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Session C',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/?split=${MAIN},${SESSION_A},${SESSION_B},${SESSION_C}`);
  await expect(page.locator('[data-pane-session-id]')).toHaveCount(4, {
    timeout: 30_000,
  });
  await expect(
    page.locator(`[data-pane-session-id="${SESSION_C}"] .cm-content`),
  ).toBeVisible();

  const paneOrder = () =>
    page
      .locator('[data-pane-session-id]')
      .evaluateAll((els) =>
        els.map((e) => e.getAttribute('data-pane-session-id')),
      );

  // Boundary move via button: focus settles on A's drag handle even though the
  // clicked earlier button becomes disabled and MAIN's subtree shifts.
  await page
    .locator(
      `[data-pane-session-id="${SESSION_A}"] [data-testid="pane-move-earlier"]`,
    )
    .click();
  await expect.poll(paneOrder).toEqual([SESSION_A, MAIN, SESSION_B, SESSION_C]);
  const gripA = page.locator(
    `[data-pane-session-id="${SESSION_A}"] [data-testid="pane-drag-handle"]`,
  );
  await expect(gripA).toBeFocused();
  await expect(
    page.locator(
      `[data-pane-session-id="${SESSION_A}"] [data-testid="chat-pane"]`,
    ),
  ).toHaveAttribute('data-pane-active', '');

  // Immediate follow-up ArrowRight continues keyboard reordering on A rather
  // than typing into the displaced pane's composer.
  await page.keyboard.press('ArrowRight');
  await expect.poll(paneOrder).toEqual([MAIN, SESSION_A, SESSION_B, SESSION_C]);
  await expect(gripA).toBeFocused();

  // Non-boundary move displacing previously moved pane A must settle on B's
  // drag handle without A replaying its consumed focus request.
  await page
    .locator(
      `[data-pane-session-id="${SESSION_B}"] [data-testid="pane-move-earlier"]`,
    )
    .click();
  await expect.poll(paneOrder).toEqual([MAIN, SESSION_B, SESSION_A, SESSION_C]);
  await expect(
    page.locator(
      `[data-pane-session-id="${SESSION_B}"] [data-testid="pane-drag-handle"]`,
    ),
  ).toBeFocused();

  // Move-later where MAIN itself shifts in DOM still settles on MAIN's grip.
  await page
    .locator(`[data-pane-session-id="${MAIN}"] [data-testid="pane-move-later"]`)
    .click();
  await expect.poll(paneOrder).toEqual([SESSION_B, MAIN, SESSION_A, SESSION_C]);
  await expect(
    page.locator(
      `[data-pane-session-id="${MAIN}"] [data-testid="pane-drag-handle"]`,
    ),
  ).toBeFocused();
});

test('keeps the add-session picker panel inside the viewport on narrow split toolbars @smoke', async ({
  page,
}, testInfo) => {
  // Give the narrow-toolbar case its full cold Vite startup before opening the
  // picker; a timeout while loading is not evidence of panel clipping.
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1100, height: 900 });
  const at = '2026-07-03T00:00:00.000Z';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: WORKSPACE_CWD,
    sessionId: MAIN,
    sessions: [
      {
        sessionId: MAIN,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Main Session',
        clientCount: 1,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_A,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Session A',
        clientCount: 0,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_B,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Session B',
        clientCount: 0,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_C,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName:
          'Long session title that expands the add-session picker panel toward its 560px maximum width',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/?split=${MAIN},${SESSION_A},${SESSION_B}`);
  await expect(page.locator('[data-pane-session-id]')).toHaveCount(3, {
    timeout: 30_000,
  });

  await page.getByRole('button', { name: /^\+ Add/i }).click();
  const panel = page.getByTestId('split-session-picker');
  await expect(panel).toBeVisible();
  const splitBox = await page.getByTestId('split-view').boundingBox();
  const panelBox = await panel.boundingBox();
  const searchBox = await page.getByTestId('split-picker-search').boundingBox();
  expect(splitBox).not.toBeNull();
  expect(panelBox).not.toBeNull();
  expect(searchBox).not.toBeNull();
  expect(panelBox!.x).toBeGreaterThanOrEqual(splitBox!.x);
  expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(
    splitBox!.x + splitBox!.width + 1,
  );
  expect(searchBox!.x).toBeGreaterThanOrEqual(splitBox!.x);
});

test('reconciles dimensions after a pane-slot DOM replacement @smoke', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const at = '2026-07-03T00:00:00.000Z';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: WORKSPACE_CWD,
    sessionId: MAIN,
    sessions: [
      {
        sessionId: MAIN,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Main Session',
        clientCount: 1,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_A,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Session A',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.setViewportSize({ width: 1700, height: 960 });
  await page.goto(`/?split=${MAIN},${SESSION_A}`);
  const panes = page.locator('[data-pane-session-id]');
  await expect(panes).toHaveCount(2);
  await expect(
    page.locator(`[data-pane-session-id="${SESSION_A}"] .cm-content`),
  ).toBeVisible();
  await page.setViewportSize({ width: 1700, height: 960 });
  const divider = page.getByTestId('split-view-divider').first();
  await divider.focus();
  await page.keyboard.press('Home');
  await expect
    .poll(async () => Number(await divider.getAttribute('aria-valuenow')))
    .toBeLessThan(45);

  await panes.first().evaluate((pane) => {
    // A placement witness only: this verifies DOM observer rebinding, not the
    // separate provider-lifetime and draft-preservation contracts.
    pane.replaceWith(pane.cloneNode(true));
  });
  await expect(panes).toHaveCount(2);
  await expect(
    page.locator(`[data-pane-session-id="${MAIN}"]`),
  ).toHaveAttribute('data-pane-session-id', MAIN);
  await page.setViewportSize({ width: 1820, height: 960 });

  const widths = await panes.evaluateAll((nodes) =>
    nodes.map((node) => node.getBoundingClientRect().width),
  );
  expect(widths).toHaveLength(2);
  expect(widths.every((width) => Number.isFinite(width) && width > 0)).toBe(
    true,
  );
  const expectedShare = Math.round(
    (widths[0]! / (widths[0]! + widths[1]!)) * 100,
  );
  await expect
    .poll(async () => Number(await divider.getAttribute('aria-valuenow')), {
      timeout: 15_000,
    })
    .toBe(expectedShare);
});
