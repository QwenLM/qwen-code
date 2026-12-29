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
  await expect(page.getByRole('menuitem', { name: 'Hooks' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(git).toBeFocused();
  await git.click();
  await expect(page.locator('[role="menu"]')).toHaveCount(0);
  await expect(page.locator('[role="dialog"]:focus-within')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});
