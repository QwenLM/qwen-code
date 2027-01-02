/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const promptText = 'capacity recovery probe';

test('first prompt survives capacity recovery after session allocation', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities = {
    ...scenario.capabilities,
    features: [...scenario.capabilities.features, 'workspace_runtime_stop'],
  };
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  let createAttempts = 0;
  await page.route('**/session', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();
      return;
    }
    createAttempts += 1;
    if (createAttempts === 1) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'acp_child_capacity_exhausted',
          message: 'capacity reached',
          data: {
            errorKind: 'acp_child_capacity_exhausted',
            retryable: true,
          },
        }),
      });
      return;
    }
    await route.fallback();
  });
  await page.route('**/workspaces/runtime-stop-options', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        committedAcpChildren: 1,
        maxConcurrentChildren: 1,
        workspaces: [
          {
            workspaceId: 'victim',
            cwd: '/other',
            canStop: true,
            blockedReasons: [],
            channelId: 'child',
            runtimeEpoch: 1,
            stopToken: 'token',
            sessions: [{ sessionId: 'old', queuedPrompts: 0 }],
          },
        ],
      }),
    }),
  );
  await page.route('**/workspaces/*/runtime/stop', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        state: 'stopped',
        stopped: true,
        released: true,
        closedSessionIds: ['old'],
        remainingSessionIds: [],
        interruptedSessionIds: ['old'],
        affectedSessionIds: ['old'],
      }),
    }),
  );

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?language=en');
  const composer = page.locator('[data-web-shell-composer-editor] .cm-content');
  await composer.click();
  await page.keyboard.type(promptText);
  await page.locator('[data-web-shell-composer-submit]').click();

  const dialog = page.locator('[data-testid="capacity-recovery-dialog"]');
  await expect(dialog).toBeVisible();
  await dialog.locator('[role="radio"]').first().click();
  await dialog
    .getByRole('button', { name: 'Stop these sessions and continue' })
    .click();

  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain(
    promptText,
  );
  const composerText = await composer.evaluate((element) => {
    const clone = element.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.cm-placeholder').forEach((node) => node.remove());
    return clone.textContent?.trim() ?? '';
  });
  expect(composerText).toBe('');
});
