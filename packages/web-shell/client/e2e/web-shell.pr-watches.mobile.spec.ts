import { expect, test, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

async function installWatch(page: Page, baseURL: string) {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'session_organization',
        'session_source_metadata',
        'scheduled_task_gate',
        'autofix_pr_watches',
        'workspace_artifact_library',
      ],
    },
  });
  const url = 'https://github.com/acme/widgets/pull/12';
  scenario.sessions[0]!.displayName = 'Mobile watch';
  scenario.sessions[0]!.prs = [{ number: 12, url, state: 'open' }];
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.route('**/scheduled-tasks', (route) =>
    route.fulfill({ json: { v: 1, tasks: [] } }),
  );
  await page.route('**/autofix-pr/fleet', (route) =>
    route.fulfill({ status: 404, body: 'Cannot GET fleet' }),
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
  return daemon;
}

test('pairs short navigation labels at 320px and shows the watch count once @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await installWatch(page, String(testInfo.project.use.baseURL));
  await page.goto('/?language=zh-CN');
  await page.getByRole('button', { name: '切换菜单' }).tap();
  await page.locator('[data-web-shell-navigation-trigger]').tap();
  const menu = page.locator('[data-web-shell-sidebar-more]');
  const watch = menu.getByRole('button', {
    name: 'PR 监视 · 1 项待决定',
    exact: true,
  });
  await expect(watch).toHaveText(/^PR 监视\s*1$/);
  await expect(watch.locator('[data-pr-watches-attention]')).toBeVisible();
  const tasks = menu.getByRole('button', { name: '定时任务', exact: true });
  await expect
    .poll(async () => {
      const a = await tasks.boundingBox();
      const b = await watch.boundingBox();
      return a && b && a.y === b.y && a.x + a.width <= b.x && b.height >= 44;
    })
    .toBe(true);
});

test('keeps PR watches separate from Goals when Scheduled Tasks wraps @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await installWatch(page, String(testInfo.project.use.baseURL));
  await page.goto('/');
  await page.getByRole('button', { name: 'Toggle menu', exact: true }).tap();
  await page.locator('[data-web-shell-navigation-trigger]').tap();
  const menu = page.locator('[data-web-shell-sidebar-more]');
  const top = (name: string) =>
    menu
      .getByRole('button', { name, exact: true })
      .evaluate((el: HTMLElement) => el.offsetTop);
  const watch = await top('PR watches · 1 waiting for you');
  const goals = await top('Goals');
  expect(await top('Scheduled Tasks')).toBeLessThan(watch);
  expect(goals).toBe(await top('Artifacts'));
  expect(goals).toBeLessThan(await top('Scheduled Tasks'));
});

test('inspects a watch in a bottom sheet and returns to its trigger @smoke', async ({
  page,
}, testInfo) => {
  const daemon = await installWatch(page, String(testInfo.project.use.baseURL));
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
  const toggle = management.getByTestId('watch-compact-toggle');
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-expanded')) === 'false') {
    await toggle.tap();
  }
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
