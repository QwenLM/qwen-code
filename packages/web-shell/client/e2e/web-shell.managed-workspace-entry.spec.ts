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
      await expect(actions).toHaveCount(4);
      await expectNameFits(row, name);
    }
  });
});

test('keeps Russian workspace labels clear of desktop actions @smoke', async ({
  page,
}) => {
  await openManagedHome(page, true, mixedWorkspaces, 'ru');
  const row = page.locator('aside [data-managed-workspace="alpha"]');
  const badge = row.getByTestId('managed-workspace-execution-badge');
  const actions = row.locator('[data-workspace-actions]');
  await expect(actions.locator('button')).toHaveCount(4);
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

async function openManagedSession(page: Page) {
  await installManagedBoot(page, true);
  const sessions = ['one', 'two'].map((sessionId) => ({
    sessionId,
    title: `Task ${sessionId}`,
    status: 'active',
    workspace: { workspaceId: 'project', cwdRelative: '.' },
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    lastSequence: 0,
    capabilities: {},
  }));
  await page.route('**/managed/local/ops/status', (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.route('**/api/agent/web-shell/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: [{ workspaceId: 'project', displayName: 'Project' }],
          capabilities: {
            workspaceBinding: true,
            workspaceArtifactLibrary: true,
          },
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
  await page.goto('/?managed=1&managedSession=one');
}

for (const managedOnly of [false, true]) {
  test(`Worker management in ${managedOnly ? 'managed-only' : 'dual'} mode`, async ({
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
    await page.route('**/managed/local/ops/status', (route) =>
      fail
        ? route.fulfill({ status: 503 })
        : route.fulfill({
            json: {
              overallStatus: 'ok',
              java: { status: 'up', ready: true, components: {} },
              harness: { status: 'ok', state: 'ACCEPTING' },
              storage: { status: 'ok' },
              takeover: { active: false, writerLeaseDurationMs: 60000 },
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
            },
          }),
    );
    await page
      .locator('aside')
      .getByRole('button', { name: 'Worker management', exact: true })
      .click();
    const view = page
      .getByRole('heading', { name: 'Worker management', level: 1 })
      .locator('xpath=ancestor::section[1]');
    await expect(view.getByText('binding-8')).toBeVisible();
    await expect(view.getByRole('article')).toHaveCount(1);
    await expect(view.getByText('PID 42')).toBeVisible();
    expect(await view.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    await page.screenshot({ path: testInfo.outputPath('workers.png') });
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
      await clickSidebar('Home');
      await expect(view).toHaveCount(0);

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
    fail = false;
    items.length = 0;
    await refresh.click();
    await expect(
      view.getByText('No persisted durable workers recorded yet.'),
    ).toBeVisible();
    await view.getByRole('button', { name: /close/i }).click();
    await expect(view).toHaveCount(0);
  });
}

test('keeps sessions reachable in a short Managed drawer @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 568, height: 320 });
  await openManagedSession(page);
  await page.locator('button[aria-controls][aria-label="Expand"]').click();
  const sidebar = page.locator('aside');
  await expect(
    sidebar.locator('[data-managed-primary-nav] button'),
  ).toHaveCount(6);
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
