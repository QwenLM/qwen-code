import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const { width, expiry, keyboard, details } of [
  { width: 1360 },
  { width: 390 },
  { width: 1280, keyboard: true },
  { width: 1280, details: true },
  { width: 1360, expiry: true },
]) {
  const title = expiry
    ? 'PR suggestions yield to the same prediction on expiry'
    : details
      ? 'PR header details send the edited prompt and preserve the draft'
      : `PR suggestions fill the composer without sending at ${width}px`;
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
    const bar = page.locator('[data-web-shell-pr-suggestions]');
    const header = bar.locator('[data-web-shell-pr-suggestions-header]');
    const chips = page.locator('[data-web-shell-followup-chip]');
    await expect(chips).toHaveCount(3);
    await expect(header).toContainText('PR #200');
    await expect(header).toContainText('conflict');
    await expect(chips.first()).toHaveText('Resolve conflicts & push');
    await expect(chips.nth(2)).toHaveText('Fix, deep-check & push');
    const barBox = await bar.boundingBox();
    const headerBox = await header.boundingBox();
    expect(barBox).not.toBeNull();
    expect(headerBox).not.toBeNull();
    expect(Math.abs(headerBox!.x - barBox!.x)).toBeLessThanOrEqual(2);
    const firstChipBox = await chips.first().boundingBox();
    expect(firstChipBox).not.toBeNull();
    if (width >= 1280) {
      expect(barBox!.height).toBeLessThanOrEqual(48);
    } else {
      expect(barBox!.height).toBeLessThanOrEqual(72);
      expect(Math.abs(firstChipBox!.x - barBox!.x)).toBeLessThanOrEqual(2);
    }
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
      await expect(ghost).toHaveCount(0);
      await editor.press('ArrowRight');
      await expect(editor.locator('.cm-placeholder')).toBeVisible();
      await page.clock.fastForward(300_000);
      await expect(chips).toHaveCount(0);
      await expect(ghost).toHaveText('Run tests');
      await editor.press('ArrowRight');
      await expect(ghost).toHaveCount(0);
      await expect(editor).toHaveText('Run tests');
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
      return;
    }
    await expect(page.locator('[data-web-shell-followup-edit]')).toHaveCount(0);
    if (details) {
      await page.keyboard.type('unsent draft');
      await page.locator('[data-web-shell-sidebar-collapse]').click();
      await page.locator('[data-web-shell-session-pr-summary]').click();
      const detailEdit = page.locator('[data-web-shell-followup-edit]').first();
      await expect(detailEdit).toBeVisible();
      const detailChipBox = await detailEdit
        .locator('xpath=preceding-sibling::button[1]')
        .boundingBox();
      const detailEditBox = await detailEdit.boundingBox();
      expect(detailChipBox).not.toBeNull();
      expect(detailEditBox).not.toBeNull();
      expect(
        Math.abs(detailEditBox!.x - (detailChipBox!.x + detailChipBox!.width)),
      ).toBeLessThanOrEqual(2);
      expect(Math.abs(detailEditBox!.y - detailChipBox!.y)).toBeLessThanOrEqual(
        2,
      );
      await detailEdit.click();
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
      await chips.first().press('Enter');
    } else {
      await page.keyboard.type('unsent draft');
      await page.keyboard.press('ControlOrMeta+a');
      await chips.first().click();
      const draft = await editor.innerText();
      await chips.first().click();
      await expect(editor).toHaveText(draft, { useInnerText: true });
    }
    await expect(editor).toBeFocused();
    await expect(editor).toContainText(url);
    await expect(editor).toContainText('Resolve conflicts & push');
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

test('PR suggestions dismiss hides bar and restores model follow-up @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 844 });
  const sessionId = 'pr-suggestions-dismiss';
  const workspaceCwd = '/tmp/pr-suggestions-dismiss';
  const promptId = `${sessionId}########1`;
  const observedAt = new Date().toISOString();
  const url = 'https://github.com/example/repo/pull/201';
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
        displayName: 'PR suggestions dismiss',
        updatedAt: observedAt,
        clientCount: 1,
        hasActivePrompt: false,
        prs: [
          {
            number: 201,
            url,
            state: 'open',
            activity: {
              observedAt,
              headSha: 'd'.repeat(40),
              checks: 'failing',
              failingChecks: ['unit'],
              failingChecksTotal: 1,
              pendingChecks: ['e2e'],
              pendingChecksTotal: 1,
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
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 3 }));

  const bar = page.locator('[data-web-shell-pr-suggestions]');
  const header = bar.locator('[data-web-shell-pr-suggestions-header]');
  const chips = page.locator('[data-web-shell-followup-chip]');
  await expect(chips).toHaveCount(3);
  await expect(header).toContainText('PR #201');
  await expect(header).toContainText('1 CI failed · running');
  await expect(chips.first()).toHaveText('Fix CI & push');

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const ghost = editor.locator('.cm-followup-ghost');
  await editor.click();
  await daemon.sendEvent({
    v: 1,
    type: 'followup_suggestion',
    data: { sessionId, promptId, suggestion: 'Run tests' },
  });
  await expect(ghost).toHaveCount(0);

  await bar.locator('[data-web-shell-pr-suggestions-dismiss]').click();
  await expect(bar).toHaveCount(0);
  await expect(chips).toHaveCount(0);
  await expect(page.getByText('From session status')).toHaveCount(0);
  await expect(ghost).toHaveText('Run tests');
  expect(daemon.promptRequests()).toHaveLength(0);
});
