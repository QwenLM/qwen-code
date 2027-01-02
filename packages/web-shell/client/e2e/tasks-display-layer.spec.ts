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

async function openManagedTasks(page: Page, width: number, targetRow?: number) {
  const delegation = targetRow !== undefined;
  const offsets: number[] = [];
  const rows = delegation
    ? ['completed', 'running'].map((state, index) => ({
        sessionId: 'managed-tasks-session',
        kind: 'session_delegation',
        taskId: `task_review-${index}`,
        targetWorkspaceId: 'ws-a',
        targetSessionId: 'review-session',
        targetTurnId: `review-${index}`,
        state,
        createdAt: Date.now() - 60000,
        artifactRefs: [],
        actionCapabilities: [],
      }))
    : managedTasks;
  let granted = true;
  const reads: string[] = [];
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
    if (path.endsWith('/sessions/query') || path.endsWith('/sessions/get')) {
      const target = {
        ...summary,
        sessionId: 'review-session',
        activeTurn: undefined,
        worktree: {
          sessionId: 'review-session',
          workspaceId: 'ws-a',
          id: 'wt',
          operationId: 'op',
          revision: 1,
          state: 'ready',
          branch: 'feature/review',
          cwdRelative: 'src/review',
          baseCommit: 'a'.repeat(40),
        },
      };
      const data = delegation && granted ? [summary, target] : [summary];
      if (path.endsWith('/sessions/get')) {
        reads.push(body.sessionId);
        const session = data.find((row) => row.sessionId === body.sessionId);
        return session
          ? route.fulfill({ json: session })
          : route.fulfill({ status: 403 });
      }
      if (delegation && granted) {
        const offset = Number(body.cursor ?? 0);
        offsets.push(offset);
        const end = offset + body.limit;
        const catalog = [
          summary,
          ...Array.from({ length: targetRow - 2 }, (_, i) => ({
            ...summary,
            sessionId: `other-${i}`,
            activeTurn: undefined,
          })),
          target,
        ];
        return route.fulfill({
          json: {
            data: catalog.slice(offset, end),
            hasMore: end < catalog.length,
            nextCursor: end < catalog.length ? String(end) : undefined,
          },
        });
      }
      return route.fulfill({ json: { data, hasMore: false } });
    }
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
    if (path.endsWith('/session-options/query'))
      return route.fulfill({
        json: { approvalMode: 'default', availableApprovalModes: ['default'] },
      });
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
          data: rows,
          hasMore: false,
          activeChildCount: 1,
        },
      });
    if (path.endsWith('/tasks/get')) {
      const task = rows.find((t) => t.taskId === body.taskId);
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
  if (delegation) {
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
          productScope: 'local:tasks',
          agentId: 'agent-a',
          enableWorkspaceBinding: true,
          managedOnly: true,
        },
      }),
    );
    await page.goto('/?managed=1&managedSession=managed-tasks-session&lang=en');
  } else {
    await page.goto('/e2e/fixtures/managed-usability.html?language=en');
    await expect(page.locator('[data-managed-standard-chat]')).toContainText(
      'Welcome to',
    );
    await page
      .getByRole('button', { name: /managed-tasks-session/ })
      .first()
      .click();
  }
  const tasksButton = page.locator('[data-web-shell-environment-toggle]');
  await expect(tasksButton).toBeVisible();
  offsets.length = 0;
  await tasksButton.click();
  await expect(page.locator('[data-managed-task-panel]')).toBeVisible();
  return {
    offsets,
    revoke: () => {
      granted = false;
    },
    reads,
  };
}

async function expectReviewDetail(page: Page) {
  const panel = page.locator('[data-managed-task-panel]');
  await expect(
    panel.getByRole('button', { name: 'Back to tasks' }),
  ).toBeVisible();
  await expect(
    panel.getByRole('group', { name: 'Destination Turn' }),
  ).toContainText('review-1');
  await expect(panel).toContainText('task_review-1');
}

for (const width of [1280, 1920]) {
  test(`Managed delegation tree ${width}px restores keyboard focus after foreground refresh`, async ({
    page,
  }) => {
    const { offsets } = await openManagedTasks(page, width, 51);
    const button = page.getByRole('button', { name: 'View delegated Session' });
    await button.focus();
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        value: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(button).toHaveCount(0);
    await page.evaluate(() => {
      Reflect.deleteProperty(document, 'hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(button).toBeFocused();
    expect(offsets).toEqual([0, 50, 0, 50]);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/managedSession=review-session(?:&|$)/);
  });
}

for (const width of [1280, 390]) {
  test.describe(`Managed delegation tree ${width}px`, () => {
    test.use({ hasTouch: width === 390, isMobile: width === 390 });
    test('@smoke restores the selected delegation only while open', async ({
      page,
    }) => {
      const { reads } = await openManagedTasks(page, width, 50);
      const panel = page.locator('[data-managed-task-panel]');
      await panel.getByRole('button', { name: /review-1/ }).click();
      await expectReviewDetail(page);
      await page.reload();
      await expectReviewDetail(page);
      await expect(panel).toContainText('feature/review');
      expect(reads).not.toContain('review-session');
      await shot(page, `a6-restored-${width}`);
      await panel.getByRole('button', { name: 'Close tasks' }).click();
      await expect(panel).toHaveCount(0);
      await page.reload();
      await expect(
        page.locator('[data-web-shell-environment-toggle]'),
      ).toBeVisible();
      await expect(panel).toHaveCount(0);
    });
    test('opens row 150 and restores its Session on reload', async ({
      page,
    }) => {
      const { reads, offsets } = await openManagedTasks(page, width, 150);
      const link = page
        .locator('[data-managed-task-panel]')
        .getByRole('button', { name: 'View delegated Session' });
      await expect(link).toBeVisible();
      expect(offsets).toContain(100);
      expect(reads).not.toContain('review-session');
      if (width === 390) await link.tap();
      else await link.press('Enter');
      await expect(page).toHaveURL(/managedSession=review-session(?:&|$)/);
      await expect.poll(() => reads.at(-1)).toBe('review-session');
      await expect(page.locator('[data-managed-task-panel]')).toHaveCount(0);
      reads.length = 0;
      await page.reload();
      await expect.poll(() => reads.at(-1)).toBe('review-session');
      await expect(
        page.locator('[data-web-shell-environment-toggle]'),
      ).toBeVisible();
      await expect(page).toHaveURL(/managedSession=review-session(?:&|$)/);
      await shot(page, `a6-target-${width}`);
    });
    test('never requests page four or navigates to row 151', async ({
      page,
    }) => {
      const { reads, offsets } = await openManagedTasks(page, width, 151);
      const panel = page.locator('[data-managed-task-panel]');
      await expect(panel).toContainText(
        'Destination Session summary unavailable',
      );
      expect(offsets).toEqual([0, 50, 100]);
      await expect(
        panel.getByRole('button', { name: 'View delegated Session' }),
      ).toHaveCount(0);
      await expect(panel).not.toContainText('src/review');
      await expect(panel).not.toContainText('feature/review');
      expect(reads).not.toContain('review-session');
      await expect(page).toHaveURL(
        /managedSession=managed-tasks-session(?:&|$)/,
      );
      await shot(page, `u2-limit-${width}`);
    });
    test('removes destination context on revocation', async ({ page }) => {
      const { revoke, reads } = await openManagedTasks(
        page,
        width,
        width === 390 ? 51 : 101,
      );
      const panel = page.locator('[data-managed-task-panel]');
      await expect(
        panel.getByRole('heading', { name: /review-session/ }),
      ).toHaveCount(1);
      await expect(panel).toContainText('src/review');
      await expect(panel).toContainText('feature/review');
      await expect(panel).toContainText('Delivery unknown');
      await expect(panel).not.toContainText('a'.repeat(7));
      await expect(panel.locator('[data-status="completed"]')).toHaveCount(1);
      await expect(panel.locator('[data-status="running"]')).toHaveCount(1);
      await shot(page, `a6-tree-${width}`);
      await panel.getByRole('button', { name: /review-1/ }).click();
      await expectReviewDetail(page);
      await shot(page, `a6-detail-${width}`);
      revoke();
      await panel.getByRole('button', { name: 'Refresh' }).click();
      await expect(panel).toContainText(
        'Destination Session summary unavailable',
      );
      await expect(
        panel.getByRole('button', { name: 'View delegated Session' }),
      ).toHaveCount(0);
      expect(reads.includes('review-session')).toBe(false);
      await expect(panel).not.toContainText('feature/review');
      await expect(panel).not.toContainText('src/review');
      await expectReviewDetail(page);
      await shot(page, `a6-revoked-${width}`);
    });
  });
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
