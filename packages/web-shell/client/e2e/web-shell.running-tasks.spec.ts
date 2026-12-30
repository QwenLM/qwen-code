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

test('running tasks opens the secondary owner from session overview @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createSubSessionsOverviewScenario();
  scenario.capabilities.features.push('workspace_session_live_state_batch');
  const sessionId = 'parent-beta';
  const owner = scenario.sessions.find((item) => item.sessionId === sessionId)!;
  owner.clientCount = 1;
  owner.hasRunningBackgroundTasks = true;
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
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
            sessions: w.primary ? [] : [owner],
          };
        }),
      },
    });
  });
  await page.route('**/session/parent-beta/status', (route) =>
    route.fulfill({ json: owner }),
  );
  await page.route('**/session/parent-beta/load', (route) =>
    route.fulfill({
      json: {
        ...owner,
        attached: true,
        clientId: scenario.clientId,
        state: { ...scenario.state, displayName: owner.displayName },
        compactedReplay: [],
        liveJournal: [],
        lastEventId: 0,
      },
    }),
  );
  let activeTasks = ['shell', 'monitor'].map((kind) => ({
    id: `${kind}-task`,
    kind,
    ...(kind === 'shell' ? { isBackgrounded: true } : {}),
    label: 'Check output',
    status: 'running',
    startTime: Date.now() - 1000,
    runtimeMs: 90000,
  }));
  const cancels: Array<{ path: string; body: unknown }> = [];
  await page.route('**/session/parent-beta/tasks/*/cancel', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const path = new URL(route.request().url()).pathname;
    cancels.push({ path, body: route.request().postDataJSON() });
    activeTasks = activeTasks.filter(
      (task) => !path.endsWith(`/${task.id}/cancel`),
    );
    await route.fulfill({ json: { cancelled: true } });
  });
  await page.route(
    '**/session/parent-beta/tasks?includeWorkflows=true',
    (route) =>
      route.fulfill({
        json: {
          sessionId,
          v: 1,
          now: 10000,
          tasks: activeTasks.map((task) => ({ ...task })),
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
  await page.getByLabel('Task type', { exact: true }).selectOption('monitor');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(SANITIZED_SECONDARY_WORKSPACE);
  await expect(rows.locator('[data-running-duration]')).toHaveText('1m 30s');
  const stop = rows.getByRole('button', { name: 'Stop', exact: true });
  await expect(stop).toBeVisible();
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
    if (width === 390) {
      await expect
        .poll(() => stop.evaluate((el) => el.getBoundingClientRect().height))
        .toBeGreaterThanOrEqual(44);
      await expect
        .poll(() =>
          page
            .getByLabel('Task type', { exact: true })
            .evaluate((el) => el.getBoundingClientRect().height),
        )
        .toBeGreaterThanOrEqual(44);
    }
    await page.screenshot({
      path: testInfo.outputPath(`tasks-${width}.png`),
      animations: 'disabled',
    });
  }
  await stop.click();
  await expect(
    rows.getByRole('button', { name: 'Confirm stop' }),
  ).toBeVisible();
  await expect(rows.getByRole('button', { name: /^cancel$/i })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(stop).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 900 });
  const toggle = page.locator('[data-web-shell-overview-side-toggle]');
  if ((await toggle.getAttribute('aria-pressed')) === 'false')
    await toggle.click();
  await rows.getByRole('button', { name: 'Open session' }).click();
  await expect(
    page.locator('[data-web-shell-overview-side-session-id="parent-beta"]'),
  ).toBeVisible();
  await page.locator('[data-web-shell-overview-side-close]').click();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByLabel('Task type', { exact: true })).toHaveValue(
    'monitor',
  );
  await expect(rows).toHaveCount(1);
  const load = page.waitForRequest('**/session/parent-beta/load');
  await rows.getByRole('button', { name: 'Open session' }).click();
  expect((await load).postDataJSON()).toMatchObject({
    cwd: SANITIZED_SECONDARY_WORKSPACE,
  });
  const header = page.getByRole('banner');
  await expect(header).toContainText('Parent · Beta hardening');
  await expect(
    header.getByRole('button', { name: /Workspace: sanitized-workspace-beta/ }),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/session\/parent-beta/);
  await expect(page).toHaveURL(/sanitized-ws-beta/);

  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .locator('[data-web-shell-sidebar-more]')
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();
  await page.locator('[data-web-shell-overview-view="runningTasks"]').click();
  await page.getByLabel('Task type', { exact: true }).selectOption('monitor');
  await expect(rows).toHaveCount(1);
  await rows.getByRole('button', { name: 'Stop', exact: true }).click();
  await rows.getByRole('button', { name: 'Confirm stop' }).click();
  await expect(rows).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByLabel('Task type', { exact: true }).selectOption('');
  await expect(page.locator('[data-running-task="shell"]')).toHaveCount(1);
  expect(cancels).toEqual([
    {
      path: '/session/parent-beta/tasks/monitor-task/cancel',
      body: { kind: 'monitor' },
    },
  ]);
});
