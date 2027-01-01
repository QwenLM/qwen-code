/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

test('keeps the desktop model trigger fixed while typing with inline Live Voice @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('realtime_voice');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/live/status', (route) =>
    route.fulfill({
      json: {
        v: 1,
        available: true,
        state: 'idle',
        shortcut: '',
        requirements: { host: 'ready', provider: 'ready' },
      },
    }),
  );
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);

  const surface = page.locator('[data-web-shell-composer-surface]');
  const model = surface.locator('[data-web-shell-model-button]');
  const live = surface.locator('[data-web-shell-live-inline-trigger]');
  const send = surface.locator('[data-web-shell-composer-submit]');
  await expect(model).toBeVisible();
  await expect(live).toBeVisible();
  await expect(live).toHaveAttribute('data-active', 'false');
  await expect(send).toBeHidden();
  const idle = (await model.boundingBox())!;

  await surface.locator('.cm-content[contenteditable="true"]').fill('Draft');
  await expect(live).toHaveCount(0);
  await expect(send).toBeVisible();
  expect(Math.abs((await model.boundingBox())!.x - idle.x)).toBeLessThanOrEqual(
    0.5,
  );
});
