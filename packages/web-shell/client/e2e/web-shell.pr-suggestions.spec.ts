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

for (const width of [1360, 390]) {
  test(`PR suggestions preserve the draft at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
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
    const chips = page.locator('[data-web-shell-followup-chip]');
    await expect(chips).toHaveCount(width === 390 ? 2 : 3);
    await expect(chips.first()).toHaveText('PR #200: Resolve conflicts & push');
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await editor.click();
    await page.keyboard.type('unsent draft');
    expect(daemon.promptRequests()).toHaveLength(0);
    await chips.first().click();
    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    const body = JSON.stringify(daemon.promptRequests()[0]?.body);
    expect(body).toContain(url);
    expect(body).toContain('Resolve conflicts & push');
    expect(body).toContain('Do not merge the PR or post comments.');
    expect(body).not.toContain('unsent draft');
    await expect(editor).toContainText('unsent draft');
    await expect(chips).toHaveCount(0);
    const nextId = promptIdFor(
      daemon.promptRequests()[0]!.body as Parameters<typeof promptIdFor>[0],
    );
    await daemon.sendEvent(
      assistantTextEvent('Repair finished', { sessionId, id: 5 }),
    );
    await daemon.sendEvent(turnCompleteEvent(nextId, { sessionId, id: 6 }));
    await expect(page.getByText('Repair finished').first()).toBeVisible();
    await expect(editor).toContainText('unsent draft');
    await expect(chips).toHaveCount(0);
    expect(daemon.promptRequests()).toHaveLength(1);
  });
}
