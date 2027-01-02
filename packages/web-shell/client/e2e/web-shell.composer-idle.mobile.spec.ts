/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test('idle chat keeps reading actions beside the input without moving Send', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Hello', { id: 1 }),
      assistantTextEvent('Hi', { id: 2 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const { sessionId } = scenario;
  await page.goto(`/session/${encodeURIComponent(sessionId)}`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 2 }));
  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'Hi',
  );
  const input = page.locator('textarea[data-web-shell-composer-editor]');
  const send = page.locator('[data-web-shell-composer-submit]');
  const surface = page.locator('[data-web-shell-composer-surface]');
  const up = page.locator('[data-web-shell-mobile-caret-up]');
  for (const width of [320, 390, 820]) {
    await page.setViewportSize({ width, height: 844 });
    await input.blur();
    await expect(up).toBeHidden();
    await expect(send).toBeHidden();
    await input.tap({ trial: true });
    const idle = (await surface.boundingBox())!;
    const box = (await input.boundingBox())!;
    for (const name of ['Input history', 'Hide input', 'Expand editor']) {
      const action = page.getByRole('button', { name, exact: true });
      await action.tap({ trial: true });
      const gap = await action.evaluate((button) => {
        const editor = document.querySelector(
          'textarea[data-web-shell-composer-editor]',
        )!;
        return (
          button.getBoundingClientRect().left -
          editor.getBoundingClientRect().right
        );
      });
      expect(gap).toBeGreaterThanOrEqual(0);
    }
    await input.tap();
    await expect(up).toBeVisible();
    expect((await surface.boundingBox())!.height).toBeGreaterThan(idle.height);
    expect((await input.boundingBox())!.y).toBe(box.y);
    await expect(send).toBeHidden();
    await input.fill('Draft');
    await expect(send).toBeVisible();
    const target = (await send.boundingBox())!;
    expect(target).toMatchObject({ width: 44, height: 44 });
    await expect(send).toHaveCSS('border-radius', '50%');
    await input.blur();
    expect(await send.boundingBox()).toEqual(target);
    await input.fill('');
  }
});
