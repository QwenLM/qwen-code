import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  DaemonSessionShellTaskStatus,
  DaemonSessionSubSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import { test, expect, type Page, type TestInfo } from './utils/test';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test.use({ viewport: { width: 1280, height: 820 } });

test.beforeEach(async ({ page }) => {
  await page.route(
    (url) => url.pathname === '/scheduled-tasks',
    (route) => route.fulfill({ json: { tasks: [] } }),
  );
});

const EVIDENCE_DIR = resolve(
  process.cwd(),
  '../../.qwen/e2e-tests/environment-sub-sessions',
);

function launch(
  overrides: Partial<DaemonSessionSubSessionTaskStatus> = {},
): DaemonSessionSubSessionTaskStatus {
  const now = Date.now();
  return {
    kind: 'session',
    id: 'child-local',
    sessionId: 'child-local',
    workspaceCwd: '/tmp/qwen-web-shell-e2e',
    label: 'Investigate the flaky test',
    status: 'running',
    startTime: now - 30_000,
    runtimeMs: 30_000,
    byPerson: false,
    ...overrides,
  };
}

const launches = [
  launch({ trackingStatus: 'no-progress' }),
  launch({
    id: 'child-settled',
    sessionId: 'child-settled',
    label: 'Summarize the release notes',
    status: 'completed',
    endTime: Date.now() - 5_000,
  }),
  launch({
    id: 'child-waiting',
    sessionId: 'child-waiting',
    label: 'Pick the migration strategy',
    waitingForInput: true,
  }),
  launch({
    id: 'child-foreign',
    sessionId: 'child-foreign',
    workspaceCwd: '/tmp/qwen-other-repo',
    label: 'Port the fix to the other repo',
    status: 'failed',
    endTime: Date.now() - 10_000,
  }),
  launch({
    id: 'child-remote',
    sessionId: 'child-remote',
    workspaceCwd: '/srv/devbox/repo',
    daemonLink: 'devbox',
    label: 'Run the long benchmark',
  }),
];

async function openPanel(
  page: Page,
  testInfo: TestInfo,
  language?: string,
): Promise<void> {
  const events = [
    userTextEvent('Fan out the release work.', { id: 1 }),
    turnCompleteEvent('fan-out', { id: 2 }),
  ];
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
        'session_sub_session_send',
      ],
    },
    events,
  });
  scenario.sessions.push({
    sessionId: 'child-waiting',
    workspaceCwd: scenario.workspaceCwd,
    parentSessionId: scenario.sessionId,
    recencyAt: new Date(Date.now() - 5000).toISOString(),
    isWaitingForPermission: true,
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // The shared mock serves only `tasks`; the launches ride the opt-in query.
  await page.route(
    (url) =>
      url.pathname.endsWith(`/session/${scenario.sessionId}/tasks`) &&
      url.searchParams.get('includeSubSessions') === 'true',
    async (route) => {
      await route.fulfill({
        json: {
          v: 1,
          sessionId: scenario.sessionId,
          now: Date.now(),
          tasks: [],
          subSessions: launches,
        },
      });
    },
  );
  if (language) {
    await page.addInitScript((value) => {
      window.localStorage.setItem('qwen-code-web-shell-language', value);
    }, language);
  }
  await page.goto(`/session/${scenario.sessionId}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );
  await expect(
    page.getByTestId('chat-header-environment-activity'),
  ).toBeVisible();
  await page.locator('[data-web-shell-environment-toggle]').click();
  await expect(page.getByTestId('environment-panel')).toBeVisible();
}

test('the environment panel keeps settled launches and names foreign ones', async ({
  page,
}, testInfo) => {
  await openPanel(page, testInfo);
  const panel = page.getByTestId('environment-panel');

  await expect(panel.getByTestId('environment-sub-session')).toHaveCount(5);
  await expect(panel).toContainText('Sub-sessions');
  // The settled launch has no composer chip; the panel is where it stays.
  await expect(panel).toContainText('Summarize the release notes');
  await expect(panel).toContainText('Completed');
  await expect(panel).toContainText('User input needed');
  await expect(panel).toContainText(
    'Waiting for approval · Latest turn started',
  );
  await expect(panel).toContainText('no progress yet');
  await expect(
    panel.getByTestId('sub-session-fleet-row').locator('time'),
  ).toHaveCount(5);
  await expect(
    panel.getByTestId('environment-sub-session-location'),
  ).toHaveText(['qwen-other-repo', 'devbox']);

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await panel.screenshot({ path: resolve(EVIDENCE_DIR, 'panel-en.png') });
  await testInfo.attach('environment-sub-sessions-en', {
    body: await panel.screenshot(),
    contentType: 'image/png',
  });
});

// The row promises a report when the link is unreachable. App builds the remote
// opener above its own I18nProvider, so the notice must arrive translated, not
// as the raw key, and it must name the daemon the reader has to connect to.
test('an unreachable linked-daemon row reports the daemon by name', async ({
  page,
}, testInfo) => {
  await openPanel(page, testInfo);
  const panel = page.getByTestId('environment-panel');
  await panel
    .getByTestId('environment-sub-session')
    .filter({ hasText: 'Run the long benchmark' })
    .click();

  await expect(
    page.getByText(
      'This sub-session runs on the linked daemon "devbox". Connect this browser to that daemon to open it.',
    ),
  ).toBeVisible();
  await expect(page.getByText('send.remoteSessionUnavailable')).toHaveCount(0);
});

test('the section title is translated', async ({ page }, testInfo) => {
  await openPanel(page, testInfo, 'zh-CN');
  const panel = page.getByTestId('environment-panel');

  await expect(panel).toContainText('子会话');
  await expect(panel).toContainText('需要用户输入');
  await expect(panel).toContainText('暂无进展');
  await expect(panel.getByTestId('environment-sub-session')).toHaveCount(5);

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await panel.screenshot({ path: resolve(EVIDENCE_DIR, 'panel-zh-CN.png') });
});

async function mountFleetSession(
  page: Page,
  testInfo: TestInfo,
  options: {
    subSessions: DaemonSessionSubSessionTaskStatus[];
    tasks?: DaemonSessionShellTaskStatus[];
    viewport?: { width: number; height: number };
    theme?: 'dark' | 'light';
  },
): Promise<{ sessionId: string }> {
  if (options.viewport) {
    await page.setViewportSize(options.viewport);
  }
  const events = [
    userTextEvent('Fan out the sub-session work across slices.', { id: 1 }),
    ...(options.tasks?.length
      ? [
          toolCallEvent(
            'shell-call',
            'run_shell_command',
            { command: options.tasks[0]!.command, is_background: true },
            { id: 2 },
          ),
        ]
      : []),
    assistantTextEvent(
      'All sub-session slices are dispatched. I will synthesize the results once they settle.',
      { id: 3 },
    ),
    turnCompleteEvent('fan-out', { id: 4 }),
  ];
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
        'session_sub_session_send',
      ],
    },
    workflowTasks: options.tasks,
    events,
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route(
    (url) => url.pathname.endsWith(`/session/${scenario.sessionId}/tasks`),
    async (route) => {
      const includeSubSessions = route
        .request()
        .url()
        .includes('includeSubSessions=true');
      await route.fulfill({
        json: {
          v: 1,
          sessionId: scenario.sessionId,
          now: Date.now(),
          tasks: options.tasks ?? [],
          ...(includeSubSessions ? { subSessions: options.subSessions } : {}),
        },
      });
    },
  );
  await page.goto(
    `/session/${scenario.sessionId}?theme=${options.theme ?? 'dark'}`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );
  return { sessionId: scenario.sessionId };
}

test('unifies active sub-session fleet into the bottom composer chips with popover actions and no top banner', async ({
  page,
}, testInfo) => {
  const evidenceOut = process.env['SUB_SESSION_FLEET_EVIDENCE_DIR'];
  await mountFleetSession(page, testInfo, {
    subSessions: launches,
    viewport: { width: 1280, height: 820 },
  });

  await expect(page.getByTestId('sub-session-fleet-banner')).toHaveCount(0);

  const sessionChip = page
    .getByTestId('composer-task-chips')
    .locator('button[data-kind="session"][data-fleet="true"]');
  await expect(sessionChip).toBeVisible();
  await expect(sessionChip).toHaveText('1 sub-session waiting (1/5)');

  if (evidenceOut) {
    mkdirSync(evidenceOut, { recursive: true });
    await page.screenshot({
      path: resolve(evidenceOut, 'after-desktop-collapsed.png'),
    });
  }

  await sessionChip.click();
  const list = page.getByTestId('composer-task-list');
  await expect(list).toBeVisible();
  await expect(list).toContainText('Sub-session fleet (1/5)');
  await expect(list.getByRole('progressbar')).toHaveAttribute(
    'aria-valuenow',
    '1',
  );
  await expect(list.getByTestId('composer-task-row')).toHaveCount(5);
  await expect(list).toContainText('no progress yet');
  await expect(list.getByTestId('composer-fleet-stop')).toHaveCount(2);

  if (evidenceOut) {
    mkdirSync(evidenceOut, { recursive: true });
    await page.screenshot({
      path: resolve(evidenceOut, 'after-desktop-expanded.png'),
    });
  }

  await list.getByTestId('composer-fleet-open-panel').click();
  await expect(list).toHaveCount(0);
  await expect(page.getByTestId('environment-panel')).toBeVisible();
});

test('keeps a docked environment panel open when opening a fleet sub-session row', async ({
  page,
}, testInfo) => {
  await mountFleetSession(page, testInfo, {
    subSessions: launches,
    viewport: { width: 1800, height: 1000 },
  });

  const sessionChip = page
    .getByTestId('composer-task-chips')
    .locator('button[data-kind="session"][data-fleet="true"]');
  await sessionChip.click();
  await page.getByTestId('composer-fleet-open-panel').click();

  const panel = page.getByTestId('environment-panel');
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute('data-floating', 'false');

  await sessionChip.click();
  const list = page.getByTestId('composer-task-list');
  await expect(list).toBeVisible();
  await list.getByTestId('composer-task-open').first().click();

  await expect(list).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute('data-floating', 'true');
  await expect(panel).toContainText('Sub-sessions');
});

test('keeps mobile top area clear and expands sub-session fleet popover cleanly on 390px viewport', async ({
  page,
}, testInfo) => {
  const evidenceOut = process.env['SUB_SESSION_FLEET_EVIDENCE_DIR'];
  const now = Date.now();
  const tenLaunches: DaemonSessionSubSessionTaskStatus[] = [
    ...Array.from({ length: 5 }, (_, index) =>
      launch({
        id: `slice-run-${index + 1}`,
        sessionId: `slice-run-${index + 1}`,
        label: `Slice S${index + 1} implementation`,
        status: 'running',
        workspaceCwd:
          index === 1 ? '/tmp/qwen-other-repo' : '/tmp/qwen-web-shell-e2e',
        daemonLink: index === 4 ? 'devbox' : undefined,
        startTime: now - (index + 1) * 45_000,
        runtimeMs: (index + 1) * 45_000,
      }),
    ),
    ...Array.from({ length: 5 }, (_, index) =>
      launch({
        id: `slice-cancel-${index + 1}`,
        sessionId: `slice-cancel-${index + 1}`,
        label: `Old attempt ${index + 1}`,
        status: 'cancelled',
        endTime: now - 120_000,
      }),
    ),
  ];
  const shell: DaemonSessionShellTaskStatus = {
    kind: 'shell',
    id: 'shell-watch',
    label: 'npm run test:watch',
    description: 'npm run test:watch',
    command: 'npm run test:watch',
    cwd: '/tmp/qwen-web-shell-e2e',
    status: 'running',
    startTime: now - 25_000,
    runtimeMs: 25_000,
  };

  await mountFleetSession(page, testInfo, {
    subSessions: tenLaunches,
    tasks: [shell],
    viewport: { width: 390, height: 844 },
    theme: 'light',
  });

  await expect(page.getByTestId('sub-session-fleet-banner')).toHaveCount(0);

  const chips = page.getByTestId('composer-task-chips');
  const sessionChip = chips.locator(
    'button[data-kind="session"][data-fleet="true"]',
  );
  await expect(sessionChip).toBeVisible();
  await expect(sessionChip).toHaveText('5 sub-sessions (0/10)');
  const shellChip = chips.locator('button[data-kind="shell"]');
  await expect(shellChip).toContainText('1 shell');
  await expect(shellChip).toContainText('npm run test:watch');

  if (evidenceOut) {
    mkdirSync(evidenceOut, { recursive: true });
    await page.screenshot({
      path: resolve(evidenceOut, 'after-mobile-collapsed.png'),
    });
  }

  await sessionChip.click();
  const list = page.getByTestId('composer-task-list');
  await expect(list).toBeVisible();
  await expect(list).toContainText('Sub-session fleet (0/10)');

  const overflow = await list.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);

  const rowGeometry = await list.evaluate((el) => {
    const rows = Array.from(
      el.querySelectorAll<HTMLElement>('[data-testid="composer-task-row"]'),
    );
    return rows.map((row) => {
      const r = row.getBoundingClientRect();
      const open = row
        .querySelector<HTMLElement>('[data-testid="composer-task-open"]')
        ?.getBoundingClientRect();
      const stop = row
        .querySelector<HTMLElement>('[data-testid="composer-fleet-stop"]')
        ?.getBoundingClientRect();
      return {
        top: r.top,
        bottom: r.bottom,
        openTop: open?.top ?? null,
        stopTop: stop?.top ?? null,
        stopBottom: stop?.bottom ?? null,
      };
    });
  });
  for (let i = 1; i < rowGeometry.length; i += 1) {
    expect(rowGeometry[i]!.top).toBeGreaterThanOrEqual(
      rowGeometry[i - 1]!.bottom - 1,
    );
  }
  for (const row of rowGeometry) {
    if (row.stopTop !== null && row.openTop !== null) {
      expect(Math.abs(row.stopTop - row.openTop)).toBeLessThan(8);
      expect(row.stopBottom!).toBeLessThanOrEqual(row.bottom + 1);
    }
  }

  if (evidenceOut) {
    await page.screenshot({
      path: resolve(evidenceOut, 'after-mobile-expanded.png'),
    });
  }
});
