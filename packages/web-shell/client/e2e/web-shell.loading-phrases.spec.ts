import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  userTextEvent,
} from './utils/mockDaemon';
import { completeReplay } from './visuals/harness';

for (const theme of ['light', 'dark'] as const) {
  test(`streaming status omits rotating loading phrases (${theme})`, async ({
    page,
  }, testInfo) => {
    const phrase = 'Host loading phrase';
    const scenario = createWebShellDaemonScenario({
      events: [userTextEvent('Check the workspace', { id: 1 })],
    });
    // Even if an older daemon or settings file still sends the deprecated key
    // set to true, rotating loading phrases must never render.
    scenario.settings.settings.push({
      key: 'ui.accessibility.enableLoadingPhrases',
      type: 'boolean',
      label: 'Enable Loading Phrases (deprecated)',
      category: 'UI',
      requiresRestart: false,
      default: false,
      values: { effective: true },
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    const params = new URLSearchParams({
      sessionId: scenario.sessionId,
      loadingPhrase: phrase,
      theme,
      sidebar: 'false',
    });
    await page.clock.install();
    await page.goto(`/e2e/settings-harness.html?${params}`);
    await completeReplay(
      page,
      daemon,
      scenario.sessionId,
      scenario.events.length,
    );
    const stream = () =>
      daemon.sendEvent(
        assistantTextEvent('Response in progress', {
          sessionId: scenario.sessionId,
        }),
      );
    await stream();
    const meta = page
      .locator('[data-web-shell-streaming-status] > span')
      .filter({ hasText: /esc to cancel$/ });
    await expect(meta).toBeVisible();
    // The cancel hint is a real, enabled stop button, not just a keyboard
    // caption (a disabled hint would still be visible).
    await expect(
      meta.getByRole('button', { name: 'esc to cancel' }),
    ).toBeEnabled();
    const status = meta.locator('..');
    const expectCleanPresentation = async () => {
      await expect(page.locator('[data-turn-duration]')).toBeVisible();
      await expect(meta).toHaveText(
        /^Processing · [↑↓] [\d.]+k? tok · esc to cancel$/,
        { useInnerText: true },
      );
      await expect
        .poll(() =>
          meta.evaluate((element) => ({
            before: getComputedStyle(element, '::before').content,
            after: getComputedStyle(element, '::after').content,
            color: getComputedStyle(element).color,
          })),
        )
        .toEqual({
          before: 'none',
          after: 'none',
          color: await status
            .locator('span')
            .first()
            .evaluate((element) => getComputedStyle(element).color),
        });
    };
    await expectCleanPresentation();
    await expect(status.locator('span').first()).not.toBeEmpty();
    await expect(meta).toContainText('tok');
    await expect(meta).not.toContainText('tokens');
    await expect(page.getByText(phrase, { exact: true })).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath(`streaming-status-removed-${theme}.png`),
    });

    await page.clock.fastForward(16_000);
    await stream();
    await expect(meta).toBeVisible();
    await expect(page.getByText(phrase, { exact: true })).toHaveCount(0);
    await expectCleanPresentation();

    await page.setViewportSize({ width: 600, height: 900 });
    await expectCleanPresentation();
    await page.screenshot({
      path: testInfo.outputPath(`streaming-status-removed-narrow-${theme}.png`),
    });
  });
}

for (const collapse of [true, false]) {
  test(`keeps one live clock through a silent gap (folding ${collapse})`, async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario({
      events: [userTextEvent('Check the workspace', { id: 1 })],
    });
    scenario.sessions[0] = { ...scenario.sessions[0], hasActivePrompt: true };
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    const params = new URLSearchParams({
      sessionId: scenario.sessionId,
      collapseCompletedTurns: String(collapse),
      sidebar: 'false',
    });
    await page.clock.install();
    await page.goto(`/e2e/settings-harness.html?${params}`);
    await completeReplay(
      page,
      daemon,
      scenario.sessionId,
      scenario.events.length,
    );
    const status = page.locator('[data-web-shell-streaming-status]');
    const duration = page.locator('[data-turn-duration]');
    await expect(status).toBeVisible();
    await daemon.sendEvent(
      assistantTextEvent('Working on it.', {
        id: 2,
        sessionId: scenario.sessionId,
      }),
    );
    await expect(page.locator('[data-web-shell-message-list]')).toContainText(
      'Working on it.',
    );
    await expect(duration).toHaveCount(collapse ? 1 : 0);
    await expect(status).toContainText(collapse ? 'Processing' : /\d+s/, {
      useInnerText: true,
    });
    await page.clock.fastForward(5000);
    await expect(duration).toHaveCount(0);
    await expect(status).toContainText(/\d+s/, { useInnerText: true });
    const seconds = async () =>
      Number((await status.innerText()).match(/(\d+)s/)?.[1]);
    const before = await seconds();
    expect(before).toBeGreaterThanOrEqual(5);
    await page.clock.fastForward(2000);
    await expect.poll(seconds).toBeGreaterThan(before);
  });
}

test('activating the status-line hint cancels the in-flight turn', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const params = new URLSearchParams({
    sessionId: scenario.sessionId,
    theme: 'light',
    sidebar: 'false',
  });
  await page.clock.install();
  await page.goto(`/e2e/settings-harness.html?${params}`);
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );
  await daemon.sendEvent(
    assistantTextEvent('Response in progress', {
      sessionId: scenario.sessionId,
    }),
  );
  const meta = page.locator('span').filter({ hasText: /esc to cancel$/ });
  await expect(meta).toBeVisible();
  const cancelled = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      new URL(request.url()).pathname.endsWith('/cancel'),
  );
  await meta.getByRole('button', { name: 'esc to cancel' }).click();
  await cancelled;
  await expect(meta).toHaveCount(0);
  const editor = page.locator(
    '[data-web-shell-composer-surface] [contenteditable=true]',
  );
  await editor.fill('Next message');
  const submit = page.locator('[data-web-shell-composer-submit]');
  await expect(submit).toHaveAccessibleName('Send message');
  await expect(submit).toBeEnabled();
});
