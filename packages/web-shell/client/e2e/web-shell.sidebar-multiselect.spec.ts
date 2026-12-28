import { expect, test } from './utils/test';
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
  const first = page
    .getByRole('checkbox', { name: 'Select Selection first', exact: true })
    .first();
  for (
    let i = 0;
    i < 25 &&
    !(await first.evaluate((element) => element === document.activeElement));
    i++
  ) {
    await page.keyboard.press('Tab');
  }
  await expect(first).toBeFocused();
  await expect(first).toHaveCSS('outline-style', 'solid');
  await expect(first).toHaveCSS('outline-width', '2px');
  await first.click();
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
        prs: [
          {
            number: 42,
            url: 'https://github.com/o/r/pull/42',
            state: 'merged',
          },
        ],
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

  const idleRow = page
    .getByRole('checkbox', { name: 'Select Selection idle' })
    .first()
    .locator('..');
  await expect(idleRow.locator('[data-web-shell-pr-badge]')).toHaveText('#42');
  await expect(
    page.getByRole('checkbox', { name: 'Select Selection running' }).first(),
  ).toContainText('Running');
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
  await expect(
    dialog.getByRole('region', { name: '3 sessions selected' }),
  ).toBeFocused();
  const included = dialog.getByRole('list', { name: 'Delete' });
  await expect(included).toContainText('Selection idle');
  await expect(included.locator('[data-web-shell-pr-badge]')).toHaveText('#42');
  await expect(included).not.toContainText('Selection running');
  await expect(dialog.getByRole('list', { name: 'Skipped' })).toContainText(
    'Selection running',
  );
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

test('narrow selection distinguishes identical titles without hover', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const cwd = '/tmp/sidebar-review';
  const stamp = '2026-01-01T00:00:00Z';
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
    sessions: ['current', 'other'].map((sessionId, index) => ({
      sessionId,
      workspaceCwd: cwd,
      displayName: 'Review changes',
      createdAt: stamp,
      updatedAt: stamp,
      clientCount: 0,
      hasActivePrompt: index === 1,
      prs: [
        {
          number: 42 + index,
          url: `https://github.com/o/r/pull/${42 + index}`,
          state: index ? ('open' as const) : ('merged' as const),
          activity: index
            ? {
                observedAt: stamp,
                checks: 'failing' as const,
                mergeable: 'conflicting' as const,
              }
            : undefined,
        },
      ],
    })),
  });
  scenario.sessions.push({
    sessionId: 'child',
    parentSessionId: 'current',
    workspaceCwd: cwd,
    displayName: 'API changes',
    createdAt: stamp,
    updatedAt: stamp,
    clientCount: 0,
    hasActivePrompt: true,
    branch: { name: 'fix/api', baseBranch: 'main' },
    prs: [{ number: 44, url: 'https://github.com/o/r/pull/44', state: 'open' }],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/session/current?theme=dark');
  await daemon.sse.waitForConnection('current');
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: 'current', replayedCount: 0 }),
  );
  await page.getByRole('button', { name: 'Toggle menu', exact: true }).click();
  const sidebar = page.locator('[data-sidebar-shell]');
  await sidebar
    .getByRole('button', { name: 'Select sessions', exact: true })
    .click();
  for (const number of [42, 43]) {
    const badge = sidebar
      .locator('[data-web-shell-pr-badge]')
      .filter({ hasText: `#${number}` })
      .first();
    await expect(badge).toBeVisible();
    const row = badge.locator('..');
    await expect(
      row.getByRole('checkbox', { name: 'Select Review changes' }),
    ).toBeVisible();
    expect(
      await row.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
  }
  await sidebar.locator('[data-web-shell-session-tree-count]').click();
  const child = sidebar.locator('[data-session-tree-depth="1"]');
  const checkbox = child.getByRole('checkbox', { name: 'Select API changes' });
  const pr = child.locator('[data-web-shell-pr-badge]');
  await expect(pr).toHaveText('#44');
  await expect(pr).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('selection-narrow.png') });
  for (const text of ['Running', 'fix/api']) {
    const label = checkbox.getByText(text, { exact: true });
    await expect(label).toBeVisible();
    expect
      .soft(await label.evaluate((el) => el.scrollWidth - el.clientWidth), text)
      .toBe(0);
  }
  await pr.click();
  await expect(checkbox).toHaveAttribute('aria-checked', 'false');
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
