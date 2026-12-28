/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, test, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

async function openManagedHome(page: Page, workspaceCreation: boolean) {
  await installMockDaemon(page, createWebShellDaemonScenario());
  await page.route('**/?managed=1', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: (await response.text()).replace(
        '<head>',
        '<head><meta name="qwen-managed-app" content="true">',
      ),
    });
  });
  await page.route('**/managed/boot', (route) =>
    route.fulfill({
      json: {
        mode: 'managed',
        productScope: 'local:sidebar',
        agentId: 'qwen-code',
        enableWorkspaceBinding: true,
      },
    }),
  );
  await page.route('**/v1/personal-workers/**', (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.route('**/api/agent/web-shell/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: [],
          hasMore: false,
          capabilities: { workspaceBinding: true, workspaceCreation },
        },
      });
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    return route.fulfill({
      json: { data: [], hasMore: false, supported: false },
    });
  });
  await page.goto('/?managed=1');
}

test('keeps the Managed workspace toggle and creation entry separate at minimum width @smoke', async ({
  page,
}) => {
  await openManagedHome(page, true);
  const sidebar = page.locator('aside').filter({
    has: page.getByTestId('manage-workspaces'),
  });
  const create = sidebar.getByRole('button', { name: 'New workspace' });
  await expect(create).toBeVisible();
  await expect(create).toHaveCSS('pointer-events', 'auto');
  const grip = sidebar.locator(
    '[role="separator"][aria-orientation="vertical"]',
  );
  const handle = (await grip.boundingBox())!;
  await page.mouse.move(handle.x + 1, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x - 100, handle.y + handle.height / 2);
  await page.mouse.up();
  await expect(sidebar).toHaveCSS('width', '276px');

  const toggle = sidebar.getByRole('button', {
    name: 'Workspaces',
    exact: true,
  });
  const title = (await toggle.getByText('Workspaces').boundingBox())!;
  const x = title.x + title.width - 4;
  const y = title.y + title.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.click(x, y);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle.locator('svg')).toBeVisible();

  await create.focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('dialog', { name: 'New workspace' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(create).toBeFocused();
});

test('keeps the original icon when no Managed creation path is available @smoke', async ({
  page,
}) => {
  await openManagedHome(page, false);
  await expect(
    page.locator('aside').getByText('No readable Workspaces are available.'),
  ).toBeVisible();
  await expect(
    page.locator('[data-add-workspace-trigger]'),
  ).toHaveAccessibleName('Add workspace');
});
