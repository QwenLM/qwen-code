import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  DaemonSessionShellTaskStatus,
  DaemonSessionSubSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import { test, expect, type Page, type TestInfo } from './utils/test';
import { installManagedSend } from './utils/managed-send-fixture';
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
  await expect(
    panel
      .getByTestId('sub-session-fleet-row')
      .filter({ hasText: 'Summarize the release notes' }),
  ).toContainText('Ended');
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
        openBottom: open?.bottom ?? null,
        openLeft: open?.left ?? null,
        openRight: open?.right ?? null,
        stopTop: stop?.top ?? null,
        stopBottom: stop?.bottom ?? null,
        stopLeft: stop?.left ?? null,
        stopRight: stop?.right ?? null,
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
      expect(row.stopBottom!).toBeLessThanOrEqual(row.bottom + 1);
      const overlap = !(
        row.openRight! <= row.stopLeft! + 1 ||
        row.stopRight! <= row.openLeft! + 1 ||
        row.openBottom! <= row.stopTop! + 1 ||
        row.stopBottom! <= row.openTop! + 1
      );
      expect(overlap).toBe(false);
    }
  }

  if (evidenceOut) {
    await page.screenshot({
      path: resolve(evidenceOut, 'after-mobile-expanded.png'),
    });
  }
});

test('keeps task names visible and clear of status and acknowledge controls on narrow viewports @smoke', async ({
  page,
}, testInfo) => {
  const now = Date.now();
  const subSessions = [
    launch({
      id: 'compile',
      sessionId: 'child-compile',
      label: 'Compile parser',
      status: 'failed',
      lostContact: true,
      daemonLink: 'production-stage',
      endTime: now - 10_000,
    }),
    launch({
      id: 'unit',
      sessionId: 'child-unit',
      label: 'Run unit tests',
      status: 'failed',
      lostContact: true,
      daemonLink: 'production-stage',
      endTime: now - 5_000,
    }),
  ];
  await mountFleetSession(page, testInfo, {
    subSessions,
    viewport: { width: 390, height: 844 },
    theme: 'light',
  });

  const chip = page
    .getByTestId('composer-task-chips')
    .locator('button[data-kind="session"][data-fleet="true"]');
  await expect(chip).toBeVisible();
  await chip.click();
  const list = page.getByTestId('composer-task-list');
  await expect(list).toBeVisible();
  await expect(list).toContainText('Status unknown');
  await expect(list).toContainText('Started');
  await expect(list).not.toContainText('Ended');
  for (const task of subSessions) {
    const row = list
      .getByTestId('composer-task-row')
      .filter({ hasText: task.label });
    await expect(row.locator('time')).toHaveAttribute(
      'datetime',
      new Date(task.startTime).toISOString(),
    );
  }

  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 });
    const rows = await list.evaluate((el) =>
      Array.from(
        el.querySelectorAll<HTMLElement>('[data-testid="composer-task-row"]'),
      ).map((row) => {
        const box = (node: Element | null | undefined) => {
          if (!node) return null;
          const rect = node.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          };
        };
        const label = row.querySelector<HTMLElement>(
          '[title="Compile parser"], [title="Run unit tests"]',
        );
        const status = Array.from(
          row.querySelectorAll<HTMLElement>('span'),
        ).find((span) => span.textContent === 'Status unknown');
        const ack = Array.from(
          row.querySelectorAll<HTMLButtonElement>('button'),
        ).find((button) => button.textContent === 'Acknowledge');
        return {
          labelText: label?.textContent ?? '',
          label: box(label),
          labelScrollWidth: label?.scrollWidth ?? 0,
          labelClientWidth: label?.clientWidth ?? 0,
          status: box(status),
          ack: box(ack),
          row: box(row),
        };
      }),
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.labelText).sort()).toEqual([
      'Compile parser',
      'Run unit tests',
    ]);
    const overflow = await list.evaluate(
      (el) => el.scrollWidth - el.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
    for (const row of rows) {
      expect(row.label?.width ?? 0).toBeGreaterThanOrEqual(48);
      expect(row.labelScrollWidth).toBeLessThanOrEqual(
        row.labelClientWidth + 1,
      );
      expect(row.status).not.toBeNull();
      expect(row.ack).not.toBeNull();
      const noOverlap = (
        a: NonNullable<typeof row.label>,
        b: NonNullable<typeof row.label>,
      ) =>
        a.right <= b.left + 1 ||
        b.right <= a.left + 1 ||
        a.bottom <= b.top + 1 ||
        b.bottom <= a.top + 1;
      expect(noOverlap(row.label!, row.status!)).toBe(true);
      expect(noOverlap(row.status!, row.ack!)).toBe(true);
      expect(row.label!.bottom).toBeLessThanOrEqual(row.row!.bottom + 1);
      expect(row.status!.bottom).toBeLessThanOrEqual(row.row!.bottom + 1);
      expect(row.ack!.right).toBeLessThanOrEqual(row.row!.right + 1);
    }
  }
});

test.describe('same-name tasks on narrow touch screens', () => {
  test.use({ isMobile: true, hasTouch: true });

  const prefix = 'a'.repeat(63);
  for (const sources of [
    ['prod', 'preview'],
    ['production-us-east', 'production-us-west'],
    [`${prefix}1`, `${prefix}2`],
  ]) {
    test(`keeps sources distinguishable for ${sources[0]}`, async ({
      page,
    }, testInfo) => {
      const label = 'Verify deployment and run smoke tests';
      const subSessions = sources.map((daemonLink, index) =>
        launch({
          id: `deploy-${index}`,
          sessionId: `child-${index}`,
          label,
          status: 'failed',
          lostContact: true,
          daemonLink,
          endTime: Date.now() - 5_000,
        }),
      );
      await mountFleetSession(page, testInfo, {
        subSessions,
        viewport: { width: 390, height: 844 },
        theme: 'light',
      });

      await page.locator('button[data-fleet="true"]').tap();
      const list = page.getByTestId('composer-task-list');
      await expect(list.getByTestId('composer-task-row')).toHaveCount(2);
      const acknowledge = (index: number) =>
        list.getByRole('button', {
          name: `Acknowledge · ${label} · ${sources[index]} · deploy-${index}`,
          exact: true,
        });

      for (const width of [390, 360]) {
        await page.setViewportSize({ width, height: 844 });
        expect(
          await list.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
        for (const [index, source] of sources.entries()) {
          const row = list.locator(`[data-session-id="child-${index}"]`);
          const name = row.getByText(label, { exact: true });
          const badge = row.getByText(source, { exact: true });
          const status = row.getByText('Status unknown', { exact: true });
          const ack = acknowledge(index);
          for (const text of [name, badge]) {
            await expect(text).toBeVisible();
            expect(
              await text.evaluate((el) => el.scrollWidth - el.clientWidth),
            ).toBeLessThanOrEqual(1);
          }

          const bounds = (el: Element) => {
            const { left, right, top, bottom, width } =
              el.getBoundingClientRect();
            return { left, right, top, bottom, width };
          };
          const task = await name.evaluate(bounds);
          const location = await badge.evaluate(bounds);
          const state = await status.evaluate(bounds);
          const action = await ack.evaluate(bounds);
          const container = await row.evaluate(bounds);
          expect(task.width).toBeGreaterThanOrEqual(48);
          expect(location.width).toBeGreaterThan(20);
          const controls = [task, location, state, action];
          for (const [i, a] of controls.entries()) {
            expect(a.right).toBeLessThanOrEqual(container.right + 1);
            expect(a.bottom).toBeLessThanOrEqual(container.bottom + 1);
            for (const b of controls.slice(i + 1)) {
              expect(
                a.right <= b.left + 1 ||
                  b.right <= a.left + 1 ||
                  a.bottom <= b.top + 1 ||
                  b.bottom <= a.top + 1,
              ).toBe(true);
            }
          }
        }
      }
      await acknowledge(1).tap();
      await expect(acknowledge(1)).toHaveCount(0);
      await expect(acknowledge(0)).toBeVisible();
    });
  }
});

test('keeps the status icon with a very long task label on narrow viewports', async ({
  page,
}, testInfo) => {
  const now = Date.now();
  const label =
    'Verify the deployment pipeline and run every smoke test against the production and preview clusters';
  await mountFleetSession(page, testInfo, {
    subSessions: [
      launch({
        id: 'long-label',
        sessionId: 'child-long-label',
        label,
        status: 'failed',
        lostContact: true,
        daemonLink: 'prod',
        endTime: now - 5_000,
      }),
    ],
    viewport: { width: 360, height: 844 },
    theme: 'light',
  });

  const chip = page
    .getByTestId('composer-task-chips')
    .locator('button[data-kind="session"][data-fleet="true"]');
  await expect(chip).toBeVisible();
  await chip.click();
  const row = page
    .getByTestId('composer-task-list')
    .locator(
      '[data-testid="composer-task-row"][data-session-id="child-long-label"]',
    );
  await expect(row).toBeVisible();
  const geometry = await row.evaluate((el, labelText) => {
    const open = el.querySelector<HTMLElement>(
      '[data-testid="composer-task-open"]',
    )!;
    const icon = open.querySelector<SVGElement>('svg')!;
    const label = open.querySelector<HTMLElement>(`[title="${labelText}"]`)!;
    const box = (node: Element) => {
      const rect = node.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    };
    return {
      icon: box(icon),
      label: box(label),
      labelScrollWidth: label.scrollWidth,
      labelClientWidth: label.clientWidth,
      open: box(open),
      row: box(el),
    };
  }, label);
  expect(geometry.icon.top).toBeLessThan(geometry.label.bottom - 1);
  expect(geometry.icon.bottom).toBeGreaterThan(geometry.label.top + 1);
  expect(geometry.icon.right).toBeLessThanOrEqual(geometry.label.left + 1);
  expect(geometry.label.width).toBeGreaterThanOrEqual(48);
  expect(geometry.labelScrollWidth).toBeGreaterThan(geometry.labelClientWidth);
  expect(geometry.open.right).toBeLessThanOrEqual(geometry.row.right + 1);
});

async function openManagedPicker(page: Page, info: TestInfo, legacy = false) {
  const { scenario, daemon } = await installManagedSend(
    page,
    info,
    legacy ? 'legacy' : 'current',
  );
  const target = {
    workspaceId: 'docs-west',
    displayName: 'Editorial Workspace for Quarterly Release Notes',
    state: 'active',
    canCreateSession: true,
    defaultCwdRelative: '.',
  };
  const sibling = { ...target, workspaceId: 'docs-east' };
  const child = launch({
    id: 'ms-child:mt-1',
    sessionId: 'ms-child',
    managedWorkspaceId: target.workspaceId,
    managedWorkspaceDisplayName: target.displayName,
    managedTurnId: 'mt-1',
    workspaceCwd: `managed:${target.workspaceId}`,
    byPerson: true,
    label: 'Review release notes',
  });
  const traffic = {
    sends: [] as unknown[],
    prompts: [] as string[],
    westPages: 0,
  };
  await page.route('**/api/agent/web-shell/v1/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/workspaces/query')) {
      const west = request.postDataJSON().cursor === 'second';
      if (west) traffic.westPages++;
      return route.fulfill({
        json: {
          data: west ? [target] : [sibling],
          defaultWorkspace: sibling,
          hasMore: !west,
          nextCursor: west ? undefined : 'second',
          capabilities: { workspaceBinding: true },
        },
      });
    }
    if (path.endsWith('/sessions/get')) {
      return route.fulfill({
        json: {
          sessionId: request.postDataJSON().sessionId,
          title: 'West review session',
          workspace: { workspaceId: target.workspaceId, cwdRelative: '.' },
          status: 'active',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          lastSequence: 0,
        },
      });
    }
    return route.fulfill({
      json: { data: [], items: [], events: [], hasMore: false },
    });
  });
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/prompt')) traffic.prompts.push(path);
    if (path.endsWith('/sub-sessions'))
      traffic.sends.push(request.postDataJSON());
  });
  const parent = `/session/${scenario.sessionId}`;
  await page.route(`**${parent}/sub-sessions`, (route) =>
    route.fulfill({
      status: 202,
      json: {
        sessionId: child.sessionId,
        managedWorkspaceId: target.workspaceId,
      },
    }),
  );
  await page.route(
    (url) =>
      url.pathname.endsWith(`${parent}/tasks`) &&
      url.searchParams.get('includeSubSessions') === 'true' &&
      url.searchParams.get('includeManagedSubSessions') === 'true',
    (route) =>
      route.fulfill({
        json: {
          v: 1,
          sessionId: scenario.sessionId,
          now: Date.now(),
          tasks: [],
          subSessions: traffic.sends.length ? [child] : [],
        },
      }),
  );
  await page.goto(
    `${parent}?theme=${info.project.name === 'chromium' ? 'dark' : 'light'}`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 2 }),
  );
  const editor = page.locator(
    '[data-web-shell-composer-editor] .cm-content:visible, textarea[data-web-shell-composer-editor]:visible',
  );
  await editor.click();
  await page.keyboard.insertText('/send --workspace ');
  const options = page
    .locator('[data-web-shell-slash-menu] [role="option"]')
    .filter({ hasText: 'Editorial' });
  const expectNoSend = async () => {
    await page.waitForTimeout(500);
    expect(traffic.sends).toEqual([]);
    expect(traffic.prompts).toEqual([]);
  };
  return { editor, options, traffic, target, parent, expectNoSend };
}

test('Managed workspace selection sends once and opens the child from parent tasks @smoke', async ({
  page,
}, info) => {
  const { editor, options, traffic, parent, expectNoSend } =
    await openManagedPicker(page, info);
  await expect(options).toHaveCount(2);
  await expect(options.filter({ hasText: 'docs-east' })).toBeVisible();
  await expect(options.filter({ hasText: 'docs-west' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('managed-picker.png') });
  await page.keyboard.insertText('Edit');
  await expect(options).toHaveCount(2);
  await editor.press('Escape');
  await expect(options).toHaveCount(0);
  await expect(editor).toHaveText('/send --workspace Edit');
  for (let i = 0; i < 4; i++) await editor.press('Backspace');
  await page.keyboard.insertText('docs-west');
  await expect(options).toHaveCount(1);
  await expect(options).toContainText('docs-west');
  await editor.press('Enter');
  await expect(editor).toHaveText('/send --workspace managed:docs-west');
  await expectNoSend();
  await page.keyboard.insertText('Review release notes');
  const before = traffic.westPages;
  await editor.press('Enter');
  await editor.press('Enter');
  await expect(editor).not.toContainText('Review release notes');
  await page.waitForTimeout(500);
  expect(traffic.westPages).toBeGreaterThan(before);
  expect(traffic.sends).toEqual([
    {
      workspace: 'managed:docs-west',
      prompt: 'Review release notes',
      managedSubSessionBinding: 'current',
    },
  ]);
  expect(traffic.prompts).toEqual([]);
  expect(new URL(page.url()).pathname).toBe(parent);
  await expect(
    page.getByTestId('chat-header-environment-activity'),
  ).toBeVisible();
  await page.locator('[data-web-shell-environment-toggle]').click();
  const row = page
    .getByTestId('environment-sub-session')
    .filter({ hasText: 'Review release notes' });
  const location = row.getByTestId('environment-sub-session-location');
  await expect(location).toContainText('docs-west');
  expect(
    await location.evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
  await page.screenshot({ path: info.outputPath('managed-parent.png') });
  const opened = page.waitForRequest(
    (request) =>
      request.url().endsWith('/sessions/get') &&
      request.postDataJSON().sessionId === 'ms-child',
  );
  await row.click();
  await opened;
  await expect(page).toHaveURL(/managedSession=ms-child(?:&|$)/);
});

test('Managed results keep the keyboard highlight on the same workspace', async ({
  page,
}, info) => {
  const workspaces = [
    {
      id: 'alpha',
      displayName: 'Alpha',
      cwd: '/work/alpha',
      trusted: true,
      primary: true,
    },
    {
      id: 'beta',
      displayName: 'Beta',
      cwd: '/work/beta',
      trusted: true,
      primary: false,
    },
  ];
  const { scenario, daemon } = await installManagedSend(page, info, 'current', {
    workspaces,
  });
  const target = {
    workspaceId: 'docs-west',
    displayName: 'Editorial',
    state: 'active',
    canCreateSession: true,
    defaultCwdRelative: '.',
  };
  const sibling = { ...target, workspaceId: 'docs-east' };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/api/agent/web-shell/v1/**/workspaces/query',
    async (route) => {
      await gate;
      return route.fulfill({
        json: {
          data: [sibling, target],
          defaultWorkspace: sibling,
          hasMore: false,
          capabilities: { workspaceBinding: true },
        },
      });
    },
  );
  const parent = `/session/${scenario.sessionId}`;
  await page.goto(`${parent}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 2 }),
  );
  const editor = page.locator(
    '[data-web-shell-composer-editor] .cm-content:visible, textarea[data-web-shell-composer-editor]:visible',
  );
  await editor.click();
  await page.keyboard.insertText('/send --workspace ');
  const options = page.locator('[data-web-shell-slash-menu] [role="option"]');
  await expect(options).toHaveCount(3);
  await page.keyboard.press('ArrowDown');
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
  release();
  await expect(options).toHaveCount(4);
  await expect(
    page.locator(
      '[data-web-shell-slash-menu] [role="option"][aria-selected="true"]',
    ),
  ).toContainText('Beta');
  await editor.press('Enter');
  await expect(editor).toHaveText('/send --workspace Beta ');
});

test.describe('Managed narrow picker', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('Managed touch selection rechecks expired creation permission @smoke', async ({
    page,
  }, info) => {
    const { editor, options, traffic, target, expectNoSend } =
      await openManagedPicker(page, info);
    await expect(options).toHaveCount(2);
    const west = options.filter({ hasText: 'docs-west' });
    await expect(west).toBeInViewport({ ratio: 1 });
    for (const id of ['docs-east', 'docs-west']) {
      const option = options.filter({ hasText: id }).first();
      expect(
        await option.evaluate((el, needle) => {
          const labels = [
            ...el.querySelectorAll<HTMLElement>('[class*="slashCommand"]'),
          ].filter((node) => node.textContent?.includes(needle));
          return labels.some((node) => node.scrollWidth <= node.clientWidth);
        }, id),
      ).toBe(true);
    }
    await page.screenshot({ path: info.outputPath('managed-touch.png') });
    await west.tap();
    await expect(editor).toHaveValue('/send --workspace managed:docs-west ');
    await expectNoSend();
    await editor.press('End');
    await page.keyboard.insertText('Review release notes');
    target.canCreateSession = false;
    const before = traffic.westPages;
    await page.getByRole('button', { name: 'Send message', exact: true }).tap();
    await expect.poll(() => traffic.westPages).toBeGreaterThan(before);
    await expectNoSend();
    await expect(editor).toHaveValue(
      '/send --workspace managed:docs-west Review release notes',
    );
  });
});

test('Managed selectors stay unsent on a legacy daemon @smoke', async ({
  page,
}, info) => {
  const { editor, options, expectNoSend } = await openManagedPicker(
    page,
    info,
    true,
  );
  await expectNoSend();
  await expect(options).toHaveCount(0);
  await page.keyboard.insertText('managed:docs-west Review release notes');
  await editor.press('Enter');
  await expectNoSend();
  await expect(editor).toHaveText(
    '/send --workspace managed:docs-west Review release notes',
  );
});
