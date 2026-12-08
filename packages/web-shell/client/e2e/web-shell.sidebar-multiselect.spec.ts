import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

test('sidebar selection preserves layout and archives without confirmation', async ({
  page,
}, testInfo) => {
  const cwd = '/tmp/sidebar-selection';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    sessionId: 'current',
    capabilities: {
      features: [
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
        'session_organization',
      ],
    },
    sessions: ['current', 'first', 'second'].map((id) => ({
      sessionId: id,
      workspaceCwd: cwd,
      displayName: `Selection ${id}`,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      clientCount: 0,
      hasActivePrompt: false,
    })),
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const archives: string[][] = [];
  await page.route('**/sessions/archive', async (route) => {
    const body = route.request().postDataJSON();
    expect(body.requireIdle).toBe(true);
    archives.push(body.sessionIds);
    await route.fulfill({
      json: {
        archived: body.sessionIds,
        alreadyArchived: [],
        notFound: [],
        errors: [],
      },
    });
  });
  await page.goto('/session/current');
  await daemon.sse.waitForConnection('current');
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: 'current', replayedCount: 0 }),
  );
  const toggle = page.getByRole('button', {
    name: 'Select sessions',
    exact: true,
  });
  await expect(toggle).toBeVisible();
  const before = await toggle.boundingBox();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect(await toggle.boundingBox()).toEqual(before);
  await page
    .getByRole('checkbox', { name: 'Select Selection first', exact: true })
    .first()
    .click();
  await page
    .getByRole('checkbox', { name: 'Select Selection second', exact: true })
    .first()
    .click();
  await expect(
    page.getByRole('status').filter({ hasText: '2 sessions selected' }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('sidebar-multiselect.png'),
  });
  await page
    .getByRole('button', { name: 'Archive', exact: true })
    .last()
    .click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(archives.flat().sort()).toEqual(['first', 'second']);
});

test('sidebar selection supports workspace select-all and confirmed idle-only bulk delete', async ({
  page,
}, testInfo) => {
  const cwd = '/tmp/sidebar-selection-delete';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    sessionId: 'current',
    capabilities: {
      features: [
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
        'session_organization',
      ],
    },
    sessions: [
      {
        sessionId: 'current',
        workspaceCwd: cwd,
        displayName: 'Selection current',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        clientCount: 0,
        hasActivePrompt: false,
      },
      {
        sessionId: 'running',
        workspaceCwd: cwd,
        displayName: 'Selection running',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        clientCount: 0,
        hasActivePrompt: true,
      },
      {
        sessionId: 'idle',
        workspaceCwd: cwd,
        displayName: 'Selection idle',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const deletedBatches: string[][] = [];
  await page.route('**/sessions/delete', async (route) => {
    const body = route.request().postDataJSON();
    expect(body.requireIdle).toBe(true);
    deletedBatches.push(body.sessionIds);
    const removedSet = new Set<string>(body.sessionIds);
    scenario.sessions = scenario.sessions.filter(
      (session) => !removedSet.has(session.sessionId),
    );
    await route.fulfill({
      json: {
        removed: body.sessionIds,
        notFound: [],
        errors: [],
      },
    });
  });

  await page.goto('/session/current');
  await daemon.sse.waitForConnection('current');
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: 'current', replayedCount: 0 }),
  );
  await page
    .getByRole('button', { name: 'Select sessions', exact: true })
    .click();

  await page
    .getByRole('button', {
      name: 'Select all visible sessions in sidebar-selection-delete',
      exact: true,
    })
    .click();
  await expect(
    page.getByRole('status').filter({ hasText: '3 sessions selected' }),
  ).toBeVisible();
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
  });
  await page.screenshot({
    path: testInfo.outputPath('sidebar-multiselect-workspace-select-all.png'),
  });

  await page
    .getByRole('button', { name: 'Delete', exact: true })
    .last()
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Delete 2 sessions?');
  await expect(dialog).toContainText('Includes the current conversation');
  await expect(dialog).toContainText('1 selected session is running');
  await page.screenshot({
    path: testInfo.outputPath('sidebar-multiselect-delete-confirm.png'),
  });

  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(deletedBatches.flat().sort()).toEqual(['current', 'idle']);
  await expect(
    page.getByRole('checkbox', { name: /Selection current/ }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('checkbox', { name: /Selection idle/ }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('checkbox', { name: /Selection running/ }),
  ).toHaveAttribute('aria-checked', 'true');
  await expect(
    page.getByRole('status').filter({ hasText: '1 session selected' }),
  ).toBeVisible();
});

test('workspace select-all never selects or deletes pinned members in a named group', async ({
  page,
}, testInfo) => {
  const cwd = '/tmp/sidebar-selection-grouped-pinned';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    sessionId: 'd1',
    capabilities: {
      features: [
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
        'session_organization',
      ],
    },
    sessionGroups: [
      {
        id: 'g-design',
        name: 'Design',
        color: 'blue',
        order: 0,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ],
    sessions: [
      {
        sessionId: 'pinned-design',
        workspaceCwd: cwd,
        displayName: 'Pinned design',
        groupId: 'g-design',
        isPinned: true,
        pinnedAt: '2026-01-02T00:00:00Z',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        clientCount: 0,
        hasActivePrompt: false,
      },
      {
        sessionId: 'd1',
        workspaceCwd: cwd,
        displayName: 'Design draft',
        groupId: 'g-design',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const deletedBatches: string[][] = [];
  await page.route('**/sessions/delete', async (route) => {
    const body = route.request().postDataJSON();
    deletedBatches.push(body.sessionIds);
    const removedSet = new Set<string>(body.sessionIds);
    scenario.sessions = scenario.sessions.filter(
      (session) => !removedSet.has(session.sessionId),
    );
    await route.fulfill({
      json: { removed: body.sessionIds, notFound: [], errors: [] },
    });
  });

  await page.goto('/session/d1');
  await daemon.sse.waitForConnection('d1');
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: 'd1', replayedCount: 0 }),
  );
  await page
    .getByRole('button', { name: 'Select sessions', exact: true })
    .click();
  await page
    .getByRole('button', {
      name: 'Select all visible sessions in sidebar-selection-grouped-pinned',
      exact: true,
    })
    .click();

  await expect(
    page.getByRole('status').filter({ hasText: '1 session selected' }),
  ).toBeVisible();
  const designGroup = page.locator('section[aria-label="Design"]');
  await expect(
    designGroup.getByRole('checkbox', { name: /Pinned design/ }),
  ).toHaveAttribute('aria-checked', 'false');
  for (const checkbox of await page
    .getByRole('checkbox', { name: /Pinned design/ })
    .all()) {
    await expect(checkbox).toHaveAttribute('aria-checked', 'false');
  }

  await page
    .getByRole('button', { name: 'Delete', exact: true })
    .last()
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Delete 1 session?');
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(deletedBatches).toEqual([['d1']]);
  await expect(page.getByText('Pinned design').first()).toBeVisible();
});
