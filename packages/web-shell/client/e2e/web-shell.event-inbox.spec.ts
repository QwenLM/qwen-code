import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/event-inbox-e2e/project';

function createBaseSessions() {
  return [
    {
      sessionId: 'approval-session',
      displayName: 'Approve deployment',
      isWaitingForPermission: true,
      hasActivePrompt: true,
      workspaceCwd,
      clientCount: 1,
      updatedAt: '2026-12-14T10:05:00.000Z',
      branch: { name: 'feat/deploy-guard', baseBranch: 'main' },
    },
    {
      sessionId: 'error-session',
      displayName: 'Fix flaky parser',
      hasTurnError: true,
      hasActivePrompt: false,
      workspaceCwd,
      clientCount: 1,
      updatedAt: '2026-12-14T10:04:00.000Z',
      branch: { name: 'fix/parser-edge', baseBranch: 'main' },
    },
    {
      sessionId: 'pr-failing-session',
      displayName: 'PR #20433 CI triage',
      hasActivePrompt: false,
      workspaceCwd,
      clientCount: 1,
      updatedAt: '2026-12-14T10:03:00.000Z',
      branch: { name: 'feat/pr-triage', baseBranch: 'main' },
      prs: [
        {
          number: 20433,
          url: 'https://github.com/QwenLM/qwen-code/pull/20433',
          state: 'open' as const,
          activity: {
            observedAt: '2026-12-14T10:03:00.000Z',
            checks: 'failing' as const,
            failingChecksTotal: 2,
          },
        },
      ],
    },
    {
      sessionId: 'running-session',
      displayName: 'Long build worker',
      hasActivePrompt: true,
      workspaceCwd,
      clientCount: 1,
      updatedAt: '2026-12-14T10:02:00.000Z',
      branch: { name: 'feat/long-build', baseBranch: 'main' },
    },
    {
      sessionId: 'idle-session',
      displayName: 'Baseline chat',
      hasActivePrompt: false,
      workspaceCwd,
      clientCount: 1,
      updatedAt: '2026-12-14T10:00:00.000Z',
      branch: { name: 'main', baseBranch: 'main' },
    },
  ];
}

test('desktop wide Event Inbox navigates from sidebar, opens right split pane, captures running->idle edge, and completes Done & Next @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  const sessions = createBaseSessions();
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'idle-session',
    displayName: 'Baseline chat',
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
  const directNavButton = page.getByRole('button', {
    name: 'Event Inbox',
    exact: true,
  });
  if (!(await directNavButton.isVisible().catch(() => false))) {
    const moreButton = page.getByRole('button', { name: 'More', exact: true });
    if (await moreButton.isVisible().catch(() => false)) {
      await moreButton.click();
    }
  }
  await directNavButton.click();

  await expect(page.getByTestId('event-inbox-workbench')).toBeVisible();
  await expect(page).toHaveURL(/\/event-inbox$/);
  await expect(page.getByTestId('event-inbox-workbench')).toHaveAttribute(
    'data-layout',
    'wide',
  );

  const cards = page.getByTestId('event-inbox-card');
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toHaveAttribute(
    'data-event-kind',
    'permission_requested',
  );
  await expect(cards.nth(1)).toHaveAttribute('data-event-kind', 'turn_errored');
  await expect(cards.nth(2)).toHaveAttribute('data-event-kind', 'pr_attention');

  // Click the error event to open its interactive session in the right split pane.
  await cards.nth(1).click();
  const sidePane = page.getByTestId('event-inbox-side-pane');
  await expect(sidePane).toBeVisible();
  await expect(sidePane).toHaveAttribute('data-session-id', 'error-session');
  await expect(page.getByTestId('event-inbox-queue-position')).toContainText(
    '2 / 3',
  );

  // Verify left inbox and right pane sit side-by-side without overlap.
  const leftBox = await page.getByTestId('event-inbox-list-pane').boundingBox();
  const rightBox = await page
    .getByTestId('event-inbox-right-column')
    .boundingBox();
  expect(leftBox).not.toBeNull();
  expect(rightBox).not.toBeNull();
  expect(rightBox!.x).toBeGreaterThanOrEqual(leftBox!.x + leftBox!.width);

  // Live transition: running-session settles to idle and surfaces as turn_completed.
  const runningEntry = scenario.sessions.find(
    (entry) => entry.sessionId === 'running-session',
  );
  expect(runningEntry).toBeDefined();
  runningEntry!.hasActivePrompt = false;
  runningEntry!.updatedAt = '2026-12-14T10:06:00.000Z';
  await page.getByTestId('event-inbox-refresh').click();
  await expect(
    page.locator(
      '[data-testid="event-inbox-card"][data-event-kind="turn_completed"]',
    ),
  ).toBeVisible();
  await expect(cards).toHaveCount(4);

  // Done & Next marks the error event done and advances straight to PR #20433.
  await page.getByTestId('event-inbox-done-and-next').click();
  await expect(sidePane).toHaveAttribute(
    'data-session-id',
    'pr-failing-session',
  );
  await expect(cards).toHaveCount(3);

  // Resolved tab records the acknowledged error event.
  await page.getByTestId('event-inbox-tab-resolved').click();
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(1);

  // Escape keyboard contract inside full App shell (F1 regression):
  // 1) Escape in search box keeps workbench open and preserves typed query.
  await page.getByTestId('event-inbox-tab-inbox').click();
  const search = page.getByTestId('event-inbox-search');
  await search.focus();
  await search.fill('20433');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('event-inbox-workbench')).toBeVisible();
  await expect(search).toHaveValue('20433');
  await search.fill('');

  // 2) Escape in right-pane composer keeps workbench and side pane open.
  const sideComposer = sidePane
    .locator('textarea, [contenteditable="true"]')
    .first();
  await sideComposer.waitFor({ state: 'visible' });
  await sideComposer.click();
  await page.keyboard.type('draft note');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('event-inbox-workbench')).toBeVisible();
  await expect(sidePane).toBeVisible();

  // 3) Escape on non-editable splitter closes ONLY the right pane, keeping the workbench mounted.
  await page.getByTestId('event-inbox-splitter').focus();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('event-inbox-workbench')).toBeVisible();
  await expect(page.getByTestId('event-inbox-placeholder')).toBeVisible();
});

test('narrow mobile Event Inbox opens in-panel overlay and preserves search state on Back', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 430, height: 844 });
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'idle-session',
    displayName: 'Baseline chat',
    sessions: createBaseSessions(),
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

  await page.goto('/event-inbox');
  await expect(page.getByTestId('event-inbox-workbench')).toBeVisible();
  await expect(page.getByTestId('event-inbox-workbench')).toHaveAttribute(
    'data-layout',
    'narrow',
  );

  const search = page.getByTestId('event-inbox-search');
  await search.fill('20433');
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(1);

  await page.getByTestId('event-inbox-card').first().click();
  await expect(page.getByTestId('event-inbox-narrow-overlay')).toBeVisible();
  await expect(page.getByTestId('event-inbox-side-pane')).toHaveAttribute(
    'data-session-id',
    'pr-failing-session',
  );

  await page.getByTestId('event-inbox-side-back').click();
  await expect(page.getByTestId('event-inbox-narrow-overlay')).toHaveCount(0);
  await expect(search).toHaveValue('20433');
  await expect(page.getByTestId('event-inbox-card')).toHaveCount(1);
});
