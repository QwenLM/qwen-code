import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const mobile of [false, true]) {
  test.describe(mobile ? 'touch' : 'desktop', () => {
    test.use({
      isMobile: mobile,
      hasTouch: mobile,
      viewport: mobile
        ? { width: 390, height: 844 }
        : { width: 1280, height: 800 },
    });
    test('status actions open PR details without sending', async ({
      page,
    }, info) => {
      const sessionId = 's4-session';
      const workspaceCwd = '/tmp/s4-session';
      const observedAt = new Date().toISOString();
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessionId,
        capabilities: {
          features: [
            'session_events',
            'session_source_metadata',
            'workspace_settings',
            'workspace_session_live_state',
            'workspace_session_metadata',
            'workspace_qualified_rest_core',
            'session_sub_session_send',
          ],
        },
        displayName: 'S4 session',
        events: [
          userTextEvent('Check delivery', { id: 1, sessionId }),
          assistantTextEvent('Delivery checked.', { id: 2, sessionId }),
        ],
        sessions: [
          {
            sessionId,
            workspaceCwd,
            displayName: 'S4 session',
            clientCount: 1,
            hasActivePrompt: false,
            updatedAt: observedAt,
            prs: [
              {
                number: 42,
                role: 'review',
                url: 'https://github.com/example/repo/pull/42',
                state: 'open',
                activity: {
                  observedAt,
                  commentsObservedAt: observedAt,
                  headSha: 'a'.repeat(40),
                  unresolvedReviewThreads: 2,
                  checks: 'failing',
                  failingChecks: ['Linux build'],
                },
              },
            ],
          },
        ],
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(info.project.use.baseURL),
      });
      await page.route(
        (url) =>
          url.pathname.endsWith(`/session/${sessionId}/tasks`) &&
          url.searchParams.get('includeSubSessions') === 'true',
        (route) =>
          route.fulfill({
            json: {
              v: 1,
              sessionId,
              now: Date.now(),
              tasks: [],
              subSessions: [
                {
                  kind: 'session',
                  id: 'one',
                  sessionId: 'child',
                  workspaceCwd,
                  label: 'Release notes',
                  status: 'completed',
                  startTime: Date.now() - 1000,
                  endTime: Date.now(),
                  runtimeMs: 1000,
                  byPerson: false,
                },
              ],
            },
          }),
      );
      const prompts: string[] = [];
      page.on('request', (r) => {
        if (r.method() === 'POST' && r.url().includes('/prompt'))
          prompts.push(r.url());
      });
      await page.goto(`/session/${sessionId}?lang=en`);
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({ sessionId, replayedCount: 2 }),
      );
      await expect(
        page.getByText('Delivery checked.', { exact: false }).first(),
      ).toBeVisible();
      const group = page.getByRole('group', { name: 'From session status' });
      await expect(group).toBeVisible();
      const button = group.getByRole('button', {
        name: 'View unresolved reviews · #42',
      });
      await expect(button).toBeInViewport();
      await page.screenshot({ path: info.outputPath('actions.png') });
      if (mobile) await button.tap();
      else await button.click();
      await expect(page.getByRole('dialog')).toContainText('#42');
      await page.keyboard.press('Escape');
      const draft = group.getByRole('button', {
        name: 'Insert draft: summarize results',
      });
      if (mobile) await draft.tap();
      else await draft.click();
      const editor = page
        .locator('[data-web-shell-composer-editor]:visible')
        .first();
      await expect
        .poll(() =>
          editor.evaluate((el) =>
            el instanceof HTMLTextAreaElement ? el.value : el.textContent,
          ),
        )
        .toContain('Summarize the completed subtasks');
      await group
        .getByRole('button', { name: 'Dismiss status suggestions' })
        .click();
      await expect(group).toHaveCount(0);
      expect(prompts).toEqual([]);
    });
  });
}
