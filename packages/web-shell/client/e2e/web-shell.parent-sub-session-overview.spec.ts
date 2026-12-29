import { test, expect } from './utils/test';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const mobile of [false, true]) {
  test.describe(mobile ? 'phone' : 'desktop', () => {
    test.use({
      viewport: mobile
        ? { width: 375, height: 760 }
        : { width: 1280, height: 820 },
      hasTouch: mobile,
      isMobile: mobile,
    });
    test('search all launches and return to the parent', async ({
      page,
    }, testInfo) => {
      const events = [
        userTextEvent('Review launches', { id: 1 }),
        turnCompleteEvent('done', { id: 2 }),
      ];
      const scenario = createWebShellDaemonScenario({
        events,
        capabilities: {
          features: [
            ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
            'session_sub_session_send',
          ],
        },
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      const { sessionId } = scenario;
      const subSessions = Array.from({ length: 68 }, (_, i) => ({
        kind: 'session',
        id: `task-${i + 1}`,
        sessionId: `launch-${i + 1}`,
        label: `Review module ${i + 1}`,
        workspaceCwd: i === 67 ? '/tmp/other' : '/tmp/qwen-web-shell-e2e',
        status: 'running',
        waitingForInput: i === 0,
        startTime: Date.now() - 1000,
        runtimeMs: 1000,
        byPerson: false,
      }));
      await page.route(
        (url) =>
          url.pathname.endsWith(`/session/${sessionId}/tasks`) &&
          url.searchParams.get('includeSubSessions') === 'true',
        (route) =>
          route.fulfill({
            json: { v: 1, sessionId, now: Date.now(), tasks: [], subSessions },
          }),
      );
      await page.goto(
        `/session/${sessionId}?theme=${mobile ? 'dark' : 'light'}`,
      );
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({ sessionId, replayedCount: events.length }),
      );
      const chip = page
        .getByTestId('composer-task-chips')
        .locator('button[data-kind="session"][data-fleet="true"]');
      const editor = page.locator(
        '[data-web-shell-composer-editor] .cm-content, textarea[data-web-shell-composer-editor]',
      );
      await editor.click();
      await page.keyboard.insertText('Unsent parent draft');
      const checkDraft = () =>
        mobile
          ? expect(editor).toHaveValue('Unsent parent draft')
          : expect(editor).toHaveText('Unsent parent draft');
      await checkDraft();
      const url = page.url();
      await chip.click();
      const entry = page.getByTestId('composer-fleet-open-overview');
      if (mobile) await entry.tap();
      else await entry.click();
      const dialog = page
        .getByRole('dialog')
        .filter({ has: page.locator('[data-web-shell-subsessions]') });
      const rows = dialog.locator('[data-web-shell-subsession-row]');
      await expect(rows).toHaveCount(68);
      expect(
        await dialog.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth &&
            Array.from(el.querySelectorAll('button')).every(
              (b) => b.getBoundingClientRect().right <= window.innerWidth,
            ),
        ),
      ).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('overview.png') });
      const search = dialog.getByRole('searchbox');
      await search.fill('launch-68');
      await expect(rows).toHaveCount(1);
      await expect(rows).toHaveAttribute(
        'data-web-shell-subsession-row',
        'launch-68',
      );
      await rows.locator('[data-web-shell-subsession-select]').click();
      await expect(
        dialog.locator('[data-web-shell-subsession-batch-follow-up]'),
      ).toBeEnabled();
      await search.fill('');
      await dialog
        .locator('[data-web-shell-subsession-filter="waiting"]')
        .click();
      await expect(rows).toHaveCount(1);
      await expect(rows).toHaveAttribute(
        'data-web-shell-subsession-row',
        'launch-1',
      );
      await dialog.getByRole('button', { name: /^back$/i }).click();
      await expect(chip).toBeFocused();
      await checkDraft();
      await expect(page).toHaveURL(url);
      await chip.click();
      await entry.click();
      await expect(rows).toHaveCount(68);
      await page.keyboard.press('Escape');
      await expect(chip).toBeFocused();
      await checkDraft();
    });
  });
}
