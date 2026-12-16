import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test('a busy return waits for the completed answer before recapping @smoke', async ({
  page,
  baseURL,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    settings: {
      settings: [
        {
          key: 'general.showSessionRecap',
          type: 'boolean',
          label: 'Show Session Recap',
          category: 'General',
          requiresRestart: false,
          default: false,
          values: { effective: true, user: true },
        },
      ],
    },
    events: [
      userTextEvent('Check the migration.', { id: 1 }),
      assistantTextEvent('I will run the checks.', { id: 2 }),
      turnCompleteEvent('first', { id: 3 }),
    ],
  });
  scenario.capabilities.features.push('session_recap', 'session_recap_cached');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const requests: (string | null)[] = [];
  await page.route('**/session/*/recap', async (route) => {
    requests.push(route.request().postData());
    await route.fulfill({
      json: {
        v: 1,
        sessionId: scenario.sessionId,
        recap: 'Migration verified. The change is ready for review.',
      },
    });
  });
  await page.goto(`/session/${scenario.sessionId}?theme=light`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 3 }),
  );
  await expect(page.getByText('I will run the checks.').first()).toBeVisible();
  await daemon.sendEvent(userTextEvent('Run the full suite.', { id: 4 }));
  await expect(page.getByText('Run the full suite.').first()).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await daemon.sendEvent(
    assistantTextEvent('All 42 checks passed.', { id: 5 }),
  );
  await expect(page.getByText('All 42 checks passed.').first()).toBeVisible();
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 181000;
    Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.getByText('All 42 checks passed.').first()).toBeVisible();
  expect(requests).toHaveLength(0);
  await daemon.sendEvent(turnCompleteEvent('second', { id: 6 }));
  const hint = page.locator('[data-web-shell-automatic-recap]');
  try {
    await expect(hint).toContainText('Migration verified.', { timeout: 5000 });
    expect(requests).toHaveLength(1);
  } finally {
    console.log('recap requests', requests);
    await page.screenshot({ path: testInfo.outputPath('return.png') });
  }
});
