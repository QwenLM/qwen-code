import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { test, expect, type Page, type TestInfo } from './utils/test';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test.use({ viewport: { width: 1280, height: 820 } });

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
  launch(),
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
  await expect(panel).toContainText('Needs your answer');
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
  await expect(panel).toContainText('等你回答');
  await expect(panel.getByTestId('environment-sub-session')).toHaveCount(5);

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await panel.screenshot({ path: resolve(EVIDENCE_DIR, 'panel-zh-CN.png') });
});
