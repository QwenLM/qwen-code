/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import { openSidebarSettings } from './utils/sidebar';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
const workspace = {
  workspaceId: 'ws-project',
  displayName: 'Project',
  canCreateSession: true,
  state: 'active',
  defaultCwdRelative: '.',
};
test('continuing to edit after Back out of a dirty Managed draft restores the Settings category and scope URL @smoke', async ({
  page,
}, testInfo) => {
  test.skip(
    process.env['WEB_SHELL_E2E_USE_PREVIEW'] === '1',
    'Dev-only ?managedProvider=java bootstrap; covered in dev-mode full E2E',
  );
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await installMockDaemon(page, createWebShellDaemonScenario(), {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const models = [
    { modelId: 'alpha', label: 'Alpha', reasoningEfforts: ['high', 'low'] },
    { modelId: 'beta', label: 'Beta' },
  ];
  const user = { modelId: 'alpha' };
  let updates = 0;
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(
      '/api/agent/web-shell/v1',
      '',
    );
    if (path === '/workspaces/query') {
      return route.fulfill({
        json: {
          capabilities: { workspaceBinding: true },
          data: [workspace],
        },
      });
    }
    if (path === '/session-options/query') {
      return route.fulfill({
        json: {
          approvalMode: 'default',
          availableApprovalModes: ['default'],
          modelSelectionSupported: true,
          reasoningEffortSupported: true,
        },
      });
    }
    if (path === '/model-preferences/query') {
      const body = request.postDataJSON() as { workspaceId?: string };
      return route.fulfill({
        json: {
          models,
          user,
          ...(body.workspaceId ? { workspace: user } : {}),
        },
      });
    }
    if (path === '/model-preferences/update') {
      updates += 1;
      const body = request.postDataJSON() as {
        workspaceId?: string;
        selection?: { modelId: string };
      };
      return route.fulfill({
        json: {
          models,
          user: body.selection ?? user,
          ...(body.workspaceId ? { workspace: body.selection ?? user } : {}),
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: 'unexpected route' } });
  });
  await page.goto(
    '/?managed=0&managedProvider=java&managedWorkspace=1&language=en',
  );
  await openSidebarSettings(page);
  const panel = page.getByTestId('inline-panel');
  await expect(panel).toHaveAttribute('aria-label', 'Settings');
  const nav = panel.getByRole('navigation', { name: 'Settings', exact: true });
  await nav.getByRole('button', { name: /^Model/ }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/settings' &&
      url.searchParams.get('category') === 'Model',
  );
  await panel.getByRole('tab', { name: 'User', exact: true }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/settings' &&
      url.searchParams.get('category') === 'Model' &&
      url.searchParams.get('scope') === 'user',
  );
  await panel.getByRole('tab', { name: 'Workspace', exact: true }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/settings' &&
      url.searchParams.get('category') === 'Model' &&
      url.searchParams.get('scope') === 'workspace',
  );
  const modelSelect = panel.getByRole('combobox', {
    name: 'New session model',
  });
  await expect(modelSelect).toBeVisible();
  await modelSelect.click();
  await page.getByRole('option', { name: 'Beta', exact: true }).click();
  await expect(
    panel.locator('[data-unsaved-indicator="model-category"]'),
  ).toBeVisible();
  await page.goBack();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await page.goForward();
  await expect(dialog).toBeHidden();
  await expect(modelSelect).toContainText('Beta');
  await page.goBack();
  await expect(dialog).toContainText('Unsaved model default changes');
  await dialog.getByRole('button', { name: 'Continue editing' }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/settings' &&
      url.searchParams.get('category') === 'Model' &&
      url.searchParams.get('scope') === 'workspace',
  );
  await expect(panel).toHaveAttribute('aria-label', 'Settings');
  await expect(modelSelect).toContainText('Beta');
  await expect(
    panel.locator('[data-unsaved-indicator="model-category"]'),
  ).toBeVisible();
  expect(updates).toBe(0);
  expect(errors).toEqual([]);
});
