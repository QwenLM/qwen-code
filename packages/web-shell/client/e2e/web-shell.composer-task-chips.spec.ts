import type {
  DaemonEvent,
  DaemonSessionShellTaskStatus,
  DaemonSessionWorkflowTaskStatus,
  SessionAgentRunFrame,
} from '@qwen-code/sdk/daemon';
import { test, expect, type Page, type TestInfo } from './utils/test';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  permissionRequestEvent,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test.use({ viewport: { width: 1280, height: 820 } });

function shellTask(
  overrides: Partial<DaemonSessionShellTaskStatus> = {},
): DaemonSessionShellTaskStatus {
  const command = overrides.command ?? 'npm run dev';
  return {
    kind: 'shell',
    id: 'shell-task',
    label: command,
    description: command,
    status: 'running',
    startTime: Date.now() - 20_000,
    runtimeMs: 20_000,
    command,
    cwd: '/workspace',
    ...overrides,
  };
}

function workflowTask(
  overrides: Partial<DaemonSessionWorkflowTaskStatus> = {},
): DaemonSessionWorkflowTaskStatus {
  const now = Date.now();
  return {
    kind: 'workflow',
    id: 'workflow-review',
    toolUseId: 'workflow-call',
    label: 'Review and fix',
    description: 'Review the change and fix what it finds',
    status: 'running',
    startTime: now - 42_000,
    runtimeMs: 42_000,
    isBackgrounded: true,
    currentPhase: 'Review',
    phaseVisits: [
      { id: 'review', index: 0, title: 'Review', startedAt: now - 42_000 },
    ],
    dispatches: (
      [
        ['correctness', 'running', 'agent-correctness'],
        ['tests', 'completed', 'agent-tests'],
      ] as const
    ).map(([id, status, subagentId]) => ({
      id,
      phaseVisitId: 'review',
      label: `review: ${id}`,
      prompt: `Review the change for ${id}.`,
      status,
      subagentId,
      dependsOn: [],
      queuedAt: now - 30_000,
      startedAt: now - 30_000,
    })),
    agentsDispatched: 2,
    agentsCompleted: 1,
    tokensSpent: 1_200,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    pendingApprovals: [],
    ...overrides,
  };
}

// Enough later conversation that the workflow's row sits far above the fold.
const laterTurns = Array.from({ length: 6 }, (_, index) =>
  assistantTextEvent(
    Array.from(
      { length: 8 },
      (_, line) => `Follow-up note ${index + 1}.${line + 1}: keep going.`,
    ).join('\n\n'),
    { id: 10 + index },
  ),
);

async function openSession(
  page: Page,
  testInfo: TestInfo,
  tasks: Array<DaemonSessionWorkflowTaskStatus | DaemonSessionShellTaskStatus>,
  events: DaemonEvent[] = [
    userTextEvent('Review my change and fix what you find.', { id: 1 }),
    toolCallEvent(
      'workflow-call',
      'workflow',
      { name: 'Review and fix' },
      { id: 2, rawOutput: { runId: 'workflow-review' } },
    ),
    ...laterTurns,
    turnCompleteEvent('review', { id: 30 }),
  ],
  scenarioOverrides: Parameters<typeof createWebShellDaemonScenario>[0] = {},
) {
  const scenario = createWebShellDaemonScenario({
    supportedCommands: { workflowsEnabled: true, savedWorkflows: [] },
    workflowTasks: tasks,
    events,
    ...scenarioOverrides,
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const tasksPolled = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith(
      `/session/${scenario.sessionId}/tasks`,
    ),
  );
  // Callers that only need the seeded page ignore this promise; without a
  // handler it rejects with "Test ended" and fails a test that never awaited it.
  void tasksPolled.catch(() => {});
  await page.goto(`/session/${scenario.sessionId}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );
  return { daemon, scenario, tasksPolled };
}

test('selecting a managed run reveals its virtualized card and approves it in the source session', async ({
  page,
}, testInfo) => {
  const events = Array.from({ length: 205 }, (_, turn) => [
    userTextEvent(`Question ${turn}`, { id: turn * 3 + 1 }),
    assistantTextEvent(`Answer ${turn}`, { id: turn * 3 + 2 }),
    turnCompleteEvent(`prompt-${turn}`, { id: turn * 3 + 3 }),
  ]).flat();
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: ['session_events', 'agent_collaboration_v1'] },
    events,
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const review: SessionAgentRunFrame = {
    type: 'run',
    sessionId: scenario.sessionId,
    executionMode: 'managed-host',
    runId: 'run-review',
    author: { agentId: 'review', name: 'Reviewer' },
    status: 'awaiting_approval',
    activityAt: Date.now(),
    permission: {
      requestId: 'review-request',
      title: 'Read review notes',
      options: [{ optionId: 'permit', name: 'Allow once', kind: 'allow_once' }],
    },
  };
  const docs: SessionAgentRunFrame = {
    ...review,
    runId: 'run-docs',
    author: { agentId: 'docs', name: 'Docs' },
    status: 'running',
    permission: undefined,
    outputText: Array.from({ length: 40 }, (_, n) => `Section ${n}`).join(
      '\n\n',
    ),
  };
  const local: SessionAgentRunFrame = {
    type: 'run',
    sessionId: scenario.sessionId,
    runId: 'run-local',
    author: { agentId: 'local', name: 'Local agent' },
    status: 'running',
    activityAt: review.activityAt,
  };
  const runsPath = `/agent/sessions/${scenario.sessionId}/runs`;
  const votePath = `${runsPath}/run-review/permission/review-request`;
  await page.route('**/workspaces/*/agent/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/session-events')) return route.abort();
    if (path.endsWith(runsPath)) {
      return route.fulfill({ json: { frames: [local, review, docs] } });
    }
    if (path.endsWith(votePath)) return route.fulfill({ json: {} });
    return route.fallback();
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );

  const list = page.locator('[data-web-shell-message-list]');
  const card = list.locator('[data-run-id="run-review"]');
  await expect(card).toBeAttached();
  await list.hover();
  await page.mouse.wheel(0, -100_000);
  await expect(card).toHaveCount(0);

  const chip = page
    .getByTestId('composer-task-chips')
    .locator('[data-kind="session"]');
  await chip.click();
  const choices = page.getByTestId('composer-task-open');
  await expect(choices).toHaveCount(2);
  await choices.filter({ hasText: 'Reviewer' }).click();
  await expect(card).toBeFocused();
  const allow = card.getByRole('radio', { name: /allow once/i });
  await expect(allow).toBeInViewport();
  const vote = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      new URL(request.url()).pathname.endsWith(votePath),
  );
  await allow.click();
  expect((await vote).postDataJSON()).toEqual({ optionId: 'permit' });
  await expect(card).toBeFocused();

  async function recordReply(run: SessionAgentRunFrame, id: number) {
    await daemon.sendEvent({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `${run.author.name} finished.` },
          _meta: {
            source: 'agent_message',
            qwenDiscreteMessage: true,
            qwenAgentMessage: {
              kind: 'agent_message',
              runId: run.runId,
              author: run.author,
              status: 'completed',
            },
          },
        },
      },
    });
  }
  await recordReply(review, events.length + 1);
  await expect(card).toHaveCount(0);
  await expect(chip).toBeFocused();

  await chip.press('Enter');
  await expect(list.locator('[data-run-id="run-docs"]')).toBeFocused();
  const localStop = list
    .locator('[data-run-id="run-local"]')
    .getByRole('button');
  await localStop.focus();
  await recordReply(docs, events.length + 2);
  await expect(chip).toHaveCount(0);
  await expect(localStop).toBeFocused();
  expect(new URL(page.url()).pathname).toBe(`/session/${scenario.sessionId}`);
});

test('a workflow chip above the composer locates and opens the run', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [workflowTask()]);

  const chip = page
    .getByTestId('composer-task-chips')
    .locator('[data-kind="workflow"]');
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAccessibleName(/workflow/i);
  const node = page.locator('[data-workflow-dispatch="correctness"]');
  await expect(node).not.toBeInViewport();
  await testInfo.attach('chip', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });

  await chip.click();

  await expect(node).toBeVisible();
  await expect(node).toBeInViewport();
  await testInfo.attach('located', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });
});

test('a located workflow stays open as the same turn adds tools @smoke', async ({
  page,
}, testInfo) => {
  const { daemon } = await openSession(
    page,
    testInfo,
    [workflowTask()],
    [
      userTextEvent('Start a background review, then inspect the project.', {
        id: 1,
      }),
      toolCallEvent(
        'workflow-call',
        'workflow',
        { name: 'Review and fix' },
        { id: 2, rawOutput: { runId: 'workflow-review' } },
      ),
    ],
  );
  const chip = page
    .getByTestId('composer-task-chips')
    .locator('[data-kind="workflow"]');
  const node = page.locator('[data-workflow-dispatch="correctness"]');
  await chip.click();
  await expect(node).toBeVisible();

  await daemon.sendEvent(
    toolCallEvent('shell-call', 'shell', { command: 'pwd' }, { id: 3 }),
  );

  await expect(
    page.locator('[data-transcript-tool-call-id="shell-call"]'),
  ).toBeVisible();
  await expect(node).toBeVisible();
  await expect(chip).toBeVisible();
});

test('a chip for several runs lists them to pick from', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  await page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' })
    .click();
  const list = page.getByTestId('composer-task-list');
  await expect(list).toBeVisible();
  await testInfo.attach('list', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });

  // A run with no row in this transcript opens in the tasks dialog.
  await list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Update the docs' })
    .click();
  await expect(
    page.getByRole('dialog', { name: 'Background tasks' }),
  ).toBeVisible();
});

test('clicking an expanded multi-task chip again collapses its list', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  const list = page.getByTestId('composer-task-list');

  await chip.click();
  await expect(list).toBeVisible();
  await expect(chip).toHaveAttribute('aria-expanded', 'true');

  await chip.click();
  await expect(list).toHaveCount(0);
  await expect(chip).toHaveAttribute('aria-expanded', 'false');
  await expect(chip).toBeFocused();

  // Pressing a non-focusable part of the list must not leave an expanded
  // list with keyboard focus outside its handling container.
  await chip.click();
  await expect(page.getByTestId('composer-task-open').first()).toBeFocused();
  await list.locator('div').first().click();
  await expect(list).toBeVisible();
  await expect(page.getByTestId('composer-task-open').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(chip).toBeFocused();
});

test('a task refresh during pointer press does not undo the chip collapse', async ({
  page,
}, testInfo) => {
  const tasks = [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ];
  const { daemon, scenario } = await openSession(page, testInfo, tasks);
  await page.route(`**/session/${scenario.sessionId}/tasks`, async (route) => {
    await route.fulfill({
      json: {
        v: 1,
        sessionId: scenario.sessionId,
        now: Date.now(),
        tasks: tasks.map((task) => ({
          ...task,
          runtimeMs: task.runtimeMs + 3000,
        })),
      },
    });
  });
  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  const list = page.getByTestId('composer-task-list');
  await chip.click();
  await expect(list).toBeVisible();
  const box = (await chip.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();

  await daemon.sendEvent(
    toolCallEvent('workflow-refresh-tool', 'workflow', {
      name: 'Keep the task list active',
    }),
  );
  const refreshed = page.waitForResponse(
    (response) =>
      response.url().includes(`/session/${scenario.sessionId}/tasks`) &&
      response.request().method() === 'GET',
    { timeout: 6000 },
  );
  await refreshed;
  await page.mouse.up();

  await expect(list).toHaveCount(0);
  await expect(chip).toHaveAttribute('aria-expanded', 'false');
});

test('keyboard focus leaving during a pointer press closes the task list', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);
  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  const list = page.getByTestId('composer-task-list');
  await chip.click();
  await expect(page.getByTestId('composer-task-open').first()).toBeFocused();

  const titleBox = (await list.locator('div').first().boundingBox())!;
  await page.mouse.move(
    titleBox.x + titleBox.width / 2,
    titleBox.y + titleBox.height / 2,
  );
  await page.mouse.down();
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  for (let index = 0; index < 20; index += 1) {
    await page.keyboard.press('Tab');
    if (
      await editor.evaluate((element) => element === document.activeElement)
    ) {
      break;
    }
  }
  await expect(editor).toBeFocused();
  await expect(list).toHaveCount(0);
  await page.mouse.up();
  await expect(list).toHaveCount(0);
});

test('clicking an expanded single-task shell chip again collapses its detail panel', async ({
  page,
}, testInfo) => {
  const shell = shellTask({ id: 'shell-collapse' });
  const events: DaemonEvent[] = [
    userTextEvent('Run the dev server in the background.', { id: 1 }),
    toolCallEvent(
      'shell-call',
      'run_shell_command',
      { command: 'npm run dev', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent('shell-collapse', { id: 3 }),
  ];
  const scenario = createWebShellDaemonScenario({
    workflowTasks: [shell],
    events,
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );

  const chip = page
    .getByTestId('composer-task-chips')
    .locator('[data-kind="shell"]');
  const panelExplain = page.getByTestId('artifact-panel-explain');

  await expect(chip).toHaveAttribute('aria-expanded', 'false');
  await chip.click();
  await expect(panelExplain).toBeVisible();
  await expect(chip).toHaveAttribute('aria-expanded', 'true');

  await chip.click();
  await expect(panelExplain).toHaveCount(0);
  await expect(chip).toHaveAttribute('aria-expanded', 'false');
});

test('mouse presses on a task-row button preserve list focus until selection', async ({
  page,
}, testInfo) => {
  const firstShell = shellTask({
    id: 'shell-first',
    command: 'First command',
  });
  await openSession(page, testInfo, [
    firstShell,
    {
      ...firstShell,
      id: 'shell-second',
      command: 'Second command',
      label: 'Second command',
      description: 'Second command',
    },
  ]);
  await page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 shells' })
    .click();
  const list = page.getByTestId('composer-task-list');
  const firstRow = list.getByTestId('composer-task-open').first();
  const secondRow = list.getByTestId('composer-task-open').nth(1);
  await expect(firstRow).toBeFocused();

  await secondRow.hover();
  await page.mouse.down();
  await expect(list).toBeVisible();
  await expect(firstRow).toBeFocused();
  await page.mouse.up();
  await expect(list).toHaveCount(0);
  await expect(page.getByTestId('artifact-panel-explain')).toBeVisible();
});

test('clicking an unlinked workflow chip again cancels its pending dialog', async ({
  page,
}, testInfo) => {
  const { scenario, tasksPolled } = await openSession(page, testInfo, [
    workflowTask({ toolUseId: undefined }),
  ]);
  await tasksPolled;
  const chip = page
    .getByTestId('composer-task-chips')
    .locator('[data-kind="workflow"]');
  await expect(chip).toBeVisible();
  let requests = 0;
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  await page.route(
    (url) =>
      url.pathname.endsWith(`/session/${scenario.sessionId}/tasks`) &&
      url.searchParams.get('includeWorkflows') === 'true',
    async (route) => {
      requests += 1;
      await responseGate;
      await route.fulfill({
        json: {
          v: 1,
          sessionId: scenario.sessionId,
          now: Date.now(),
          tasks: scenario.workflowTasks ?? [],
        },
      });
    },
  );
  const dialogRequest = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return (
      url.pathname.endsWith(`/session/${scenario.sessionId}/tasks`) &&
      url.searchParams.get('includeWorkflows') === 'true' &&
      request.method() === 'GET'
    );
  });

  await chip.click();
  await dialogRequest;
  await chip.click();
  releaseResponse();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );

  expect(requests).toBe(1);
  await expect(
    page.getByRole('dialog', { name: 'Background tasks' }),
  ).toHaveCount(0);
});

test('a "?" on a task choice asks a side question for an explanation', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  await page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' })
    .click();
  const list = page.getByTestId('composer-task-list');
  await list.getByTestId('composer-task-explain').first().click();

  // The mock daemon's stock side answer streams into the btw panel; the
  // list stays open so another task can be asked about next. The panel
  // echoes a short display line, not the composed fact dump.
  const panel = page.locator('[class*="btwPanel"]');
  await expect(panel).toContainText('A side answer.');
  await expect(panel).toContainText(
    'Explain what this task is doing: Review and fix',
  );
  await expect(panel).not.toContainText('Task facts:');
  await expect(list).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toHaveCSS('padding-left', '12px');
  await expect(panel).toHaveCSS('padding-right', '12px');
});

test('Escape on a "?" closes the list without dismissing the explanation', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  await page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' })
    .click();
  const list = page.getByTestId('composer-task-list');
  await list.getByTestId('composer-task-explain').first().click();
  const panel = page.locator('[class*="btwPanel"]');
  await expect(panel).toContainText('A side answer.');

  // App's window-capture btw shortcut must leave Escape inside the chips
  // to the chips: the list closes, the panel survives.
  await list.getByTestId('composer-task-explain').last().focus();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(panel).toContainText('A side answer.');
});

test('the row highlight is the open click target and the "?" keeps the chip focus ring', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  await chip.click();
  const list = page.getByTestId('composer-task-list');
  const row = list.locator('[data-testid="composer-task-row"]').first();
  await expect(row).toBeVisible();

  // Every painted point of the row must belong to one of its two buttons:
  // the left gutter and the column left of the "?" to the open button, the
  // strips above/below the "?" to the "?" itself. A null hit (point outside
  // the viewport, unpainted row) is a failure, not a pass.
  const owners = await row.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const explainEl = el.querySelector(
      '[data-testid="composer-task-explain"]',
    ) as HTMLElement;
    const er = explainEl.getBoundingClientRect();
    const sample = (x: number, y: number) => {
      const hit = document.elementFromPoint(x, y);
      if (!(hit instanceof Element)) return 'none';
      if (hit.closest('[data-testid="composer-task-open"]')) return 'open';
      if (hit.closest('[data-testid="composer-task-explain"]'))
        return 'explain';
      return 'row';
    };
    return {
      gutter: sample(rect.left + 4, rect.top + rect.height / 2),
      gapColumn: sample(er.left - 2, rect.top + rect.height / 2),
      aboveExplain: sample(er.left + er.width / 2, rect.top + 1),
      belowExplain: sample(er.left + er.width / 2, rect.bottom - 1),
    };
  });
  expect(owners).toEqual({
    gutter: 'open',
    gapColumn: 'open',
    aboveExplain: 'explain',
    belowExplain: 'explain',
  });

  // Keyboard focus on the row "?" draws the same ring as the chip itself.
  // Reopen via keyboard so every focus step below has keyboard origin.
  await page.keyboard.press('Escape');
  await expect(chip).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  const explain = list.getByTestId('composer-task-explain').first();
  await expect(explain).toBeFocused();
  const explainRing = await page.evaluate(
    () => getComputedStyle(document.activeElement as HTMLElement).boxShadow,
  );
  expect(explainRing).not.toBe('none');
  // Escape returns focus to the chip (keyboard origin): its ring is the control.
  await page.keyboard.press('Escape');
  await expect(chip).toBeFocused();
  const chipRing = await page.evaluate(() => {
    const el = document.querySelector('[data-kind="workflow"]') as HTMLElement;
    return getComputedStyle(el).boxShadow;
  });
  expect(explainRing).toBe(chipRing);
});

test('the shell detail panel offers "?" and mirrors the explanation in place', async ({
  page,
}, testInfo) => {
  const shell = shellTask({ id: 'shell-panel' });
  const events: DaemonEvent[] = [
    userTextEvent('Run the dev server in the background.', { id: 1 }),
    toolCallEvent(
      'shell-call',
      'run_shell_command',
      { command: 'npm run dev', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent('shell-panel', { id: 3 }),
  ];
  const scenario = createWebShellDaemonScenario({
    workflowTasks: [shell],
    events,
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );

  // The single-task shell chip opens its detail panel.
  await page
    .getByTestId('composer-task-chips')
    .locator('[data-kind="shell"]')
    .click();
  const panelExplain = page.getByTestId('artifact-panel-explain');
  await expect(panelExplain).toBeVisible();
  await panelExplain.click();

  // The answer mirrors in place inside the panel, with the display line
  // rather than the fact dump; the btw panel above the composer has it too.
  // A button-triggered explanation is not a typed /btw command: neither
  // copy may carry the slash-command prefix.
  const block = page.getByTestId('artifact-panel-explanation');
  await expect(block).toContainText('A side answer.');
  await expect(block).not.toContainText('Task facts:');
  await expect(block.locator('[class*="question"]')).toHaveText(
    /^Explain what this task is doing: npm run dev/,
  );
  const composerPanel = page.locator('[class*="btwPanel"]');
  await expect(composerPanel).toContainText('A side answer.');
  await expect(composerPanel.locator('[class*="question"]')).toHaveText(
    /^Explain what this task is doing: npm run dev/,
  );
});

test('an expired reveal does not reopen a collapsed workflow on sibling approval', async ({
  page,
}, testInfo) => {
  const { daemon, scenario } = await openSession(
    page,
    testInfo,
    [workflowTask()],
    [
      userTextEvent('Run a workflow and inspect the project.', { id: 1 }),
      toolCallEvent(
        'workflow-call',
        'workflow',
        { name: 'Review and fix' },
        { id: 2, rawOutput: { runId: 'workflow-review' } },
      ),
      toolCallEvent('shell-call', 'shell', { command: 'pwd' }, { id: 3 }),
    ],
  );
  await page
    .getByTestId('composer-task-chips')
    .locator('[data-kind="workflow"]')
    .click();
  const graph = page.locator('[data-workflow-dispatch="correctness"]');
  await expect(graph).toBeVisible();
  await page
    .locator('[data-transcript-tool-call-id="workflow-call"] [role="button"]')
    .first()
    .click();
  await expect(graph).toHaveCount(0);
  // Let the one-second reveal/remount grace expire before changing branches.
  await page.waitForTimeout(1300);
  await daemon.sendEvent(
    permissionRequestEvent('approval-sibling', {
      id: 4,
      sessionId: scenario.sessionId,
      toolCall: {
        toolCallId: 'shell-call',
        title: 'shell',
        kind: 'execute',
        _meta: { toolName: 'shell' },
        rawInput: { command: 'pwd' },
      },
    }),
  );

  await expect(page.locator('[data-web-shell-permission-panel]')).toBeVisible();
  await expect(graph).toHaveCount(0);
});

test('keyboard focus leaving task choices closes the list', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({ id: 'workflow-docs', label: 'Update the docs' }),
  ]);
  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  const list = page.getByTestId('composer-task-list');
  const firstOpen = list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Review and fix' });
  const secondOpen = list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Update the docs' });
  const explains = list.getByTestId('composer-task-explain');
  const stops = list.getByTestId('composer-task-stop');
  await chip.focus();
  await page.keyboard.press('Enter');
  await expect(firstOpen).toBeFocused();
  // Each row offers three actions: open the task, ask "?" about it, or stop it.
  await page.keyboard.press('Tab');
  await expect(explains.first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(stops.first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(secondOpen).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(explains.last()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(stops.last()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(chip).toBeFocused();
  await expect(list).toBeVisible();
  await page.keyboard.press('Tab');

  const composer = page.locator('.cm-content').first();
  await expect(composer).toBeFocused();
  await expect(list).toHaveCount(0);
  await page.keyboard.type('keep typing');
  await expect(composer).toHaveText('keep typing');
});

test('selection and task completion keep focus near the composer', async ({
  page,
}, testInfo) => {
  const first = workflowTask();
  const second = workflowTask({
    id: 'workflow-docs',
    label: 'Update the docs',
  });
  const { scenario } = await openSession(page, testInfo, [first, second]);
  const chip = page
    .getByTestId('composer-task-chips')
    .locator('[data-kind="workflow"]');
  const list = page.getByTestId('composer-task-list');
  const firstOpen = list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Review and fix' });
  await chip.focus();
  await page.keyboard.press('Enter');
  await expect(firstOpen).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(
    page.locator('[data-workflow-dispatch="correctness"]'),
  ).toBeVisible();
  await expect(chip).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(firstOpen).toBeFocused();
  scenario.workflowTasks = [first, { ...second, status: 'completed' }];
  await expect(chip).toContainText('Review and fix');
  await expect(list).toHaveCount(0);
  await expect(chip).toBeFocused();

  scenario.workflowTasks = [
    { ...first, status: 'completed' },
    { ...second, status: 'completed' },
  ];
  await expect(chip).toHaveCount(0);
  const composer = page.locator('.cm-content').first();
  await expect(composer).toBeFocused();
  await page.keyboard.type('next task');
  await expect(composer).toHaveText('next task');
});

test('a multi-task chip opens keyboard choices and returns focus on Escape @smoke', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [
    workflowTask(),
    workflowTask({
      id: 'workflow-docs',
      toolUseId: undefined,
      label: 'Update the docs',
      status: 'paused',
    }),
  ]);

  const chip = page
    .getByTestId('composer-task-chips')
    .getByRole('button', { name: '2 workflows' });
  const list = page.getByTestId('composer-task-list');
  const first = list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Review and fix' });
  const second = list
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Update the docs' });
  await chip.focus();
  await page.keyboard.press('Enter');
  await expect(first).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(chip).toBeFocused();

  await page.keyboard.press('Space');
  await expect(first).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(list.getByTestId('composer-task-explain').first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(list.getByTestId('composer-task-stop').first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(second).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('dialog', { name: 'Background tasks' }),
  ).toBeVisible();
});

test('a finished workflow leaves no chip behind', async ({
  page,
}, testInfo) => {
  const { tasksPolled } = await openSession(page, testInfo, [
    workflowTask({ status: 'completed', endTime: Date.now() }),
  ]);

  // Prove the snapshot with the finished run reached the page — its inline
  // view renders from it — before checking that no chip came with it.
  await tasksPolled;
  await page.getByRole('button', { name: 'Expand steps' }).first().click();
  await page
    .getByRole('button', { name: 'Workflow', exact: true })
    .first()
    .click();
  await expect(page.locator('[data-workflow-dispatch="tests"]')).toBeVisible();
  await expect(page.getByTestId('composer-task-chips')).toHaveCount(0);
});

interface EdgeOverhang {
  left: number;
  right: number;
}

/**
 * One-shot geometry of the shared composer status row, its portaled task list,
 * and their descendants against the composer box.
 *
 * Overhang is measured against BOTH inline edges of the composer, never the
 * document: the app root clips horizontal overflow (`.app`, `.appChat`,
 * `.appChatEmpty` all set `overflow: hidden`), so `documentElement.scrollWidth`
 * stays flat, and in RTL the inline-end edge is physical left. List descendants
 * are measured directly because `.list` sets `overflow-y: auto` (so its own
 * rect does not widen when content overflows).
 */
function snapshotRowGeometry(page: Page) {
  return page.evaluate(() => {
    const box = (element: Element | null) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        right: rect.right,
      };
    };
    const row = document.querySelector('[data-web-shell-composer-status-row]');
    const list = document.querySelector('[data-testid="composer-task-list"]');
    const composer = document.querySelector(
      '[data-web-shell-composer-surface]',
    );
    const composerRect = composer?.getBoundingClientRect();
    const isVisuallyHidden = (element: Element) => {
      const style = getComputedStyle(element);
      return (
        style.position === 'absolute' &&
        style.clip === 'rect(0px, 0px, 0px, 0px)'
      );
    };
    const worstOverhang = (elements: Element[]): EdgeOverhang | null => {
      const visible = elements.filter((element) => !isVisuallyHidden(element));
      if (!composerRect || visible.length === 0) return null;
      let left = -Infinity;
      let right = -Infinity;
      for (const element of visible) {
        const rect = element.getBoundingClientRect();
        left = Math.max(left, composerRect.left - rect.left);
        right = Math.max(right, rect.right - composerRect.right);
      }
      return {
        left: +left.toFixed(1),
        right: +right.toFixed(1),
      };
    };
    return {
      direction:
        row && getComputedStyle(row).direction === 'rtl' ? 'rtl' : 'ltr',
      composer: box(composer),
      row: box(row),
      stream: box(document.querySelector('[data-web-shell-streaming-status]')),
      chips: box(document.querySelector('[data-testid="composer-task-chips"]')),
      list: box(list),
      childOverhang: worstOverhang(row ? Array.from(row.children) : []),
      controlOverhang: worstOverhang(
        row ? Array.from(row.querySelectorAll('button')) : [],
      ),
      listChildOverhang: worstOverhang(
        list
          ? Array.from(
              list.querySelectorAll(
                '[data-testid="composer-task-row"], [data-testid="composer-task-row"] *',
              ),
            )
          : [],
      ),
      listControlOverhang: worstOverhang(
        list ? Array.from(list.querySelectorAll('button')) : [],
      ),
    };
  });
}

type RowGeometry = Awaited<ReturnType<typeof snapshotRowGeometry>>;

/**
 * The composer column animates its width after a viewport resize, so a box read
 * straight after `setViewportSize` can land mid-transition: measured here, the
 * chip x traverses 1030 -> 1150 -> 1100.69 over ~1.6s after a 220 -> 1280 resize.
 * Cross-state reads wait until two consecutive samples agree and throw if the
 * layout fails to settle within the budget instead of returning a rejected sample.
 */
async function settledRowGeometry(
  page: Page,
  maxRetries = 60,
): Promise<RowGeometry> {
  let previous = await snapshotRowGeometry(page);
  for (let retry = 0; retry < maxRetries; retry += 1) {
    await page.waitForTimeout(50);
    const next = await snapshotRowGeometry(page);
    if (
      JSON.stringify(next.composer) === JSON.stringify(previous.composer) &&
      JSON.stringify(next.row) === JSON.stringify(previous.row) &&
      JSON.stringify(next.chips) === JSON.stringify(previous.chips) &&
      JSON.stringify(next.list) === JSON.stringify(previous.list)
    ) {
      return next;
    }
    previous = next;
  }
  throw new Error(
    `composer geometry did not settle within ${maxRetries + 1} samples: ${JSON.stringify(previous)}`,
  );
}

/** Resize the viewport and let the composer width transition settle first. */
async function resizeAndSettle(
  page: Page,
  size: { width: number; height: number },
): Promise<RowGeometry> {
  await page.setViewportSize(size);
  return settledRowGeometry(page);
}

/**
 * Guard against null before comparing: `expect(null).toBeLessThanOrEqual(0)`
 * passes in JS because `null` coerces to `0`.
 */
function expectWithinComposer(overhang: EdgeOverhang | null) {
  expect(overhang).not.toBeNull();
  expect(overhang!.left).toBeLessThanOrEqual(0);
  expect(overhang!.right).toBeLessThanOrEqual(0);
}

/** Chips must sit flush with the row's inline-end edge in both LTR and RTL. */
function expectChipsAnchoredInlineEnd(geometry: RowGeometry) {
  expect(geometry.chips).not.toBeNull();
  expect(geometry.row).not.toBeNull();
  const chipEdge =
    geometry.direction === 'rtl'
      ? geometry.chips!.x
      : geometry.chips!.x + geometry.chips!.width;
  const rowEdge =
    geometry.direction === 'rtl'
      ? geometry.row!.x
      : geometry.row!.x + geometry.row!.width;
  expect(Math.abs(chipEdge - rowEdge)).toBeLessThanOrEqual(2);
}

/**
 * Re-arms streaming immediately before sampling so a slow resize or poll never
 * eats into the streaming silence window; always waits for settled geometry.
 */
function createStreamingArmer(
  page: Page,
  daemon: Awaited<ReturnType<typeof installMockDaemon>>,
  sessionId: string,
  initialEventId: number,
) {
  const streaming = page.locator('[data-web-shell-streaming-status]');
  let nextEventId = initialEventId;
  return {
    nextId: () => nextEventId++,
    armAndSnapshot: async (text: string) => {
      // Settling can outlast the streaming silence window, so a snapshot is
      // only accepted while the status line is still mounted; otherwise re-arm
      // and sample again rather than measuring a turn that already lapsed.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await daemon.sendEvent(
          assistantTextEvent(text, {
            id: nextEventId++,
            sessionId,
          }),
        );
        await expect(streaming).toBeVisible();
        const geometry = await settledRowGeometry(page);
        if (geometry.stream) return geometry;
      }
      throw new Error(
        'streaming status lapsed before settled geometry could be sampled',
      );
    },
  };
}

test.describe('touch task chips', () => {
  test.use({
    viewport: { width: 320, height: 680 },
    hasTouch: true,
    isMobile: true,
  });

  test('scrolls one row and reveals the focused chip with its help button @smoke', async ({
    page,
  }, testInfo) => {
    await openSession(page, testInfo, [
      workflowTask(),
      workflowTask({ id: 'second-workflow' }),
      shellTask({ command: 'npm run test:integration:interactive' }),
    ]);
    const toolbar = page
      .getByTestId('composer-task-chips')
      .getByRole('toolbar');
    const workflows = toolbar.locator('[data-kind="workflow"]');
    const shell = toolbar.locator('[data-kind="shell"]');
    const help = toolbar.locator('[data-explain-kind="shell"]');
    const stop = toolbar.locator(
      '[data-testid="composer-task-stop"][data-stop-surface="chip"][data-stop-kind="shell"]',
    );
    const previous = toolbar.getByRole('button', { name: 'previous' });
    const next = toolbar.getByRole('button', { name: 'next' });
    await expect(workflows).toBeInViewport({ ratio: 0.99 });
    await expect(help).toBeAttached();
    await expect(stop).toBeAttached();
    expect((await shell.boundingBox())?.y).toBe(
      (await workflows.boundingBox())?.y,
    );
    await expect(stop).not.toBeInViewport({ ratio: 0.99 });
    await expect(previous).toBeHidden();
    await expect(next).toBeVisible();
    await next.tap();
    await expect(next).toBeHidden();
    await expect(stop).toBeInViewport({ ratio: 0.99 });
    await expect(help).toBeInViewport({ ratio: 0.99 });
    await previous.tap();
    await expect(previous).toBeHidden();
    await expect(workflows).toBeInViewport({ ratio: 0.99 });

    await workflows.focus();
    await page.keyboard.press('ArrowRight');
    await expect(shell).toBeFocused();
    await expect(shell).toBeInViewport({ ratio: 0.99 });
    await expect(help).toBeInViewport({ ratio: 0.99 });
    await expect(previous).toBeVisible();

    await toolbar.hover();
    await page.mouse.wheel(-400, 0);
    await expect(workflows).toBeInViewport({ ratio: 0.99 });
    await workflows.tap();
    await expect(page.getByTestId('composer-task-row')).toHaveCount(2);

    await page.setViewportSize({ width: 650, height: 680 });
    await expect(stop).toBeInViewport({ ratio: 0.99 });
    await expect(help).toBeInViewport({ ratio: 0.99 });
    await expect(next).toBeHidden();
    await expect(previous).toBeHidden();
  });
});

test('streaming status and background shell chips share a single row on wide viewports and wrap cleanly on narrow viewports @smoke', async ({
  page,
}, testInfo) => {
  const firstShell = shellTask({
    id: 'shell-row-1',
    command: 'npm test',
    startTime: Date.now() - 8_000,
    runtimeMs: 8_000,
  });
  const secondShell: DaemonSessionShellTaskStatus = {
    ...firstShell,
    id: 'shell-row-2',
    label: 'npm run build',
    description: 'npm run build',
    command: 'npm run build',
  };
  const events: DaemonEvent[] = [
    userTextEvent('Run tests in background and keep working.', { id: 1 }),
    toolCallEvent(
      'shell-row-call',
      'run_shell_command',
      { command: 'npm test', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent('shell-setup', { id: 3 }),
  ];
  const { daemon, scenario } = await openSession(
    page,
    testInfo,
    [firstShell],
    events,
  );

  const streaming = page.locator('[data-web-shell-streaming-status]');
  const chips = page.getByTestId('composer-task-chips');
  const shellChip = chips.locator('[data-kind="shell"]');
  await expect(shellChip).toBeVisible();
  await expect(streaming).toHaveCount(0);
  const idleBeforeStream = await settledRowGeometry(page);
  expect(idleBeforeStream.chips).not.toBeNull();
  expectChipsAnchoredInlineEnd(idleBeforeStream);

  const armer = createStreamingArmer(page, daemon, scenario.sessionId, 4);

  // Streaming status and the shell chip share a single row, and the chip's
  // inline-end stays anchored when the status line mounts beside it. Its left
  // edge may shift as the live elapsed label widens across digit boundaries.
  const wide = await armer.armAndSnapshot(
    'Streaming while a background shell runs...',
  );
  expect(wide.row).not.toBeNull();
  expect(wide.stream).not.toBeNull();
  expect(wide.chips).not.toBeNull();
  // Both sit on the same horizontal line (single row, ~26-30px tall) instead
  // of stacking into two rows (~60px+).
  expect(Math.abs(wide.stream!.y - wide.chips!.y)).toBeLessThanOrEqual(4);
  expect(wide.chips!.x).toBeGreaterThan(wide.stream!.x + wide.stream!.width);
  expect(wide.row!.height).toBeLessThanOrEqual(36);
  expectWithinComposer(wide.childOverhang);
  expectWithinComposer(wide.controlOverhang);
  expectChipsAnchoredInlineEnd(wide);
  const inlineEnd = (box: { x: number; width: number }) => box.x + box.width;
  expect(
    Math.abs(inlineEnd(wide.chips!) - inlineEnd(idleBeforeStream.chips!)),
  ).toBeLessThanOrEqual(2);

  scenario.workflowTasks = [firstShell, secondShell, workflowTask()];
  await expect(chips.locator('[data-kind="workflow"]')).toBeVisible();
  await resizeAndSettle(page, { width: 390, height: 844 });
  const phone = await armer.armAndSnapshot(' Still running on a phone...');
  expect(phone.stream).not.toBeNull();
  expect(phone.chips).not.toBeNull();
  expectWithinComposer(phone.childOverhang);
  expectWithinComposer(phone.controlOverhang);

  // At 390px the shorter elapsed label can fit inline with 12px gutters.
  // Force the wrap at 320px regardless of the elapsed digit count.
  await resizeAndSettle(page, { width: 320, height: 844 });
  const narrow = await armer.armAndSnapshot(
    ' Still running on narrow viewport...',
  );
  expect(narrow.stream).not.toBeNull();
  expect(narrow.chips).not.toBeNull();
  expect(narrow.chips!.y).toBeGreaterThanOrEqual(
    narrow.stream!.y + narrow.stream!.height,
  );
  expectWithinComposer(narrow.childOverhang);
  expectWithinComposer(narrow.controlOverhang);

  // Narrower still: here both the streaming line's own content and the chip
  // row are wider than the composer, so the status clamp and the chip row's
  // wrapping are what keep every child and control inside.
  await resizeAndSettle(page, { width: 220, height: 800 });
  const clipped = await armer.armAndSnapshot(
    ' Still running on a very narrow view.',
  );
  expect(clipped.stream).not.toBeNull();
  expect(clipped.chips).not.toBeNull();
  expectWithinComposer(clipped.childOverhang);
  expectWithinComposer(clipped.controlOverhang);

  // Once the turn finishes (idle), the chips keep their inline-end anchor so
  // ending a turn never shifts a chip horizontally under the user's pointer.
  await resizeAndSettle(page, { width: 1280, height: 820 });
  const restored = await armer.armAndSnapshot(' Wrapping up.');
  expect(restored.stream).not.toBeNull();
  expect(restored.chips).not.toBeNull();
  expect(Math.abs(restored.stream!.y - restored.chips!.y)).toBeLessThanOrEqual(
    4,
  );
  await daemon.sendEvent(
    turnCompleteEvent('row-test', {
      id: armer.nextId(),
      sessionId: scenario.sessionId,
    }),
  );
  await expect(streaming).toHaveCount(0);
  const idleAfter = await settledRowGeometry(page);
  expect(idleAfter.chips).not.toBeNull();
  // Anchor invariant holds inside each snapshot, so it cannot be satisfied or
  // broken by where a resize transition happens to be sampled.
  expectChipsAnchoredInlineEnd(restored);
  expectChipsAnchoredInlineEnd(idleAfter);
  expect(Math.abs(idleAfter.chips!.x - restored.chips!.x)).toBeLessThanOrEqual(
    2,
  );
});

test('a single shell chip with a long name stays inside the composer and keeps elapsed time at narrow widths @smoke', async ({
  page,
}, testInfo) => {
  const longName =
    'Run every workspace package build and verify the release output before publishing '
      .repeat(2)
      .slice(0, 120);
  const shell = shellTask({
    id: 'shell-narrow-long',
    label: longName,
    description: longName,
    command: 'pnpm -r --filter @qwen-code/web-shell build',
    startTime: Date.now() - 12_000,
    runtimeMs: 12_000,
  });
  const events: DaemonEvent[] = [
    userTextEvent('Build in background.', { id: 1 }),
    toolCallEvent(
      'shell-narrow-long-call',
      'run_shell_command',
      { command: 'pnpm -r build', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent('shell-narrow-setup', { id: 3 }),
  ];
  await openSession(page, testInfo, [shell], events);
  const chips = page.getByTestId('composer-task-chips');
  const chip = chips.getByRole('button', { name: /^1 shell/ });
  await expect(chip).toBeVisible();
  const elapsed = chip.locator('bdi').last();
  await expect(elapsed).toBeVisible();
  await expect(elapsed).toContainText(/\d+s/);

  for (const size of [
    { width: 390, height: 844 },
    { width: 220, height: 800 },
  ]) {
    const geometry = await resizeAndSettle(page, size);
    expect(geometry.composer).not.toBeNull();
    expect(geometry.chips).not.toBeNull();
    expectWithinComposer(geometry.childOverhang);
    expectWithinComposer(geometry.controlOverhang);

    const chipBox = await chip.boundingBox();
    expect(chipBox).not.toBeNull();
    expect(chipBox!.x).toBeGreaterThanOrEqual(geometry.composer!.x - 0.5);
    expect(chipBox!.x + chipBox!.width).toBeLessThanOrEqual(
      geometry.composer!.x + geometry.composer!.width + 0.5,
    );
    const elapsedBox = await elapsed.boundingBox();
    expect(elapsedBox).not.toBeNull();
    expect(elapsedBox!.width).toBeGreaterThan(0);
    expect(elapsedBox!.x).toBeGreaterThanOrEqual(chipBox!.x - 0.5);
    expect(elapsedBox!.x + elapsedBox!.width).toBeLessThanOrEqual(
      chipBox!.x + chipBox!.width + 0.5,
    );

    if (size.width === 390) {
      // The 22ch label cap keeps a long single-shell chip well short of the
      // status row width; without it the chip stretches to ~composer width-28.
      expect(chipBox!.width).toBeLessThan(geometry.composer!.width - 40);
    }
  }
});

test('expanding a multi-task shell list spans full width above the shared row and clamps list descendants @smoke', async ({
  page,
}, testInfo) => {
  const firstShell = shellTask({
    id: 'shell-list-1',
    command: 'npm test',
    startTime: Date.now() - 8_000,
    runtimeMs: 8_000,
  });
  const secondShell: DaemonSessionShellTaskStatus = {
    ...firstShell,
    id: 'shell-list-2',
    label:
      'npm run build --workspace=@qwen-code/web-shell -- --mode production-verification-check',
    description:
      'npm run build --workspace=@qwen-code/web-shell -- --mode production-verification-check',
    command:
      'npm run build --workspace=@qwen-code/web-shell -- --mode production-verification-check',
  };
  const events: DaemonEvent[] = [
    userTextEvent('Run two background shells.', { id: 1 }),
    toolCallEvent(
      'shell-list-call',
      'run_shell_command',
      { command: 'npm test', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent('shell-list-setup', { id: 3 }),
  ];
  const { daemon, scenario } = await openSession(
    page,
    testInfo,
    [firstShell, secondShell],
    events,
  );
  const chips = page.getByTestId('composer-task-chips');
  const multiShellChip = chips.getByRole('button', { name: '2 shells' });
  await expect(multiShellChip).toBeVisible();

  const armer = createStreamingArmer(page, daemon, scenario.sessionId, 4);

  // Desktop 1280px: expanding the group portals the full-width list above the
  // shared row (separated by the slot's 6px bottom margin), keeps all list
  // descendants inside the composer, and leaves the shell chip stationary.
  const beforeOpen = await armer.armAndSnapshot(' Checking both shells...');
  expect(beforeOpen.chips).not.toBeNull();
  await multiShellChip.click();
  await expect(page.getByTestId('composer-task-list')).toBeVisible();
  const opened = await armer.armAndSnapshot(' Both shells still running.');
  expect(opened.list).not.toBeNull();
  expect(opened.row).not.toBeNull();
  expect(opened.stream).not.toBeNull();
  expect(opened.chips).not.toBeNull();
  expect(opened.list!.y + opened.list!.height).toBeLessThanOrEqual(
    opened.stream!.y + 1,
  );
  expect(
    opened.row!.y - (opened.list!.y + opened.list!.height),
  ).toBeGreaterThanOrEqual(5);
  // The slot declares no width of its own, so "full width" is inherited block
  // layout — pin it against the measured row rather than a pixel constant.
  expect(opened.list!.width).toBeGreaterThanOrEqual(opened.row!.width - 1);
  expectWithinComposer(opened.listChildOverhang);
  expectWithinComposer(opened.listControlOverhang);
  expect(Math.abs(opened.stream!.y - opened.chips!.y)).toBeLessThanOrEqual(4);
  expect(Math.abs(opened.chips!.x - beforeOpen.chips!.x)).toBeLessThanOrEqual(
    2,
  );

  await multiShellChip.click();
  await expect(page.getByTestId('composer-task-list')).toHaveCount(0);

  // Narrow 390px: re-open the group and verify the long command label and its
  // explain button still stay inside both composer edges (`.list` clips via
  // `overflow-y: auto`, so descendants are measured directly).
  await resizeAndSettle(page, { width: 390, height: 844 });
  await multiShellChip.click();
  await expect(page.getByTestId('composer-task-list')).toBeVisible();
  const openedNarrow = await armer.armAndSnapshot(
    ' Inspecting expanded shells at 390px...',
  );
  expect(openedNarrow.list).not.toBeNull();
  expect(openedNarrow.row).not.toBeNull();
  expect(openedNarrow.list!.width).toBeGreaterThanOrEqual(
    openedNarrow.row!.width - 1,
  );
  expectWithinComposer(openedNarrow.listChildOverhang);
  expectWithinComposer(openedNarrow.listControlOverhang);
  await multiShellChip.click();
  await expect(page.getByTestId('composer-task-list')).toHaveCount(0);
});

interface RtlFixture {
  daemon: Awaited<ReturnType<typeof installMockDaemon>>;
  scenario: Awaited<ReturnType<typeof openSession>>['scenario'];
  armer: ReturnType<typeof createStreamingArmer>;
}

/** Boot a two-shell + one-workflow session and flip the app root to RTL. */
async function openRtlSession(
  page: Page,
  testInfo: TestInfo,
  idPrefix: string,
): Promise<RtlFixture> {
  const firstShell = shellTask({
    id: `${idPrefix}-1`,
    command: 'npm test',
    startTime: Date.now() - 8_000,
    runtimeMs: 8_000,
  });
  const secondShell = shellTask({
    id: `${idPrefix}-2`,
    command: 'npm run build',
    startTime: firstShell.startTime,
    runtimeMs: firstShell.runtimeMs,
  });
  // Spreading another task here would carry its label/description past the
  // factory's `command` derivation and silently mislabel this shell.
  for (const shell of [firstShell, secondShell]) {
    expect(shell.label).toBe(shell.command);
    expect(shell.description).toBe(shell.command);
  }
  const events: DaemonEvent[] = [
    userTextEvent('Run background tasks in RTL.', { id: 1 }),
    toolCallEvent(
      `${idPrefix}-call`,
      'run_shell_command',
      { command: 'npm test', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent(`${idPrefix}-setup`, { id: 3 }),
  ];
  const { daemon, scenario } = await openSession(
    page,
    testInfo,
    [firstShell, secondShell, workflowTask()],
    events,
  );
  const chips = page.getByTestId('composer-task-chips');
  // A cold dev server can spend most of the default budget compiling the app
  // before the first /tasks poll lands, so allow the boot cost explicitly.
  await expect(chips.getByRole('button', { name: '2 shells' })).toBeVisible({
    timeout: 40_000,
  });
  await expect(chips.locator('[data-kind="workflow"]')).toBeVisible();
  await page.evaluate(() => {
    document.querySelector('[data-web-shell-root]')?.setAttribute('dir', 'rtl');
  });
  await settledRowGeometry(page);
  return {
    daemon,
    scenario,
    armer: createStreamingArmer(page, daemon, scenario.sessionId, 4),
  };
}

test('the shared composer status row anchors chips to the inline-end edge in RTL @smoke', async ({
  page,
}, testInfo) => {
  const { armer } = await openRtlSession(page, testInfo, 'shell-rtl-wide');
  // Wide RTL: streaming sits on physical right (inline-start) and chips sit
  // anchored to physical left (inline-end) on the same horizontal row.
  const rtlWide = await armer.armAndSnapshot(' RTL wide check.');
  expect(rtlWide.direction).toBe('rtl');
  expect(rtlWide.stream).not.toBeNull();
  expect(rtlWide.chips).not.toBeNull();
  expect(Math.abs(rtlWide.stream!.y - rtlWide.chips!.y)).toBeLessThanOrEqual(4);
  expect(rtlWide.chips!.x + rtlWide.chips!.width).toBeLessThan(
    rtlWide.stream!.x,
  );
  expectChipsAnchoredInlineEnd(rtlWide);
  expectWithinComposer(rtlWide.childOverhang);
  expectWithinComposer(rtlWide.controlOverhang);
});

test('the shared composer status row clamps the chip row inside a narrow RTL composer @smoke', async ({
  page,
}, testInfo) => {
  const { armer } = await openRtlSession(page, testInfo, 'shell-rtl-narrow');
  // The two-chip row exceeds the 180px composer if `max-width: 100%` is
  // removed, overflowing toward physical left (`left > 0`).
  await resizeAndSettle(page, { width: 220, height: 800 });
  const rtlNarrow = await armer.armAndSnapshot(' RTL narrow check.');
  expect(rtlNarrow.direction).toBe('rtl');
  expectWithinComposer(rtlNarrow.childOverhang);
  expectWithinComposer(rtlNarrow.controlOverhang);
});

test('the shared status row collapses when empty and only tightens the streaming line when chips share it @smoke', async ({
  page,
}, testInfo) => {
  const shell = shellTask({
    id: 'shell-empty-row',
    command: 'npm test',
    startTime: Date.now() - 5_000,
    runtimeMs: 5_000,
  });
  // The background tool call is what makes the client poll /tasks; the task
  // list starts empty so the row is genuinely childless at first.
  const events: DaemonEvent[] = [
    userTextEvent('Review the change.', { id: 1 }),
    toolCallEvent(
      'empty-row-call',
      'run_shell_command',
      { command: 'npm test', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent('empty-row-setup', { id: 3 }),
  ];
  const { daemon, scenario } = await openSession(page, testInfo, [], events);
  const chips = page.getByTestId('composer-task-chips');
  await expect(chips).toHaveCount(0);

  // A childless row takes no space, and the empty list slot is not rendered —
  // its `:empty` rule is what keeps its 6px margin from padding the composer.
  const emptyRow = await settledRowGeometry(page);
  expect(emptyRow.row).not.toBeNull();
  expect(emptyRow.row!.height).toBe(0);
  const emptySlotDisplay = await page.evaluate(() => {
    const slot = document.querySelector('[class*="composerTaskListSlot"]');
    return slot ? getComputedStyle(slot).display : null;
  });
  expect(emptySlotDisplay).toBe('none');

  const armer = createStreamingArmer(page, daemon, scenario.sessionId, 4);

  const solo = await armer.armAndSnapshot('Streaming with no background task.');
  expect(solo.chips).toBeNull();
  expect(solo.stream).not.toBeNull();
  expect(solo.row).not.toBeNull();
  expect(solo.composer).not.toBeNull();
  expect(
    solo.composer!.y - (solo.row!.y + solo.row!.height),
  ).toBeLessThanOrEqual(1);

  // `:has()` — once chips share the row, the streaming indicator tightens its
  // vertical padding to align with the 26px chip height and the row gains its
  // 6px bottom margin above the composer.
  scenario.workflowTasks = [shell];
  await expect(chips.locator('[data-kind="shell"]')).toBeVisible();
  const shared = await armer.armAndSnapshot(
    'Streaming beside a background shell.',
  );
  expect(shared.chips).not.toBeNull();
  expect(shared.stream).not.toBeNull();
  expect(shared.row).not.toBeNull();
  expect(shared.composer).not.toBeNull();
  expect(shared.stream!.height).toBeLessThan(solo.stream!.height);
  expect(
    Math.abs(shared.stream!.height - shared.chips!.height),
  ).toBeLessThanOrEqual(2);
  expect(
    shared.composer!.y - (shared.row!.y + shared.row!.height),
  ).toBeGreaterThanOrEqual(5);
});

interface IdleChildOverhang {
  childOverhang: EdgeOverhang;
  buttonOverhang: EdgeOverhang | null;
  childHeight: number;
}

/**
 * Overhang of an idle status child past BOTH inline edges of the composer. The
 * composer clips its overflow, so `documentElement.scrollWidth` stays flat and
 * only this row-relative measurement sees a child that can no longer wrap.
 * `buttonOverhang` is null when the child has no action button (no fallback).
 */
function measureIdleChildOverhang(
  childSelector: string,
): IdleChildOverhang | null {
  const composer = document.querySelector('[data-web-shell-composer-surface]');
  const child = document.querySelector(childSelector);
  if (!composer || !child) return null;
  const composerRect = composer.getBoundingClientRect();
  const relative = (rect: DOMRect): EdgeOverhang => ({
    left: +(composerRect.left - rect.left).toFixed(1),
    right: +(rect.right - composerRect.right).toFixed(1),
  });
  const childBox = child.getBoundingClientRect();
  const button = child.querySelector('button');
  return {
    childOverhang: relative(childBox),
    buttonOverhang: button ? relative(button.getBoundingClientRect()) : null,
    childHeight: +childBox.height.toFixed(1),
  };
}

const GENERATION_FEATURES = [
  ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  'session_generation',
];

const suggestionEvents: DaemonEvent[] = [
  userTextEvent('Review the billing exporter and summarise the risks.', {
    id: 1,
  }),
  assistantTextEvent('The exporter looks fine; two risks noted.', { id: 2 }),
  turnCompleteEvent('suggestion-setup', { id: 3 }),
];

test('the new-session suggestion tip wraps inside the composer on a narrow viewport @smoke', async ({
  page,
}, testInfo) => {
  await openSession(page, testInfo, [], suggestionEvents, {
    generationAnswer: '{"suggestion":"new_session","confidence":0.95}',
    capabilities: { features: GENERATION_FEATURES },
  });
  await resizeAndSettle(page, { width: 320, height: 800 });
  await page.locator('[data-web-shell-composer-editor]').first().click();
  await page.keyboard.type('start a new design doc for the billing export');
  await expect(page.getByTestId('new-session-suggestion')).toBeVisible({
    timeout: 15_000,
  });

  const measured = await page.evaluate(
    measureIdleChildOverhang,
    '[data-testid="new-session-suggestion"]',
  );
  expect(measured).not.toBeNull();
  expectWithinComposer(measured!.childOverhang);
  expectWithinComposer(measured!.buttonOverhang);
  // Wrapping (rather than clipping) is what keeps the action button reachable.
  expect(measured!.childHeight).toBeGreaterThan(30);
});

test('the Esc-clear hint wraps inside the composer on a narrow viewport in a longer locale @smoke', async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('qwen-code-web-shell-language', 'ru');
  });
  await openSession(page, testInfo, [], suggestionEvents);
  await resizeAndSettle(page, { width: 280, height: 800 });
  await page.locator('[data-web-shell-composer-editor]').first().click();
  await page.keyboard.type('some draft text');
  // The hint is armed for 500ms, so measure in the round trip right after Esc.
  // A second Esc inside that window clears the draft instead, so a retry waits
  // for the arm to reset before pressing again.
  let measured: IdleChildOverhang | null = null;
  for (let attempt = 0; attempt < 3 && measured === null; attempt += 1) {
    if (attempt > 0) await page.waitForTimeout(600);
    await page.keyboard.press('Escape');
    measured = await page.evaluate(
      measureIdleChildOverhang,
      '[class*="escClearStatus"]',
    );
  }
  expect(measured).not.toBeNull();
  expectWithinComposer(measured!.childOverhang);
  expect(measured!.buttonOverhang).toBeNull();
  expect(measured!.childHeight).toBeGreaterThan(30);
});

test('settledRowGeometry rejects when the composer row never stops moving @smoke', async ({
  page,
}, testInfo) => {
  const shell = shellTask({ id: 'shell-never-settles' });
  const events: DaemonEvent[] = [
    userTextEvent('Run a background job.', { id: 1 }),
    toolCallEvent(
      'never-settles-call',
      'run_shell_command',
      { command: 'npm run dev', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent('never-settles-setup', { id: 3 }),
  ];
  await openSession(page, testInfo, [shell], events);
  await expect(page.getByTestId('composer-task-chips')).toBeVisible();

  // Keep the row's own box moving so no two consecutive samples can agree;
  // without the exhaustion throw the helper would hand back a sample its own
  // convergence predicate just rejected.
  await page.addStyleTag({
    content: `@keyframes composer-row-never-settles {
        from { margin-inline-start: 0px; }
        to { margin-inline-start: 60px; }
      }
      [data-web-shell-composer-status-row] {
        animation: composer-row-never-settles 1s linear infinite alternate;
      }`,
  });

  // Two retries plus the initial sample is three samples, which is what the
  // diagnostic reports.
  await expect(settledRowGeometry(page, 2)).rejects.toThrow(
    /composer geometry did not settle within 3 samples/,
  );
});
