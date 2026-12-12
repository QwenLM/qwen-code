import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('inspects a watch in a bottom sheet and returns to its trigger @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'session_organization',
        'session_source_metadata',
        'scheduled_task_gate',
        'autofix_pr_watches',
      ],
    },
  });
  const url = 'https://github.com/acme/widgets/pull/12';
  scenario.sessions[0]!.displayName = 'Mobile watch';
  scenario.sessions[0]!.prs = [{ number: 12, url, state: 'open' }];
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/scheduled-tasks', (route) =>
    route.fulfill({ json: { v: 1, tasks: [] } }),
  );
  await page.route('**/autofix-pr/watches', (route) =>
    route.fulfill({
      json: {
        v: 1,
        available: true,
        root: scenario.capabilities.workspaceCwd,
        watches: [
          {
            pr: 12,
            url,
            repo: 'acme/widgets',
            host: 'github.com',
            headRefName: 'fix',
            headSha: 'a'.repeat(40),
            session: 'other',
            pushes: 2,
            maxPushes: 10,
            preparedAt: null,
            lastCheck: null,
            lastRound: null,
            checkedRecently: true,
            stopped: null,
            ended: null,
            fix: null,
            worktreeExists: true,
            watch: { every: 5, reply: false, resolve: true, instructions: '' },
            needsHuman: [{ at: 'today', sha: 'a', text: 'Choose a strategy' }],
          },
        ],
      },
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Toggle menu', exact: true }).tap();
  await page
    .locator('[class*="sessionRow"]')
    .filter({ hasText: 'Mobile watch' })
    .first()
    .getByRole('button', { name: 'More actions', exact: true })
    .tap();
  const trigger = page
    .locator('[data-web-shell-session-action-sheet]')
    .getByTestId('autofix-pr-action');
  await trigger.tap();
  const sheet = page
    .locator('[data-slot="dialog-content"]')
    .filter({ has: page.getByTestId('watch-details') });
  await expect(sheet.getByText('Choose a strategy')).toBeVisible();
  await expect(sheet).toContainText('Another session');
  await expect(sheet).toContainText('Reply: Off');
  await expect(sheet).toContainText('Resolve threads: On');
  expect(
    await sheet.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  expect(
    await trigger.evaluate((el) => el.getBoundingClientRect().height),
  ).toBeGreaterThanOrEqual(43.9);
  await expect(sheet.getByText('Stop watch')).toHaveCount(0);
  await expect
    .poll(() =>
      sheet.evaluate((el) =>
        Math.abs(el.getBoundingClientRect().bottom - window.innerHeight),
      ),
    )
    .toBeLessThan(2);
  await page.screenshot({
    path: testInfo.outputPath('watch-sheet.png'),
    animations: 'disabled',
  });
  await sheet.getByRole('button', { name: 'close', exact: true }).tap();
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.tap();
  await sheet.getByRole('button', { name: 'Open session' }).tap();
  const management = page.getByTestId('pr-watches-page');
  await expect(management).toBeVisible();
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeHidden();
  await management.getByRole('searchbox').tap({ timeout: 5000 });
  await management.getByRole('searchbox').fill('WIDGETS');
  await expect(management.getByText('Choose a strategy')).toBeVisible();
  await expect(
    management.getByRole('button', { name: 'Stop watch' }),
  ).toHaveCount(0);
  await expect(management.getByRole('searchbox')).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('mobile-management.png'),
    animations: 'disabled',
  });
  expect(daemon.promptRequests()).toHaveLength(0);
});
