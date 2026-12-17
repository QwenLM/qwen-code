import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  sessionUpdateEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';
import { completeReplay } from './visuals/harness';

const url = 'https://github.com/o/r/pull/77';
const command = `/autofix-pr ${url} --in-place --watch`;

function check(id: number) {
  const rawOutput = JSON.stringify({
    action: 'wait',
    pr: 77,
    repo: 'o/r',
    host: 'github.com',
    url,
    headSha: 'a'.repeat(40),
    eventCount: 0,
    eventTypes: [],
    events: [],
    ciLogs: {},
    synced: true,
    moved: false,
    preparedHere: true,
    watch: {
      worktreePath: '/repo',
      remote: 'origin',
      baseRefName: 'main',
      headRefName: 'topic',
      pushTarget: 'origin:topic',
      inPlace: true,
      preparedAt: '2026-12-17T00:00:00Z',
      pushes: 0,
      maxPushes: 10,
    },
  });
  return [
    sessionUpdateEvent(
      {
        sessionUpdate: 'user_message_chunk',
        content: {
          type: 'text',
          text: 'Run /autofix-pr tick o/r#77 --task 0123456789ab',
        },
        _meta: { source: 'cron' },
      },
      id,
    ),
    sessionUpdateEvent(
      {
        sessionUpdate: 'tool_call',
        toolCallId: `auto-${id}`,
        toolName: 'autofix_pr',
        title: 'autofix_pr',
        kind: 'execute',
        status: 'completed',
        rawInput: { command: 'round-begin', pr: 77 },
        rawOutput,
      },
      id + 1,
    ),
    assistantTextEvent('No changes.', { id: id + 2 }),
    turnCompleteEvent(`turn-${id}`, { id: id + 3 }),
  ];
}

for (const width of [390, 1280]) {
  test(`Watch and fix transcript at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const scenario = createWebShellDaemonScenario({
      events: [
        userTextEvent(command, { id: 1 }),
        assistantTextEvent('Watching.', { id: 2 }),
        turnCompleteEvent('start', { id: 3 }),
        ...check(4),
        ...check(8),
        ...check(12),
        userTextEvent('Human control', { id: 16 }),
        assistantTextEvent('OK.', { id: 17 }),
        turnCompleteEvent('end', { id: 18 }),
      ],
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.route('**/scheduled-tasks', (route) =>
      route.fulfill({ json: { tasks: [] } }),
    );
    await page.goto(
      `/session/${scenario.sessionId}?lang=en#token=watch-transcript-test`,
    );
    await completeReplay(
      page,
      daemon,
      scenario.sessionId,
      scenario.events.length,
    );
    const summary = page.locator('[data-web-shell-autofix-pr-command] button');
    await expect(summary).toContainText('PR #77');
    await expect(
      page.getByText('Human control', { exact: true }).first(),
    ).toBeVisible();
    await expect(
      page.locator('[data-web-shell-autofix-pr-command-raw]'),
    ).toHaveCount(0);
    await summary.click();
    await expect(
      page.locator('[data-web-shell-autofix-pr-command-raw]'),
    ).toHaveText(command);
    await summary.click();
    const checks = page.locator('[data-watch-fix-check-collapse]');
    await expect(checks).toHaveAttribute('data-watch-fix-count', '3');
    await expect(checks).toHaveAttribute('aria-expanded', 'false');
    await checks.click();
    await expect(
      page.getByText('No changes.', { exact: true }).first(),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Expand steps' }).first().click();
    await expect(page.getByText(/Round check/).first()).toBeVisible();
    await checks.click();
    await expect(checks).toHaveAttribute('aria-expanded', 'false');
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}
