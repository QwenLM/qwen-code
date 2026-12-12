import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

for (const mobile of [false, true]) {
  test.describe(mobile ? 'narrow touch' : 'desktop', () => {
    test.use({
      hasTouch: mobile,
      isMobile: mobile,
      viewport: { width: mobile ? 320 : 1280, height: 720 },
    });
    test('shows human requests alongside failing checks without hover', async ({
      page,
      baseURL,
    }, testInfo) => {
      const sessionId = 'watch-visibility';
      const workspaceCwd = '/tmp/session-watch';
      const observedAt = new Date().toISOString();
      const url = 'https://github.com/example/repo/pull/12345';
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessionId,
        displayName: 'Watch visibility',
        sessions: [
          {
            sessionId,
            workspaceCwd,
            displayName: 'Watch visibility',
            clientCount: 1,
            hasActivePrompt: false,
            updatedAt: observedAt,
            prs: [
              {
                number: 12345,
                url,
                state: 'open',
                activity: {
                  observedAt,
                  commentsObservedAt: observedAt,
                  headSha: 'a'.repeat(40),
                  checks: 'failing',
                  failingChecks: ['CI'],
                  reviewDecision: 'changes_requested',
                },
              },
            ],
          },
        ],
        capabilities: {
          features: [
            'session_events',
            'session_source_metadata',
            'workspace_session_live_state',
            'workspace_session_metadata',
            'workspace_qualified_rest_core',
            'autofix_pr_watches',
          ],
        },
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(baseURL),
      });
      await page.route('**/autofix-pr/watches', (route) =>
        route.fulfill({
          json: {
            available: true,
            root: workspaceCwd,
            watches: [
              {
                pr: 12345,
                repo: 'example/repo',
                host: 'github.com',
                url,
                session: sessionId,
                stopped: null,
                ended: null,
                checkedRecently: true,
                lastCheck: observedAt,
                watch: { every: 2, reply: true, instructions: '' },
                needsHuman: [1, 2].map((n) => ({
                  sha: 'a'.repeat(40),
                  at: observedAt,
                  text: `Question ${n}`,
                })),
                fix: null,
              },
            ],
          },
        }),
      );
      await page.goto(`/session/${sessionId}?lang=en`);
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId,
          replayedCount: scenario.events.length,
        }),
      );
      const summary = page.locator('[data-web-shell-session-pr-summary]');
      const marker = '[data-autofix-pr-badge-state="needsHuman"]';
      if (!mobile) {
        const row = page.locator(`[data-web-shell-pr-badge] ${marker}`).first();
        await expect(row).toBeVisible();
        await expect(row).toContainText('2');
      } else {
        const title = page
          .getByTestId('chat-context-header')
          .locator('[class*="primaryContent"]');
        expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(30);
      }
      await expect(summary.locator(marker)).toHaveText(
        mobile ? '2' : 'Human 2',
      );
      await expect(summary.locator(`${marker} svg`)).toBeVisible();
      await expect(summary).toHaveAccessibleName(/Needs you \(2\)/);
      await expect(summary).toHaveAccessibleName(/CI/i);
      if (mobile)
        await expect(summary.locator('[data-pr-attention-dot]')).toBeVisible();
      for (const target of [
        summary,
        summary.locator(`${marker} span`),
        page.getByTestId('chat-context-header'),
      ]) {
        await expect(target).toBeInViewport({ ratio: 1 });
        expect(
          await target.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
      }
      await page.screenshot({ path: testInfo.outputPath('watch.png') });
      await summary.click();
      await expect(summary).toHaveAttribute('aria-expanded', 'true');
    });
  });
}
