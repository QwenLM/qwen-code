import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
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
    test('intent chips open panels and reply suggestions fill drafts without sending', async ({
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
        workflowTasks: [
          {
            kind: 'shell',
            id: 'shell-task',
            command: 'npm run dev',
            cwd: workspaceCwd,
            label: 'Dev server',
            description: 'Dev server',
            status: 'running',
            startTime: Date.now() - 1000,
            runtimeMs: 1000,
          },
        ],
        events: [
          userTextEvent('Check delivery', { id: 1, sessionId }),
          toolCallEvent(
            'shell-call',
            'shell',
            { command: 'npm run dev', is_background: true },
            { id: 2 },
          ),
          assistantTextEvent('Delivery checked.', { id: 3, sessionId }),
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
                url: 'https://github.com/example/repo/pull/42',
                state: 'open',
                // An author's PR would show repair shortcuts instead of the review drawer.
                source: 'review',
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
        replayCompleteEvent({ sessionId, replayedCount: 3 }),
      );
      await expect(
        page.getByText('Delivery checked.', { exact: false }).first(),
      ).toBeVisible();
      const tasks = page.getByTestId('composer-task-chips');
      const toolbar = tasks.getByRole('toolbar');
      const shell = toolbar.locator('[data-kind="shell"]');
      await expect(shell).toBeVisible();
      const group = toolbar.locator('[data-web-shell-intent-chips]');
      await expect(group).toHaveAccessibleName('From session status');
      const transcript = page.locator('[data-web-shell-message-list]');
      const review = 'View unresolved reviews · #42';
      await expect(
        transcript.getByRole('button', { name: review }),
      ).toHaveCount(0);
      await daemon.sendEvent({
        v: 1,
        type: 'followup_suggestion',
        data: { sessionId, promptId: 'turn', suggestion: 'Run tests' },
      });
      const inline = page.locator(
        mobile
          ? '[data-web-shell-mobile-followup-accept]'
          : '.cm-followup-ghost',
      );
      await expect(inline).toHaveText('Run tests');
      const dismiss = tasks.getByRole('button', {
        name: 'Dismiss status suggestions',
      });
      await expect(dismiss).toHaveCSS('opacity', mobile ? '1' : '0');
      const button = group.getByRole('button', { name: review });
      await expect(button).toBeInViewport();
      const composer = page.locator(
        '[data-web-shell-composer-surface]:visible',
      );
      const chipBox = (await button.boundingBox())!;
      expect(chipBox.y + chipBox.height).toBeLessThanOrEqual(
        (await composer.boundingBox())!.y,
      );
      if (mobile) expect(chipBox.height).toBeGreaterThanOrEqual(44);
      if (!mobile) {
        await shell.focus();
        await page.keyboard.press('ArrowRight');
        await expect(button).toBeFocused();
        await page.keyboard.press('ArrowLeft');
        await expect(shell).toBeFocused();
        await expect(dismiss).toHaveCSS('opacity', '1');
      }
      await page.screenshot({ path: info.outputPath('actions.png') });
      if (mobile) await button.tap();
      else await button.click();
      await expect(page.getByRole('dialog')).toContainText('#42');
      await page.keyboard.press('Escape');
      await expect(inline).toHaveText('Run tests');
      const draft = transcript.getByRole('button', {
        name: 'Insert draft: summarize results',
      });
      await expect(draft).toHaveCount(1);
      await expect(
        group.getByRole('button', { name: 'Insert draft: summarize results' }),
      ).toHaveCount(0);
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
      await expect(inline).toHaveCount(0);
      if (!mobile) await button.hover();
      await dismiss.click();
      await expect(group).toHaveCount(0);
      await expect(shell).toBeVisible();
      await expect(dismiss).toHaveCount(0);
      expect(prompts).toEqual([]);
    });
  });
}
