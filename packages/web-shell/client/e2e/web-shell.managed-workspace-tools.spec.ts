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

interface CombinedManagedOptions {
  managedArtifactLibrary: boolean;
  workspaceState?: 'unbound' | 'listing-failed';
  prWatchesAvailable?: boolean;
}

interface RequestTracker {
  daemonArtifactLibraryPaths: string[];
  managedArtifactWorkspaceIds: string[];
  daemonSessionGroupPaths: string[];
  daemonProviderPaths: string[];
  scheduledTaskPosts: number;
}

async function openCombinedManagedSession(
  page: Page,
  options: CombinedManagedOptions,
): Promise<RequestTracker> {
  const tracker: RequestTracker = {
    daemonArtifactLibraryPaths: [],
    managedArtifactWorkspaceIds: [],
    daemonSessionGroupPaths: [],
    daemonProviderPaths: [],
    scheduledTaskPosts: 0,
  };

  const scenario = createWebShellDaemonScenario({
    workspaceCwd: '/daemon/project',
    sessionId: 'daemon-sess-1',
    displayName: 'Local Daemon Session',
  });
  const baseFeatures = new Set(scenario.capabilities.features ?? []);
  baseFeatures.add('workspace_artifact_library');
  baseFeatures.add('scheduled_tasks');
  baseFeatures.add('scheduled_task_session_reuse');
  baseFeatures.add('autofix_pr_watches');
  baseFeatures.add('autofix_pr_watches_batch');
  scenario.capabilities = {
    ...scenario.capabilities,
    workspaceCwd: '/daemon/project',
    workspaces: [
      {
        id: 'ws-local',
        cwd: '/daemon/project',
        primary: true,
        trusted: true,
      },
    ],
    features: [...baseFeatures],
  };

  await installMockDaemon(page, scenario);

  await page.route('**/workspaces/*/artifact-library*', async (route) => {
    tracker.daemonArtifactLibraryPaths.push(
      new URL(route.request().url()).pathname,
    );
    await route.fulfill({
      json: {
        v: 1,
        workspaceCwd: '/daemon/project',
        generatedAt: '2026-11-21T10:00:00.000Z',
        sessions: [],
        errors: [],
        partial: false,
      },
    });
  });

  await page.route('**/workspace/*/session-groups*', async (route) => {
    tracker.daemonSessionGroupPaths.push(
      new URL(route.request().url()).pathname,
    );
    await route.fulfill({
      json: { groups: [], colorOptions: ['blue'] },
    });
  });

  await page.route('**/workspace/providers*', async (route) => {
    tracker.daemonProviderPaths.push(new URL(route.request().url()).pathname);
    await route.fulfill({
      json: {
        providers: [
          { id: 'p1', models: [{ modelId: 'm1', name: 'Model One' }] },
        ],
      },
    });
  });

  await page.route('**/scheduled-tasks*', async (route) => {
    if (route.request().method() === 'POST') {
      tracker.scheduledTaskPosts += 1;
      await route.fulfill({
        status: 201,
        json: { id: 'task-created' },
      });
      return;
    }
    await route.fulfill({ json: { tasks: [] } });
  });

  await page.route('**/autofix-pr/watches*', async (route) => {
    await route.fulfill({
      json: options.prWatchesAvailable
        ? { v: 1, available: true, watches: [] }
        : { v: 1, available: false, reason: 'not-a-repository', watches: [] },
    });
  });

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

  await page.route('**/v1/personal-workers/**', (route) =>
    route.fulfill({ status: 404 }),
  );

  const managedSession = {
    sessionId: 'managed-sess-1',
    title: 'Managed Session Alpha',
    agentId: 'qwen-code',
    status: 'active',
    createdAt: 1730000000000,
    updatedAt: 1730000005000,
    environment: { state: 'ready' },
    lastSequence: 0,
    workspace:
      options.workspaceState === 'unbound'
        ? undefined
        : {
            workspaceId: 'ws-managed-remote',
            cwdRelative: '/remote/managed-workspace',
            contextRevision: 1,
            state: 'ready',
            filesSupported: true,
          },
    capabilities: {
      tasks: false,
      artifacts: false,
      actions: false,
      diagnostics: false,
      workspaceTurns: true,
    },
  };

  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith('/workspaces/query')) {
      if (options.workspaceState === 'listing-failed') {
        return route.fulfill({ status: 503, json: { message: 'Unavailable' } });
      }
      return route.fulfill({
        json: {
          data: [
            {
              workspaceId: 'ws-managed-remote',
              displayName: 'remote-app',
              state: 'ready',
              canCreateSession: true,
              defaultCwdRelative: '/remote/managed-workspace',
            },
          ],
          hasMore: false,
          capabilities: {
            workspaceBinding: true,
            workspaceCreation: true,
            workspaceArtifactLibrary: options.managedArtifactLibrary,
            githubPrCiPreview: 1,
          },
        },
      });
    }
    if (path.endsWith('/workspaces/artifacts/query')) {
      const body = route.request().postDataJSON() as
        | { workspaceId?: string }
        | undefined;
      if (body?.workspaceId) {
        tracker.managedArtifactWorkspaceIds.push(body.workspaceId);
      }
      return route.fulfill({
        json: { data: [], hasMore: false, nextCursor: null },
      });
    }
    if (path.endsWith('/sessions/query')) {
      return route.fulfill({
        json: { data: [managedSession], hasMore: false },
      });
    }
    if (path.endsWith('/sessions/get')) {
      return route.fulfill({ json: managedSession });
    }
    if (path.endsWith('/sessions/events/query')) {
      return route.fulfill({ json: { data: [], hasMore: false } });
    }
    if (path.endsWith('/user-messages/query')) {
      return route.fulfill({ json: { paused: false, messages: [] } });
    }
    return route.fulfill({
      json: { data: [], hasMore: false, supported: false },
    });
  });

  await page.goto('/?managed=1&managedSession=managed-sess-1&lang=en');
  await expect(page.getByTestId('managed-home')).toBeVisible();
  if ((page.viewportSize()?.width ?? 1280) > 760) {
    await expect(
      page.locator('[data-managed-session-id="managed-sess-1"]'),
    ).toBeVisible();
  }
  return tracker;
}

test('uses the selected Managed workspace for Artifacts and restores the Managed session on Home @smoke', async ({
  page,
}) => {
  const tracker = await openCombinedManagedSession(page, {
    managedArtifactLibrary: true,
  });

  await page.getByRole('button', { name: 'Artifacts' }).click();
  await expect(page.getByTestId('managed-artifact-library-page')).toBeVisible();

  const scope = page.getByTestId('workspace-tool-scope');
  await expect(scope).toContainText('Managed');
  await expect(scope).toContainText('remote-app');
  await expect(scope).toContainText('/remote/managed-workspace');
  await expect(page.getByTestId('managed-artifact-library-empty')).toHaveText(
    'No artifacts have been produced in remote-app yet.',
  );

  expect(tracker.managedArtifactWorkspaceIds).toContain('ws-managed-remote');
  expect(tracker.daemonArtifactLibraryPaths).toEqual([]);

  await page.getByRole('button', { name: 'Home' }).click();
  await expect(
    page.locator('[data-managed-session-id="managed-sess-1"]'),
  ).toHaveAttribute('aria-current', 'page');
});

test('discloses local daemon scope when Managed artifact library is unavailable', async ({
  page,
}) => {
  const tracker = await openCombinedManagedSession(page, {
    managedArtifactLibrary: false,
  });

  await page.getByRole('button', { name: 'Artifacts' }).click();
  await expect(
    page.getByTestId('workspace-artifact-library-page'),
  ).toBeVisible();

  const scope = page.getByTestId('workspace-tool-scope');
  await expect(scope).toContainText('Local daemon');
  await expect(scope).toContainText('project');
  await expect(scope).toContainText('/daemon/project');
  await expect(page.getByTestId('workspace-tool-scope-notice')).toContainText(
    'Managed artifacts are unavailable for remote-app',
  );
  await expect(page.getByTestId('workspace-artifact-library-empty')).toHaveText(
    'No artifacts have been produced in project (/daemon/project) yet.',
  );
  expect(tracker.daemonArtifactLibraryPaths.length).toBeGreaterThan(0);
});

for (const [workspaceState, notice] of [
  ['unbound', 'The active Managed conversation has no bound workspace'],
  ['listing-failed', 'Managed artifacts are unavailable for ws-managed-remote'],
] as const) {
  test(`discloses the daemon artifact target when the workspace is ${workspaceState}`, async ({
    page,
  }) => {
    const tracker = await openCombinedManagedSession(page, {
      managedArtifactLibrary: true,
      workspaceState,
    });
    await page.getByRole('button', { name: 'Artifacts' }).click();
    const scope = page.getByTestId('workspace-tool-scope-notice');
    await expect(scope).toContainText(notice);
    await expect(scope).toContainText('project (/daemon/project)');
    await expect(
      page.getByTestId('workspace-artifact-library-empty'),
    ).toBeVisible();
    expect(tracker.daemonArtifactLibraryPaths.length).toBeGreaterThan(0);
    expect(tracker.managedArtifactWorkspaceIds).toEqual([]);
  });
}

test('requires deliberate local daemon target choice on Scheduled Tasks and PR Watches and restores the Managed session @smoke', async ({
  page,
}) => {
  const tracker = await openCombinedManagedSession(page, {
    managedArtifactLibrary: true,
    prWatchesAvailable: true,
  });

  await page.getByRole('button', { name: 'Scheduled Tasks' }).click();
  const schedScope = page.getByTestId('workspace-tool-scope');
  await expect(schedScope).toContainText('Local daemon only');
  await expect(schedScope).toContainText('project (/daemon/project)');
  await expect(schedScope).toContainText('remote-app');
  await expect(
    page.getByRole('button', { name: 'Create via chat' }),
  ).toHaveCount(0);

  const providersBefore = tracker.daemonProviderPaths.length;
  await page.getByRole('button', { name: 'New scheduled task' }).click();
  const wsSelect = page.getByTestId('scheduled-task-workspace-select');
  await expect(wsSelect).toHaveValue('__select_workspace__');
  expect(tracker.daemonSessionGroupPaths).toEqual([]);
  expect(tracker.daemonProviderPaths.length).toBe(providersBefore);

  const summary = page.getByRole('region', { name: 'Configuration summary' });
  await expect(summary).toContainText('Local daemon');
  await expect(summary).toContainText(
    'Not selected (choose a local daemon workspace)',
  );
  await expect(
    page.getByText(
      'Not available for Managed conversations. Scheduled tasks only run in local daemon conversations.',
    ),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(
    page.getByText(
      'Choose a local daemon workspace before creating a scheduled task.',
    ),
  ).toBeVisible();
  expect(tracker.scheduledTaskPosts).toBe(0);

  await wsSelect.selectOption({ value: '' });
  await expect(summary).toContainText('/daemon/project');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  await page.getByRole('button', { name: 'Home' }).click();
  await expect(
    page.locator('[data-managed-session-id="managed-sess-1"]'),
  ).toHaveAttribute('aria-current', 'page');

  await page.getByRole('button', { name: 'PR watches' }).click();
  const prScope = page.getByTestId('workspace-tool-scope');
  await expect(prScope).toContainText('Local daemon only');
  await expect(prScope).toContainText('project (/daemon/project)');
  await expect(prScope).toContainText('remote-app');

  await page.getByRole('button', { name: 'Watch a PR' }).click();
  await expect(page.getByTestId('start-autofix-pr-local-notice')).toContainText(
    'PR watches run on the local daemon',
  );
  await expect(
    page.getByTestId('start-autofix-pr-workspace-select'),
  ).toHaveValue('');
  await page
    .getByRole('textbox', { name: 'Pull request' })
    .fill('https://github.com/QwenLM/qwen-code/pull/42');
  await page.getByRole('button', { name: 'Start watching' }).click();
  await expect(
    page.getByText(
      'Choose a local daemon workspace before starting a PR watch.',
    ),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  await page.getByRole('button', { name: 'Home' }).click();
  await expect(
    page.locator('[data-managed-session-id="managed-sess-1"]'),
  ).toHaveAttribute('aria-current', 'page');
});

test.describe('mobile viewport scope readability and Back restoration', () => {
  test.use({ viewport: { width: 390, height: 820 } });

  test('renders scope banners without clipping and restores Managed session via Back', async ({
    page,
  }) => {
    await openCombinedManagedSession(page, {
      managedArtifactLibrary: true,
      prWatchesAvailable: false,
    });

    await page.getByRole('button', { name: 'Toggle menu' }).click();
    await page.getByRole('button', { name: 'Main navigation' }).click();
    await page.getByRole('button', { name: 'Artifacts' }).click();
    const scope = page.getByTestId('workspace-tool-scope');
    await expect(scope).toBeVisible();
    await expect(scope).toContainText('Managed');
    await expect(scope).toContainText('remote-app');
    const overflow = await scope.evaluate(
      (el) => el.scrollWidth - el.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);

    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByTestId('managed-home')).toBeVisible();
    expect(page.url()).toContain('managedSession=managed-sess-1');
  });
});
