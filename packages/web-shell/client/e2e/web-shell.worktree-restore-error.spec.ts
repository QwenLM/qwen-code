import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('shows recovery guidance instead of retrying a missing worktree', async ({
  page,
  baseURL,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  await installMockDaemon(page, scenario, { baseURL });
  let loadRequests = 0;
  await page.route(`**/session/${scenario.sessionId}/load`, async (route) => {
    loadRequests += 1;
    await route.fulfill({
      status: 409,
      json: {
        code: 'worktree_checkout_unavailable',
        error: 'Worktree checkout is missing or inaccessible',
      },
    });
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await expect(
    page.getByText(/Check the workspace and worktree before retrying/),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('missing-worktree-guidance.png'),
  });
  await page.waitForTimeout(1200);
  expect(loadRequests).toBe(1);
});
