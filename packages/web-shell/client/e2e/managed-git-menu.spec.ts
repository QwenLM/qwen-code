/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';

test.beforeEach(async ({ page }) => {
  const workspace = {
    workspaceId: 'one',
    displayName: 'Project',
    state: 'active',
  };
  const session = {
    sessionId: 's1',
    title: 'Task',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    workspace: { workspaceId: 'one', cwdRelative: '.' },
  };
  await page.route('**/api/agent/web-shell/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/workspaces/query')) {
      return route.fulfill({
        json: { data: [workspace], capabilities: { workspaceBinding: true } },
      });
    }
    if (path.endsWith('/sessions/query')) {
      return route.fulfill({ json: { data: [session], hasMore: false } });
    }
    return route.fulfill({
      status: 404,
      json: { error: { code: 'not_found' } },
    });
  });
});

test.describe('narrow Managed workspace details', () => {
  test.use({ viewport: { width: 390, height: 720 }, hasTouch: true });

  test('@smoke keeps Git and the last discovery row reachable on short screens', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 568, height: 320 });
    await page.route('**/workspaces/git/read', (route) =>
      route.fulfill({
        json: {
          operation: 'status',
          data: {
            v: 2,
            branch: 'main',
            detached: false,
            hasHead: true,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            conflicted: 0,
          },
        },
      }),
    );
    await page.route('**/workspaces/discovery/query', (route) =>
      route.fulfill({
        json: { discoveredSkills: 3, contextFiles: 2, rules: 1 },
      }),
    );
    await page.goto('/e2e/fixtures/sidebar-parity-managed.html?git');
    await page.addStyleTag({ content: '#host-nav-slot { padding-top: 50vh }' });
    const header = page
      .locator('[data-managed-workspace="one"] button')
      .first();
    await header.focus();

    const card = page.getByRole('dialog', { name: 'Project' });
    const git = card.locator('[data-web-shell-workspace-git]');
    const rules = card.locator('[data-web-shell-workspace-discovery="rules"]');
    await expect(rules).toHaveText('Rule files1');
    await expect(git).toBeInViewport({ ratio: 1 });
    await expect(card).toBeInViewport({ ratio: 1 });
    await expect(card).toBeFocused();
    await page.keyboard.press('End');
    await expect(rules).toBeInViewport({ ratio: 1 });
    await card.hover();
    await page.mouse.wheel(0, -300);
    await expect(git).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Tab');
    await expect(git).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(header).toBeFocused();
    // Focus restoration must outlast the 300 ms delay without reopening.
    await page.waitForTimeout(500);
    await expect(card).toHaveCount(0);
    await expect(header).toBeFocused();
  });

  test('@smoke dismissing the menu does not open details, but header focus does', async ({
    page,
  }) => {
    await page.goto('/e2e/fixtures/sidebar-parity-managed.html?git');
    const menu = page.locator('[data-managed-workspace-menu]');
    const path = page.locator('[data-web-shell-workspace-path]');
    const reads: string[] = [];
    page.on('request', (request) => {
      if (
        /\/(workspaces\/git\/read|workspaces\/discovery\/query|workspace-extensions\/query|status\/summary)$/.test(
          request.url(),
        )
      )
        reads.push(request.url());
    });
    await menu.tap();
    await expect(page.getByRole('menu')).toBeVisible();
    await page.touchscreen.tap(50, 500);
    await expect(menu).toBeFocused();
    // Wait past the 300 ms focus-open delay.
    await page.waitForTimeout(500);
    await expect(path).toHaveCount(0);
    expect(reads).toEqual([]);

    await page.locator('[data-managed-workspace="one"] button').first().focus();
    await expect(path).toBeVisible();
    const sessions = page.locator('[data-web-shell-workspace-sessions]');
    await expect(sessions).toContainText('Sessions');
    expect(
      await sessions
        .locator('span')
        .evaluateAll((spans) =>
          spans.every(
            (span) =>
              span.clientWidth > 0 && span.scrollWidth <= span.clientWidth,
          ),
        ),
    ).toBe(true);
  });
});

test('@smoke closing Git during menu exit restores the original button', async ({
  page,
}) => {
  await page.goto('/e2e/fixtures/sidebar-parity-managed.html?git');
  // Keep the departing item connected through Escape, even on slow CI hosts.
  const exiting = '[role="menu"][data-state="closed"]';
  await page.addStyleTag({
    content: `${exiting} { animation-play-state: paused !important; }`,
  });
  for (const [name, item] of [
    ['Git: Project', 'Git HTTPS credentials'],
    ['Git: Project', 'Git'],
    ['Session actions: Task', 'Git'],
  ]) {
    const trigger = page.getByRole('button', { name, exact: true });
    await trigger.press('Enter');
    await page
      .getByRole('menuitem', { name: item, exact: true })
      .press('Enter');
    const dialog = page.locator('[data-slot="dialog-content"]');
    await expect(dialog).toBeVisible();
    await expect(page.locator('[role="dialog"]:focus-within')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.locator(exiting).evaluate((menu) => {
      for (const animation of menu.getAnimations()) animation.finish();
    });
    await expect(page.locator(exiting)).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }
});

test('@smoke Git keeps keyboard and pointer focus in a shadow host', async ({
  page,
}) => {
  await page.goto('/e2e/fixtures/sidebar-parity-managed.html?git&shadow');
  const trigger = page.getByRole('button', {
    name: 'Session actions: Task',
    exact: true,
  });
  await trigger.press('Enter');
  const git = page.getByRole('menuitem', { name: 'Git', exact: true });
  await expect(git).toBeVisible();
  await expect(
    page.getByRole('menuitem', { name: 'Copy session link', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: 'Hooks' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(git).toBeFocused();
  await git.click();
  await expect(page.locator('[role="menu"]')).toHaveCount(0);
  await expect(page.locator('[role="dialog"]:focus-within')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('@smoke discovery rows stay mounted through the card exit', async ({
  page,
}) => {
  await page.route('**/workspaces/git/read', (route) =>
    route.fulfill({
      json: {
        operation: 'status',
        data: {
          v: 2,
          branch: 'main',
          detached: false,
          hasHead: true,
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 0,
        },
      },
    }),
  );
  await page.route('**/workspaces/discovery/query', (route) =>
    route.fulfill({
      json: { discoveredSkills: 3, contextFiles: 2, rules: 1 },
    }),
  );
  await page.goto('/e2e/fixtures/sidebar-parity-managed.html?git');
  const header = page.locator('[data-managed-workspace="one"] button').first();
  await header.focus();
  const card = page.getByRole('dialog', { name: 'Project' });
  await expect(card).toBeVisible();

  const observed = page.evaluate(
    () =>
      new Promise<{ closedRows: number; leftAfterExit: number }>((resolve) => {
        const card = document.querySelector<HTMLElement>('[role="dialog"]');
        if (!card) return resolve({ closedRows: -1, leftAfterExit: -1 });
        let closedRows = -1;
        const rows = () =>
          card.querySelectorAll('[data-web-shell-workspace-discovery]').length;
        const connectedRows = () =>
          document.querySelectorAll('[data-web-shell-workspace-discovery]')
            .length;
        const observer = new MutationObserver(() => {
          if (closedRows < 0 && card.dataset.state === 'closed')
            closedRows = rows();
          if (!card.isConnected) {
            observer.disconnect();
            resolve({ closedRows, leftAfterExit: connectedRows() });
          }
        });
        observer.observe(card, {
          attributes: true,
          childList: true,
          subtree: true,
        });
        window.setTimeout(
          () => resolve({ closedRows, leftAfterExit: connectedRows() }),
          2000,
        );
      }),
  );
  await page.keyboard.press('Escape');
  expect(await observed).toEqual({ closedRows: 3, leftAfterExit: 0 });
});

test('@smoke pointer dismissal after a reopened card leaves focus where clicked', async ({
  page,
}) => {
  await page.route('**/workspaces/git/read', (route) =>
    route.fulfill({
      json: {
        operation: 'status',
        data: {
          v: 2,
          branch: 'main',
          detached: false,
          hasHead: true,
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 0,
        },
      },
    }),
  );
  await page.route('**/workspaces/discovery/query', (route) =>
    route.fulfill({
      json: { discoveredSkills: 3, contextFiles: 2, rules: 1 },
    }),
  );
  await page.goto('/e2e/fixtures/sidebar-parity-managed.html?git');
  const header = page.locator('[data-managed-workspace="one"] button').first();
  const card = page.getByRole('dialog', { name: 'Project' });
  await header.focus();
  await expect(card).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await page.waitForTimeout(500);

  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  await header.focus();
  await expect(card).toBeVisible();
  await page.mouse.click(640, 640);
  await page.waitForTimeout(500);
  await expect(card).toHaveCount(0);
  expect(await header.evaluate((el) => document.activeElement === el)).toBe(
    false,
  );
});
