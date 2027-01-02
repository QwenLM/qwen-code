import { test } from '@playwright/test';
import { bootRetryScenarios } from './utils/bootRetryScenarios';
import { expect, test as testWithBootRetry } from './utils/test';

for (const scenario of bootRetryScenarios) {
  test(scenario.title, async ({ page }, testInfo) => {
    await scenario.run(page, testInfo);
  });
}

testWithBootRetry(
  'a standalone page retries an aborted entry module @smoke',
  async ({ page }) => {
    await page.route('**/standalone-boot.html', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<div id="root"></div><script type="module" src="/standalone-entry.js"></script>',
      }),
    );
    let entryRequests = 0;
    await page.route('**/standalone-entry.js', (route) => {
      entryRequests += 1;
      return entryRequests === 1
        ? route.abort('internetdisconnected')
        : route.fulfill({
            contentType: 'application/javascript',
            body: 'document.querySelector("#root").textContent = "Ready";',
          });
    });

    await page.goto('/standalone-boot.html');
    await expect(page.locator('#root')).toHaveText('Ready');
    expect(entryRequests).toBe(2);
  },
);
