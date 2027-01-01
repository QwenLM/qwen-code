import type { Dialog } from '@playwright/test';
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
  const directNavButton = page.getByRole('button', { name: /^Event Inbox/ });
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
  test(`@smoke Inbox Agent ${width}: scheduler conflict, correction, preview and pause`, async ({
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
    const north = { id: 'inbox-http:a', label: 'Test (HTTP · north)' };
    const south = {
      id: 'inbox-http:b',
      label:
        'Test (HTTP · south · gateway-team-south.service.example:8080 · QoxfMwxo)',
    };
    const ungranted = { id: 'inbox-http:c', label: 'Not authorized' };
    await page.route('**/daemon/inbox/agent', (route) =>
      route.fulfill({
        json: { models: [north, south, ungranted], messages: [] },
      }),
    );
    const settings = {
      mode: 'assist',
      modelServiceId: south.id,
      workspaceIds: ['project'],
      instructions: 'persisted',
      session: {
        strategy: 'prefer_existing',
        allowCreate: false,
        useWorktree: true,
        archive: 'never',
        archiveDelayMinutes: 30,
      },
      limits: {
        maxConcurrentTasks: 3,
        maxTasksPerWorkspace: 2,
        maxConcurrentDecisions: 2,
        maxModelCallsPerHour: 60,
        maxNewSessionsPerDay: 10,
        maxAttemptsPerCase: 2,
      },
      knowledge: [],
      policies: [],
    };
    const eventRefs = [{ id: 'e', version: 'v1' }];
    const writes: unknown[] = [];
    const manualWrites: unknown[] = [];
    const previews: unknown[] = [];
    const patches: unknown[] = [];
    const filters: string[] = [];
    let savedWorkspaces = [...settings.workspaceIds];
    let savedSettings = settings;
    let modelRemoved = false;
    let removedCaseRequests = 0;
    await page.route('**/daemon/inbox/agent/**', (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const revision = 1 + writes.length;
      const state = revision === 3 ? 'pending' : 'awaiting_user';
      const item = {
        id: 'c',
        correlationKey: 'pr:1',
        workspaceId: 'project',
        eventRefs,
        policyIds: ['ci'],
        state,
        title: 'PR maintenance',
        summary: 'Failed CI',
        modelRouting: {
          outcome: 'selected',
          modelServiceId: 'review-model',
          fallbackReason: 'quota',
        },
        revision,
        attempts: 0,
        createdAt: 1,
        updatedAt: 2,
        decision: {
          id: `d${revision}`,
          caseRevision: revision,
          settingsRevision: 1,
          action: 'resume_session',
          reason: 'Inspect failing job',
          expectedOutcome: 'Green CI',
          targetSessionId: 's',
        },
      };
      const manual = {
        id: 'm',
        correlationKey: 'pr:9',
        workspaceId: 'project',
        eventRefs,
        policyIds: ['ci'],
        state: 'awaiting_user',
        title: 'Manual review',
        summary: 'Needs human check',
        revision: 1,
        attempts: 0,
        createdAt: 1,
        updatedAt: 2,
      };
      const unconfirmed = {
        id: 'u',
        correlationKey: 'pr:10',
        workspaceId: 'project',
        eventRefs,
        policyIds: ['ci'],
        state: 'awaiting_user',
        title: 'Unconfirmed dispatch',
        summary: 'Receipt unknown',
        revision: 4,
        attempts: 1,
        createdAt: 1,
        updatedAt: 2,
        decision: {
          id: 'du',
          caseRevision: 3,
          settingsRevision: 1,
          action: 'resume_session',
          reason: 'Inspect failing job',
          expectedOutcome: 'Green CI',
          targetSessionId: 's',
        },
      };
      const reply = (json: unknown) => route.fulfill({ json });
      switch (url.pathname.split('/').pop()) {
        case 'settings': {
          if (req.method() === 'PATCH') {
            const payload = req.postDataJSON();
            patches.push(payload);
            if (patches.length === 2)
              return route.fulfill({ status: 409, json: {} });
            if (patches.length === 3)
              return route.fulfill({ status: 400, json: {} });
            savedSettings = structuredClone(payload.settings);
            savedWorkspaces = [...payload.settings.workspaceIds];
          }
          const responseSettings = patches.length
            ? {
                ...savedSettings,
                mode: 'off' as const,
                workspaceIds: savedWorkspaces,
                instructions:
                  patches.length === 2
                    ? 'Other tab'
                    : savedSettings.instructions,
              }
            : settings;
          if (modelRemoved) {
            delete (
              responseSettings as typeof responseSettings & {
                executionModelServiceId?: string;
              }
            ).executionModelServiceId;
          }
          return reply({
            revision: 1 + patches.length,
            settings: responseSettings,
            workspaceIds: ['project', 'extra'],
            modelServiceIds: [south.id, 'model', north.id],
            unavailableModels: modelRemoved
              ? {
                  mode: patches.length === 4 ? 'automatic' : 'off',
                  executionModelServiceId: 'removed',
                }
              : undefined,
          });
        }
        case 'status':
          return reply({
            mode: patches.length ? 'off' : 'assist',
            queued: 1,
            running: 0,
            callsLastHour: 2,
            createdLastDay: 0,
          });
        case 'cases':
          filters.push(url.searchParams.get('state') ?? '');
          if (!savedWorkspaces.includes('project')) return reply({ items: [] });
          if (url.searchParams.get('cursor') === 'a+b')
            return reply({
              items: [
                {
                  ...item,
                  id: 'second',
                  title:
                    'Second case with a very long correlated title that must wrap inside narrow detail panes',
                },
              ],
            });
          return reply(
            state === 'awaiting_user'
              ? { items: [item, manual, unconfirmed], nextCursor: 'a+b' }
              : url.searchParams.get('state') === 'awaiting_user'
                ? { items: [manual, unconfirmed] }
                : { items: [] },
          );
        case 'c':
          return reply({
            case: item,
            history: [{ at: 2, state, reason: `History ${revision}` }],
          });
        case 'm':
          return reply({
            case: manual,
            history: [
              { at: 2, state: 'awaiting_user', reason: 'human_review' },
            ],
          });
        case 'u':
          if (!savedWorkspaces.includes('project')) {
            removedCaseRequests += 1;
            return route.fulfill({ status: 404, json: {} });
          }
          return reply({
            case: unconfirmed,
            history: [
              { at: 1, state: 'ready', reason: 'accept' },
              { at: 2, state: 'dispatching', reason: 'intent' },
              { at: 3, state: 'awaiting_user', reason: 'receipt_unknown' },
              { at: 4, state: 'awaiting_user', reason: 'review_required' },
            ],
          });
        case 'decision':
          if (url.pathname.includes('/cases/m/decision')) {
            manualWrites.push(req.postDataJSON());
            return reply({ ...manual, state: 'cancelled', revision: 2 });
          }
          writes.push(req.postDataJSON());
          return writes.length === 1
            ? route.fulfill({ status: 409, json: {} })
            : reply({ ...item, state: 'pending', revision: 3 });
        case 'preview':
          previews.push(req.postDataJSON());
          if (req.postDataJSON().settings.instructions === 'stale preview')
            return route.fulfill({ status: 409, json: {} });
          return reply({
            matches: [
              { eventId: 'e', policyIds: ['match-ci'], mode: 'observe' },
            ],
          });
        default:
          return route.fulfill({ status: 404 });
      }
    });
    await page.addInitScript(
      (theme) => localStorage.setItem('qwen-code-web-shell-theme', theme),
      width === 390 ? 'dark' : 'light',
    );
    await page.goto('/event-inbox');
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    const agent = page.getByRole('region', { name: 'Inbox Agent' });
    await agent.getByRole('button', { name: /PR maintenance/ }).click();
    await expect(agent).toContainText('Second case');
    const detail = agent.getByTestId('inbox-case-detail');
    await detail.getByText('Model routing: selected').click();
    await expect(detail.getByText('review-model')).toBeVisible();
    await expect(
      detail.getByText('Fallback reason: Quota exhausted'),
    ).toBeVisible();
    const detailOverflow = await agent
      .getByTestId('inbox-case-detail')
      .evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(detailOverflow).toBeLessThanOrEqual(1);
    expect(filters).toEqual(['awaiting_user', 'awaiting_user']);
    await expect(agent).toContainText('History 1');
    await agent.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(agent).toContainText('History 2');
    await expect(agent).toContainText('Changed elsewhere');
    expect(writes).toEqual([
      { revision: 1, decisionId: 'd1', choice: 'accept' },
    ]);
    await agent.getByLabel('Target session ID').fill('correct');
    await button('Redirect and replan').click();
    await expect(agent).toContainText('History 3');
    await expect(
      agent.getByRole('button', { name: 'Approve', exact: true }),
    ).toHaveCount(0);
    expect(writes[1]).toEqual({
      revision: 2,
      decisionId: 'd2',
      choice: 'redirect',
      sessionId: 'correct',
    });
    await agent.getByRole('button', { name: /^back$/i }).click();
    await agent.getByRole('button', { name: /Manual review/ }).click();
    await agent
      .getByRole('button', { name: 'Cancel case', exact: true })
      .click();
    await expect
      .poll(() => manualWrites)
      .toEqual([{ revision: 1, choice: 'cancel' }]);
    await agent.getByRole('button', { name: /^back$/i }).click();
    await agent.getByRole('button', { name: /Unconfirmed dispatch/ }).click();
    await expect(
      agent.getByRole('button', { name: 'Retry', exact: true }),
    ).toBeDisabled();
    await expect(
      agent.getByRole('button', { name: 'Approve', exact: true }),
    ).toHaveCount(0);
    await expect(agent.getByLabel('Target session ID')).toHaveCount(0);
    await expect(
      agent.getByRole('button', { name: 'Redirect and replan', exact: true }),
    ).toHaveCount(0);
    await expect(
      agent.getByRole('button', { name: 'Cancel case', exact: true }),
    ).toBeEnabled();
    await expect(agent).toContainText('Delivery is unconfirmed');
    await agent.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(agent).toContainText('Event versions: e @ v1');
    await expect(agent).not.toContainText('schedulerSettings.evidence');
    const tabs = agent.getByRole('tablist', { name: 'Settings', exact: true });
    await expect(tabs.getByRole('tab')).toHaveCount(5);
    const models = tabs.getByRole('tab', { name: 'Models' });
    const projects = tabs.getByRole('tab', {
      name: 'Project access and instructions',
    });
    const decision = button('Decision model');
    const selected = `${south.label} ${south.id}`;
    await expect(decision).toHaveText(selected);
    await expect(
      agent.locator('dl').filter({ hasText: 'Saved mode' }),
    ).toContainText(south.label);
    const advanced = agent
      .locator('summary')
      .filter({ hasText: 'Advanced model settings' });
    await expect(advanced).toBeVisible();
    await expect(button('New session model')).toBeHidden();
    await expect(button('Add pool')).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath('model-settings.png') });
    await decision.click();
    const search = page.getByRole('combobox', {
      name: 'Search by name, ID or provider',
    });
    const options = page.getByRole('listbox').getByRole('option');
    const northOption = `${north.label} ${north.id}`;
    await expect(options).toHaveText([
      'Not selected',
      selected,
      northOption,
      'model',
    ]);
    await search.fill('north');
    await expect(options).toHaveText(['Not selected', northOption]);
    await page.screenshot({
      path: testInfo.outputPath('model-search.png'),
      animations: 'disabled',
    });
    await search.press('Escape');
    await expect(decision).toBeFocused();
    await expect(decision).toHaveText(selected);
    await advanced.press('Enter');
    await expect(
      agent.getByText('Saved pools route maintenance tasks'),
    ).toBeVisible();
    await button('New session model').click();
    await expect(options).toHaveText(['Use default session model', 'model']);
    await search.press('Escape');
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await expect(models).toHaveAttribute('aria-selected', 'true');
    expect(
      await agent
        .getByTestId('inbox-scheduler-settings-panel')
        .evaluate((panel) => panel.scrollWidth - panel.clientWidth),
    ).toBeLessThanOrEqual(1);
    await projects.click();
    const projectSearch = agent.getByRole('searchbox', {
      name: 'Search projects',
    });
    await projectSearch.fill('EXTRA');
    await expect(agent.getByText('Selected: 1')).toBeVisible();
    await expect(agent.getByLabel('project · Current project')).toHaveCount(0);
    await agent.getByLabel('extra').click();
    await expect(agent.getByText('Selected: 2')).toBeVisible();
    await projectSearch.press('Escape');
    await expect(projectSearch).toBeFocused();
    await expect(projectSearch).toHaveValue('');
    await expect(agent.getByLabel('project · Current project')).toBeChecked();
    await expect(
      agent.getByRole('button', { name: 'Preview matches', exact: true }),
    ).toBeDisabled();
    await expect(agent).toContainText(
      'Save project access before previewing newly added projects.',
    );
    await agent.getByLabel('extra').click();
    await expect(
      agent.getByRole('button', { name: 'Preview matches', exact: true }),
    ).toBeEnabled();
    await agent
      .getByRole('textbox', { name: 'Instructions', exact: true })
      .fill('draft');
    await button('Preview matches').click();
    await expect(agent).toContainText('match-ci');
    expect(previews).toEqual([
      { settings: { ...settings, instructions: 'draft' }, eventRefs },
    ]);
    await agent
      .getByRole('textbox', { name: 'Instructions', exact: true })
      .fill('stale preview');
    await button('Preview matches').click();
    await expect(agent).toContainText('Event versions changed');
    await expect(
      agent.getByRole('textbox', { name: 'Instructions', exact: true }),
    ).toHaveValue('stale preview');
    page.once('dialog', (dialog) => dialog.accept());
    await button('Discard changes').click();
    await expect(
      agent.getByRole('textbox', { name: 'Instructions', exact: true }),
    ).toHaveValue(settings.instructions);
    await expect(button('Save settings')).toBeDisabled();
    expect(previews).toHaveLength(2);
    expect(patches).toEqual([]);
    expect(
      await agent.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    await expect(
      agent.getByRole('button', { name: 'Pause', exact: true }),
    ).toBeDisabled();
    await agent
      .getByRole('button', { name: 'Needs my decision', exact: true })
      .click();
    await expect(
      agent.getByRole('button', { name: 'Pause', exact: true }),
    ).toBeEnabled();
    await button('Pause').click();
    await expect(agent).toContainText('Settings saved');
    await expect(agent).toContainText('review_required');
    expect(patches).toEqual([
      { revision: 1, settings: { ...settings, mode: 'off' } },
    ]);
    await agent.getByRole('button', { name: 'Settings', exact: true }).click();
    await projects.click();
    const instructions = agent.getByRole('textbox', {
      name: 'Instructions',
      exact: true,
    });
    await instructions.fill('refresh draft');
    if (width === 1360) {
      const homeDialog = page.waitForEvent('dialog').then(async (dialog) => {
        expect(dialog.message()).toContain('Discard unsaved settings?');
        await dialog.dismiss();
      });
      await Promise.all([
        homeDialog,
        page.getByRole('button', { name: /^Home(?::|$)/ }).click(),
      ]);
      await expect(instructions).toHaveValue('refresh draft');
      await page.evaluate(() => {
        const current = window.location.href;
        window.history.replaceState(window.history.state, '', '/');
        window.history.pushState(window.history.state, '', current);
      });
      const backDialog = page.waitForEvent('dialog').then(async (dialog) => {
        expect(dialog.message()).toContain('Discard unsaved settings?');
        await dialog.dismiss();
      });
      await Promise.all([backDialog, page.goBack()]);
      await expect(page).toHaveURL(/\/event-inbox$/);
      await expect(instructions).toHaveValue('refresh draft');
      const inboxNav = page.getByRole('button', { name: /^Event Inbox/ });
      if (await inboxNav.isVisible().catch(() => false)) {
        let unexpected = false;
        const onDialog = async (dialog: Dialog) => {
          unexpected = true;
          await dialog.dismiss();
        };
        page.on('dialog', onDialog);
        await inboxNav.click();
        page.off('dialog', onDialog);
        expect(unexpected).toBe(false);
        await expect(instructions).toHaveValue('refresh draft');
      }
      const more = page.getByRole('button', { name: 'More', exact: true });
      if (await more.isVisible().catch(() => false)) {
        await more.click();
        const split = page
          .locator('[data-web-shell-sidebar-more]')
          .getByRole('button', { name: 'Split View', exact: true });
        if (await split.isVisible().catch(() => false)) {
          const splitDialog = page
            .waitForEvent('dialog')
            .then(async (dialog) => {
              expect(dialog.message()).toContain('Discard unsaved settings?');
              await dialog.dismiss();
            });
          await Promise.all([splitDialog, split.click()]);
          await expect(instructions).toHaveValue('refresh draft');
          await expect(page).toHaveURL(/\/event-inbox$/);
        } else {
          await more.click();
        }
      }
    }
    const refresh = button('Refresh');
    page.once('dialog', (dialog) => dialog.dismiss());
    await refresh.click();
    await expect(instructions).toHaveValue('refresh draft');
    page.once('dialog', (dialog) => dialog.accept());
    await refresh.click();
    await expect(button('Save settings')).toBeDisabled();
    await projects.click();
    await expect(instructions).toHaveValue(settings.instructions);
    expect(patches).toHaveLength(1);
    await instructions.fill('stale draft');
    const conflictDialog = page.waitForEvent('dialog').then(async (dialog) => {
      await dialog.accept();
      expect(dialog.message()).toContain('Cancel to keep your draft');
    });
    await Promise.all([conflictDialog, button('Save settings').click()]);
    await expect(agent).toContainText('Changed elsewhere');
    await projects.click();
    await expect(
      agent.getByRole('textbox', { name: 'Instructions', exact: true }),
    ).toHaveValue('Other tab');
    expect(patches).toHaveLength(2);
    expect(patches[1]).toEqual({
      revision: 2,
      settings: { ...settings, mode: 'off', instructions: 'stale draft' },
    });
    await agent
      .getByRole('textbox', { name: 'Instructions', exact: true })
      .fill('invalid draft');
    await button('Save settings').click();
    await expect(agent).toContainText(
      'Invalid settings. Correct your draft and save again.',
    );
    await expect(
      agent.getByRole('textbox', { name: 'Instructions', exact: true }),
    ).toHaveValue('invalid draft');
    expect(patches[2]).toEqual({
      revision: 3,
      settings: { ...settings, mode: 'off', instructions: 'invalid draft' },
    });
    await models.click();
    await advanced.click();
    await expect(
      agent.getByText('Saved pools route maintenance tasks'),
    ).toBeVisible();
    await button('Add pool').click();
    await expect(button('Save settings')).toBeDisabled();
    const poolId = agent.getByLabel('Pool ID');
    await expect(poolId).toBeFocused();
    await expect(poolId).toHaveValue('pool-1');
    await poolId.fill('tools');
    await agent.locator('summary').filter({ hasText: 'tools' }).press('Enter');
    await advanced.click();
    await expect(button('Add pool')).toBeHidden();
    await expect(advanced).toContainText('Fields to fix (2)');
    await projects.click();
    await expect(
      agent.getByRole('textbox', { name: 'Instructions', exact: true }),
    ).toHaveValue('invalid draft');
    await agent.getByRole('button', { name: /Go to first error/ }).click();
    await expect(models).toHaveAttribute('aria-selected', 'true');
    await expect(agent.getByLabel('Pool name')).toBeFocused();
    await agent.getByLabel('Pool name').fill('Tools');
    async function chooseMember(index: number) {
      const member = agent.getByRole('group', { name: `Member ${index}` });
      await member.getByRole('button', { name: 'Member model' }).click();
      await expect(options).toHaveText(['Not selected', 'model']);
      await search.fill('model');
      await search.press('Enter');
      return member;
    }
    await chooseMember(1);
    await button('Add member').click();
    const second = await chooseMember(2);
    await expect(button('Save settings')).toBeDisabled();
    await second.getByLabel('Requested effort').selectOption('low');
    await second.getByText('Move up').click();
    await expect(second.getByLabel('Requested effort')).toHaveValue('');
    await button('Add member').click();
    const third = await chooseMember(3);
    await third.getByLabel('Requested effort').selectOption('medium');
    const moved = agent
      .getByRole('group', { name: 'Member 1' })
      .getByRole('button', { name: 'Move down' });
    await moved.focus();
    await page.keyboard.press('Enter');
    await expect(
      agent
        .getByRole('group', { name: 'Member 2' })
        .getByRole('button', { name: 'Move down' }),
    ).toBeFocused();
    expect(
      await agent.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    await agent
      .getByLabel('Pool name')
      .evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: testInfo.outputPath('pool.png') });
    await projects.click();
    await agent.getByRole('checkbox', { name: 'extra', exact: true }).click();
    await agent
      .getByRole('checkbox', { name: 'project · Current project', exact: true })
      .click();
    await button('Save settings').click();
    await expect(agent).toContainText('Settings saved');
    await expect(agent).not.toContainText(
      'Invalid settings. Correct your draft and save again.',
    );
    await expect(agent).not.toContainText('receipt_unknown');
    expect(removedCaseRequests).toBe(0);
    expect(patches[3]).toEqual({
      revision: 3,
      settings: {
        ...settings,
        mode: 'off',
        workspaceIds: ['extra'],
        instructions: 'invalid draft',
        modelPools: [
          {
            id: 'tools',
            name: 'Tools',
            purpose: 'maintenance',
            costTier: 'flash',
            members: [
              { modelServiceId: 'model', enabled: true },
              {
                modelServiceId: 'model',
                reasoningEffort: 'low',
                enabled: true,
              },
              {
                modelServiceId: 'model',
                reasoningEffort: 'medium',
                enabled: true,
              },
            ],
          },
        ],
      },
    });
    expect(writes).toHaveLength(2);
    modelRemoved = true;
    await agent
      .getByRole('button', { name: 'Needs my decision', exact: true })
      .click();
    await agent.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(agent).toContainText(
      'Model unavailable. Resumes when restored',
    );
    await expect(button('Pause')).toBeEnabled();
    await page.screenshot({
      path: testInfo.outputPath('suspended.png'),
      animations: 'disabled',
    });
    await button('Pause').click();
    await expect(button('Pause')).toHaveCount(0);
    await expect(agent).not.toContainText('Model unavailable');
    expect(patches[4]).toEqual({
      revision: 5,
      settings: {
        ...settings,
        mode: 'off',
        workspaceIds: ['extra'],
        instructions: 'invalid draft',
        modelPools: [
          {
            id: 'tools',
            name: 'Tools',
            purpose: 'maintenance',
            costTier: 'flash',
            members: [
              { modelServiceId: 'model', enabled: true },
              {
                modelServiceId: 'model',
                reasoningEffort: 'low',
                enabled: true,
              },
              {
                modelServiceId: 'model',
                reasoningEffort: 'medium',
                enabled: true,
              },
            ],
          },
        ],
        executionModelServiceId: 'removed',
      },
    });
    await button('All events').click();
    await expect(agent).toHaveCount(0);
    const dialogs: string[] = [];
    const onDialog = async (dialog: Dialog) => {
      dialogs.push(dialog.message());
      await dialog.accept();
    };
    const dirtySettings = async (draft: string, navigate: boolean) => {
      if (navigate) {
        await page.getByRole('button', { name: /^Event Inbox/ }).click();
        await expect(page).toHaveURL(/\/event-inbox$/);
      }
      await expect(page.getByTestId('event-inbox-list-pane')).toBeVisible();
      if (!(await agent.isVisible().catch(() => false))) {
        await page.getByRole('button', { name: 'Inbox Agent' }).click();
      }
      await expect(agent).toBeVisible();
      await agent
        .getByRole('button', { name: 'Settings', exact: true })
        .click();
      await agent
        .getByRole('tab', { name: 'Project access and instructions' })
        .click();
      await agent
        .getByRole('textbox', { name: 'Instructions', exact: true })
        .fill(draft);
    };
    if (width === 1360) {
      await dirtySettings('leave via home', false);
      page.on('dialog', onDialog);
      await page.getByRole('button', { name: /^Home(?::|$)/ }).click();
      await expect(page).not.toHaveURL(/\/event-inbox$/);
      await expect(agent).toHaveCount(0);
      await expect.poll(() => dialogs.length).toBe(1);
      await page.waitForTimeout(100);
      expect(dialogs).toHaveLength(1);
      expect(dialogs[0]).toContain('Discard unsaved settings?');
      page.off('dialog', onDialog);

      dialogs.length = 0;
      await dirtySettings('leave via history', true);
      await page.evaluate(() => {
        const current = window.location.href;
        window.history.replaceState(window.history.state, '', '/');
        window.history.pushState(window.history.state, '', current);
      });
      page.on('dialog', onDialog);
      await page.goBack();
      await expect(page).not.toHaveURL(/\/event-inbox$/);
      await expect(agent).toHaveCount(0);
      await expect.poll(() => dialogs.length).toBe(1);
      await page.waitForTimeout(100);
      expect(dialogs).toHaveLength(1);
      expect(dialogs[0]).toContain('Discard unsaved settings?');
      page.off('dialog', onDialog);
      expect(patches).toHaveLength(5);
    }
    if (width === 390) {
      await dirtySettings('leave via narrow back', false);
      page.on('dialog', onDialog);
      await page.getByTestId('event-inbox-back').click();
      await expect(page).not.toHaveURL(/\/event-inbox$/);
      await expect(agent).toHaveCount(0);
      await expect.poll(() => dialogs.length).toBe(1);
      await page.waitForTimeout(100);
      expect(dialogs).toHaveLength(1);
      expect(dialogs[0]).toContain('Discard unsaved settings?');
      page.off('dialog', onDialog);
      expect(patches).toHaveLength(5);
    }
  });

  test(`Inbox Agent ${width}: manual triage, scoped read-only source and back`, async ({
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
    await page.route('**/daemon/inbox/agent/settings', (route) =>
      route.fulfill({ status: 404, json: {} }),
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
    const ask = agent.getByRole('button', { name: 'Ask', exact: true });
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
