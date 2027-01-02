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
  test(`side task alerts reopen the existing task at ${width}px @smoke`, async ({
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
    scenario.capabilities.sessionLiveStatePollIntervalMs = 1000;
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
    await observe(false);
    await observe(true);
    await expect(action).toBeVisible();
    await expect(toast).toContainText('Waiting for approval');
    if (width === 390) {
      await page.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Toggle right panel' }).click();
    } else {
      await page
        .getByRole('button', { name: 'Toggle right panel' })
        .first()
        .click();
    }
    const panel =
      width === 390
        ? page.getByRole('dialog', { name: 'Right panel' })
        : page.locator('aside[aria-label="Right panel"]');
    await expect(panel).toBeVisible();
    if (width === 390) {
      await expect
        .poll(() =>
          panel.evaluate((dialog) => {
            const first = dialog.querySelector<HTMLElement>(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            );
            return Boolean(
              first && !first.closest('[data-web-shell-toast-host]'),
            );
          }),
        )
        .toBe(true);
    }
    const firstEmptyAction = panel
      .getByTestId('right-panel-empty-actions')
      .getByRole('button')
      .first();
    await observe(false);
    await observe(true);
    await expect(action).toBeVisible();
    await expect
      .poll(async () => {
        const toastBox = await toast.boundingBox();
        const panelBox = await panel.boundingBox();
        if (!toastBox || !panelBox) return false;
        if (width === 1440) {
          return toastBox.x + toastBox.width <= panelBox.x;
        }
        const headerBottom = await panel
          .getByRole('button', { name: 'Toggle right panel' })
          .evaluate(
            (button) =>
              button.parentElement?.parentElement?.getBoundingClientRect()
                .bottom ?? 0,
          );
        const actionBox = await firstEmptyAction.boundingBox();
        return Boolean(
          actionBox &&
            toastBox.y >= headerBottom &&
            toastBox.y + toastBox.height <= actionBox.y,
        );
      })
      .toBe(true);
    await capture('panel-alert');
    const dismissPanelToast = async () => {
      const dismiss = toast.getByRole('button', {
        name: 'Dismiss notification',
      });
      await dismiss.focus();
      await dismiss.click();
      await expect(toast).toHaveCount(0);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const active = document.activeElement;
            const dialog = document.querySelector(
              '[role="dialog"][aria-label="Right panel"], [data-slot="drawer-content"][data-state="open"]',
            );
            return Boolean(
              active && active !== document.body && dialog?.contains(active),
            );
          }),
        )
        .toBe(true);
    };
    if (width === 390) await dismissPanelToast();
    if (width === 1440) {
      await panel.getByRole('button', { name: 'Fullscreen' }).click();
      const fullscreen = page.getByRole('dialog', { name: 'Right panel' });
      await expect(fullscreen).toBeVisible();
      await observe(false);
      await observe(true);
      await expect(action).toBeVisible();
      await expect(
        fullscreen.locator('[data-web-shell-toast-host]'),
      ).toBeVisible();
      await expect
        .poll(async () => {
          const toastBox = await toast.boundingBox();
          const actionBox = await firstEmptyAction.boundingBox();
          const headerBottom = await fullscreen
            .getByRole('button', { name: 'Exit fullscreen' })
            .evaluate(
              (button) =>
                button.parentElement?.parentElement?.getBoundingClientRect()
                  .bottom ?? 0,
            );
          return Boolean(
            toastBox &&
              actionBox &&
              toastBox.y >= headerBottom &&
              toastBox.y + toastBox.height <= actionBox.y,
          );
        })
        .toBe(true);
      let reachedAction = false;
      for (let index = 0; index < 12; index += 1) {
        reachedAction = await page.evaluate(() =>
          Boolean(
            document.activeElement?.closest(
              '[data-web-shell-toast-host] button:not([aria-label])',
            ),
          ),
        );
        if (reachedAction) break;
        await page.keyboard.press('Tab');
      }
      expect(reachedAction).toBe(true);
      await fullscreen
        .getByTestId('right-panel-empty-actions')
        .getByRole('button')
        .last()
        .focus();
      await page.keyboard.press('Tab');
      await expect
        .poll(() =>
          fullscreen.evaluate((dialog) => {
            const first = dialog.querySelector<HTMLElement>(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            );
            return Boolean(first && document.activeElement === first);
          }),
        )
        .toBe(true);
      await dismissPanelToast();
      await fullscreen.getByRole('button', { name: 'Exit fullscreen' }).click();
      await expect(panel).toBeVisible();
    }
    await panel.getByRole('button', { name: 'Toggle right panel' }).click();
    await expect(panel).toBeHidden();
    await observe(false);
    await observe(true);
    await expect(action).toBeVisible();
    if (width === 1440) await action.press('Enter');
    else await action.click();
    await completeReplay(page, daemon, sessionId, events.length);
    await expect(child).toContainText('Build log ready');
    expect(creates).toBe(1);
    await capture('opened');
  });
}
