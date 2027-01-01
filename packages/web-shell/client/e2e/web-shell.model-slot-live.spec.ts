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

for (const state of ['idle', 'listening']) {
  test(`keeps the desktop model trigger fixed while typing with inline Live Voice ${state} @smoke`, async ({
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
          state,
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
    const active = state === 'listening';
    await expect(live).toHaveAttribute('data-active', String(active));
    await expect(send).toBeHidden();
    const before = (await model.boundingBox())!;

    await surface.locator('.cm-content[contenteditable="true"]').fill('Draft');
    await expect(send).toBeVisible();
    if (active) {
      await expect(live).toBeVisible();
    } else {
      await expect(live).toHaveCount(0);
    }
    expect(
      Math.abs((await model.boundingBox())!.x - before.x),
    ).toBeLessThanOrEqual(0.5);
  });
}
