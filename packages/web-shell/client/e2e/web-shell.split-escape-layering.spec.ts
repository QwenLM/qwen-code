import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const PRIMARY = '/tmp/qwen-web-shell-e2e-escape-primary';
const SECONDARY = '/tmp/qwen-web-shell-e2e-escape-secondary';
const A = 'split-escape-session-a';
const B = 'split-escape-session-b';

// Escape layering is a real-browser contract: dismissing an overlay must not
// also un-maximize the pane. It is covered here because these overlays (a Radix
// dismissable menu, the composer's history search) depend on real DOM event
// dispatch, and a maximized pane is the only state where a stray Escape shows.
async function openMaximizedSplit(page: Page, baseURL: string): Promise<void> {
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
  await installMockDaemon(page, scenario, { baseURL });

  await page.goto(`/?split=${A},${B}`);
  await expect(page.getByTestId('split-view')).toBeVisible();
  await expect(page.locator('[data-pane-session-id]')).toHaveCount(2);
  await page
    .locator(`[data-pane-session-id="${A}"] button[aria-label="Maximize pane"]`)
    .click();
  await expect(page.locator('[data-layout]')).toHaveAttribute(
    'data-layout',
    'solo',
  );
}

test('maximized pane keeps solo when Escape closes the workspace menu @smoke', async ({
  page,
}, testInfo) => {
  await openMaximizedSplit(page, String(testInfo.project.use.baseURL));

  const trigger = page.getByTestId('split-new-session');
  await trigger.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByTestId('split-new-session-menu');
  await expect(menu).toBeVisible();
  // Visibility alone is not readiness: the menu mounts before Radix moves focus
  // into it. Wait for the layer to own focus so the key is dispatched to a
  // settled overlay rather than to the page behind it.
  await expect(menu.getByRole('menuitem').first()).toBeFocused();

  // First Escape must only dismiss the menu, never un-maximize the pane. This
  // press is deliberately NOT retried: a retry cannot tell "menu already
  // dismissed" from "extra press leaked to the split", so it would un-maximize
  // the pane itself and destroy the invariant it is meant to protect.
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(page.locator('[data-layout]')).toHaveAttribute(
    'data-layout',
    'solo',
  );

  // Second Escape restores the tiled layout. Wait for the menu to hand focus
  // back to its trigger first, then retry the press: WebKit was observed to
  // swallow a keypress while the overlay tears down. Retrying asserts the end
  // state (Escape must eventually restore tiling) instead of assuming how many
  // presses a given engine needs. Extra presses are inert here — SplitView only
  // listens for Escape while a pane is maximized.
  await expect(trigger).toBeFocused();
  await expect(async () => {
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-layout]')).toHaveAttribute(
      'data-layout',
      'columns',
      { timeout: 250 },
    );
  }).toPass({ timeout: 5000 });
});

test('maximized pane keeps solo when Escape closes composer history search @smoke', async ({
  page,
}, testInfo) => {
  await openMaximizedSplit(page, String(testInfo.project.use.baseURL));

  const pane = page.locator(`[data-pane-session-id="${A}"]`);
  await pane.locator('button[aria-label*="Add" i]').first().click();
  await page
    .getByRole('menuitem', { name: /input history/i })
    .first()
    .click();
  const search = pane.locator('[role="combobox"]').first();
  await expect(search).toBeVisible();

  // Escape belongs to the search field: it must close the search and leave the
  // pane maximized. Asserting both keeps the case honest about its name — the
  // layout alone would still pass if Escape stopped closing the search.
  // Focus the field explicitly: the menu that opened it also restores focus to
  // its own trigger on close, and on WebKit that restore can land after the
  // search autofocus. The contract under test is Escape *inside the field*.
  await search.focus();
  await page.keyboard.press('Escape');
  await expect(search).toBeHidden();
  await expect(page.locator('[data-layout]')).toHaveAttribute(
    'data-layout',
    'solo',
  );
});
