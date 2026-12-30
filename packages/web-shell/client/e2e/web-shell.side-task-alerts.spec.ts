/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';
import {
  completeReplay,
  gotoSession,
  submitLocalCommand,
} from './visuals/harness';

for (const width of [1440, 390]) {
  test(`side task alerts reopen the existing task at ${width}px`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width, height: 850 });
    const sessionId = 'previous-session';
    const displayName = 'Build check';
    const events = [
      userTextEvent('Check build', { sessionId, id: 1 }),
      assistantTextEvent('Build log ready', { sessionId, id: 2 }),
      turnCompleteEvent('first', { sessionId, id: 3 }),
    ];
    const scenario = createWebShellDaemonScenario({
      branch: { sessionId, displayName, events },
    });
    scenario.capabilities.features.push(
      'session_side_task',
      'workspace_session_live_state',
    );
    const task = scenario.sessions[1];
    Object.assign(task, {
      displayName,
      sourceType: 'side_task',
      sourceId: scenario.sessionId,
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(baseURL),
    });
    let creates = 0;
    await page.route(`**/session/${scenario.sessionId}/side-task`, (route) => {
      creates++;
      return route.fulfill({
        json: {
          ...task,
          parentSessionId: scenario.sessionId,
          attached: false,
          clientId: 'side-client',
          state: scenario.state,
        },
      });
    });
    await gotoSession(page, scenario, daemon, width === 390 ? 'dark' : 'light');
    await submitLocalCommand(page, '/btw side Check build');
    await completeReplay(page, daemon, sessionId, events.length);
    const child = page.getByTestId('chat-pane');
    await expect(child).toContainText('Build log ready');
    await page.getByRole('button', { name: 'Close Build check' }).click();
    await expect(child).not.toBeVisible();
    const toast = page
      .locator('[data-web-shell-toast]')
      .filter({ hasText: displayName });
    const action = toast.locator('button').filter({ hasText: displayName });
    const observe = async (waiting: boolean) => {
      task.hasActivePrompt = true;
      task.isWaitingForPermission = waiting;
      await page.waitForResponse(async (response) => {
        if (!new URL(response.url()).pathname.endsWith('/sessions/live-state'))
          return false;
        const { sessions } = await response.json();
        return sessions.some(
          (row: typeof task) =>
            row.sessionId === sessionId &&
            row.hasActivePrompt &&
            row.isWaitingForPermission === waiting,
        );
      });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    };
    await observe(false);
    await expect(toast).toHaveCount(0);
    await observe(true);
    const capture = async (phase: string) =>
      page.screenshot({ path: test.info().outputPath(`${phase}.png`) });
    await expect(action).toBeVisible();
    await expect(toast).toContainText('Waiting for approval');
    await capture('after');
    await toast.getByRole('button', { name: 'Dismiss notification' }).click();
    await expect(toast).toHaveCount(0);
    await expect(child).not.toBeVisible();
    if (width === 390) {
      await page.setViewportSize({ width: 1440, height: 850 });
      await page
        .getByRole('button', { name: 'Toggle right panel' })
        .first()
        .click();
      await page.setViewportSize({ width, height: 850 });
      await expect(
        page.getByRole('dialog', { name: 'Right panel' }),
      ).toBeVisible();
    }
    await observe(false);
    await observe(true);
    if (width === 1440) await action.press('Enter');
    else await action.click();
    await completeReplay(page, daemon, sessionId, events.length);
    await expect(child).toContainText('Build log ready');
    expect(creates).toBe(1);
    await capture('opened');
  });
}
