import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

for (const width of [390, 1440]) {
  test(`supervisor identities and related results at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    const cwd = '/synthetic/workspaces/engineering/product/payments';
    const sessions = [
      'Verify checkout',
      'Verify checkout',
      'Review migration',
    ].map((displayName, i) => ({
      sessionId: `00000000-1234-4567-8123-00000000000${i}`,
      workspaceCwd: cwd,
      displayName,
      updatedAt: '2026-11-01T00:00:00Z',
      parentSessionId: i ? '00000000-1234-4567-8123-000000000000' : undefined,
    }));
    const scenario = createWebShellDaemonScenario({
      workspaceCwd: cwd,
      sessionId: sessions[0]!.sessionId,
      sessions,
      capabilities: {
        workspaces: [{ id: 'trusted', cwd, primary: true, trusted: true }],
      },
    });
    await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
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
                  modelId: 'choice',
                  registryRouteKey: 'selected',
                  preferenceKey: 'selected',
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
    const version = 'opaque-'.repeat(20);
    await page.route(
      '**/workspaces/trusted/session-supervisor/triage',
      (route) =>
        route.fulfill({
          json: {
            items: sessions.map(({ sessionId }, i) => ({
              workspaceId: 'trusted',
              sessionId,
              version,
              category: i === 2 ? 'decision' : 'followup',
              canFollowUp: i !== 2,
              followUpIntent: i === 0 ? 'clarify_blocker' : undefined,
              reason: [
                'Check the payment retries.',
                'Verify the receipt.',
                'Choose the migration window.',
              ][i],
            })),
          },
        }),
    );
    const deliveries: unknown[] = [];
    await page.route(
      '**/workspaces/trusted/session-supervisor/follow-up',
      (route) => {
        deliveries.push(route.request().postDataJSON());
        return route.fulfill({ json: { status: 'sent' } });
      },
    );
    await page.goto('/');
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page
      .getByRole('button', { name: 'Session Overview', exact: true })
      .click();
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.getByRole('tab', { name: 'AI triage' }).click();
    const panel = page.locator('#sessions-overview-panel');
    await panel
      .getByLabel('Choose a trusted workspace')
      .selectOption('trusted');
    await panel.getByLabel('Choose a model').selectOption('selected');
    await expect(panel.locator('input')).toHaveCount(3);
    for (const box of await panel.locator('input').all()) await box.check();
    await panel.getByRole('button', { name: /Run triage/ }).click();
    const recipients = panel.locator('[role=checkbox]');
    await expect(recipients).toHaveCount(2);
    await expect(recipients.first()).toHaveAccessibleName(
      'Verify checkout · 000000',
    );
    await expect(recipients.last()).toHaveAccessibleName(
      'Verify checkout · 000001',
    );
    await recipients.first().click();
    await panel.getByRole('button', { name: /Preview/ }).click();
    await expect(panel.getByText(/tool permissions/)).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(`viewport-${width}.png`),
    });
    await panel.screenshot({
      path: testInfo.outputPath(`preview-${width}.png`),
    });
    expect(await panel.innerText()).not.toContain(sessions[0]!.sessionId);
    expect(await panel.innerText()).not.toContain(version);
    await expect(
      panel.getByText('Check the payment retries.', { exact: true }),
    ).toHaveCount(1);
    const group = panel.locator('[data-supervisor-group=decision]');
    await expect(group.getByRole('button')).toHaveCount(3);
    await expect(group.getByRole('button').first()).toHaveText(
      'Review migration',
    );
    await panel.locator('summary').last().click();
    expect(await panel.innerText()).toContain(version);
    expect(
      await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    await panel.getByRole('button', { name: 'Use suggestion' }).click();
    await expect(panel.locator('textarea')).toHaveValue(/current blocker/);
    expect(deliveries).toEqual([]);
    await panel.locator('textarea').fill('Check retries');
    await panel.getByRole('button', { name: /Confirm recheck/ }).click();
    await expect(
      panel.getByRole('status').filter({ hasText: 'Sent' }),
    ).toBeVisible();
    expect(deliveries).toEqual([
      {
        sessionId: sessions[0]!.sessionId,
        version,
        prompt: 'Check retries',
        confirmed: true,
      },
    ]);
  });
}
