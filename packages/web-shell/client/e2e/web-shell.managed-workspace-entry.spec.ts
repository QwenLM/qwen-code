/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, test, type Locator, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

async function installManagedBoot(
  page: Page,
  managedOnly = false,
  localOpsAvailable = managedOnly,
) {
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
        managedOnly,
        localOpsAvailable,
      },
    }),
  );
  await page.route('**/v1/personal-workers/**', (route) =>
    route.fulfill({ status: 404 }),
  );
}

async function openManagedHome(
  page: Page,
  workspaceCreation: boolean,
  workspaces: { workspaceId: string; displayName: string }[] = [],
  language = 'en',
  localOps = false,
) {
  await installManagedBoot(page, false, localOps);
  await page.route('**/api/agent/web-shell/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: workspaces,
          hasMore: false,
          capabilities: {
            workspaceBinding: true,
            workspaceCreation,
            workspaceArtifactLibrary: true,
            githubPrCiPreview: 1,
          },
        },
      });
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    return route.fulfill({
      json: { data: [], hasMore: false, supported: false },
    });
  });
  await page.goto(`/?managed=1&lang=${language}`);
}

const mixedWorkspaces = [
  { workspaceId: 'alpha', displayName: 'alpha' },
  { workspaceId: 'beta', displayName: 'beta' },
  { workspaceId: 'pw_1234567890abcdef', displayName: 'project' },
];

async function expectNameFits(row: Locator, name: string) {
  const label = row.getByText(name, { exact: true });
  await expect(label).toBeVisible();
  const overflow = await label.evaluate(
    (el) => el.scrollWidth - el.clientWidth,
  );
  expect(overflow, name).toBeLessThanOrEqual(0);
}

test.describe('mixed workspace names on touch', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 820 } });

  test('keeps names readable beside both badges and workspace actions @smoke', async ({
    page,
  }) => {
    await openManagedHome(page, true, mixedWorkspaces);
    await page.getByRole('button', { name: 'Toggle menu' }).tap();
    for (const name of ['alpha', 'beta']) {
      const row = page.locator(`aside [data-managed-workspace="${name}"]`);
      await expect(row.getByText('Managed', { exact: true })).toBeVisible();
      await expect(row.getByText('This machine')).toBeVisible();
      const actions = row.locator('[data-workspace-actions] button');
      await expect(actions).toHaveCount(3);
      await expectNameFits(row, name);
    }
  });
});

test('keeps remote worker names and long version badges visible on narrow screens @smoke', async ({
  page,
}) => {
  const longVersion = '0.30.6-nightly.20261219.202fdcdb';
  const nodes = ['Alpha', 'Bravo'].map((displayName) => ({
    nodeId: displayName,
    displayName,
    online: true,
    platform: 'darwin',
    clientVersion: longVersion,
    allowedRoots: ['/srv/project'],
  }));
  // Register the route before the app boots: the catalog loads once during
  // startup, so a late registration would leave the remote choice hidden.
  await page.route('**/v1/personal-workers/nodes*', (route) =>
    route.fulfill({ json: { nodes } }),
  );
  await openManagedHome(page, false);
  await page.locator('[data-add-workspace-trigger]').click();
  await page.getByTestId('workspace-target-remote-worker').click();
  await page.setViewportSize({ width: 320, height: 820 });
  for (const { displayName, nodeId } of nodes) {
    const row = page
      .getByTestId('workspace-remote-node-option')
      .filter({ hasText: displayName });
    await expectNameFits(row, displayName);
    // Measure the badge itself: the inner <bdi> wraps, so its own
    // scrollWidth never exceeds its clientWidth even when the badge clips.
    const badge = row.getByTestId(`workspace-remote-node-version-${nodeId}`);
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText(`v${longVersion}`);
    const overflow = await badge.evaluate(
      (el) => el.scrollWidth - el.clientWidth,
    );
    expect(overflow, `${displayName} version badge`).toBeLessThanOrEqual(0);
    const [badgeBox, rowBox] = await Promise.all([
      badge.boundingBox(),
      row.boundingBox(),
    ]);
    expect(badgeBox).not.toBeNull();
    expect(rowBox).not.toBeNull();
    expect(badgeBox!.x + badgeBox!.width).toBeLessThanOrEqual(
      rowBox!.x + rowBox!.width + 1,
    );
  }
});

test('keeps Russian workspace labels clear of desktop actions @smoke', async ({
  page,
}) => {
  await openManagedHome(page, true, mixedWorkspaces, 'ru');
  const row = page.locator('aside [data-managed-workspace="alpha"]');
  const badge = row.getByTestId('managed-workspace-execution-badge');
  const actions = row.locator('[data-workspace-actions]');
  await expect(actions.locator('button')).toHaveCount(3);
  await expect(badge).toBeVisible();
  const height = await row.evaluate((el) => el.clientHeight);
  await row.getByText('alpha', { exact: true }).hover();
  await expect(actions).toHaveCSS('opacity', '1');
  await expectNameFits(badge, 'Этот компьютер');
  const label = await badge.boundingBox();
  expect(label!.x + label!.width).toBeLessThanOrEqual(
    (await actions.boundingBox())!.x,
  );
  expect(await row.evaluate((el) => el.clientHeight)).toBe(height);
});

test('keeps mixed workspace names readable in the Russian filter @smoke', async ({
  page,
}) => {
  await openManagedHome(page, true, mixedWorkspaces, 'ru');
  await page.getByRole('button', { name: 'Рабочие области' }).hover();
  await page.getByRole('button', { name: 'Параметры отображения' }).click();
  await page.getByRole('menuitem', { name: /^Рабочая область/ }).hover();
  for (const name of ['alpha', 'beta']) {
    const row = page.getByRole('menuitemradio', {
      name: `${name} · Управляемый · Этот компьютер`,
    });
    await expectNameFits(row, name);
  }
});

async function openManagedSession(
  page: Page,
  {
    running = false,
    localOpsAvailable = true,
    managedOnly = true,
    withPrs = false,
    entry = '/?managed=1&managedSession=one',
  } = {},
) {
  await installManagedBoot(page, managedOnly, localOpsAvailable);
  const workspace = {
    workspaceId: 'project',
    displayName: 'Project',
    canCreateSession: true,
    state: 'active',
    defaultCwdRelative: '.',
  };
  const sessions = ['one', 'two'].map((sessionId) => ({
    sessionId,
    title: `Task ${sessionId}`,
    status: 'active',
    workspace: { workspaceId: 'project', cwdRelative: '.' },
    prs: withPrs
      ? [
          {
            number: 22,
            state: 'merged',
            url: 'https://github.com/o/r/pull/22',
          },
          { number: 23, state: 'open', url: 'https://github.com/o/r/pull/23' },
        ]
      : undefined,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    lastSequence: 0,
    capabilities: { workspaceTurns: true },
    activeTurn: running
      ? { turnId: 'running-turn', status: 'running' }
      : undefined,
  }));
  await page.route('**/managed/local/ops/status', (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.route('**/api/agent/web-shell/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: [workspace],
          defaultWorkspace: workspace,
          capabilities: {
            workspaceBinding: true,
            workspaceArtifactLibrary: true,
            approvalModeSelection: true,
          },
        },
      });
    if (path.endsWith('/workspaces/get'))
      return route.fulfill({ json: workspace });
    if (path.endsWith('/session-options/query'))
      return route.fulfill({
        json: {
          approvalMode: 'default',
          availableApprovalModes: ['default'],
          planModeSupported: true,
        },
      });
    if (path.endsWith('/sessions/query'))
      return route.fulfill({ json: { data: sessions, hasMore: false } });
    if (path.endsWith('/sessions/get'))
      return route.fulfill({
        json: sessions.find(
          (s) => s.sessionId === route.request().postDataJSON().sessionId,
        ),
      });
    if (path.endsWith('/transcript/query'))
      return route.fulfill({
        json: { items: [], events: [], coveredSequence: 0, hasMore: false },
      });
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    return route.fulfill({ json: { data: [], hasMore: false } });
  });
  await page.goto(entry);
}

for (const managedOnly of [true, false]) {
  test(`keeps the entire Managed menu clickable in the ${managedOnly ? 'standalone' : 'unified'} sidebar @smoke`, async ({
    page,
  }) => {
    await openManagedSession(page, { managedOnly });
    const row = page.locator('aside [data-managed-session-id="two"]');
    const title = row.locator('[data-web-shell-session-title]');
    const menu = row.locator('button[aria-haspopup="menu"]');
    await expect(title).toBeVisible();
    const width = await title.evaluate((el) => el.clientWidth);
    await title.hover();
    await expect(page.getByRole('dialog', { name: 'Task two' })).toBeVisible();
    expect(await title.evaluate((el) => el.clientWidth)).toBe(width);
    const box = (await menu.boundingBox())!;
    const bounds = (await row.boundingBox())!;
    expect(box.x + box.width - (bounds.x + bounds.width)).toBeCloseTo(
      managedOnly ? 0 : 8,
    );
    await page.mouse.click(box.x + box.width - 4, box.y + box.height / 2);
    await expect(page.getByRole('menu')).toBeVisible();
  });
}

const managedBadge = (id: string) =>
  `[data-managed-session-id="${id}"] [data-web-shell-pr-badge]`;

test.describe('Managed PR preview on touch', () => {
  test.use({ hasTouch: true });

  for (const [width, height, managedOnly] of [
    [390, 844, true],
    [390, 844, false],
    [1280, 800, true],
  ] as const) {
    test(`opens history at ${width}px (managedOnly=${managedOnly})`, async ({
      page,
      context,
    }) => {
      await page.setViewportSize({ width, height });
      await openManagedSession(page, {
        withPrs: true,
        managedOnly,
        localOpsAvailable: false,
      });
      if (width === 390) {
        if (managedOnly) {
          await page
            .locator('button[aria-controls][aria-label="Expand"]')
            .tap();
        } else {
          await page.getByRole('button', { name: 'Toggle menu' }).tap();
        }
      }
      const badge = page.locator(managedBadge('two'));
      await badge.tap();
      const active = page
        .locator('[data-web-shell-session-pr-group="23"] a')
        .first();
      await expect(active).toBeInViewport({ ratio: 1 });
      expect(
        await active.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
      await badge.tap();
      await expect(active).toHaveCount(0);
      await badge.tap();
      const toggle = page.locator(
        '[data-web-shell-session-pr-terminal-toggle]',
      );
      await toggle.tap();
      // A touch pointer leaves the popover on release. Cross the hover close delay.
      await page.waitForTimeout(350);
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      const history = page
        .locator('[data-web-shell-session-pr-group="22"] a')
        .first();
      const url = 'https://github.com/o/r/pull/22';
      await context.route('https://github.com/**', (route) => route.abort());
      await Promise.all([
        context.waitForEvent('request', (r) => r.url() === url),
        history.tap(),
      ]);
      await expect(page).toHaveURL(/managedSession=one/);
      await page
        .locator(
          '[data-managed-session-id="one"] [data-web-shell-session-title]',
        )
        .tap();
      await expect(active).toHaveCount(0);
    });
  }
});

test('keeps a single keyboard-owned PR preview across a shadow portal', async ({
  page,
}) => {
  await openManagedSession(page, {
    withPrs: true,
    entry: '/e2e/fixtures/sidebar-parity-managed.html?git&shadow',
  });
  const badge = page.locator(managedBadge('one'));
  const preview = page.locator('[data-web-shell-session-details-content]');
  await badge.hover();
  await expect(preview).toBeVisible();
  await badge.focus();
  await page.keyboard.press('Tab');
  const link = preview
    .locator('[data-web-shell-session-pr-group="23"] a')
    .first();
  await expect(link).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await expect(badge).toBeFocused();

  await page.mouse.move(800, 500);
  await badge.hover();
  await expect(preview).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(badge).toBeFocused();
  await page.locator(managedBadge('two')).hover();
  // Allow the adjacent row's delayed hover to run.
  await page.waitForTimeout(450);
  await expect(preview).toHaveCount(1);
  await expect(preview).toHaveAttribute('aria-label', 'Task one');
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await expect(badge).toBeFocused();
});

function managedOpsStatus(overrides: Record<string, unknown> = {}) {
  return {
    overallStatus: 'ok',
    java: { status: 'up', ready: true, components: {} },
    harness: { status: 'ok', state: 'ACCEPTING' },
    storage: { status: 'ok' },
    logs: { sources: [] },
    takeover: {
      leaseTakeoverActive: false,
      leaseTakeoverRemainingMs: 0,
      writerLeaseDurationMs: 60000,
    },
    workers: {
      status: 'ok',
      items: [],
      total: 0,
      alive: 0,
      ready: 0,
      stale: 0,
      retired: 0,
    },
    ...overrides,
  };
}

test('keeps the session readable beside the Russian remote release action on narrow screens @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await openManagedSession(page, {
    entry: '/?managed=1&lang=ru&managedSession=one',
  });
  await page.route('**/managed/local/ops/status', (route) =>
    route.fulfill({ json: managedOpsStatus() }),
  );
  await page.route('**/managed/local/resources', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: 'bound:4',
            workspaceId: 'project',
            workspaceName: 'Project',
            sessions: [{ id: 'one', title: 'Task one' }],
            state: 'unknown',
            external: true,
            canReleaseExternal: true,
          },
        ],
      },
    }),
  );
  await page.locator('button[aria-controls][aria-label="Развернуть"]').click();
  await page.locator('[data-managed-primary-nav-item="local-ops"]').click();
  const dialog = page.getByRole('dialog', { name: 'Локальная среда Managed' });
  await dialog
    .getByRole('button', { name: 'Ресурсы среды выполнения' })
    .click();
  const link = dialog.getByRole('link', { name: 'Task one' });
  const release = dialog.getByRole('button', {
    name: 'Освободить удалённую среду',
  });
  await expect(release).toBeVisible();
  await expect(link).toBeVisible();
  await expect(dialog.getByText(/Простаивает \(удалённо\)/)).toBeVisible();
  const title = (await link.boundingBox())!;
  expect(title.y + title.height).toBeLessThanOrEqual(
    (await release.boundingBox())!.y,
  );
  await release.click();
  await expect(
    dialog.getByRole('listitem').filter({ hasText: 'bound:4' }),
  ).toContainText('Task one');
});

test('hides Worker management on a gateway without diagnostics @smoke', async ({
  page,
}) => {
  await openManagedSession(page, { localOpsAvailable: false });
  await expect(page.getByRole('button', { name: 'Home' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Worker management' }),
  ).toHaveCount(0);
});

for (const running of [true, false]) {
  test(`Worker management blocks ${running ? 'cancel' : 'retry'} until returning to chat @smoke`, async ({
    page,
  }) => {
    await openManagedSession(page, { running });
    const requests: string[] = [];
    await page.route(/\/turns\/(cancel|submit)$/, (route) => {
      requests.push(new URL(route.request().url()).pathname);
      return route.fulfill({ status: 503 });
    });
    if (running) {
      await expect(
        page.getByText('Thinking / responding', { exact: true }).first(),
      ).toBeVisible();
    } else {
      const editor = page.locator(
        '[data-web-shell-composer-editor] .cm-content',
      );
      await editor.fill('retry me');
      await editor.press('Enter');
      await expect(page.getByRole('button', { name: /Ctrl\+Y/ })).toBeVisible();
      requests.length = 0;
    }
    const pressShortcut = async () => {
      if (running) {
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
      } else await page.keyboard.press('Control+y');
    };
    await page.route('**/v1/personal-workers/nodes*', (route) =>
      route.fulfill({ json: { nodes: [] } }),
    );
    await page.getByRole('button', { name: 'Worker management' }).click();
    const workers = page.locator('section[aria-label="Worker management"]');
    await expect(workers.getByText('No paired devices')).toBeVisible();
    const refresh = workers.getByRole('button', { name: 'Refresh' });
    await refresh.click();
    await expect(workers.getByRole('alert')).toBeVisible();
    await expect.soft(refresh).toBeFocused({ timeout: 2000 });
    await refresh.blur();
    await pressShortcut();
    await workers.getByRole('button', { name: /close/i }).click();
    await expect(page.locator('[data-web-shell-focus-region]')).toBeFocused();
    expect(requests).toEqual([]);
    await pressShortcut();
    await expect
      .poll(() => requests)
      .toEqual([
        `/api/agent/web-shell/v1/turns/${running ? 'cancel' : 'submit'}`,
      ]);
  });
}

for (const decision of ['reload', 'history', 'Keep selection', 'Switch']) {
  test(`managed-only draft waits for directory confirmation: ${decision}`, async ({
    page,
  }) => {
    await installManagedBoot(page, true, false);
    const local = {
      workspaceId: 'local_project',
      displayName: 'Imported-L',
      defaultCwdRelative: 'L',
      canCreateSession: true,
      state: 'active',
    };
    const worker = {
      ...local,
      workspaceId: 'pw_1234567890abcdef',
      displayName: 'Worker-E',
      defaultCwdRelative: '.',
    };
    const sent: unknown[] = [];
    await page.route('**/api/agent/web-shell/v1/**', (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/workspaces/query'))
        return route.fulfill({
          json: {
            data: [local, worker],
            defaultWorkspace: local,
            capabilities: { workspaceBinding: true },
          },
        });
      if (path.endsWith('/workspaces/get'))
        return route.fulfill({
          json: [local, worker].find(
            (row) => row.workspaceId === request.postDataJSON().workspaceId,
          ),
        });
      if (
        path.endsWith('/sessions/create') ||
        path.endsWith('/turns/submit') ||
        path.endsWith('/user-messages/command')
      ) {
        sent.push({ path, ...request.postDataJSON() });
        return route.fulfill({
          status: 409,
          json: { code: 'workspace_unavailable' },
        });
      }
      return route.fulfill({
        json: { data: [], hasMore: false, supported: false },
      });
    });
    const entry = '/?managed=1&lang=en';
    if (decision === 'history') {
      await page.goto(
        `${entry}&managedDraftWorkspace=${worker.workspaceId}#worker`,
      );
      const localRow = page.locator(
        `aside [data-managed-workspace="${local.workspaceId}"]`,
      );
      await localRow.getByText(local.displayName, { exact: true }).hover();
      await localRow
        .getByRole('button', { name: 'New session: Imported-L' })
        .click();
      await expect(page).toHaveURL(/managedDraftWorkspace=local_project/);
    } else await page.goto(`${entry}#draft`);
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await expect(editor).toHaveAttribute('contenteditable', 'true');
    await editor.pressSequentially('use-local-code');
    await page.getByRole('button', { name: 'Workspace', exact: true }).click();
    await page.getByText('Working directory', { exact: true }).click();
    await page.locator('#managed-workspace-cwd').fill('L/src');
    await page.getByRole('button', { name: /^save$/i }).click();
    const length = await page.evaluate(() => history.length);
    const row = page.locator(
      `aside [data-managed-workspace="${worker.workspaceId}"]`,
    );
    await row.getByText(worker.displayName, { exact: true }).hover();
    await row.getByRole('button', { name: 'New session: Worker-E' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    expect(new URL(page.url()).searchParams.get('managedDraftWorkspace')).toBe(
      local.workspaceId,
    );
    expect(await page.evaluate(() => history.length)).toBe(length);
    if (decision === 'reload') await page.reload();
    else if (decision === 'history') {
      await page.goBack();
      await expect(page).toHaveURL(
        /managedDraftWorkspace=local_project#worker$/,
      );
      await expect(dialog).toBeVisible();
      await page.goForward();
      await expect(dialog).toBeHidden();
    } else
      await dialog.getByRole('button', { name: decision, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(editor).toHaveText('use-local-code');
    await expect(editor).toHaveAttribute('contenteditable', 'true');
    const destination = decision === 'Switch' ? worker : local;
    const url = new URL(page.url());
    expect(url.searchParams.get('managedDraftWorkspace')).toBe(
      destination.workspaceId,
    );
    expect(decodeURIComponent(url.href)).not.toContain('L/src');
    expect(url.hash).toBe(decision === 'history' ? '#worker' : '#draft');
    expect(await page.evaluate(() => history.length)).toBe(
      length + (decision === 'Switch' ? 1 : 0),
    );
    expect(sent).toEqual([]);
    await editor.press('Enter');
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({
      path: '/api/agent/web-shell/v1/sessions/create',
      workspace: {
        workspaceId: destination.workspaceId,
        cwdRelative:
          decision === 'Keep selection' || decision === 'history'
            ? 'L/src'
            : destination.defaultCwdRelative,
      },
      input: [{ type: 'input_text', text: 'use-local-code' }],
    });
  });
}

test('Worker management preserves the new task directory and Plan mode @smoke', async ({
  page,
}) => {
  await openManagedSession(page);
  await page.route('**/sessions/create', (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type('inspect this package');
  await expect(editor).toContainText('inspect this package');
  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await page.getByText('Working directory', { exact: true }).click();
  await page.locator('#managed-workspace-cwd').fill('packages/web-shell');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Add to message' }).click();
  await page.getByRole('menuitemcheckbox', { name: /Plan mode/ }).click();
  await page.getByRole('button', { name: 'Worker management' }).click();
  await expect(editor).toBeHidden();
  await page
    .locator('section[aria-label="Worker management"]')
    .getByRole('button', { name: /close/i })
    .click();
  await expect(editor).toHaveText('inspect this package');
  const creation = page.waitForRequest('**/sessions/create');
  await editor.press('Enter');
  expect((await creation).postDataJSON()).toMatchObject({
    workspace: { workspaceId: 'project', cwdRelative: 'packages/web-shell' },
    planMode: true,
    input: [{ type: 'input_text', text: 'inspect this package' }],
  });
});

for (const managedOnly of [false, true]) {
  test(`Worker management in ${managedOnly ? 'managed-only' : 'dual'} mode @smoke`, async ({
    page,
  }, testInfo) => {
    const items = Array.from({ length: 9 }, (_, i) => ({
      id: `binding-${i}`,
      pid: 42,
      alive: true,
      state: 'READY',
      version: 3,
      rssBytes: 134217728,
    }));
    if (managedOnly) {
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.setViewportSize({ width: 390, height: 844 });
      await openManagedSession(page);
      await page.locator('button[aria-controls][aria-label="Expand"]').click();
    } else await openManagedHome(page, true, [], 'en', true);
    let fail = false;
    await page.route('**/v1/personal-workers/nodes*', (route) =>
      route.fulfill({
        json: {
          nodes: [{ nodeId: 'n1', displayName: 'RemoteOrange', online: !fail }],
        },
      }),
    );
    await page.route('**/managed/local/ops/status', (route) =>
      fail
        ? route.fulfill({ status: 503 })
        : route.fulfill({
            json: managedOpsStatus({
              workers: {
                status: 'ok',
                items,
                total: items.length,
                alive: items.length,
                ready: items.length,
                stale: 0,
                retired: 0,
                totalRssBytes: 134217728,
              },
            }),
          }),
    );
    await page
      .locator('aside nav')
      .getByRole('button', { name: 'Worker management', exact: true })
      .click();
    const view = page
      .getByRole('heading', { name: 'Worker management', level: 1 })
      .locator('xpath=ancestor::section[1]');
    await expect(view.getByText('RemoteOrange')).toBeVisible();
    await expect(view.getByText('Online', { exact: true })).toBeVisible();
    await expect(
      view.getByRole('heading', { name: 'My Workers' }),
    ).toBeVisible();
    await expect(view.getByText('PID 42')).toBeHidden();
    await view
      .locator('summary')
      .filter({ hasText: 'Local Worker diagnostics' })
      .evaluate((el) => {
        const d = el.closest('details');
        if (d && !d.open) (el as HTMLElement).click();
      });
    await expect(view.getByRole('heading', { name: 'PID 42' })).toBeVisible();
    await expect(view.getByRole('article')).toHaveCount(1);
    await expect(view.getByText('PID 42')).toBeVisible();
    expect(await view.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    await expect(view.getByText('binding-8')).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath('workers.png') });
    await view.getByText('PID 42').click();
    await expect(view.getByText('binding-8')).toBeVisible();
    if (managedOnly) {
      const openWorkers = async () => {
        const entry = page
          .locator('aside')
          .getByRole('button', { name: 'Worker management', exact: true });
        if (!(await entry.isVisible())) {
          await page
            .locator('button[aria-controls][aria-label="Expand"]')
            .click();
        }
        await entry.click();
        await view
          .locator('summary')
          .filter({ hasText: 'Local Worker diagnostics' })
          .evaluate((el) => {
            const d = el.closest('details');
            if (d && !d.open) (el as HTMLElement).click();
          });
        await view.getByText('PID 42').click();
        await expect(view.getByText('binding-8')).toBeVisible();
      };
      const clickSidebar = async (name: string) => {
        const btn = page
          .locator('aside')
          .getByRole('button', { name, exact: true });
        if (!(await btn.isVisible())) {
          await page
            .locator('button[aria-controls][aria-label="Expand"]')
            .click();
        }
        await btn.click();
      };
      const popTo = async (session?: string) => {
        await page.evaluate((id) => {
          const u = new URL(window.location.href);
          if (id) u.searchParams.set('managedSession', id);
          else u.searchParams.delete('managedSession');
          window.history.pushState(null, '', u);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }, session);
      };

      await popTo('two');
      await expect(view).toHaveCount(0);

      await openWorkers();
      await popTo(undefined);
      await expect(view).toHaveCount(0);

      await openWorkers();
      await clickSidebar('Home');
      await expect(view).toHaveCount(0);

      await openWorkers();
      await view.getByRole('button', { name: /close/i }).first().click();
      await expect(view).toHaveCount(0);
      expect(
        await page.evaluate(() => document.activeElement !== document.body),
      ).toBe(true);

      await openWorkers();
    }
    const refresh = view.getByRole('button', { name: 'Refresh', exact: true });
    fail = true;
    await refresh.click();
    await expect(view.getByRole('alert')).toBeVisible();
    await expect(view.getByText('Offline', { exact: true })).toBeVisible();
    fail = false;
    items.length = 0;
    await refresh.click();
    await view
      .locator('summary')
      .filter({ hasText: 'Local Worker diagnostics' })
      .evaluate((el) => {
        const d = el.closest('details');
        if (d && !d.open) (el as HTMLElement).click();
      });
    await expect(
      view.getByText('No persisted durable workers recorded yet.'),
    ).toBeVisible();
    await view.getByRole('button', { name: /close/i }).click();
    await expect(view).toHaveCount(0);
  });
}

test('leaves Worker management for sidebar actions in the current session @smoke', async ({
  page,
}) => {
  await openManagedSession(page);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  const workers = page.getByRole('heading', { name: 'Worker management' });
  for (const name of [
    'Managed sessions',
    'Artifact library',
    'Pull requests',
  ]) {
    await nav.getByRole('button', { name: 'Worker management' }).click();
    await expect(workers).toBeVisible();
    await nav.getByRole('button', { name, exact: true }).click();
    await expect(workers).toHaveCount(0);
    if (name === 'Managed sessions') continue;
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  }
  await expect(page).toHaveURL(/managedSession=one/);
});

test('keeps sessions reachable in a short Managed drawer @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 568, height: 320 });
  await openManagedSession(page);
  await page.locator('button[aria-controls][aria-label="Expand"]').click();
  const sidebar = page.locator('aside');
  await expect(
    sidebar.locator('[data-managed-primary-nav] button'),
  ).toHaveCount(7);
  await sidebar
    .getByRole('button', { name: 'Managed sessions', exact: true })
    .click();
  await sidebar.getByRole('button', { name: 'Archived', exact: true }).click();
  await sidebar.getByRole('button', { name: 'Sessions', exact: true }).click();
  await sidebar.locator('[data-managed-session-id="two"]').click();
  await expect(page).toHaveURL(/managedSession=two/);
});

test('returns focus after closing Managed navigation dialogs @smoke', async ({
  page,
}) => {
  await openManagedSession(page);
  for (const compact of [false, true]) {
    if (compact) await page.setViewportSize({ width: 390, height: 844 });
    const expand = page.locator('button[aria-controls][aria-label="Expand"]');
    for (const id of ['artifacts', 'local-ops', 'pull-requests']) {
      if (compact) await expand.click();
      const button = page.locator(`[data-managed-primary-nav-item="${id}"]`);
      await button.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(compact ? expand : button).toBeFocused();
    }
  }
});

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
    page.getByRole('button', { name: 'Worker management', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.locator('[data-add-workspace-trigger]'),
  ).toHaveAccessibleName('Add workspace');
});

test('keeps a Plan draft and its attachment when switching to a text-only workspace', async ({
  page,
}) => {
  await openManagedSession(page);
  const worker = {
    workspaceId: 'restricted',
    displayName: 'Restricted worker',
    canCreateSession: true,
    state: 'active',
    defaultCwdRelative: '.',
  };
  const local = { ...worker, workspaceId: 'project', displayName: 'Project' };
  await page.route('**/workspaces/query', (route) =>
    route.fulfill({
      json: {
        data: [local, worker],
        defaultWorkspace: local,
        capabilities: { workspaceBinding: true, approvalModeSelection: true },
      },
    }),
  );
  await page.route('**/workspaces/get', (route) =>
    route.fulfill({
      json:
        route.request().postDataJSON().workspaceId === worker.workspaceId
          ? worker
          : local,
    }),
  );
  const requests: unknown[] = [];
  await page.route('**/session-options/query', (route) => {
    const enabled =
      requests.length === 0 &&
      route.request().postDataJSON().workspaceId === local.workspaceId;
    return route.fulfill({
      json: {
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        planModeSupported: enabled,
        inputAttachments: enabled,
      },
    });
  });
  await page.route('**/sessions/create', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({
      status: 409,
      json: {
        error: {
          code: 'workspace_unavailable',
          message: 'Workspace profile changed.',
        },
      },
    });
  });
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type('Review this draft');
  await expect(editor).toHaveText('Review this draft');
  await page.getByRole('button', { name: 'Add to message' }).click();
  await page.getByRole('menuitemcheckbox', { name: /Plan mode/ }).click();
  await page
    .locator('[data-web-shell-composer] input[type="file"]')
    .first()
    .setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('attached content'),
    });
  const attachments = page.locator('[data-web-shell-composer-attachments]');
  await expect(attachments).toContainText('notes.txt');
  const selector = page.getByRole('button', { name: 'Workspace', exact: true });
  await selector.click();
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith('/session-options/query') &&
        response.request().postDataJSON().workspaceId === worker.workspaceId,
    ),
    page.getByRole('menuitemradio', { name: /Restricted worker/ }).click(),
  ]);
  await expect(attachments).toContainText('notes.txt');
  await expect(page.getByText(/accepts text only/)).toBeVisible();
  await expect(page.getByText(/previous selection \(Plan/)).toBeVisible();
  await editor.press('Enter');
  await expect(editor).toHaveText('Review this draft');
  expect(requests).toHaveLength(0);
  await selector.click();
  await page.getByRole('menuitemradio', { name: /Project/ }).click();
  await expect(page.getByText(/accepts text only/)).toBeHidden();
  await expect(
    page.getByRole('button', { name: /Plan/, pressed: true }),
  ).toBeVisible();
  await expect(attachments).toContainText('notes.txt');
  await editor.press('Enter');
  await expect.poll(() => requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    workspace: { workspaceId: 'project' },
    planMode: true,
    input: [
      { type: 'input_text', text: 'Review this draft' },
      { type: 'input_file', name: 'notes.txt', text: 'attached content' },
    ],
  });
  await expect(page.getByText('Workspace profile changed.')).toBeVisible();
  await expect(page.getByText(/accepts text only/)).toBeVisible();
  await expect(editor).toHaveText('Review this draft');
  await expect(attachments).toContainText('notes.txt');
  expect(requests).toHaveLength(1);
});
