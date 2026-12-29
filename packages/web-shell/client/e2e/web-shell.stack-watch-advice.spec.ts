/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const FEATURES = [
  'session_events',
  'permission_vote',
  'session_permission_vote',
  'session_scope_override',
  'session_source_metadata',
  'workspace_settings',
  'workspace_voice',
  'scheduled_task_gate',
  'autofix_pr_watches',
];

const CWD = '/workspace/acme-widgets';

function setPrs(
  session: DaemonSessionSummary,
  prs: Array<Record<string, unknown>>,
): void {
  session.prs = prs as unknown as DaemonSessionSummary['prs'];
}

function pr(
  number: number,
  activity: Record<string, unknown>,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number,
    url: `https://github.com/acme/widgets/pull/${number}`,
    state: 'open',
    source: 'create',
    activity,
    ...over,
  };
}

function activity(mergeable: string, observedAt: string) {
  return { observedAt, mergeable, checks: 'passing' };
}

function watch(sessionId: string, now: string) {
  return {
    pr: 42,
    repo: 'acme/widgets',
    host: 'github.com',
    url: 'https://github.com/acme/widgets/pull/42',
    headRefName: 'feat/stack',
    headSha: 'a'.repeat(40),
    pushes: 1,
    maxPushes: 10,
    session: sessionId,
    preparedAt: now,
    lastCheck: now,
    checkedRecently: true,
    lastRound: null,
    stopped: null,
    watch: {
      every: 2,
      reply: true,
      instructions: '',
      task: 'feedc0ffee12',
    },
    ended: null,
    needsHuman: [],
    worktreeExists: true,
    fix: null,
  };
}

function task(sessionId: string) {
  return {
    id: 'watch-task',
    name: null,
    cron: '*/2 * * * *',
    prompt: 'Run /autofix-pr tick acme/widgets#42 --task feedc0ffee12',
    gate: '"${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot 42 --gate --repo acme/widgets --host github.com --session web-shell-e2e-session --task feedc0ffee12',
    gateStatus: {
      lastAt: Date.now() - 60_000,
      lastOutcome: 'quiet',
      quietSinceDelivery: 4,
      lastDeliveredAt: Date.now() - 9 * 60_000,
      consecutiveFailures: 0,
    },
    recurring: true,
    enabled: true,
    createdAt: Date.now() - 3_600_000,
    lastFiredAt: Date.now() - 60_000,
    nextRunAt: Date.now() + 60_000,
    sessionId,
    sessionMode: 'persistent',
    modelServiceId: null,
    groupId: null,
    runs: [],
  };
}

async function setup(
  page: Page,
  testInfo: TestInfo,
): Promise<{
  scenario: WebShellDaemonScenario;
  daemon: MockDaemonController;
}> {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: CWD,
    capabilities: {
      features: FEATURES,
      workspaceCwd: CWD,
      workspaces: [
        {
          id: 'ws-main',
          cwd: CWD,
          displayName: 'acme/widgets',
          primary: true,
          trusted: true,
        },
      ],
    },
  });
  const now = new Date().toISOString();
  const stale = new Date(Date.now() - 11 * 60_000).toISOString();
  const primary = scenario.sessions[0]!;
  primary.displayName = 'Stack target';
  setPrs(primary, [
    pr(42, activity('conflicting', now), {
      dependsOnPrs: [
        { number: 41, url: 'https://github.com/acme/widgets/pull/41' },
      ],
    }),
    pr(41, activity('conflicting', now)),
    pr(61, activity('conflicting', now), { role: 'verify' }),
  ]);
  scenario.sessions.push(
    {
      sessionId: 'stack-upstream',
      workspaceCwd: CWD,
      displayName: 'Stack upstream',
      clientCount: 0,
      hasActivePrompt: false,
      prs: [
        pr(51, activity('conflicting', stale)),
      ] as unknown as DaemonSessionSummary['prs'],
    },
    {
      sessionId: 'stack-downstream',
      workspaceCwd: CWD,
      displayName: 'Stack downstream',
      clientCount: 0,
      hasActivePrompt: false,
      dependsOnSessionIds: ['stack-upstream'],
      prs: [
        pr(52, activity('conflicting', now)),
      ] as unknown as DaemonSessionSummary['prs'],
    },
  );
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const origin = new URL(String(testInfo.project.use.baseURL)).origin;
  await page.route(`${origin}/workspaces/*/pr-links`, (route) =>
    route.fulfill({ json: { links: [], partial: false } }),
  );
  await page.route(`${origin}/autofix-pr/fleet`, (route) =>
    route.fulfill({ status: 404, body: 'Cannot GET fleet' }),
  );
  await page.route(`${origin}/autofix-pr/watches`, (route) =>
    route.fulfill({
      json: {
        v: 1,
        available: true,
        root: CWD,
        now,
        watches: [watch(scenario.sessionId, now)],
      },
    }),
  );
  await page.route(`${origin}/scheduled-tasks`, (route) =>
    route.fulfill({
      json: { v: 1, tasks: [task(scenario.sessionId)] },
    }),
  );
  return { scenario, daemon };
}

async function openPrWatches(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
  width: number,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
  if (width < 600) {
    await page
      .getByRole('button', { name: 'Toggle menu', exact: true })
      .click();
    const trigger = page.locator('[data-web-shell-navigation-trigger]');
    if (await trigger.isVisible()) await trigger.click();
  }
  await page
    .getByRole('button', { name: /PR watches/ })
    .first()
    .click();
  await expect(page.getByTestId('pr-watches-page')).toBeVisible();
}

for (const width of [390, 1280]) {
  test.describe(`stack watch advice at ${width}px`, () => {
    test.use({ hasTouch: width === 390, isMobile: width === 390 });
    test('shows separate read-only conflict facts and never writes', async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      const { scenario, daemon } = await setup(page, testInfo);
      const writes: string[] = [];
      const postOpenWrites: string[] = [];
      let adviceInteractionStarted = false;
      page.on('request', (request) => {
        if (request.method() === 'GET') return;
        if (request.url().includes('/autofix-pr')) {
          writes.push(`${request.method()} ${request.url()}`);
        }
        if (adviceInteractionStarted) {
          postOpenWrites.push(`${request.method()} ${request.url()}`);
        }
      });
      await openPrWatches(page, scenario, daemon, width);
      adviceInteractionStarted = true;
      const pageRoot = page.getByTestId('pr-watches-page');
      const target = pageRoot.locator(
        '[data-pr-key="github.com/acme/widgets#42"]',
      );
      await expect(target).toBeVisible();
      await expect(target).toHaveAttribute('data-kind', 'watch');
      await target.getByTestId('watch-compact-toggle').click();
      const notice = target.getByTestId('stack-watch-advice');
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute(
        'data-stack-advice',
        'check-upstream',
      );
      await expect(notice).toContainText(
        'Upstream conflict: github.com/acme/widgets#41',
      );
      await expect(notice).toContainText('This PR conflict: conflicts');
      await expect(notice).toContainText('Check the upstream PR first');
      await expect(notice).toContainText('Read-only advice');
      await expect(notice).not.toContainText('wait-for-root');
      await page.screenshot({
        path: testInfo.outputPath(`stack-watch-advice-${width}.png`),
      });
      expect(
        await notice.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
      const box = await notice.boundingBox();
      expect(box?.width ?? 0).toBeGreaterThan(0);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width + 1);

      const downstream = pageRoot.locator(
        '[data-pr-key="github.com/acme/widgets#52"]',
      );
      await expect(downstream).toHaveAttribute('data-kind', 'catalog-only');
      await downstream.getByTestId('watch-compact-toggle').click();
      const staleNotice = downstream.getByTestId('stack-watch-advice');
      await expect(staleNotice).toContainText('Upstream conflict: unconfirmed');
      await expect(staleNotice).toContainText('This PR conflict: conflicts');
      await expect(staleNotice).toContainText('Inspect this PR independently');
      await expect(staleNotice).toHaveAttribute(
        'data-stack-advice',
        'inspect-current',
      );

      const verifyOnly = pageRoot.locator(
        '[data-pr-key="github.com/acme/widgets#61"]',
      );
      await verifyOnly.getByTestId('watch-compact-toggle').click();
      await expect(verifyOnly.getByTestId('stack-watch-advice')).toHaveCount(0);
      expect(writes).toEqual([]);
      expect(postOpenWrites).toEqual([]);
      expect(daemon.promptRequests()).toHaveLength(0);
    });
  });
}
