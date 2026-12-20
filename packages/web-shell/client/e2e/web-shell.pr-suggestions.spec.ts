import { openPrDetailsByHover } from './utils/prDetailsHover';
import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  promptIdFor,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const { width, expiry, preview, details } of [
  { width: 1360 },
  { width: 390, preview: true },
  { width: 1280, details: true },
  { width: 1360, expiry: true },
]) {
  const title = expiry
    ? 'PR event strip turns stale after 5m, refreshes inline, and dismisses cleanly'
    : details
      ? 'PR header details send the edited prompt and preserve the draft'
      : `PR event strip preserves the draft at ${width}px`;
  test(`${title} @smoke`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    if (expiry) await page.clock.install();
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
          ...(expiry ? ['session_pr_refresh'] : []),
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
    const strip = page.locator('[data-web-shell-pr-event-strip]');
    await expect(strip).toHaveCount(1);
    await expect(strip).toContainText('PR #200');
    await expect(
      strip.locator('[data-web-shell-pr-event-signal="conflict"]'),
    ).toHaveText('Merge conflict');
    const primary = strip.locator('[data-web-shell-pr-event-primary]');
    await expect(primary).toHaveText('Resolve conflicts & push');
    const more = strip.locator('[data-web-shell-pr-event-more]');
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await editor.click();
    if (expiry) {
      const ghost = editor.locator('.cm-followup-ghost');
      await daemon.sendEvent({
        v: 1,
        type: 'followup_suggestion',
        data: { sessionId, promptId, suggestion: 'Run tests' },
      });
      await page.clock.fastForward(500);
      // Inline completion coexists alongside the PR event strip (#21205).
      await expect(ghost).toHaveText('Run tests');
      await editor.press('ArrowRight');
      await expect(ghost).toHaveCount(0);
      await expect(strip).toHaveCount(1);
      await expect(editor).toHaveText('Run tests');
      // After 5m, the strip remains visible with Stale + inline Refresh.
      await page.clock.fastForward(300_000);
      await expect(strip).toHaveCount(1);
      await expect(strip).toHaveAttribute('data-stale', 'true');
      await expect(strip.locator('[data-web-shell-pr-event-stale]')).toHaveText(
        'Stale',
      );
      const refreshBtn = strip.locator('[data-web-shell-pr-event-refresh]');
      await expect(refreshBtn).toHaveCount(1);
      // Clicking inline Refresh calls the daemon refresh route and clears stale.
      let refreshCalls = 0;
      const refreshedAt = new Date(Date.now() + 301_000).toISOString();
      await page.route('**/prs/200/refresh', async (route) => {
        refreshCalls += 1;
        scenario.sessions[0]!.prs = [
          {
            number: 200,
            url,
            state: 'open',
            activity: {
              observedAt: refreshedAt,
              headSha: 'b'.repeat(40),
              mergeable: 'conflicting',
            },
          },
        ];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            pr: scenario.sessions[0]!.prs[0],
          }),
        });
      });
      await refreshBtn.click();
      await expect.poll(() => refreshCalls).toBe(1);
      await expect(strip).not.toHaveAttribute('data-stale', 'true');
      await expect(refreshBtn).toHaveCount(0);
      // Dismiss clears the strip cleanly without prompting the model.
      await more.click();
      await page.locator('[data-web-shell-pr-event-dismiss]').click();
      await expect(strip).toHaveCount(0);
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
      return;
    }
    await page.keyboard.type('unsent draft');
    expect(daemon.promptRequests()).toHaveLength(0);
    if (details) {
      await page.locator('[data-web-shell-sidebar-collapse]').click();
      await openPrDetailsByHover(
        page,
        page.locator('[data-web-shell-session-pr-summary]'),
      );
      await page.locator('[data-web-shell-followup-edit]').first().click();
      const dialog = page.getByRole('dialog', {
        name: 'Preview and edit',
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
    if (preview) {
      await more.click();
      await expect(
        page.locator('[data-web-shell-pr-event-menu-action="analyze"]'),
      ).toHaveText('Summarize issues');
      await expect(
        page.locator('[data-web-shell-pr-event-menu-action="deep"]'),
      ).toHaveText('Fix, deep-check & push');
      await page.locator('[data-web-shell-pr-event-edit]').click();
      const dialog = page.getByRole('dialog', {
        name: 'Preview and edit',
      });
      const field = dialog.getByRole('textbox');
      await expect(field).toHaveValue(/Do not merge the PR or post comments\./);
      const full = await field.inputValue();
      expect(full).toContain(url);
      await field.fill('discard me');
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      // R1-2: closing Preview and edit must restore keyboard focus to More button.
      await expect(more).toBeFocused();
      await more.click();
      await page.locator('[data-web-shell-pr-event-edit]').click();
      await expect(field).toHaveValue(full);
      const send = dialog.getByRole('button', { name: 'Send' });
      await field.fill('  \n ');
      await expect(send).toBeDisabled();
      expect(daemon.promptRequests()).toHaveLength(0);
      await field.fill(full + '\nInspect tests first.');
      await expect(editor).toContainText('unsent draft');
      expect(daemon.promptRequests()).toHaveLength(0);
      await send.click();
    } else {
      await primary.click();
    }
    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    const body = JSON.stringify(daemon.promptRequests()[0]?.body);
    if (preview) expect(body).toContain('Inspect tests first.');
    expect(body).toContain(url);
    expect(body).toContain('Resolve conflicts & push');
    expect(body).toContain('Do not merge the PR or post comments.');
    expect(body).not.toContain('unsent draft');
    await expect(editor).toContainText('unsent draft');
    await expect(strip).toHaveCount(0);
    const nextId = promptIdFor(
      daemon.promptRequests()[0]!.body as Parameters<typeof promptIdFor>[0],
    );
    await daemon.sendEvent(
      assistantTextEvent('Repair finished', { sessionId, id: 5 }),
    );
    await daemon.sendEvent(turnCompleteEvent(nextId, { sessionId, id: 6 }));
    await expect(page.getByText('Repair finished').first()).toBeVisible();
    await expect(editor).toContainText('unsent draft');
    await expect(strip).toHaveCount(0);
    expect(daemon.promptRequests()).toHaveLength(1);
  });
}
