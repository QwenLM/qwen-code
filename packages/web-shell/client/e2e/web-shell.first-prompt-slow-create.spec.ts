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

const promptText = 'slow short message';

test('clears the welcome composer while slow session creation shows the optimistic bubble', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  let releaseCreate!: () => void;
  const createHeld = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let createObserved!: () => void;
  const createSeen = new Promise<void>((resolve) => {
    createObserved = resolve;
  });
  await page.route('**/session', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();
      return;
    }
    createObserved();
    await createHeld;
    await route.fallback();
  });

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/?language=en');
    const composer = page.locator(
      '[data-web-shell-composer-editor] .cm-content',
    );
    await composer.click();
    await page.keyboard.type(promptText);
    await page.locator('[data-web-shell-composer-submit]').click();
    await createSeen;

    await expect(
      page.locator('[data-message-row-key]').filter({ hasText: promptText }),
    ).toBeVisible();
    const composerText = () =>
      composer.evaluate((element) => {
        const clone = element.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('.cm-placeholder').forEach((node) => {
          node.remove();
        });
        return clone.textContent?.trim() ?? '';
      });
    expect(await composerText()).toBe('');
    expect(
      await page.evaluate(async () => {
        const snapshots: Array<{ bubbles: number; composer: string }> = [];
        for (let frame = 0; frame < 3; frame++) {
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => resolve());
          });
          const editor = document
            .querySelector('[data-web-shell-composer-editor] .cm-content')
            ?.cloneNode(true) as HTMLElement | undefined;
          editor?.querySelectorAll('.cm-placeholder').forEach((node) => {
            node.remove();
          });
          snapshots.push({
            bubbles: [
              ...document.querySelectorAll('[data-message-row-key]'),
            ].filter((node) => node.textContent?.includes('slow short message'))
              .length,
            composer: editor?.textContent?.trim() ?? '',
          });
        }
        return snapshots;
      }),
    ).toEqual([
      { bubbles: 1, composer: '' },
      { bubbles: 1, composer: '' },
      { bubbles: 1, composer: '' },
    ]);
  } finally {
    releaseCreate();
  }

  await expect
    .poll(() => daemon.promptRequests().length, { timeout: 10_000 })
    .toBe(1);
  expect(daemon.promptRequests()[0]?.path).toBe(
    `/session/${scenario.sessionId}/prompt`,
  );
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain(
    promptText,
  );
});
