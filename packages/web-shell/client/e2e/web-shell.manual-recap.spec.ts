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
      let summary = 'The export is ready for review.';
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
      await expect(card).not.toContainText(goal);
      await expect(card).not.toContainText('Added CSV support');
      const limit = mobile ? 112 : 88;
      const height = () =>
        card.evaluate((el) => el.getBoundingClientRect().height);
      const collapsed = await height();
      console.log({ mobile, collapsed });
      expect(collapsed).toBeGreaterThan(0);
      expect(collapsed).toBeLessThanOrEqual(limit);
      if (mobile) {
        for (const button of await card.getByRole('button').all()) {
          const box = await button.boundingBox();
          expect(Math.min(box!.height, box!.width)).toBeGreaterThanOrEqual(
            43.9,
          );
        }
      }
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
      await card.getByRole('button', { name: 'Expand' }).click();
      await expect(card).toContainText(goal);
      await expect(card).toContainText('Added CSV support');
      await expect(
        card.getByRole('button', { name: 'Show answer' }),
      ).toBeVisible();
      expect(await height()).toBeGreaterThan(collapsed);
      await page.screenshot({
        animations: 'disabled',
        path: testInfo.outputPath('expanded.png'),
      });
      const bubble = page
        .locator('[data-web-shell-user-bubble]')
        .filter({ hasText: goal });
      const originalClass = await bubble.getAttribute('class');
      await card.getByRole('button', { name: 'Show request' }).click();
      await expect(bubble).not.toHaveClass(originalClass!);
      await expect(bubble).toBeInViewport();
      await card.getByRole('button', { name: 'Collapse' }).click();
      await expect(card).not.toContainText(goal);
      expect(await height()).toBeLessThanOrEqual(limit);
      await card.getByRole('button', { name: 'Dismiss recap' }).click();
      await expect(card).toHaveCount(0);
      await expect(page.getByText(summary)).toHaveCount(0);
      await expect(bubble).toBeVisible();
      await expect.poll(text).toBe(next);
      expect(requests).toBe(1);
      expect(daemon.promptRequests()).toHaveLength(0);
      summary = '长摘要'.repeat(120) + 'END';
      const longStep = 'X'.repeat(280);
      await daemon.sendEvent(
        userTextEvent('Long turn', { sessionId, promptId: 'long' }),
      );
      await daemon.sendEvent(
        assistantTextEvent(
          `Blocked: ${'等待'.repeat(120)}\nNext: ${longStep}`,
          { sessionId },
        ),
      );
      await daemon.sendEvent(turnCompleteEvent('long', { sessionId }));
      await expect(
        page.getByText(longStep, { exact: false }).first(),
      ).toBeVisible();
      await editor.fill('/recap');
      await page.locator('[data-web-shell-composer-submit]').click();
      await expect(card).toContainText('END');
      await expect(card).toContainText(longStep);
      await expect(card).toContainText('等待');
      expect(await height()).toBeLessThanOrEqual(limit);
      await card.getByRole('button', { name: 'Expand' }).click();
      await expect(card.locator('li').last()).toContainText('END');
      expect(
        await card.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1);
      expect(requests).toBe(2);
      expect(daemon.promptRequests()).toHaveLength(0);
    });
  });
}
