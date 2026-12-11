import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const PRIMARY = '/tmp/qwen-web-shell-e2e-escape-primary';
const SECONDARY = '/tmp/qwen-web-shell-e2e-escape-secondary';
const A = 'split-escape-session-a';
const B = 'split-escape-session-b';

// Escape layering is a real-browser contract: dismissing the workspace menu must
// not also un-maximize the pane. It is covered here because the menu is a Radix
// dismissable layer whose key handling depends on real DOM event dispatch, and
// because a maximized pane is the only state where a stray Escape is visible.
test('maximized pane keeps solo when Escape closes the workspace menu @smoke', async ({
  page,
}, testInfo) => {
  const at = '2026-12-11T00:00:00.000Z';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: PRIMARY,
    sessionId: A,
    capabilities: {
      workspaces: [
        { id: 'w1', cwd: PRIMARY, primary: true, trusted: true },
        { id: 'w2', cwd: SECONDARY, primary: false, trusted: true },
      ],
    },
    sessions: [
      {
        sessionId: A,
        workspaceCwd: PRIMARY,
        createdAt: at,
        updatedAt: at,
        displayName: 'Escape A',
        clientCount: 1,
        hasActivePrompt: false,
      },
      {
        sessionId: B,
        workspaceCwd: PRIMARY,
        createdAt: at,
        updatedAt: at,
        displayName: 'Escape B',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto(`/?split=${A},${B}`);
  const split = page.getByTestId('split-view');
  await expect(split).toBeVisible();
  await expect(page.locator('[data-pane-session-id]')).toHaveCount(2);

  await page
    .locator(`[data-pane-session-id="${A}"] button[aria-label="Maximize pane"]`)
    .click();
  await expect(page.locator('[data-layout]')).toHaveAttribute(
    'data-layout',
    'solo',
  );

  const trigger = page.getByTestId('split-new-session');
  await trigger.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByTestId('split-new-session-menu');
  await expect(menu).toBeVisible();

  // First Escape must only dismiss the menu, never un-maximize the pane.
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(page.locator('[data-layout]')).toHaveAttribute(
    'data-layout',
    'solo',
  );

  // Second Escape restores the tiled layout. Wait for the menu to hand focus
  // back to its trigger first: dispatching the key while the dismissable layer
  // is still tearing down would let it swallow this second Escape.
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-layout]')).toHaveAttribute(
    'data-layout',
    'columns',
  );
});
