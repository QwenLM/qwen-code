import { expect, test } from '@playwright/test';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/session-pr-header-desktop';

test('shows current PR status in the ordinary conversation header and refreshes details @smoke', async ({
  page,
}, testInfo) => {
  const observedAt = new Date().toISOString();
  const prs: DaemonSessionPrInfo[] = [
    {
      number: 100,
      url: 'https://github.com/example/repo/pull/100',
      state: 'closed',
    },
    {
      number: 200,
      url: 'https://github.com/example/repo/pull/200',
      state: 'open',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'b'.repeat(40),
        mergeable: 'conflicting',
        checks: 'failing',
        failingChecks: ['CI / unit', 'CI / lint'],
        reviewDecision: 'changes_requested',
      },
    },
  ];
  const sessionId = 'session-pr-header-desktop';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId,
    displayName: 'Desktop session PR status',
    sessions: [
      {
        sessionId,
        displayName: 'Desktop session PR status',
        workspaceCwd,
        clientCount: 1,
        hasActivePrompt: false,
        updatedAt: observedAt,
        prs,
      },
    ],
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let statusRequestCount = 0;
  page.on('request', (request) => {
    if (
      request.method() === 'GET' &&
      new URL(request.url()).pathname === `/session/${sessionId}/status`
    ) {
      statusRequestCount += 1;
    }
  });
  let failStatusRequests = false;
  await page.route(`**/session/${sessionId}/status*`, async (route) => {
    if (!failStatusRequests) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Injected refresh-only failure' }),
    });
  });
  await page.goto(`/session/${sessionId}?lang=en`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId,
      replayedCount: scenario.events.length,
    }),
  );

  const summary = page.locator('[data-web-shell-session-pr-summary]');
  await expect(summary).toBeVisible();
  await expect(summary).toContainText('#200 +1');
  await expect(summary).toContainText('Merge conflict');
  const primaryLabel = summary.locator('[data-pr-summary-status]');
  await expect(primaryLabel).toBeVisible();
  expect(
    await primaryLabel.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true);
  expect(await summary.evaluate((element) => element.tagName)).toBe('BUTTON');
  await expect(page.getByTestId('chat-context-header')).toContainText(
    'Desktop session PR status',
  );
  const statusRequestsBefore = statusRequestCount;

  failStatusRequests = true;
  const failedRefresh = page.waitForResponse(
    (response) =>
      response.url().includes(`/session/${sessionId}/status`) &&
      response.status() === 503,
  );
  await summary.click();
  await failedRefresh;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  failStatusRequests = false;

  const details = page.locator('[data-web-shell-session-details-content]');
  await expect(details).toBeVisible();
  await expect(
    details.locator('[data-web-shell-session-pr-group]'),
  ).toHaveCount(2);
  expect(
    await details
      .locator('[data-web-shell-session-pr-group]')
      .evaluateAll((groups) =>
        groups.map((group) =>
          group.getAttribute('data-web-shell-session-pr-group'),
        ),
      ),
  ).toEqual(['200', '100']);
  await expect(details).toContainText('CI failing (2)');
  await expect(details).toContainText('CI / unit, CI / lint');
  await expect(details).toContainText('Changes requested');
  await expect(
    page.locator('[data-web-shell-session-action-sheet]'),
  ).toHaveCount(0);
  await expect.poll(() => statusRequestCount).toBe(statusRequestsBefore + 1);
  const desktopScreenshot = testInfo.outputPath('desktop-pr-status.png');
  await page.screenshot({ path: desktopScreenshot });
  await testInfo.attach('desktop-pr-status', {
    path: desktopScreenshot,
    contentType: 'image/png',
  });

  await summary.click();
  await expect(details).toHaveCount(0);
  await summary.click();
  await expect(details).toBeVisible();
  await expect.poll(() => statusRequestCount).toBe(statusRequestsBefore + 2);
});
