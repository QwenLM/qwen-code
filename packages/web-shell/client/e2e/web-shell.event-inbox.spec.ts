import { expect, test } from './utils/test';
import {
  assistantTextEvent,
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

  await page.route('**/daemon/inbox/agent', (route) =>
    route.fulfill({ json: { models: [], messages: [] } }),
  );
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

  await page.route('**/daemon/inbox/agent', (route) =>
    route.fulfill({ status: 404 }),
  );
  const discovery = page.waitForResponse('**/daemon/inbox/agent');
  await page.goto('/event-inbox');
  expect((await discovery).status()).toBe(404);
  await expect(page.getByRole('button', { name: 'Inbox Agent' })).toHaveCount(
    0,
  );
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

for (const width of [390, 1360]) {
  test(`Inbox Agent ${width}: manual triage, scoped read-only source and back @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await installMockDaemon(
      page,
      createWebShellDaemonScenario({
        workspaceCwd,
        sessionId: 'idle-session',
        sessions: createBaseSessions(),
        capabilities: {
          workspaces: [
            { id: 'project', cwd: workspaceCwd, trusted: true, primary: true },
          ],
        },
      }),
      { baseURL: String(testInfo.project.use.baseURL) },
    );
    const requests: unknown[] = [];
    const source = {
      id: 'source',
      version: 'v1',
      kind: 'failure',
      workspaceId: 'project',
      sessionId: 'error-session',
      summary: 'Parser failure',
      occurredAt: Date.now(),
    };
    await page.route('**/daemon/inbox/agent', (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({
          json: {
            models: [
              { id: 'a', label: 'First' },
              { id: 'b', label: 'Second' },
            ],
            messages: [{ role: 'assistant', text: 'Earlier analysis' }],
          },
        });
      requests.push(route.request().postDataJSON());
      if (requests.length === 2) return route.fulfill({ status: 503 });
      return route.fulfill({
        json: {
          answer:
            requests.length === 1
              ? '<button>Approve</button>'
              : 'Follow-up result',
          reset: requests.length === 1,
          groups: ['info', 'watch', 'human'].map((disposition) => ({
            title: `Group ${disposition}`,
            reason: 'Check the source',
            disposition,
            eventIds:
              disposition === 'human' ? ['source', 'missing', 'other'] : [],
          })),
          events: [
            source,
            {
              ...source,
              id: 'other',
              workspaceId: 'removed',
              summary: 'Unavailable session',
            },
          ],
        },
      });
    });
    await page.route(
      '**/workspaces/project/session/error-session/transcript?*',
      (route) =>
        route.fulfill({
          json: {
            events: [assistantTextEvent('Original session content')],
            hasMore: false,
          },
        }),
    );
    await page.goto('/event-inbox');
    const search = page.getByTestId('event-inbox-search');
    const byId = (key: string) => page.getByTestId(`event-inbox-${key}`);
    await byId('binding').selectOption('exclude');
    await byId('batch').click();
    await byId('select').click();
    await expect(byId('select')).toHaveCount(0);
    await expect(byId('check')).toHaveCount(1);
    await byId('check').click();
    await search.fill('20433');
    await byId('card').click();
    const side = byId('side-pane');
    await expect(side).toHaveAttribute('data-session-id', 'pr-failing-session');
    if (width === 390) await byId('side-back').click();
    const open = page.getByRole('button', { name: 'Inbox Agent' });
    await open.click();
    const agent = page.getByRole('region', { name: 'Inbox Agent' });
    await expect(agent).toContainText('all authorized workspaces');
    await expect(agent).toContainText('Earlier analysis');
    const analyze = agent.getByRole('button', { name: 'Analyze' });
    await expect(analyze).toBeDisabled();
    await agent.getByRole('combobox').selectOption('b');
    expect(requests).toEqual([]);
    await expect(agent).toContainText('Earlier analysis');
    await analyze.click();
    await expect(agent).toContainText('<button>Approve</button>');
    await expect(agent).not.toContainText('Earlier analysis');
    await expect(agent.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await expect(agent.locator('h3')).toHaveText([
      'Needs human attention',
      'Watch',
      'For information',
    ]);
    await expect(
      agent.getByRole('button', { name: /Unavailable session/ }),
    ).toBeDisabled();
    await expect(search).toBeHidden();
    await expect(side).toBeHidden();
    await expect(byId('batch')).toBeHidden();
    await page.keyboard.press('Alt+e');
    await testInfo.attach(`inbox-agent-${width}`, {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
    await agent.getByRole('button', { name: /Parser failure/ }).click();
    await expect(agent.getByText('Original session content')).toBeVisible();
    await expect(page).toHaveURL(/\/event-inbox$/);
    await agent.getByTestId('inbox-source-back').click();
    const question = agent.getByRole('textbox');
    await question.fill('Why?');
    const ask = agent.getByRole('button', { name: 'Ask' });
    await ask.click();
    await expect(agent.getByRole('alert')).toContainText('Analysis failed');
    await expect(question).toHaveValue('Why?');
    await ask.click();
    await expect(agent).toContainText('Follow-up result');
    expect(requests).toEqual([
      { modelServiceId: 'b' },
      { modelServiceId: 'b', question: 'Why?' },
      { modelServiceId: 'b', question: 'Why?' },
    ]);
    await agent.getByRole('button', { name: 'Back' }).click();
    await expect(search).toHaveValue('20433');
    await expect(byId('card')).toHaveCount(1);
    await expect(byId('binding')).toHaveValue('exclude');
    await expect(byId('check')).toBeChecked();
    await expect(byId('ack-visible')).toHaveCount(0);
    if (width === 1360) {
      await expect(side).toBeVisible();
      await expect(side).toHaveAttribute(
        'data-session-id',
        'pr-failing-session',
      );
    } else {
      await expect(side).toHaveCount(0);
    }
    await search.clear();
    await expect(byId('card')).toHaveCount(3);
    await byId('batch').click();
    await byId('selected-ack').click();
    await expect(byId('card')).toHaveCount(2);
    await expect(byId('list')).toContainText('Fix flaky parser');
    await expect(byId('list')).not.toContainText('20433');
    await open.click();
    await expect(agent).toContainText('Follow-up result');
  });
}
