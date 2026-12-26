import { expect, test, type Page } from './utils/test';
import type {
  DaemonSessionMonitorTaskStatus,
  DaemonSessionShellTaskStatus,
} from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// Real-browser captures for the shared task display layer (tasks-core, S7).
// Screenshots land in PR_SCREENSHOT_DIR; the same spec runs against the base
// consumer files and the head consumer files for the before/after comparison.
const DIR = process.env['PR_SCREENSHOT_DIR'];

async function shot(page: Page, name: string) {
  if (!DIR) return;
  await page.screenshot({
    path: `${DIR}/${name}.png`,
    fullPage: true,
    animations: 'disabled',
  });
}

const shellTask: DaemonSessionShellTaskStatus = {
  kind: 'shell',
  id: 'shell-dev',
  label: 'npm run dev',
  description: 'Run the development server',
  status: 'running',
  startTime: Date.now() - 20_000,
  runtimeMs: 20_000,
  command: 'npm run dev',
  cwd: '/workspace/project',
  pid: 4242,
};

const monitorTask: DaemonSessionMonitorTaskStatus = {
  kind: 'monitor',
  id: 'monitor-log',
  label: 'watch server log',
  description: 'watch server log',
  status: 'running',
  startTime: Date.now() - 35_000,
  runtimeMs: 35_000,
  command: 'tail -f server.log',
  eventCount: 12,
  lastEventTime: Date.now() - 2_000,
  droppedLines: 0,
};

async function openDaemonSession(
  page: Page,
  baseURL: string,
  tasks: Array<DaemonSessionShellTaskStatus | DaemonSessionMonitorTaskStatus>,
) {
  const events = [
    userTextEvent('Run the dev server and watch the log.', { id: 1 }),
    toolCallEvent(
      'shell-call',
      'run_shell_command',
      { command: 'npm run dev', is_background: true },
      { id: 2 },
    ),
    toolCallEvent(
      'monitor-call',
      'monitor',
      { command: 'tail -f server.log' },
      { id: 3 },
    ),
    turnCompleteEvent('prompt-tasks', { id: 4 }),
  ];
  const scenario = createWebShellDaemonScenario({
    workflowTasks: tasks,
    events,
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${scenario.sessionId}?theme=dark&language=en`);
  // First-test Vite cold transform of App.tsx on a busy host can exceed
  // waitForConnection's 20s default while still well under the 60s test cap.
  await daemon.sse.waitForConnection(scenario.sessionId, { timeout: 45_000 });
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );
  return scenario;
}

async function assertSharedDotBadge(
  badge: ReturnType<Page['locator']>,
  expectedStatus: string,
  toneVar?: string,
) {
  await expect(badge).toBeVisible();
  await expect(badge).toHaveAttribute('data-status', expectedStatus);
  const dot = await badge.evaluate((el, varName) => {
    const before = getComputedStyle(el, '::before');
    const color = getComputedStyle(el).color;
    let expectedTone: string | null = null;
    if (varName) {
      // Resolve the tone token to the same serialized colour space so a
      // repaint of the status rule (e.g. back to the muted fallback) is
      // caught rather than silently passing on geometry alone.
      const probe = document.createElement('span');
      probe.style.color = `var(${varName})`;
      el.appendChild(probe);
      expectedTone = getComputedStyle(probe).color;
      probe.remove();
    }
    return {
      width: before.width,
      height: before.height,
      borderRadius: before.borderRadius,
      color,
      expectedTone,
    };
  }, toneVar ?? null);
  expect(dot.width).toBe('6px');
  expect(dot.height).toBe('6px');
  expect(dot.borderRadius).toBe('50%');
  if (toneVar) {
    expect(dot.color).toBe(dot.expectedTone);
  }
  return dot;
}

async function assertStatusActionsCluster(
  stopButton: ReturnType<Page['locator']>,
) {
  const cluster = await stopButton.evaluate((el) => {
    const parent = el.parentElement;
    if (!parent) return null;
    const style = getComputedStyle(parent);
    return { display: style.display, gap: style.gap };
  });
  expect(cluster).toEqual({ display: 'flex', gap: '6px' });
}

for (const width of [1280, 390]) {
  test(`Daemon shell task detail ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await openDaemonSession(page, String(testInfo.project.use.baseURL), [
      shellTask,
    ]);
    const chip = page
      .getByTestId('composer-task-chips')
      .locator('[data-kind="shell"]');
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAccessibleName(/shell/i);
    // A single-task chip opens its detail directly (no list row).
    await chip.click();
    const stop = page.getByRole('button', { name: 'Stop', exact: true });
    await expect(stop).toBeVisible();
    const badge = page
      .getByRole('complementary', { name: 'Right panel' })
      .locator('[data-status="running"]')
      .first();
    await assertSharedDotBadge(badge, 'running', '--agent-blue-500');
    await assertStatusActionsCluster(stop);
    await shot(page, `daemon-shell-${width}`);
  });

  test(`Daemon monitor task detail ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await openDaemonSession(page, String(testInfo.project.use.baseURL), [
      monitorTask,
    ]);
    const chip = page
      .getByTestId('composer-task-chips')
      .locator('[data-kind="monitor"]');
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAccessibleName(/monitor/i);
    await chip.click();
    const stop = page.getByRole('button', { name: 'Stop', exact: true });
    await expect(stop).toBeVisible();
    const badge = page
      .getByRole('complementary', { name: 'Right panel' })
      .locator('[data-status="running"]')
      .first();
    await assertSharedDotBadge(badge, 'running', '--agent-blue-500');
    await assertStatusActionsCluster(stop);
    await shot(page, `daemon-monitor-${width}`);
  });
}

// ---- Managed task panel (managed-host fixture, Java HTTP API mocked) ----

const managedTasks = [
  {
    taskId: 'task_child01',
    sessionId: 'managed-tasks-session',
    childSessionId: 'child-session-01',
    kind: 'child_agent',
    state: 'running',
    createdAt: Date.now() - 60_000,
    startedAt: Date.now() - 55_000,
    artifactRefs: [],
    actionCapabilities: ['cancel'],
    approvalMode: 'auto-edit',
  },
  {
    taskId: 'task_shell02',
    sessionId: 'managed-tasks-session',
    kind: 'background_shell',
    state: 'completed',
    createdAt: Date.now() - 120_000,
    startedAt: Date.now() - 118_000,
    settledAt: Date.now() - 90_000,
    artifactRefs: [],
    actionCapabilities: [],
  },
  {
    taskId: 'task_auto03',
    sessionId: 'managed-tasks-session',
    kind: 'automation_run',
    state: 'pending',
    createdAt: Date.now() - 30_000,
    artifactRefs: [],
    actionCapabilities: [],
  },
];

async function openManagedTasks(page: Page, width: number) {
  const summary = {
    sessionId: 'managed-tasks-session',
    agentId: 'agent-a',
    status: 'active',
    phase: 'running',
    runtimeState: 'ready',
    createdAt: 1,
    updatedAt: 1,
    lastSequence: 0,
    activeTurn: {
      sessionId: 'managed-tasks-session',
      turnId: 'initial-turn',
      status: 'completed',
      submittedAt: 1,
    },
    workspace: {
      workspaceId: 'ws-a',
      contextRevision: 1,
      state: 'ready',
    },
    capabilities: {
      actions: false,
      artifacts: false,
      tasks: true,
      workspaceTurns: true,
    },
  };
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON();
    if (path.endsWith('/session-options/query'))
      return route.fulfill({
        json: {
          approvalMode: 'default',
          availableApprovalModes: ['default'],
          modelSelectionSupported: false,
          reasoningEffortSupported: false,
        },
      });
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    if (path.endsWith('/workspace-extensions/query'))
      return route.fulfill({ json: { supported: false, extensions: [] } });
    if (path.endsWith('/workspaces/worktrees/options'))
      return route.fulfill({
        json: {
          supported: true,
          baseCommit: 'a'.repeat(40),
          branches: ['main'],
          currentBranch: 'main',
        },
      });
    if (path.endsWith('/runtime-nodes/query'))
      return route.fulfill({ json: { supported: false, data: [] } });
    if (path.endsWith('/sessions/query'))
      return route.fulfill({ json: { data: [summary], hasMore: false } });
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project A',
              canCreateSession: true,
              state: 'active',
              defaultCwdRelative: '.',
            },
          ],
          hasMore: false,
          capabilities: { workspaceBinding: true },
        },
      });
    if (path.endsWith('/workspaces/get'))
      return route.fulfill({
        json: {
          workspaceId: 'ws-a',
          displayName: 'Project A',
          canCreateSession: true,
          state: 'active',
          defaultCwdRelative: '.',
        },
      });
    if (path.endsWith('/sessions/create'))
      return route.fulfill({
        status: 202,
        json: {
          sessionId: summary.sessionId,
          turnId: 'initial-turn',
          status: 'accepted',
          replayed: false,
        },
      });
    if (path.endsWith('/sessions/get')) return route.fulfill({ json: summary });
    if (path.endsWith('/transcript/query'))
      return route.fulfill({
        json: {
          items: [],
          events: [],
          coveredSequence: 0,
          lastSequence: 0,
          hasMore: false,
        },
      });
    if (path.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (path.endsWith('/tasks/query'))
      return route.fulfill({
        json: {
          data: managedTasks,
          hasMore: false,
          activeChildCount: 1,
        },
      });
    if (path.endsWith('/tasks/get')) {
      const task = managedTasks.find((t) => t.taskId === body.taskId);
      return route.fulfill({ json: task ?? managedTasks[0] });
    }
    if (path.endsWith('/tasks/events/query'))
      return route.fulfill({
        json: { data: [], hasMore: false, nextCursor: 'cursor-0' },
      });
    if (path.endsWith('/tasks/cancel'))
      return route.fulfill({
        json: { operationId: 'op-cancel', status: 'accepted' },
      });
    if (path.endsWith('/deliverables/query'))
      return route.fulfill({
        json: { data: [], nextCursor: null, hasMore: false },
      });
    return route.fulfill({
      status: 500,
      json: { error: `Unexpected request: ${path}` },
    });
  });
  await page.setViewportSize({ width, height: 844 });
  await page.goto('/e2e/fixtures/managed-usability.html?language=en');
  await expect(page.locator('[data-managed-standard-chat]')).toContainText(
    'Welcome to',
  );
  // Open the seeded session from the sidebar rather than driving the
  // creation flow; its summary advertises capabilities.tasks.
  await page
    .getByRole('button', { name: /managed-tasks-session/ })
    .first()
    .click();
  const tasksButton = page.getByRole('button', {
    name: 'Session tasks',
    exact: true,
  });
  await expect(tasksButton).toBeVisible();
  await tasksButton.click();
  await expect(page.locator('[data-managed-task-panel]')).toBeVisible();
}

for (const width of [1280, 390]) {
  test(`Managed task panel list ${width}px`, async ({ page }) => {
    await openManagedTasks(page, width);
    const panel = page.locator('[data-managed-task-panel]');
    await expect(panel).toContainText('Child Agent');
    const runningDot = await assertSharedDotBadge(
      panel.locator('[data-status="running"]').first(),
      'running',
    );
    const completedDot = await assertSharedDotBadge(
      panel.locator('[data-status="completed"]').first(),
      'completed',
    );
    const pendingDot = await assertSharedDotBadge(
      panel.locator('[data-status="pending"]').first(),
      'pending',
    );
    // Distinct status tones rather than the pre-PR flat secondary grey.
    expect(
      new Set([runningDot.color, completedDot.color, pendingDot.color]).size,
    ).toBe(3);
    // Only the running child_agent advertises the cancel capability.
    await expect(
      panel.getByRole('button', { name: 'Request cancellation', exact: true }),
    ).toHaveCount(1);
    await shot(page, `managed-list-${width}`);
  });

  test(`Managed task panel detail ${width}px`, async ({ page }) => {
    await openManagedTasks(page, width);
    const panel = page.locator('[data-managed-task-panel]');
    await panel.getByRole('button', { name: /Child Agent · child01/ }).click();
    await expect(panel).toContainText('task_child01');
    await assertSharedDotBadge(
      panel.locator('[data-status="running"]').first(),
      'running',
    );
    await expect(panel.locator('dl')).toHaveCount(0);
    await expect(panel.getByRole('group', { name: 'Created' })).toBeVisible();
    await expect(panel.getByRole('group', { name: 'Started' })).toBeVisible();
    await expect(panel.getByRole('group', { name: 'Ended' })).toContainText(
      'Not ended',
    );
    await shot(page, `managed-detail-${width}`);
  });
}
