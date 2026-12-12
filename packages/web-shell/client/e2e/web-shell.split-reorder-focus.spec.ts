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
