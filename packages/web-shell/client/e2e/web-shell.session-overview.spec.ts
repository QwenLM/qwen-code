import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/session-overview-e2e/project';
const sessions = [
  {
    sessionId: 'approval-session',
    displayName: 'Approve fixture',
    isWaitingForPermission: true,
    hasActivePrompt: true,
  },
  {
    sessionId: 'question-session',
    displayName: 'Question fixture',
    isWaitingForUserQuestion: true,
    hasActivePrompt: true,
  },
  {
    sessionId: 'running-session',
    displayName: 'Running fixture',
    hasActivePrompt: true,
  },
  {
    sessionId: 'idle-session',
    displayName: 'Idle fixture',
    hasActivePrompt: false,
  },
].map((session, index) => ({
  ...session,
  workspaceCwd,
  clientCount: 1,
  updatedAt: '2026-09-07T00:00:00.000Z',
  branch: {
    name:
      session.sessionId === 'idle-session'
        ? 'feature/idle-search'
        : 'feature/overview-preview',
    baseBranch: 'main',
  },
  prs: Array.from(
    { length: session.sessionId === 'question-session' ? 8 : 1 },
    (_, prIndex) => ({
      number: 4567 + index + prIndex * 10,
      url: `https://github.com/example/repo/pull/${4567 + index + prIndex * 10}`,
      state: 'open' as const,
      issues: [
        {
          number: 1234 + prIndex,
          url: `https://github.com/example/repo/issues/${1234 + prIndex}`,
          state: 'open' as const,
        },
      ],
    }),
  ),
}));

test.beforeEach(async ({ page }, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'idle-session',
    displayName: 'Idle fixture',
    sessions,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'session_archive',
        'workspace_session_metadata',
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();
  await expect(
    page
      .locator('[data-web-shell-session-panel]')
      .getByRole('button', { name: 'Approve fixture', exact: true }),
  ).toBeVisible();
});

test('compact overview distinguishes states and filters checkbox selection @smoke', async ({
  page,
}) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  await expect(
    panel.getByRole('columnheader', { name: 'Session ID' }),
  ).toHaveCount(0);
  for (const [status, label] of [
    ['needsApproval', 'Needs approval'],
    ['askUserQuestion', 'User input needed'],
    ['running', 'Running'],
    ['idle', 'Idle'],
  ] as const) {
    await expect(
      panel.locator(`[data-web-shell-session-status="${status}"]`),
    ).toHaveText(label);
    await expect(
      panel.locator(`[data-web-shell-session-status="${status}"]`),
    ).toHaveAttribute('title', label);
  }
  for (const name of [
    'Approve fixture',
    'Question fixture',
    'Running fixture',
  ]) {
    const row = panel.getByRole('row').filter({ hasText: name });
    await expect(
      row.getByRole('button', { name: 'Archive', exact: true }),
    ).toBeDisabled();
    await expect(
      row.getByRole('button', { name: 'Delete', exact: true }),
    ).toBeDisabled();
  }
  await expect(
    panel
      .locator('[data-web-shell-session-footer]')
      .getByRole('button', { name: 'Open in new tab', exact: true }),
  ).toHaveCount(0);
  await panel
    .getByRole('checkbox', { name: 'Select Idle fixture', exact: true })
    .check();
  await expect(
    panel
      .locator('[data-web-shell-session-footer]')
      .getByRole('button', { name: 'Open in new tab', exact: true }),
  ).toBeVisible();
  await expect(panel).toBeVisible();
  const filters = panel.getByRole('group', {
    name: 'Filter by session status',
  });
  await filters.getByRole('button', { name: /Needs attention/ }).click();
  await expect(panel.locator('[data-web-shell-session-title]')).toHaveCount(2);
  await expect(panel.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await filters.getByRole('button', { name: /All/ }).click();
  const search = panel.getByRole('textbox', {
    name: 'Search title, branch, PR or ID…',
  });
  for (const query of [
    'feature/idle-search',
    '#4570',
    'idle-session',
    'Idle fixture',
  ]) {
    await search.fill(query);
    await expect(panel.locator('[data-web-shell-session-title]')).toHaveText([
      'Idle fixture',
    ]);
  }
  await search.fill('');
  await expect(panel.locator('[data-web-shell-session-title]')).toHaveCount(4);
});

test('title hover exposes full metadata, permits copy, and links keep overview open @smoke', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await context.route('https://github.com/example/repo/**', (route) =>
    route.fulfill({ body: 'Synthetic external destination' }),
  );
  const panel = page.locator('[data-web-shell-session-panel]');
  const title = panel.getByRole('button', {
    name: 'Approve fixture',
    exact: true,
  });
  await title.hover();
  const dialog = page.getByRole('dialog', {
    name: 'Approve fixture',
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(workspaceCwd);
  await expect(dialog).toContainText('feature/overview-preview');
  await expect(dialog).toContainText('Needs approval');
  await expect(dialog.locator('[data-web-shell-session-id]')).toHaveText(
    'approval-session',
  );
  await dialog.locator('[data-web-shell-session-id-copy]').click();
  await expect(dialog).toContainText('Session ID copied');
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe('approval-session');
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('checkbox', { checked: true })).toHaveCount(0);
  const popupPromise = page.waitForEvent('popup');
  await dialog.getByRole('link', { name: /Pull Request #4567/ }).click();
  const popup = await popupPromise;
  await expect(popup).toHaveURL('https://github.com/example/repo/pull/4567');
  await popup.close();
  await expect(panel).toBeVisible();
  await title.hover();
  await expect(
    dialog.getByRole('link', { name: /Issue #1234/ }),
  ).toHaveAttribute('href', 'https://github.com/example/repo/issues/1234');
});

test('details button supports keyboard and Escape restores focus without navigating @smoke', async ({
  page,
}) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  await page.setViewportSize({ width: 900, height: 420 });
  const button = panel.getByRole('button', {
    name: 'Details for Question fixture',
  });
  await button.press('Enter');
  const dialog = page.getByRole('dialog', {
    name: 'Question fixture',
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('User input needed');
  await expect(
    dialog.locator('[data-web-shell-session-id-copy]'),
  ).toBeFocused();
  await expect(
    dialog.locator('[data-web-shell-session-id-copy]'),
  ).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(panel).toBeVisible();
  await button.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('row opens an interactive side session without selecting it and supports full-screen jump or opt-out @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = page.locator('[data-web-shell-session-panel]');
  const idle = panel.getByRole('row').filter({ hasText: 'Idle fixture' });
  await idle.locator('[data-web-shell-session-status]').click();
  // Default on wide screens: keep overview mounted in compact queue mode and
  // open the interactive session on the right without checking the row.
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute(
    'data-web-shell-overview-compact',
    'true',
  );
  await expect(panel.getByRole('checkbox', { checked: true })).toHaveCount(0);
  const sidePane = page.locator('[data-web-shell-overview-side-pane]');
  await expect(sidePane).toBeVisible();
  await expect(sidePane).toHaveAttribute(
    'data-web-shell-overview-side-session-id',
    'idle-session',
  );
  await expect(
    sidePane.locator('[data-web-shell-overview-side-title]'),
  ).toHaveText('Idle fixture');
  // Focus is handed from the autofocusing composer to the pane region, and
  // the compact queue fits its list column without horizontal scrolling.
  await expect(sidePane).toBeFocused();
  await expect
    .poll(() =>
      panel
        .locator('[data-slot="table-container"]')
        .evaluate((el) => el.scrollWidth - el.clientWidth),
    )
    .toBe(0);

  // Switch sessions via the queue Previous button and close to restore full columns.
  await sidePane.locator('[data-web-shell-overview-side-prev]').click();
  await expect(sidePane).toHaveAttribute(
    'data-web-shell-overview-side-session-id',
    'running-session',
  );
  // The composer's mount focus is handed back on every switch (also under
  // React StrictMode's dev double-mount), so Alt+Arrow keeps navigating.
  await expect(sidePane).toBeFocused();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(sidePane).toHaveAttribute(
    'data-web-shell-overview-side-session-id',
    'idle-session',
  );
  await expect(sidePane).toBeFocused();
  await sidePane.locator('[data-web-shell-overview-side-close]').click();
  await expect(sidePane).toHaveCount(0);
  await expect(
    panel.getByRole('columnheader', { name: 'Status' }),
  ).toBeVisible();

  // Open again in side pane and jump to full-screen chat.
  await panel
    .getByRole('row')
    .filter({ hasText: 'Idle fixture' })
    .locator('[data-web-shell-session-status]')
    .click();
  await expect(sidePane).toBeVisible();
  await sidePane.locator('[data-web-shell-overview-side-open-full]').click();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(/\/session\/idle-session/);
});

test('Escape closes only the side pane and keeps the overview mounted @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = page.locator('[data-web-shell-session-panel]');
  await panel
    .getByRole('row')
    .filter({ hasText: 'Idle fixture' })
    .locator('[data-web-shell-session-status]')
    .click();
  const sidePane = page.locator('[data-web-shell-overview-side-pane]');
  await expect(sidePane).toBeVisible();
  await expect(sidePane).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sidePane).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole('columnheader', { name: 'Status' }),
  ).toBeVisible();
});

test('compact queue fits without horizontal scroll at the narrowest split shell @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 820 });
  await page.evaluate(() =>
    localStorage.setItem(
      'qwen-web-shell-session-overview-split-ratio',
      '0.3000',
    ),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();
  const panel = page.locator('[data-web-shell-session-panel]');
  await panel
    .getByRole('row')
    .filter({ hasText: 'Idle fixture' })
    .locator('[data-web-shell-session-status]')
    .click();
  const sidePane = page.locator('[data-web-shell-overview-side-pane]');
  await expect(sidePane).toBeVisible();
  await expect(sidePane).toHaveAttribute(
    'data-web-shell-overview-side-mode',
    'split',
  );
  await expect
    .poll(() =>
      panel
        .locator('[data-slot="table-container"]')
        .evaluate((el) => el.scrollWidth - el.clientWidth),
    )
    .toBe(0);
});

test('toggling side panel off restores direct full-page navigation @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = page.locator('[data-web-shell-session-panel]');
  const toggle = panel.locator('[data-web-shell-overview-side-toggle]');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await panel
    .getByRole('row')
    .filter({ hasText: 'Idle fixture' })
    .locator('[data-web-shell-session-status]')
    .click();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(/\/session\/idle-session/);
});

test('narrow viewport opens side session as an overlay and preserves filters on back @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 820 });
  const panel = page.locator('[data-web-shell-session-panel]');
  const search = panel.getByRole('textbox', {
    name: 'Search title, branch, PR or ID…',
  });
  await search.fill('Approve');
  await expect(panel.locator('[data-web-shell-session-title]')).toHaveText([
    'Approve fixture',
  ]);
  await panel
    .getByRole('button', { name: 'Approve fixture', exact: true })
    .click();
  const sidePane = page.locator('[data-web-shell-overview-side-pane]');
  await expect(sidePane).toBeVisible();
  await expect(sidePane).toHaveAttribute(
    'data-web-shell-overview-side-mode',
    'overlay',
  );
  await sidePane.locator('[data-web-shell-overview-side-back]').click();
  await expect(sidePane).toHaveCount(0);
  await expect(search).toHaveValue('Approve');
  await expect(panel.locator('[data-web-shell-session-title]')).toHaveText([
    'Approve fixture',
  ]);
});

test('keeps text selection and rename drafts in the overview @smoke', async ({
  page,
}) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  const idle = panel.getByRole('row').filter({
    has: page.getByRole('checkbox', {
      name: 'Select Idle fixture',
      exact: true,
    }),
  });
  const workspace = await idle
    .locator('[data-web-shell-session-workspace]')
    .boundingBox();
  const branch = await idle
    .locator('[data-web-shell-session-git]')
    .boundingBox();
  expect(workspace).not.toBeNull();
  expect(branch).not.toBeNull();
  await page.mouse.move(workspace!.x + 2, workspace!.y + workspace!.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    branch!.x + branch!.width / 2,
    branch!.y + branch!.height / 2,
    { steps: 10 },
  );
  await page.mouse.up();
  await expect(panel).toBeVisible();
  expect(await page.evaluate(() => window.getSelection()?.isCollapsed)).toBe(
    false,
  );
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await idle.getByRole('button', { name: 'Rename', exact: true }).click();
  const editor = idle.getByRole('textbox', { name: 'Rename: Idle fixture' });
  await editor.fill('Unsaved rename');
  await idle
    .locator('td')
    .nth(2)
    .click({ position: { x: 130, y: 20 } });
  await expect(panel).toBeVisible();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue('Unsaved rename');
  // Controls in other rows still take their click: the blur-cancel re-render
  // must not detach the pressed node before mouseup.
  const approveCheckbox = panel.getByRole('checkbox', {
    name: 'Select Approve fixture',
    exact: true,
  });
  await approveCheckbox.click();
  await expect(approveCheckbox).toBeChecked();
  await expect(editor).toHaveValue('Unsaved rename');
  await editor.press('Escape');
  await expect(editor).toHaveCount(0);
});

test('reopened details yield focus when another title replaces them @smoke', async ({
  page,
}) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  const detailsButton = panel.getByRole('button', {
    name: 'Details for Idle fixture',
  });
  const outgoing = page.getByRole('dialog', {
    name: 'Idle fixture',
    exact: true,
    includeHidden: true,
  });
  await detailsButton.click();
  await expect(outgoing).toBeVisible();
  await expect(
    outgoing.locator('[data-web-shell-session-id-copy]'),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(outgoing).toHaveCount(0);
  await expect(detailsButton).toBeFocused();
  await detailsButton.press('Enter');
  await expect(outgoing).toBeVisible();
  await expect(
    outgoing.locator('[data-web-shell-session-id-copy]'),
  ).toBeFocused();
  await panel
    .getByRole('button', { name: 'Approve fixture', exact: true })
    .hover();
  await expect(
    page.getByRole('dialog', { name: 'Approve fixture', exact: true }),
  ).toBeVisible();
  await expect(outgoing).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(
    page.getByRole('dialog', { name: 'Approve fixture', exact: true }),
  ).toHaveAttribute('data-state', 'open');
  const title = panel.getByRole('button', {
    name: 'Approve fixture',
    exact: true,
  });
  await expect(title).toBeFocused();
  await page.mouse.move(0, 0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(title).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(
    panel
      .getByRole('row')
      .filter({
        has: page.getByRole('button', { name: 'Approve fixture', exact: true }),
      })
      .getByRole('link', { name: /#4567/ }),
  ).toBeFocused();
});

for (const footerPosition of ['static', 'sticky'] as const) {
  test(`keeps footer Archive clickable when canceling a rename with a ${footerPosition} footer @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: 1440,
      height: footerPosition === 'sticky' ? 420 : 1000,
    });
    const renameRequests: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'PATCH' &&
        new URL(request.url()).pathname.endsWith(
          '/session/idle-session/metadata',
        )
      ) {
        renameRequests.push(request.url());
      }
    });
    const panel = page.locator('[data-web-shell-session-panel]');
    const row = panel.getByRole('row', { includeHidden: true }).filter({
      has: page.getByRole('checkbox', {
        name: 'Select Idle fixture',
        exact: true,
        includeHidden: true,
      }),
    });
    await row.getByRole('checkbox').click();
    const footer = panel.locator('[data-web-shell-session-footer]');
    await expect(footer).toHaveCSS('position', footerPosition);
    const archive = footer.getByRole('button', {
      name: 'Archive',
      exact: true,
    });
    await expect(archive).toBeEnabled();

    // Preserve the fixture's resting density as well as rename stability.
    const restingRow = await row.boundingBox();
    expect(restingRow).not.toBeNull();
    expect(restingRow!.height).toBe(68.5);

    for (const edge of ['bottom', 'top']) {
      await row.getByRole('button', { name: 'Rename', exact: true }).click();
      const editor = panel.locator('input[aria-label="Rename: Idle fixture"]');
      await editor.fill('Unsaved rename');
      await expect(editor).toBeFocused();
      const editingRow = await row.boundingBox();
      expect(editingRow).not.toBeNull();
      const bounds = await archive.boundingBox();
      expect(bounds).not.toBeNull();
      await page.mouse.click(
        bounds!.x + bounds!.width / 2,
        edge === 'bottom' ? bounds!.y + bounds!.height - 1 : bounds!.y + 4,
      );
      await expect(editor).toHaveCount(0);
      const canceledRow = await row.boundingBox();
      expect(canceledRow).not.toBeNull();
      expect(canceledRow!.height).toBe(editingRow!.height);
      const confirmation = page.getByRole('alertdialog');
      await expect(confirmation).toBeVisible();
      await confirmation.getByRole('button', { name: /^cancel$/i }).click();
      await expect(confirmation).toHaveCount(0);
      expect(renameRequests).toEqual([]);
    }
  });
}

test.describe('sorting during rename', () => {
  // These tests boot the app twice — once in beforeEach and once with their
  // own scenario — so they need the same budget as the shadow-portal test.
  test.describe.configure({ timeout: 120_000 });

  for (const count of [4, 11]) {
    test(`sorting during rename preserves keyboard navigation with ${count} sessions @smoke`, async ({
      page,
    }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessionId: 'sort-0',
        sessions: Array.from({ length: count }, (_, index) => ({
          sessionId: `sort-${index}`,
          workspaceCwd,
          displayName: `Sort session ${index}`,
          updatedAt: new Date(Date.UTC(2026, 8, 20 - index)).toISOString(),
        })),
        capabilities: {
          features: [
            'session_events',
            'session_source_metadata',
            'workspace_session_metadata',
          ],
        },
      });
      await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      await page.evaluate(() =>
        localStorage.setItem('qwen-web-shell-session-overview-page-size', '10'),
      );
      await page.goto('/');
      await page.getByRole('button', { name: 'More', exact: true }).click();
      await page
        .getByRole('button', { name: 'Session Overview', exact: true })
        .click();
      const panel = page.locator('[data-web-shell-session-panel]');
      await panel
        .getByRole('row')
        .filter({ hasText: 'Sort session 0' })
        .getByRole('button', { name: 'Rename', exact: true })
        .click();
      const editor = panel.getByRole('textbox', {
        name: 'Rename: Sort session 0',
        exact: true,
      });
      await editor.fill('Unsaved name');
      const sort = panel.getByRole('button', { name: 'Time', exact: true });
      await sort.click();
      await expect(
        panel.getByRole('columnheader', { name: 'Time', exact: true }),
      ).toHaveAttribute('aria-sort', 'ascending');
      await expect(editor).toHaveCount(0);
      await expect(sort).toBeFocused();
      await expect(
        panel.getByRole('button', { name: 'Sort session 0', exact: true }),
      ).toHaveCount(count === 4 ? 1 : 0);
      await page.keyboard.press('Tab');
      await expect(
        panel.locator('tbody').getByRole('checkbox').first(),
      ).toBeFocused();
    });
  }
});

test('hover details preserve a focused search field @smoke', async ({
  page,
}) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  const search = panel.getByRole('textbox', {
    name: 'Search title, branch, PR or ID…',
  });
  await search.focus();
  await panel
    .getByRole('button', { name: 'Approve fixture', exact: true })
    .hover();
  await expect(
    page.getByRole('dialog', { name: 'Approve fixture', exact: true }),
  ).toBeVisible();
  await expect(search).toBeFocused();
  await search.fill('Running fixture');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(search).toBeFocused();
});

test.describe('shadow portal details', () => {
  // Boots the app twice (beforeEach on '/', then the shadow-DOM harness),
  // which one-core contention stretches past the suite's 60s ceiling.
  // describe-scoped so the 120s covers the beforeEach boot. #17063 raised it,
  // #17067 withdrew the raise when its failure proved to be a deterministic
  // More-locator timeout; this re-lands it for boot cost only. The budget buys
  // reaching the assertions, not their outcome under load: a background
  // refresh can remount the row and drop focus to <body>, and the copy button
  // can resolve outside the shadow root (#17547).
  test.describe.configure({ timeout: 120_000 });

  test('shadow portal details keep focus in the overview after hover replacement @smoke', async ({
    page,
  }) => {
    await page.goto('/e2e/session-overview-shadow-dom.html');
    // A footer-only shell renders footer actions inline; there is no More menu.
    await page
      .getByRole('button', { name: 'Session Overview', exact: true })
      .click();
    const panel = page.locator('[data-web-shell-session-panel]');
    await panel
      .getByRole('button', { name: 'Details for Idle fixture' })
      .click();
    const copy = page.getByRole('button', { name: 'Copy session ID' });
    await expect(copy).toBeFocused();
    expect(
      await copy.evaluate(
        (element) => element.getRootNode() instanceof ShadowRoot,
      ),
    ).toBe(true);
    const title = panel.getByRole('button', {
      name: 'Approve fixture',
      exact: true,
    });
    await title.hover();
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(
      page.getByRole('dialog', { name: 'Approve fixture', exact: true }),
    ).toHaveAttribute('data-state', 'open');
    await expect(title).toBeFocused();
    await page.mouse.move(0, 0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(title).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('link', { name: /#4567/ })).toBeFocused();
    const search = panel.getByRole('textbox', {
      name: 'Search title, branch, PR or ID…',
    });
    await search.focus();
    await title.hover();
    await expect(
      page.getByRole('dialog', { name: 'Approve fixture', exact: true }),
    ).toHaveAttribute('data-state', 'open');
    await expect(search).toBeFocused();
  });
});

test('overview details stay inside an embedded shell @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const shell = page.locator('[data-web-shell-root]');
  await shell.evaluate((element) =>
    Object.assign((element as HTMLElement).style, {
      position: 'fixed',
      inset: '140px auto auto 180px',
      width: '800px',
      height: '420px',
      minHeight: '0',
    }),
  );
  await page
    .getByRole('button', { name: 'Details for Question fixture', exact: true })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Question fixture',
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect
    .poll(async () => {
      const bounds = await shell.boundingBox();
      const details = await dialog.boundingBox();
      return (
        !!bounds &&
        !!details &&
        details.x >= bounds.x - 1 &&
        details.y >= bounds.y - 1 &&
        details.x + details.width <= bounds.x + bounds.width + 1 &&
        details.y + details.height <= bounds.y + bounds.height + 1
      );
    })
    .toBe(true);
  expect(
    await dialog.evaluate(
      (element) => element.closest('[data-web-shell-portal-root]') !== null,
    ),
  ).toBe(true);
});

test('attention cues stay visible in the pinned title at narrow widths @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 499, height: 720 });
  const panel = page.locator('[data-web-shell-session-panel]');
  const scroller = panel.locator('[data-slot="table-container"]');
  for (const position of ['start', 'end'] as const) {
    await scroller.evaluate((element, position) => {
      element.scrollLeft = position === 'start' ? 0 : element.scrollWidth;
    }, position);
    if (position === 'start') {
      await expect
        .poll(() => scroller.evaluate((element) => element.scrollLeft))
        .toBe(0);
    } else {
      await expect
        .poll(() => scroller.evaluate((element) => element.scrollLeft))
        .toBeGreaterThan(0);
    }
    for (const [status, label] of [
      ['needsApproval', 'Needs approval'],
      ['askUserQuestion', 'User input needed'],
      ['running', 'Running'],
    ] as const) {
      const cue = panel.locator(
        `[data-web-shell-session-status-cue="${status}"]`,
      );
      await expect(cue).toBeVisible();
      await expect(cue).toHaveAttribute('title', label);
      await expect
        .poll(() =>
          cue.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return element.contains(
              document.elementFromPoint(
                rect.x + rect.width / 2,
                rect.y + rect.height / 2,
              ),
            );
          }),
        )
        .toBe(true);
    }
  }
  await expect(
    panel.locator('[data-web-shell-session-status-cue="idle"]'),
  ).toHaveCount(0);
});
