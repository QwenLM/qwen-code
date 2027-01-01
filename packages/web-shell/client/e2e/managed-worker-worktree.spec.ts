/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('creates a Worker worktree and rechecks cleanup after a conflict @smoke', async ({
  page,
}, testInfo) => {
  const source = {
    workspaceId: 'pw_1234567890abcdef',
    displayName: 'Project',
    canonicalRoot: '/srv/project',
    nodeId: 'node-1',
    markerId: 'source',
    isolationClass: 'session',
  };
  const linked = {
    ...source,
    workspaceId: 'pw_abcdef1234567890',
    displayName: 'Isolated',
    canonicalRoot: '/srv/.qwen-worker-worktrees/project/task',
    sourceWorkspaceId: source.workspaceId,
    markerId: 'linked',
  };
  const workspaces = [source];
  const operations: string[] = [];
  const dirty = {
    dirtyCount: 1,
    untrackedCount: 2,
    unpushedCount: 3,
    ignoredCount: 4,
    scanComplete: false,
    workspaceUnbound: true,
    blockers: [
      {
        code: 'worktree_dirty',
        overridable: true,
        message: 'Changes detected',
      },
    ],
  };
  await installMockDaemon(page, createWebShellDaemonScenario());
  await page.route('**/?managed=1*', async (route) => {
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
        managedOnly: false,
        localOpsAvailable: false,
      },
    }),
  );
  await page.route('**/api/agent/web-shell/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const data = workspaces.map(({ workspaceId, displayName }) => ({
      workspaceId,
      displayName,
      state: 'active',
      canCreateSession: true,
      defaultCwdRelative: '.',
    }));
    if (path.endsWith('/workspaces/get'))
      return route.fulfill({
        json: data.find(
          (row) =>
            row.workspaceId === route.request().postDataJSON().workspaceId,
        ),
      });
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data,
          hasMore: false,
          capabilities: { workspaceBinding: true },
        },
      });
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    return route.fulfill({
      json: { data: [], hasMore: false, supported: false },
    });
  });
  await page.route('**/v1/personal-workers/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/nodes'))
      return route.fulfill({
        json: {
          nodes: [
            {
              nodeId: source.nodeId,
              displayName: 'Build node',
              online: true,
              capabilities: ['workspace/worktree/1'],
              allowedRoots: ['/srv'],
            },
          ],
        },
      });
    if (path.endsWith('/workspaces'))
      return route.fulfill({ json: { workspaces } });
    if (path.endsWith('/git')) {
      const isWorktree = path.endsWith(`/${linked.workspaceId}/git`);
      return route.fulfill({
        json: { branch: isWorktree ? 'task' : 'main', changed: 0, isWorktree },
      });
    }
    if (!path.endsWith('/worktree')) return route.fulfill({ status: 404 });
    const body = route.request().postDataJSON();
    const retry = operations.includes('remove');
    operations.push(body.operation);
    if (path.endsWith(`/${source.workspaceId}/worktree`)) {
      if (body.operation === 'inspect')
        return route.fulfill({
          json: {
            isGitRepo: true,
            isLinkedWorktree: false,
            mainRepoRoot: source.canonicalRoot,
            currentBranch: 'main',
            branches: ['main'],
            defaultTargetParent: '/srv',
            canCreate: true,
            suggestedParents: ['/srv'],
          },
        });
      if (body.operation === 'create') {
        expect(body.branchName).toBe('task');
        workspaces.push(linked);
        return route.fulfill({
          json: {
            workspace: linked,
            branch: 'task',
            baseCommit: 'a'.repeat(40),
            sourceWorkspaceId: source.workspaceId,
          },
        });
      }
    }
    expect(path).toContain(`/${linked.workspaceId}/worktree`);
    if (body.operation === 'preflightRemove')
      return route.fulfill({
        json: {
          isLinkedWorktree: true,
          canonicalRoot: linked.canonicalRoot,
          branch: 'task',
          canRemove: !retry,
          forceOverridable: retry,
          blockers: [],
          dirtyCount: 0,
          untrackedCount: 0,
          unpushedCount: 0,
          ignoredCount: 0,
          scanComplete: true,
          ...(retry ? dirty : {}),
        },
      });
    expect(body.operation).toBe('remove');
    expect(body.force ?? false).toBe(retry);
    expect(body.deleteBranch ?? false).toBe(false);
    expect(body.forceDeleteBranch ?? false).toBe(false);
    if (!retry)
      return route.fulfill({
        status: 409,
        json: {
          error: { code: 'worktree_dirty', message: 'Changed', details: dirty },
        },
      });
    workspaces.pop();
    return route.fulfill({
      json: {
        ok: true,
        workspaceUnbound: true,
        worktreeRemoved: true,
        branchDeleted: false,
      },
    });
  });
  await page.goto('/?managed=1&lang=en');
  const menu = (name: string) =>
    page.getByRole('button', { name: `Worker workspace actions: ${name}` });
  await expect(
    page.getByRole('button', { name: /Project Managed Build node/ }),
  ).toBeVisible();
  await menu('Project').click();
  await expect(
    page.getByRole('menuitem', { name: 'Remove workspace' }),
  ).toBeVisible();
  await expect(
    page.getByRole('menuitem', { name: /Delete worktree/ }),
  ).toHaveCount(0);
  await page.screenshot({
    animations: 'disabled',
    path: testInfo.outputPath('menu.png'),
  });
  await page
    .getByRole('menuitem', { name: /Create isolated worktree/ })
    .click();
  const dialog = page.getByRole('dialog', { name: /worktree/i });
  await dialog.getByLabel('New branch name').fill('task');
  await dialog.getByLabel(/Workspace display name/).fill('Isolated');
  await page.screenshot({
    animations: 'disabled',
    path: testInfo.outputPath('create.png'),
  });
  await dialog.getByRole('button', { name: 'Create worktree' }).click();
  await expect(
    page.getByRole('button', { name: 'Workspace, Isolated, Build node' }),
  ).toBeVisible();
  await expect(menu('Isolated')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 820 });
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  await menu('Isolated').click();
  await expect(
    page.getByRole('menuitem', { name: 'Remove workspace' }),
  ).toBeVisible();
  await page.getByRole('menuitem', { name: /Delete worktree/ }).click();
  await dialog
    .getByRole('button', { name: 'Delete worktree & unbind' })
    .click();
  await expect(dialog).toContainText('Workspace unbound.');
  await expect(dialog).toContainText(
    '1 modified file · 2 untracked files · 3 unpushed commits · 4 ignored files',
  );
  await expect(
    dialog.getByRole('button', { name: 'Delete worktree & unbind' }),
  ).toBeDisabled();
  await expect(dialog).toContainText(/incomplete/i);
  const recheck = dialog.getByRole('button', { name: 'Recheck worktree' });
  await expect(recheck).toBeInViewport();
  expect(
    await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await page.screenshot({
    animations: 'disabled',
    path: testInfo.outputPath('conflict.png'),
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await recheck.click();
  const force = dialog.getByRole('checkbox', { name: /I understand/ });
  const submit = dialog.getByRole('button', { name: /Force delete/ });
  await expect(force).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await force.check();
  await expect(submit).toBeEnabled();
  await submit.scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport();
  await page.screenshot({
    animations: 'disabled',
    path: testInfo.outputPath('force.png'),
  });
  await submit.click();
  await expect(dialog).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(menu('Project')).toBeVisible();
  await expect(menu('Isolated')).toHaveCount(0);
  expect(operations).toEqual([
    'inspect',
    'create',
    'preflightRemove',
    'remove',
    'preflightRemove',
    'remove',
  ]);
});
