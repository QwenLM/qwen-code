/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { test, expect } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

test.use({ viewport: { width: 1280, height: 820 } });

function child(
  sessionId: string,
  waitingForInput = false,
): DaemonSessionSubSessionTaskStatus {
  return {
    kind: 'session',
    id: `task:${sessionId}`,
    sessionId,
    workspaceCwd: `/tmp/${sessionId}`,
    label: `Child ${sessionId.slice(-1)}`,
    status: 'running',
    startTime: Date.now() - 1_000,
    runtimeMs: 1_000,
    byPerson: false,
    waitingForInput,
  };
}

test('stops only the selected child and retains its tab and sibling', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    subSessions: [child('child-1', true), child('child-2')],
  });
  scenario.capabilities.features = [
    ...scenario.capabilities.features,
    'session_sub_session_send',
  ];
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 0 }),
  );

  const chip = page.locator(
    '[data-testid="composer-task-chips"] button[data-kind="session"]',
  );
  await expect(chip).toBeVisible();
  await chip.click();
  await page
    .getByTestId('composer-task-open')
    .filter({ hasText: 'Child 1' })
    .click();

  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await expect(stop).toBeVisible();
  const cancelResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/session/child-1/cancel' &&
      response.request().method() === 'POST',
  );
  await stop.click();
  expect((await cancelResponse).status()).toBe(204);
  await daemon.sendEvent({
    v: 1,
    type: 'sub_session_task_changed',
    data: { sessionId: scenario.sessionId },
  });

  await expect(stop).toHaveCount(0);
  await expect(
    page.getByRole('tab', { name: 'Child 1', exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByTestId('composer-task-chips')
      .getByRole('button', { name: '1 sub-session (0/2)', exact: true }),
  ).toBeVisible();
  expect(
    daemon.requests
      .filter(
        (request) =>
          request.method === 'POST' && request.path.endsWith('/cancel'),
      )
      .map((request) => request.path),
  ).toEqual(['/session/child-1/cancel']);
});
