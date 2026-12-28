import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('manual scoped AI triage in the overview @smoke', async ({
  page,
}, testInfo) => {
  const cwd = '/tmp/synthetic-supervisor';
  const sessions = ['a', 'b', 'c'].map((sessionId) => ({
    sessionId,
    workspaceCwd: cwd,
    displayName: `Fixture ${sessionId}`,
    updatedAt: '2026-11-01T00:00:00Z',
  }));
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    sessionId: 'a',
    sessions,
    capabilities: {
      workspaces: [{ id: 'trusted', cwd, primary: true, trusted: true }],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const calls: unknown[] = [];
  await page.route('**/workspaces/trusted/providers', (route) =>
    route.fulfill({
      json: {
        workspaceCwd: cwd,
        providers: [
          {
            authType: 'openai',
            models: [
              {
                name: 'Synthetic',
                modelId: 'choice(openai)',
                registryRouteKey: 'selected-route',
                preferenceKey: 'selected-route',
                endpointHost: 'fixture.invalid',
                envKey: 'FIXTURE_KEY',
                isRuntime: false,
              },
            ],
          },
        ],
      },
    }),
  );
  await page.route('**/workspaces/*/session-supervisor/triage', (route) => {
    const request = route.request();
    calls.push([
      request.method(),
      new URL(request.url()).pathname,
      request.postDataJSON(),
    ]);
    if (calls.length > 1)
      return route.fulfill({ status: 503, json: { error: 'failed' } });
    return route.fulfill({
      json: {
        items: [
          {
            sessionId: 'b',
            category: 'followup',
            reason: 'Why followup',
          },
          {
            sessionId: 'a',
            category: 'decision',
            reason: 'Why decision',
          },
          {
            sessionId: 'c',
            category: 'unknown',
            diagnostic: 'insufficient',
            reason: 'Why unknown',
          },
        ].map((item) => ({
          workspaceId: 'trusted',
          version: 'v1',
          ...item,
        })),
      },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();
  await page.setViewportSize({ width: 390, height: 844 });
  const sessionsTab = page.locator('#sessions-overview-tab-sessions');
  const subSessionsTab = page.locator('#sessions-overview-tab-subSessions');
  const supervisorTab = page.locator('#sessions-overview-tab-supervisor');
  await page.getByRole('tab', { name: 'AI triage' }).click();
  await expect(supervisorTab).toBeFocused();
  await expect(supervisorTab).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(subSessionsTab).toBeFocused();
  await expect(subSessionsTab).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(supervisorTab).toBeFocused();
  await expect(supervisorTab).toHaveAttribute('aria-selected', 'true');
  await sessionsTab.click();
  await expect(sessionsTab).toBeFocused();
  await supervisorTab.click();
  await expect(supervisorTab).toBeFocused();
  const panel = page.locator('#sessions-overview-panel');
  await panel.getByLabel('Choose a trusted workspace').selectOption('trusted');
  await panel.getByLabel('Choose a model').selectOption('selected-route');
  for (const session of sessions)
    await panel
      .getByRole('checkbox', { name: new RegExp(session.displayName) })
      .check();
  await expect(panel.getByText(/goals and last replies/)).toBeVisible();
  expect(calls).toEqual([]);
  const run = panel.getByRole('button', { name: /Run triage/ });
  await run.click();
  await expect(panel.getByRole('heading')).toHaveText([
    'Needs your decision (1)',
    'Suggested follow-up (1)',
    'Unknown (1)',
  ]);
  expect(calls).toEqual([
    [
      'POST',
      '/workspaces/trusted/session-supervisor/triage',
      {
        modelServiceId: 'choice(openai)',
        registryRouteKey: 'selected-route',
        sessionIds: ['a', 'b', 'c'],
      },
    ],
  ]);
  expect(
    await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await panel.getByRole('button', { name: 'Fixture b' }).click();
  await expect(
    page.locator('[data-web-shell-overview-side-pane]'),
  ).toHaveAttribute('data-web-shell-overview-side-session-id', 'b');
  await page.locator('[data-web-shell-overview-side-back]').click();
  await expect(panel.getByText('Why decision')).toBeVisible();
  await page.mouse.move(300, 700);
  await page.setViewportSize({ width: 1440, height: 900 });
  await panel.getByRole('button', { name: 'Fixture a' }).click();
  await expect(
    page.locator('[data-web-shell-overview-side-pane]'),
  ).toHaveAttribute('data-web-shell-overview-side-session-id', 'a');
  await expect(panel.getByText('Why decision')).toBeVisible();
  await expect(page.locator('[data-web-shell-overview-side-next]')).toHaveCount(
    0,
  );
  await page.locator('[data-web-shell-overview-side-close]').click();
  await expect(panel.getByText('Why decision')).toBeVisible();
  expect(calls).toHaveLength(1);
  await panel.getByRole('checkbox', { name: /Fixture b/ }).uncheck();
  await expect(panel.getByRole('heading')).toHaveCount(0);
  await run.click();
  await expect(panel.getByRole('alert')).toContainText('Service unavailable');
});
