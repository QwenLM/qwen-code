import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const cases = [
  [
    'en',
    "This session's worktree no longer exists. Archive or delete the session, or recreate the worktree and try again.",
  ],
  [
    'zh-CN',
    '该会话的 worktree 已不存在。请归档或删除该会话，或重建 worktree 后重试。',
  ],
] as const;

for (const [language, expectedText] of cases) {
  test(`shows localized worktree restore guidance in ${language} instead of retrying load`, async ({
    page,
    baseURL,
  }) => {
    const scenario = createWebShellDaemonScenario();
    await installMockDaemon(page, scenario, { baseURL });
    let loadRequests = 0;
    await page.route(`**/session/${scenario.sessionId}/load`, async (route) => {
      loadRequests += 1;
      await route.fulfill({
        status: 409,
        json: {
          code: 'worktree_checkout_missing',
          error:
            'The worktree checkout for session web-shell-e2e-session is missing or inaccessible (.qwen/worktrees/demo). Archive or delete the session, or recreate the worktree and try again.',
          sessionId: scenario.sessionId,
          path: '.qwen/worktrees/demo',
        },
      });
    });

    await page.goto(`/session/${scenario.sessionId}?language=${language}`);
    await expect(page.getByText(expectedText)).toBeVisible();
    await page.waitForTimeout(1200);
    expect(loadRequests).toBe(1);
  });
}
