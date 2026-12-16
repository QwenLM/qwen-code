import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const mobile of [false, true]) {
  test.describe(mobile ? 'phone' : 'desktop', () => {
    test.use(
      mobile
        ? {
            isMobile: true,
            hasTouch: true,
            viewport: { width: 390, height: 844 },
          }
        : {},
    );
    test('@smoke manual recap keeps next steps local', async ({
      page,
    }, testInfo) => {
      const scenario = createWebShellDaemonScenario();
      scenario.capabilities.features.push('session_recap');
      const { sessionId } = scenario;
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      const summary = 'The export is ready for review.';
      let requests = 0;
      await page.route('**/session/*/recap', (route) => {
        requests++;
        return route.fulfill({ json: { sessionId, recap: summary } });
      });
      await page.goto(`/session/${sessionId}`);
      await daemon.sse.waitForConnection(sessionId);
      const goal = 'Prepare the CSV export';
      const next = 'Review the sample file';
      await daemon.sendEvent(userTextEvent(goal, { sessionId, promptId: 'p' }));
      await daemon.sendEvent(
        assistantTextEvent(
          `Done: Added CSV support\nBlocked: Awaiting approval\nNext: ${next}`,
          { sessionId },
        ),
      );
      await daemon.sendEvent(turnCompleteEvent('p', { sessionId }));
      await daemon.sendEvent(
        replayCompleteEvent({ sessionId, replayedCount: 3 }),
      );
      const editor = page.locator(
        mobile
          ? 'textarea[data-web-shell-composer-editor]'
          : '[data-web-shell-composer-surface] .cm-content',
      );
      await expect(page.getByText(goal).first()).toBeVisible();
      await editor.fill('/recap');
      await page.locator('[data-web-shell-composer-submit]').click();
      await expect(
        page.getByText(summary, { exact: false }).first(),
      ).toBeVisible();
      await page.screenshot({
        animations: 'disabled',
        path: testInfo.outputPath('recap.png'),
      });
      const card = page.locator('[data-manual-recap]');
      await expect(card).toContainText(goal);
      await expect(card).toContainText('Added CSV support');
      await expect(card).toContainText('Awaiting approval');
      await expect(card).toContainText(next);
      const draft = card.getByRole('button', { name: 'Draft next step' });
      await editor.fill('Keep my changes');
      await draft.click();
      const text = () => (mobile ? editor.inputValue() : editor.innerText());
      await expect.poll(text).toBe('Keep my changes');
      await expect(card.getByText(/Draft unchanged/)).toBeVisible();
      await editor.fill('');
      await draft.click();
      await expect.poll(text).toBe(next);
      const bubble = page
        .locator('[data-web-shell-user-bubble]')
        .filter({ hasText: goal });
      const originalClass = await bubble.getAttribute('class');
      await card.getByRole('button', { name: 'Show request' }).click();
      await expect(bubble).not.toHaveClass(originalClass!);
      await expect(bubble).toBeInViewport();
      expect(requests).toBe(1);
      expect(daemon.promptRequests()).toHaveLength(0);
    });
  });
}
