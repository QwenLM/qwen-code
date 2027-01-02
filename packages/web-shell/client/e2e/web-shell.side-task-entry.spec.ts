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
import { gotoSession } from './visuals/harness';

test.use({ hasTouch: true });

for (const width of [1440, 390]) {
  test(`keep New above a scrolling side task history at ${width}px`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width, height: 820 });
    const scenario = createWebShellDaemonScenario();
    for (let i = 0; i < 40; i++) {
      scenario.sessions.push({
        ...scenario.sessions[0]!,
        sessionId: `side-${i}`,
        displayName: `Task ${i}`,
        sourceType: 'side_task',
        sourceId: scenario.sessionId,
      });
    }
    scenario.capabilities.features.push('session_side_task');
    await page.addInitScript(() => {
      const layoutMap = new Map([['KeyN', 'n']]);
      Object.defineProperty(navigator, 'keyboard', {
        configurable: true,
        value: {
          getLayoutMap: async () => layoutMap,
          addEventListener() {},
          removeEventListener() {},
        },
      });
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(baseURL),
    });
    await gotoSession(
      page,
      scenario,
      daemon,
      width === 390 ? 'dark' : 'light',
      { composer: 'codemirror' },
    );
    const parent = page
      .locator('[data-web-shell-composer] .cm-content')
      .first();
    const editor = page.getByTestId('side-task-draft').locator('.cm-content');
    if (width === 390) {
      await page
        .getByRole('button', { name: 'Toggle menu', exact: true })
        .tap();
      const sidebarDrawer = page.getByRole('dialog', {
        name: 'Workspace sidebar',
      });
      await expect(sidebarDrawer).toBeVisible();
      await page.keyboard.press('Control+Alt+n');
      await expect(editor).not.toBeVisible();
      await sidebarDrawer
        .getByRole('button', { name: 'Collapse', exact: true })
        .tap();
      await expect(sidebarDrawer).toBeHidden();
    }
    await parent.press('Control+Alt+n');
    await expect(editor).toBeFocused();
    if (width === 1440) {
      await editor.fill('Keep this');
      await parent.press('Control+Alt+n');
      await expect(editor).toBeFocused();
      await expect(editor).toHaveText('Keep this');
      await expect(page.getByRole('tab', { name: /Side task/ })).toHaveCount(1);
    }
    await page.getByRole('button', { name: 'Close Side task' }).click();
    await expect(editor).not.toBeVisible();
    if (width === 390) {
      await page.getByRole('button', { name: 'More actions' }).click();
      // A mouse click leaves the pointer over the incoming Side task trigger.
      await page.getByRole('menuitem', { name: /right panel/i }).tap();
      await expect(page.getByRole('menu')).toHaveCount(0);
      await page
        .getByRole('dialog', { name: 'Right panel' })
        .evaluate(async (drawer) => {
          await Promise.all(
            drawer.getAnimations().map((animation) => animation.finished),
          );
        });
    } else {
      await page.getByRole('button', { name: 'Toggle right panel' }).click();
    }
    const actions = page.getByTestId('right-panel-empty-actions');
    const trigger = actions.getByRole('button', {
      name: /Side task/,
      expanded: false,
    });
    if (width === 390) await trigger.tap();
    else await trigger.press('Enter');
    const menu = page.getByRole('menu');
    const create = menu.getByRole('menuitem', { name: 'New', exact: true });
    if (width === 1440) {
      await expect(create).toContainText(/Ctrl\+Alt\+N|⌥⌘N/);
      await expect(create).toHaveAttribute(
        'aria-keyshortcuts',
        /Control\+Alt\+N|Alt\+Meta\+N/,
      );
    } else {
      await expect(create).not.toContainText(/Ctrl\+Alt\+N|⌥⌘N/);
      expect(await create.getAttribute('aria-keyshortcuts')).toBeNull();
    }
    expect(
      await menu.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        return el.scrollTop;
      }),
    ).toBeGreaterThan(0);
    await expect(create).toBeInViewport({ ratio: 1 });
    if (width === 1440) {
      await page.keyboard.press('Home');
      await expect(create).toBeFocused();
      await page.keyboard.press('Enter');
    } else {
      await create.tap();
    }
    await expect(editor).toBeFocused();
    expect(
      daemon.requests.filter((r) => r.path.endsWith('/side-task')),
    ).toHaveLength(0);
  });
}
