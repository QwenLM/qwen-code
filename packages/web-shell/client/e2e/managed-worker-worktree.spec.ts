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

async function openWorkerWorkspace(
  page: Page,
  scenario: 'legacy' | 'branch' | 'sync' | 'timeout' | 'absent',
) {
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
  const workspaces =
    scenario === 'branch' || scenario === 'absent'
      ? [source, linked]
      : [source];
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
    const active = operations.includes('remove') ? [source] : workspaces;
    const data = active.map(({ workspaceId, displayName }) => ({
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
    if (path.endsWith('/manage') && scenario === 'absent') {
      expect(path).toContain(`/${linked.workspaceId}/manage`);
      expect(route.request().postDataJSON()).toEqual({ operation: 'remove' });
      operations.push('unbind');
      workspaces.pop();
      return route.fulfill({ json: { ok: true } });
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
        if (scenario === 'timeout')
          return route.fulfill({
            status: 504,
            json: {
              error: {
                code: 'worker_gateway_timeout',
                message: 'Worker Gateway request failed',
              },
            },
          });
        if (scenario === 'sync')
          return route.fulfill({
            status: 502,
            json: {
              error: {
                code: 'worker_gateway_request_failed',
                message: 'Sync failed',
                details: { workspaceBound: true },
              },
            },
          });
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
    const branch = scenario === 'branch' && retry ? 'feature/Next' : 'task';
    const blocked = scenario === 'legacy' && retry;
    if (body.operation === 'preflightRemove')
      return route.fulfill({
        json: {
          isLinkedWorktree: true,
          canonicalRoot: linked.canonicalRoot,
          branch,
          ...(scenario === 'branch' ? { supportsExpectedBranch: true } : {}),
          canRemove: !blocked,
          forceOverridable: blocked,
          blockers: [],
          dirtyCount: 0,
          untrackedCount: 0,
          unpushedCount: 0,
          ignoredCount: 0,
          scanComplete: true,
          ...(blocked ? dirty : {}),
          ...(scenario === 'absent' && operations.length === 1
            ? { alreadyRemoved: true, branch: null, scanComplete: false }
            : {}),
        },
      });
    expect(body.operation).toBe('remove');
    expect(body.force ?? false).toBe(blocked);
    if (scenario === 'branch') {
      expect(body.deleteBranch).toBe(true);
      expect(body.expectedBranch).toBe(branch);
      expect(body.forceDeleteBranch ?? false).toBe(!retry);
      if (!retry)
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'worktree_branch_changed',
              message: 'HEAD moved',
              details: { workspaceUnbound: true },
            },
          },
        });
    } else {
      expect(body).not.toHaveProperty('expectedBranch');
      expect(body).not.toHaveProperty('deleteBranch');
      expect(body).not.toHaveProperty('forceDeleteBranch');
      if (!retry)
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'worktree_dirty',
              message: 'Changed',
              details: dirty,
            },
          },
        });
    }
    workspaces.pop();
    return route.fulfill({
      json: {
        ok: true,
        workspaceUnbound: true,
        worktreeRemoved: true,
        branchDeleted: scenario === 'branch',
      },
    });
  });
  await page.goto('/?managed=1&lang=en');
  const menu = (name: string) =>
    page.getByRole('button', { name: `Worker workspace actions: ${name}` });
  await expect(
    page.getByRole('button', { name: /Project Managed Build node/ }),
  ).toBeVisible();
  return {
    menu,
    operations,
    dialog: page.getByRole('dialog', { name: /worktree/i }),
  };
}

test('creates a Worker worktree and rechecks cleanup after a conflict @smoke', async ({
  page,
}, testInfo) => {
  const { menu, operations, dialog } = await openWorkerWorkspace(
    page,
    'legacy',
  );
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
  const cleanup = dialog.getByRole('button', {
    name: 'Delete worktree & unbind',
  });
  await expect(cleanup).toBeEnabled();
  await page.screenshot({
    animations: 'disabled',
    path: testInfo.outputPath('legacy.png'),
  });
  await expect(
    dialog.getByRole('checkbox', { name: /delete local branch/i }),
  ).toHaveCount(0);
  await expect(dialog).toContainText('Branch deletion is unavailable');
  await cleanup.click();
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

test('confirms the exact Worker branch again after HEAD moves @smoke', async ({
  page,
}, testInfo) => {
  const { menu, operations, dialog } = await openWorkerWorkspace(
    page,
    'branch',
  );
  await menu('Isolated').click();
  await page.getByRole('menuitem', { name: /Delete worktree/ }).click();
  const submit = dialog.getByRole('button', {
    name: 'Delete worktree & unbind',
  });
  await dialog
    .getByRole('checkbox', { name: /Also delete local branch "task"/ })
    .check();
  const forceBranch = dialog.getByRole('checkbox', {
    name: /Force-delete local branch/,
  });
  await forceBranch.check();
  await page.screenshot({
    animations: 'disabled',
    path: testInfo.outputPath('confirmed.png'),
  });
  await submit.click();
  await expect(dialog).toContainText('Workspace unbound.');
  await expect(dialog).toContainText('Worktree status changed');
  await expect(submit).toBeDisabled();
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await page.screenshot({
    animations: 'disabled',
    path: testInfo.outputPath('branch-changed.png'),
  });
  await dialog.getByRole('button', { name: 'Recheck worktree' }).click();
  const next = dialog.getByRole('checkbox', {
    name: /Also delete local branch "feature\/Next"/,
  });
  await expect(next).toBeVisible();
  await expect(next).not.toBeChecked();
  await expect(forceBranch).toHaveCount(0);
  await expect(dialog).toContainText('Workspace unbound.');
  expect(operations).toEqual([
    'preflightRemove',
    'preflightRemove',
    'remove',
    'preflightRemove',
  ]);
  await next.check();
  await expect(forceBranch).not.toBeChecked();
  await submit.click();
  await expect(dialog).toHaveCount(0);
  await expect(menu('Isolated')).toHaveCount(0);
  await expect(menu('Project')).toBeVisible();
  expect(operations).toEqual([
    'preflightRemove',
    'preflightRemove',
    'remove',
    'preflightRemove',
    'preflightRemove',
    'remove',
  ]);
});

test('only unbinds when the checkout was absent at preflight @smoke', async ({
  page,
}, testInfo) => {
  const { menu, operations, dialog } = await openWorkerWorkspace(
    page,
    'absent',
  );
  await menu('Isolated').click();
  await page.getByRole('menuitem', { name: /Delete worktree/ }).click();
  const missing = page.getByRole('dialog', { name: 'Isolated' });
  await expect(missing).toContainText('directory was not found');
  await expect(
    missing.getByRole('button', { name: /Delete worktree|Prune/ }),
  ).toHaveCount(0);
  await page.screenshot({
    animations: 'disabled',
    path: testInfo.outputPath('absent.png'),
  });
  await missing.getByRole('button', { name: /Unbind only/ }).click();
  const unbind = page.getByRole('dialog', { name: 'Remove workspace' });
  await expect(unbind).toContainText(
    'Remote files and session history will not be deleted',
  );
  await unbind.getByRole('button', { name: 'Remove workspace' }).click();
  await expect(menu('Isolated')).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  expect(operations).toEqual(['preflightRemove', 'unbind']);
});

for (const scenario of ['sync', 'timeout'] as const) {
  test(`refreshes the Worker workspace after a ${scenario} error @smoke`, async ({
    page,
  }, testInfo) => {
    const { menu, operations, dialog } = await openWorkerWorkspace(
      page,
      scenario,
    );
    await menu('Project').click();
    await page
      .getByRole('menuitem', { name: /Create isolated worktree/ })
      .click();
    await dialog.getByLabel('New branch name').fill('task');
    await dialog.getByRole('button', { name: 'Create worktree' }).click();
    await expect(dialog).toContainText(
      scenario === 'sync'
        ? 'Workspace already bound'
        : 'The Worker request timed out',
    );
    await expect(
      dialog.getByRole('button', { name: 'Create worktree' }),
    ).toHaveCount(0);
    await page.screenshot({
      animations: 'disabled',
      path: testInfo.outputPath('bound.png'),
    });
    await dialog
      .getByRole('button', { name: 'Close', exact: true })
      .last()
      .click();
    await expect(menu('Isolated')).toBeVisible();
    expect(operations).toEqual(['inspect', 'create']);
  });
}
