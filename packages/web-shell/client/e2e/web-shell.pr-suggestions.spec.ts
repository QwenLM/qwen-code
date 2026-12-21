import { openPrDetailsByHover } from './utils/prDetailsHover';
import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const { width, lifecycle, keyboard, details } of [
  { width: 1360 },
  { width: 390 },
  { width: 1280, keyboard: true },
  { width: 1280, details: true },
  { width: 1360, lifecycle: true },
]) {
  const title = lifecycle
    ? 'PR suggestion bar coexists with follow-ups, marks stale past 5m, and dismisses by state fingerprint'
    : details
      ? 'PR header details send the edited prompt and preserve the draft'
      : `PR suggestion bar fills the composer without sending at ${width}px`;
  test(`${title} @smoke`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    if (lifecycle) await page.clock.install();
    const sessionId = 'pr-suggestions';
    const workspaceCwd = '/tmp/pr-suggestions';
    const promptId = `${sessionId}########1`;
    const observedAt = new Date().toISOString();
    const url = 'https://github.com/example/repo/pull/200';
    const scenario = createWebShellDaemonScenario({
      sessionId,
      workspaceCwd,
      events: [
        userTextEvent('Probe request', { sessionId, promptId, id: 1 }),
        assistantTextEvent('Probe completed', { sessionId, id: 2 }),
        turnCompleteEvent(promptId, { sessionId, id: 3 }),
      ],
      sessions: [
        {
          sessionId,
          workspaceCwd,
          displayName: 'PR suggestions',
          updatedAt: observedAt,
          clientCount: 1,
          hasActivePrompt: false,
          prs: [
            {
              number: 200,
              url,
              state: 'open',
              activity: {
                observedAt,
                headSha: 'b'.repeat(40),
                mergeable: 'conflicting',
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
        ],
      },
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.goto(`/session/${sessionId}?lang=en`);
    await expect(page.getByText('Probe completed').first()).toBeVisible();
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId, replayedCount: 3 }),
    );
    const bar = page.locator('[data-web-shell-pr-suggestion-bar]');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('#200');
    await expect(bar).toContainText('Conflict');
    const primaryBtn = bar.locator(
      '[data-web-shell-pr-suggestion-action="conflict"]',
    );
    const analyzeBtn = bar.locator(
      '[data-web-shell-pr-suggestion-action="analyze"]',
    );
    await expect(primaryBtn).toHaveText('Fix conflicts');
    await expect(analyzeBtn).toHaveText('Summarize');
    await expect(page.locator('[data-web-shell-followup-edit]')).toHaveCount(0);
    if (width <= 390) {
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    }

    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await editor.click();
    if (lifecycle) {
      const livePromptId = `${sessionId}########2`;
      await daemon.sendEvent(
        userTextEvent('Follow-up check', {
          sessionId,
          promptId: livePromptId,
          id: 4,
        }),
      );
      await daemon.sendEvent({
        v: 1,
        id: 5,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            sessionId,
            content: { type: 'text', text: 'Follow-up answer' },
            _meta: { promptId: livePromptId },
          },
        },
      });
      await daemon.sendEvent(
        turnCompleteEvent(livePromptId, { sessionId, id: 6 }),
      );
      await expect(page.getByText('Follow-up answer').first()).toBeVisible();
      const ghost = editor.locator('.cm-followup-ghost');
      await daemon.sendEvent({
        v: 1,
        id: 7,
        type: 'followup_suggestion',
        data: {
          sessionId,
          promptId: livePromptId,
          daemonPromptId: livePromptId,
          suggestion: 'Run tests',
          suggestions: ['Run tests', 'Check logs'],
        },
      });
      await page.clock.fastForward(500);
      await expect(ghost).toHaveText('Run tests');
      // On desktop the primary renders as the ghost, so the alternative chip
      // beneath the reply coexists with both the ghost and the compact PR bar.
      await expect(page.locator('[data-web-shell-followup-chip]')).toHaveText([
        'Check logs',
      ]);
      await editor.press('ArrowRight');
      await expect(ghost).toHaveCount(0);
      await expect(bar).toBeVisible();
      await expect(editor).toHaveText('Run tests');

      // Past 5 minutes, bar stays visible and transitions to stale indicator.
      await page.clock.fastForward(300_000);
      await expect(bar).toBeVisible();
      await expect(bar).toHaveAttribute('data-stale', 'true');

      // Deep-check option is reachable via the dropdown menu and keeps focus in composer.
      await bar.locator('[data-web-shell-pr-suggestion-more]').click();
      await page
        .locator('[data-web-shell-pr-suggestion-menu-action="deep"]')
        .click();
      await expect(editor).toBeFocused();
      await expect(editor).toContainText('Fix, deep-check & push');
      await expect(editor).toContainText(url);

      // Dismiss hides the bar for this state fingerprint.
      await bar.locator('[data-web-shell-pr-suggestion-dismiss]').click();
      await expect(bar).toHaveCount(0);
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
      return;
    }

    if (details) {
      await page.keyboard.type('unsent draft');
      await page.locator('[data-web-shell-sidebar-collapse]').click();
      await openPrDetailsByHover(
        page,
        page.locator('[data-web-shell-session-pr-summary]'),
      );
      await page.locator('[data-web-shell-followup-edit]').first().click();
      const dialog = page.getByRole('dialog', {
        name: 'Preview and edit suggestion',
      });
      const field = dialog.getByRole('textbox');
      const prompt = await field.inputValue();
      expect(prompt).toContain(url);
      const send = dialog.getByRole('button', { name: 'Send' });
      await field.fill('  \n ');
      await expect(send).toBeDisabled();
      expect(daemon.promptRequests()).toHaveLength(0);
      const edited = prompt + '\nInspect tests first.';
      await field.fill(edited);
      await send.click();
      await expect.poll(() => daemon.promptRequests().length).toBe(1);
      expect(daemon.promptRequests()[0]?.body).toMatchObject({
        prompt: [{ type: 'text', text: edited }],
      });
      await expect(editor).toContainText('unsent draft');
      return;
    }

    if (keyboard) {
      await primaryBtn.press('Enter');
    } else {
      await page.keyboard.type('unsent draft');
      await page.keyboard.press('ControlOrMeta+a');
      await primaryBtn.click();
      const draft = await editor.innerText();
      await primaryBtn.click();
      await expect(editor).toHaveText(draft, { useInnerText: true });
    }
    await expect(editor).toBeFocused();
    await expect(editor).toContainText(url);
    await expect(editor).toContainText('Resolve conflicts & push');
    await expect(editor).toContainText('Observed snapshot: Merge conflict');
    await expect(editor).toContainText('Do not merge the PR or post comments.');
    if (!keyboard) await expect(editor).toContainText('unsent draft');
    expect(daemon.promptRequests()).toHaveLength(0);
    await page.keyboard.type(' Inspect tests first.');
    await page.keyboard.press('Enter');
    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    const body = JSON.stringify(daemon.promptRequests()[0]?.body);
    expect(body).toContain('Inspect tests first.');
    expect(body).toContain(url);
    expect(body.includes('unsent draft')).toBe(!keyboard);
  });
}
