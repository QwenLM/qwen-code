/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Locator } from './utils/test';
import {
  createWebShellDaemonScenario,
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

test.use({ viewport: { width: 375, height: 812 } });

async function invalidKeyTargets(keys: Locator, checkVertical: boolean) {
  return keys.evaluateAll((buttons, vertical) => {
    const toolbar = buttons[0]!.closest('.overflow-auto')!;
    const box = toolbar.getBoundingClientRect();
    const bounds = buttons.map((button) => button.getBoundingClientRect());
    return buttons
      .filter((_, index) => {
        const key = bounds[index]!;
        return (
          key.width < 44 ||
          key.height < 44 ||
          key.left < box.left ||
          key.right > box.right ||
          (vertical && (key.top < box.top || key.bottom > box.bottom)) ||
          bounds
            .slice(index + 1)
            .some(
              (next) =>
                key.left < next.right &&
                key.right > next.left &&
                key.top < next.bottom &&
                key.bottom > next.top,
            )
        );
      })
      .map((button) => button.getAttribute('aria-label'));
  }, checkVertical);
}

async function expectKeyTargets(keys: Locator, count: number) {
  await expect(keys).toHaveCount(count);
  expect(await invalidKeyTargets(keys, true)).toEqual([]);
}

async function expectKeyInsideToolbar(button: Locator) {
  const state = await button.evaluate((element) => {
    const toolbar = element.closest('.overflow-auto')!;
    const box = toolbar.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    return {
      label: element.getAttribute('aria-label'),
      inside:
        rect.width >= 44 &&
        rect.height >= 44 &&
        rect.left >= box.left &&
        rect.right <= box.right &&
        rect.top >= box.top &&
        rect.bottom <= box.bottom,
    };
  });
  expect(state.inside, state.label ?? undefined).toBe(true);
}

test('fits terminal touch keys and keeps Ctrl keyboard focus @smoke', async ({
  browserName,
  context,
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [...DEFAULT_DAEMON_CAPABILITIES_FEATURES, 'web_terminal'],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.routeWebSocket(/\/terminal\?/, (socket) => {
    let snapshotSent = false;
    socket.onMessage(() => {
      if (snapshotSent) return;
      snapshotSent = true;
      socket.send(
        '\x00{"type":"snapshot","replay":false,"handlesPrimaryDa":false}',
      );
      socket.send(Buffer.from('$ '));
    });
  });

  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await page.keyboard.press('Control+Backquote');
  const panel = page.locator('[data-web-terminal]');
  const ctrl = panel.getByRole('button', { name: 'Ctrl', exact: true });
  await expect(ctrl).toBeEnabled();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '14px';
  });
  const mainKeys = panel.getByRole('button', {
    name: /^(Ctrl|Ctrl\+C|Esc|Tab|←|↑|↓|→)$/,
  });
  await expectKeyTargets(mainKeys, 8);

  await ctrl.focus();
  await page.keyboard.press('Enter');
  await expect(ctrl).toBeFocused();
  if (browserName === 'chromium') {
    await page.keyboard.press('Tab');
    await expect(
      panel.getByRole('button', { name: 'Ctrl+A', exact: true }),
    ).toBeFocused();
  }
  const letters = panel.getByRole('button', { name: /^Ctrl\+[A-Z]$/ });
  await expectKeyTargets(letters, 26);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectKeyTargets(letters, 26);

  await page.setViewportSize({ width: 375, height: 500 });
  const toolbar = panel.locator('.overflow-auto').first();
  const scroll = await toolbar.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    touchAction: getComputedStyle(element).touchAction,
    noDrag: element.closest('[data-vaul-no-drag]') !== null,
  }));
  expect(scroll.touchAction).toBe('pan-y');
  expect(scroll.noDrag).toBe(true);
  expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.clientWidth);
  expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  expect(await invalidKeyTargets(letters, false)).toEqual([]);
  if (browserName === 'chromium') {
    const bounds = await toolbar.boundingBox();
    if (!bounds) throw new Error('The terminal toolbar is not laid out.');
    const client = await context.newCDPSession(page);
    const x = bounds.x + bounds.width / 2;
    const swipe = async (fromRatio: number, toRatio: number) => {
      const startY = bounds.y + bounds.height * fromRatio;
      const endY = bounds.y + bounds.height * toRatio;
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y: startY }],
      });
      for (let step = 1; step <= 4; step++) {
        await client.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y: startY + ((endY - startY) * step) / 4 }],
        });
        await page.waitForTimeout(40);
      }
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
    };
    await swipe(0.8, 0.2);
    await expect
      .poll(() => toolbar.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    await expectKeyInsideToolbar(
      panel.getByRole('button', { name: 'Ctrl+Z', exact: true }),
    );
    await swipe(0.2, 0.8);
    await expectKeyInsideToolbar(
      panel.getByRole('button', { name: 'Ctrl+A', exact: true }),
    );
  }

  await ctrl.focus();
  await page.keyboard.press('Space');
  await expect(ctrl).toBeFocused();
  await expectKeyTargets(mainKeys, 8);
});
