/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, test } from './utils/test';
import { installMockDaemon, replayCompleteEvent } from './utils/mockDaemon';
import {
  createSubSessionsOverviewScenario,
  SANITIZED_SECONDARY_WORKSPACE,
} from './utils/subSessionsOverviewFixture';

test('running tasks opens the secondary owner from session overview', async ({
  page,
}, testInfo) => {
  const scenario = createSubSessionsOverviewScenario();
  scenario.capabilities.features.push('workspace_session_live_state_batch');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const sessionId = 'parent-beta';
  const session = {
    sessionId,
    workspaceCwd: SANITIZED_SECONDARY_WORKSPACE,
    hasRunningBackgroundTasks: true,
    hasActivePrompt: false,
    clientCount: 1,
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
  };
  await page.route('**/sessions/live-state', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const request = route.request().postDataJSON() as { workspaces: string[] };
    await route.fulfill({
      json: {
        workspaces: request.workspaces.map((workspace) => {
          const w = scenario.capabilities.workspaces!.find(
            (item) => item.id === workspace || item.cwd === workspace,
          )!;
          return {
            workspace,
            workspaceId: w.id,
            cwd: w.cwd,
            v: 1,
            catalogVersion: { generation: 'd2', revision: 1 },
            sessions: w.primary ? [] : [session],
          };
        }),
      },
    });
  });
  await page.route('**/session/parent-beta/status', (route) =>
    route.fulfill({ json: session }),
  );
  await page.route(
    '**/session/parent-beta/tasks?includeWorkflows=true',
    (route) =>
      route.fulfill({
        json: {
          sessionId,
          v: 1,
          now: 10000,
          tasks: ['shell', 'monitor'].map((kind) => ({
            id: `${kind}-task`,
            kind,
            label: 'Check output',
            status: 'running',
            startTime: 1000,
            runtimeMs: 9000,
          })),
        },
      }),
  );
  await page.goto(`/session/${scenario.sessionId}?language=en-US`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .locator('[data-web-shell-sidebar-more]')
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();
  await page.locator('[data-web-shell-overview-view="runningTasks"]').click();
  const rows = page.locator('[data-running-task]');
  await expect(rows).toHaveCount(2);
  await page.getByLabel('All task types').selectOption('monitor');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(SANITIZED_SECONDARY_WORKSPACE);
  await expect(rows).toContainText('9s');
  for (const [width, colorScheme] of [
    [1280, 'light'],
    [390, 'dark'],
  ] as const) {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 850 });
    await expect(rows).toBeVisible();
    await expect
      .poll(() => rows.evaluate((el) => el.getBoundingClientRect().right))
      .toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`tasks-${width}.png`) });
  }
  await rows.getByRole('button', { name: 'Open session' }).click();
  await expect(page).toHaveURL(/\/session\/parent-beta/);
  await expect(page).toHaveURL(/sanitized-ws-beta/);
});
