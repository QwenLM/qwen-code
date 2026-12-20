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

for (const { width, expiry, keyboard, details } of [
  { width: 1360 },
  { width: 390 },
  { width: 1280, keyboard: true },
  { width: 1280, details: true },
  { width: 1360, expiry: true },
]) {
  const title = expiry
    ? 'PR suggestions coexist with inline completion and expire independently'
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
    const chips = page.locator('[data-web-shell-followup-chip]');
    await expect(chips).toHaveCount(3);
    await expect(chips.first()).toHaveText('#200 Resolve conflicts & push');
    await expect(chips.first()).toHaveAccessibleName(
      'PR #200: Resolve conflicts & push',
    );
    await expect(chips.nth(1)).toHaveText('Summarize issues');
    await expect(chips.nth(1)).toHaveAccessibleName(
      'PR #200: Summarize issues',
    );
    const railGroup = page.locator('[data-web-shell-followup-layout="rail"]');
    await expect(railGroup).toBeVisible();
    const firstBox = (await chips.first().boundingBox())!;
    const secondBox = (await chips.nth(1).boundingBox())!;
    expect(Math.abs(firstBox.y - secondBox.y)).toBeLessThanOrEqual(2);
    const groupBox = (await railGroup.boundingBox())!;
    expect(groupBox.height).toBeLessThanOrEqual(52);
    const replyTextBox = (await page
      .getByText('Probe completed')
      .first()
      .boundingBox())!;
    expect(Math.abs(firstBox.x - replyTextBox.x)).toBeLessThanOrEqual(2);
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
      await expect(ghost).toHaveText('Run tests');
      await editor.press('ArrowRight');
      await expect(ghost).toHaveCount(0);
      await expect(chips).toHaveCount(3);
      await expect(editor).toHaveText('Run tests');
      await page.clock.fastForward(300_000);
      await expect(chips).toHaveCount(0);
      await expect(editor).toHaveText('Run tests');
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
      return;
    }
    await expect(page.locator('[data-web-shell-followup-edit]')).toHaveCount(0);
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

test.describe('touch rail dismiss and scrolling @smoke', () => {
  test.use({
    isMobile: true,
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  });

  test('renders a single-row 44px touch rail that dismisses locally while preserving header PR details @smoke', async ({
    page,
  }, testInfo) => {
    const sessionId = 'pr-suggestions-touch';
    const workspaceCwd = '/tmp/pr-suggestions-touch';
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
          displayName: 'PR suggestions touch',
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
                checks: 'failing',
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
    const railGroup = page.locator('[data-web-shell-followup-layout="rail"]');
    await expect(railGroup).toBeVisible();
    const chips = railGroup.locator('[data-web-shell-followup-chip]');
    await expect(chips).toHaveCount(3);
    const groupBox = (await railGroup.boundingBox())!;
    expect(groupBox.height).toBeLessThanOrEqual(52);
    const firstBox = (await chips.first().boundingBox())!;
    expect(firstBox.height).toBeGreaterThanOrEqual(43.9);
    const replyTextBox = (await page
      .getByText('Probe completed')
      .first()
      .boundingBox())!;
    expect(Math.abs(firstBox.x - replyTextBox.x)).toBeLessThanOrEqual(2);
    const rail = railGroup.locator('[data-web-shell-followup-rail]');
    const overflow = await rail.evaluate(
      (el) => el.scrollWidth > el.clientWidth,
    );
    expect(overflow).toBe(true);
    const docOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(docOverflow).toBeLessThanOrEqual(1);

    await chips.nth(2).scrollIntoViewIfNeeded();
    await chips.nth(2).tap();
    const editor = page
      .locator('[data-web-shell-composer-editor]:visible')
      .first();
    await expect
      .poll(() =>
        editor.evaluate((el) =>
          el instanceof HTMLTextAreaElement ? el.value : el.textContent,
        ),
      )
      .toContain('Fix, deep-check & push');
    expect(daemon.promptRequests()).toHaveLength(0);

    const dismiss = railGroup.locator('[data-web-shell-followup-dismiss]');
    await expect(dismiss).toBeVisible();
    const dismissBox = (await dismiss.boundingBox())!;
    expect(dismissBox.height).toBeGreaterThanOrEqual(43.9);
    expect(dismissBox.width).toBeGreaterThanOrEqual(43.9);
    await dismiss.tap();
    await expect(railGroup).toHaveCount(0);
    expect(daemon.promptRequests()).toHaveLength(0);

    // Header PR sheet still retains the full PR suggestion controls.
    await page.locator('[data-web-shell-session-pr-summary]').tap();
    await expect(
      page.locator('[data-web-shell-followup-edit]').first(),
    ).toBeVisible();
  });
});
