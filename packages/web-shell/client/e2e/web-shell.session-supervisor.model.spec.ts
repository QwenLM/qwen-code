import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('Supervisor restores only its exact route @smoke', async ({
  page,
}, testInfo) => {
  const cwd = '/synthetic/r4';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    sessionId: 'a',
    sessions: [
      {
        sessionId: 'a',
        workspaceCwd: cwd,
        displayName: 'Synthetic task',
        updatedAt: '2026-11-01T00:00:00Z',
      },
    ],
    capabilities: {
      workspaces: [{ id: 'trusted', cwd, primary: true, trusted: true }],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let routeKey = 'second';
  await page.route('**/workspaces/trusted/providers', (route) =>
    route.fulfill({
      json: {
        workspaceCwd: cwd,
        providers: [
          {
            authType: 'openai',
            status: 'ok',
            models: ['first', routeKey].map((key) => ({
              name: 'Synthetic'.repeat(12),
              modelId: 'same(openai)',
              registryRouteKey: key,
              preferenceKey: key,
              endpointHost: `${key}.invalid`,
              envKey: 'FIXTURE_KEY',
              isRuntime: false,
            })),
          },
        ],
      },
    }),
  );
  const calls: string[] = [];
  await page.route('**/session-supervisor/**', (route) => {
    calls.push(route.request().url());
    return route.abort();
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('tab', { name: 'AI triage' }).click();
  const panel = page.locator('#sessions-overview-panel');
  const workspace = panel.getByLabel('Choose a trusted workspace');
  const model = panel.getByLabel('Choose a model');
  await workspace.selectOption('trusted');
  await model.selectOption('second');
  await workspace.selectOption('');
  await workspace.selectOption('trusted');
  await expect(model).toHaveValue('second');
  expect(
    await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  routeKey = 'replacement';
  await workspace.selectOption('');
  await workspace.selectOption('trusted');
  await expect(model).toHaveValue('');
  await expect(panel.getByText(/Saved model unavailable/)).toBeVisible();
  await panel.getByRole('checkbox', { name: /Synthetic task/ }).check();
  await expect(
    panel.getByRole('button', { name: /Run triage/ }),
  ).toBeDisabled();
  expect(
    await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  expect(calls).toEqual([]);
});
