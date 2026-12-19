/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Mobile software-keyboard viewport clearance, under-composer usage bar hiding,
// and iOS native keyboard-dismissal deduplication. Runs under both
// `mobile-chromium` (Pixel 7 Android) and `mobile-webkit` (iPhone 13 iOS).

import type { DaemonSessionStatsStatus } from '@qwen-code/sdk/daemon';
import type { Page } from '@playwright/test';
import { expect, isIosMobileProject, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const COMPOSER_TEXTAREA = 'textarea[data-web-shell-composer-editor]';
const VIEWPORT_HEIGHT = 844;
const KEYBOARD_TOP = 488;
const SAFE_AREA_BOTTOM = 34;

function buildStats(
  sessionId: string,
  workspaceCwd: string,
): DaemonSessionStatsStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd,
    sessionStartTimeMs: 1_000,
    durationMs: 600_000,
    promptCount: 3,
    models: {
      'qwen3.8-max': {
        api: { totalRequests: 12, totalErrors: 0, totalLatencyMs: 90_000 },
        tokens: {
          prompt: 2_120_000,
          candidates: 120_000,
          total: 2_240_000,
          cached: 1_144_800,
          thoughts: 30_000,
        },
        generation: {
          timedRequests: 12,
          totalTtftMs: 12_000,
          totalGenerationDurationMs: 1_176_000,
          totalThroughputOutputTokens: 120_000,
          totalTimedGenerationDurationMs: 1_176_000,
          totalOutputSpeedTokens: 120_000,
          totalOutputSpeedDurationMs: 1_176_000,
        },
      },
    },
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
  };
}

async function installSafeAreaAndKeyboardRig(
  page: Page,
  safeAreaBottom: number,
): Promise<void> {
  await page.addInitScript((bottomInset) => {
    const style = document.createElement('style');
    style.textContent = `[data-web-shell-root] { padding-bottom: ${bottomInset}px !important; }`;
    document.addEventListener('DOMContentLoaded', () =>
      document.head.appendChild(style),
    );

    let visibleHeight = window.innerHeight;
    const listeners = new Map<string, Set<EventListener>>();
    const emit = (type: string) => {
      for (const listener of listeners.get(type) ?? []) {
        listener(new Event(type));
      }
    };
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        get height() {
          return visibleHeight;
        },
        get width() {
          return window.innerWidth;
        },
        get offsetTop() {
          return 0;
        },
        get offsetLeft() {
          return 0;
        },
        get pageTop() {
          return 0;
        },
        get pageLeft() {
          return 0;
        },
        get scale() {
          return 1;
        },
        addEventListener(type: string, listener: EventListener) {
          const set = listeners.get(type) ?? new Set<EventListener>();
          set.add(listener);
          listeners.set(type, set);
        },
        removeEventListener(type: string, listener: EventListener) {
          listeners.get(type)?.delete(listener);
        },
      },
    });
    (
      window as typeof window & {
        __setVisualViewportHeight: (nextHeight: number) => void;
      }
    ).__setVisualViewportHeight = (nextHeight: number) => {
      visibleHeight = nextHeight;
      emit('resize');
    };
  }, safeAreaBottom);
}

async function setVisualViewportHeight(
  page: Page,
  height: number,
): Promise<void> {
  await page.evaluate((nextHeight) => {
    (
      window as typeof window & {
        __setVisualViewportHeight: (h: number) => void;
      }
    ).__setVisualViewportHeight(nextHeight);
  }, height);
}

test('eliminates duplicate bottom safe-area gap and hides usage stats while the keyboard is open @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: VIEWPORT_HEIGHT });
  await installSafeAreaAndKeyboardRig(page, SAFE_AREA_BOTTOM);

  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Check keyboard clearance on notched phones.', { id: 1 }),
      assistantTextEvent(
        'Verifying that safe-area padding is not subtracted twice.',
        { id: 2 },
      ),
      turnCompleteEvent('turn-1', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let statsReads = 0;
  await page.route('**/session/*/stats', (route) => {
    statsReads += 1;
    return route.fulfill({
      json: buildStats(scenario.sessionId, scenario.workspaceCwd),
    });
  });

  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  const conn = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: conn.sessionId, replayedCount: 3 }),
  );

  const root = page.locator('[data-web-shell-root]');
  const surface = page.locator('[data-web-shell-composer-surface]');
  const usageBar = page.locator('[data-web-shell-composer-usage]');

  await expect(usageBar).toBeVisible();
  await expect(root).not.toHaveAttribute('data-visual-viewport-occluded', '');

  // Minor visualViewport shrink smaller than the reserved 34px bottom safe area
  // must not mark the content box occluded or hide the usage bar.
  await setVisualViewportHeight(page, VIEWPORT_HEIGHT - 12);
  await expect
    .poll(() =>
      root.evaluate((el) => ({
        full: getComputedStyle(el)
          .getPropertyValue('--web-shell-visual-viewport-inset-bottom')
          .trim(),
        chat: getComputedStyle(el)
          .getPropertyValue('--web-shell-chat-viewport-inset-bottom')
          .trim(),
        occluded: el.hasAttribute('data-visual-viewport-occluded'),
      })),
    )
    .toEqual({ full: '12px', chat: '0px', occluded: false });
  await expect(usageBar).toBeVisible();

  // Opening the software keyboard occludes 356px from the screen bottom. The
  // full inset remains 356px for viewport-fixed dialogs, while the chat pane
  // subtracts the 34px root safe-area padding (322px) and hides the usage bar.
  const readsBeforeOpen = statsReads;
  await page.locator(COMPOSER_TEXTAREA).tap();
  await setVisualViewportHeight(page, KEYBOARD_TOP);
  await expect
    .poll(() =>
      root.evaluate((el) => ({
        full: getComputedStyle(el)
          .getPropertyValue('--web-shell-visual-viewport-inset-bottom')
          .trim(),
        chat: getComputedStyle(el)
          .getPropertyValue('--web-shell-chat-viewport-inset-bottom')
          .trim(),
        occluded: el.hasAttribute('data-visual-viewport-occluded'),
      })),
    )
    .toEqual({ full: '356px', chat: '322px', occluded: true });
  await expect(usageBar).toBeHidden();

  // The composer rests directly above the keyboard with only its 14px bottom
  // margin — never lifted by an extra 34px safe-area band or 26px usage bar.
  await expect
    .poll(async () => {
      const box = await surface.boundingBox();
      return box ? Math.round(KEYBOARD_TOP - (box.y + box.height)) : -1;
    })
    .toBeLessThanOrEqual(16);
  const openBox = (await surface.boundingBox())!;
  expect(openBox.y + openBox.height).toBeLessThanOrEqual(KEYBOARD_TOP);

  // Dismissing the keyboard immediately restores the usage bar without
  // triggering an extra /stats fetch.
  await setVisualViewportHeight(page, VIEWPORT_HEIGHT);
  await expect(root).not.toHaveAttribute('data-visual-viewport-occluded', '');
  await expect(usageBar).toBeVisible();
  expect(statsReads).toBe(readsBeforeOpen);
});

test('keeps welcome composer flush above the keyboard without double-counting bottom safe area @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: VIEWPORT_HEIGHT });
  await installSafeAreaAndKeyboardRig(page, SAFE_AREA_BOTTOM);
  await installMockDaemon(page, createWebShellDaemonScenario(), {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/');

  const root = page.locator('[data-web-shell-root]');
  const surface = page.locator('[data-web-shell-composer-surface]');
  await page.locator(COMPOSER_TEXTAREA).tap();
  await setVisualViewportHeight(page, KEYBOARD_TOP);

  await expect
    .poll(() =>
      root.evaluate((el) =>
        getComputedStyle(el)
          .getPropertyValue('--web-shell-chat-viewport-inset-bottom')
          .trim(),
      ),
    )
    .toBe('322px');
  await expect
    .poll(async () => {
      const box = await surface.boundingBox();
      return box ? Math.round(KEYBOARD_TOP - (box.y + box.height)) : -1;
    })
    .toBeLessThanOrEqual(24);
  const box = (await surface.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(KEYBOARD_TOP);
});

test('deduplicates Hide keyboard on iOS (inline and expanded) while preserving equal narrow-key widths and Android dismissal @smoke', async ({
  page,
}, testInfo) => {
  const isIosProject = isIosMobileProject(testInfo);
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Compare iOS and Android editing rows.', { id: 1 }),
      assistantTextEvent('Ready.', { id: 2 }),
      turnCompleteEvent('turn-1', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  const conn = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: conn.sessionId, replayedCount: 3 }),
  );

  const textarea = page.locator(COMPOSER_TEXTAREA);
  const inlineHideKeyboard = page.getByRole('button', {
    name: 'Hide keyboard',
    exact: true,
  });
  const expandButton = page.getByRole('button', {
    name: 'Expand editor',
    exact: true,
  });

  await textarea.tap();
  await expect(textarea).toBeFocused();

  if (isIosProject) {
    await expect(inlineHideKeyboard).toHaveCount(0);
    await expect(
      page
        .locator('[data-web-shell-mobile-editing-actions]')
        .getByRole('button'),
    ).toHaveCount(7);

    // Narrow container tier (<= 313px): the single-button tail must share
    // equal width with the 6 editing keys rather than stretching to 2x width.
    for (const width of [240, 310]) {
      await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
      await expect
        .poll(async () => {
          const caretUp = await page
            .locator('[data-web-shell-mobile-caret-up]')
            .boundingBox();
          const expand = await expandButton.boundingBox();
          if (!caretUp || !expand) return Number.POSITIVE_INFINITY;
          return Math.abs(expand.width - caretUp.width);
        })
        .toBeLessThanOrEqual(2);
    }

    await page.setViewportSize({ width: 390, height: VIEWPORT_HEIGHT });
    await expandButton.tap();
    const dialog = page.locator('[data-web-shell-expanded-editor]');
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'Hide keyboard', exact: true }),
    ).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Done', exact: true }).tap();
    await expect(dialog).toBeHidden();
  } else {
    await expect(inlineHideKeyboard).toBeVisible();
    await expect(
      page
        .locator('[data-web-shell-mobile-editing-actions]')
        .getByRole('button'),
    ).toHaveCount(8);
    await inlineHideKeyboard.tap();
    await expect(textarea).not.toBeFocused();

    await expandButton.tap();
    const dialog = page.locator('[data-web-shell-expanded-editor]');
    await expect(dialog).toBeVisible();
    const expandedHideKeyboard = dialog.getByRole('button', {
      name: 'Hide keyboard',
      exact: true,
    });
    await expect(expandedHideKeyboard).toBeVisible();
    await expandedHideKeyboard.tap();
    await expect(dialog.locator('textarea')).not.toBeFocused();
  }
});

test('keyboard dismissal closes the mention panel, while focusing its search field keeps it @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Check mention panel dismissal.', { id: 1 }),
      assistantTextEvent('Ready.', { id: 2 }),
      turnCompleteEvent('turn-1', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/list?*', (route) =>
    route.fulfill({
      json: {
        kind: 'list',
        path: '.',
        entries: [{ name: 'notes.md', kind: 'file', ignored: false }],
        truncated: false,
      },
    }),
  );
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  const conn = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: conn.sessionId, replayedCount: 3 }),
  );

  const textarea = page.locator(COMPOSER_TEXTAREA);
  const panel = page.locator('[data-web-shell-mobile-at-mention-panel]');
  const insertAt = page
    .locator('[data-web-shell-mobile-editing-actions]')
    .getByRole('button', { name: 'Insert @', exact: true });

  await textarea.tap();
  await insertAt.tap();
  await expect(panel).toBeVisible();

  // The iOS accessory bar dismisses by blurring without any in-page pointer
  // event, so the window-level outside-pointer guard never runs.
  await textarea.evaluate((element) => element.blur());
  await expect(textarea).not.toBeFocused();
  await expect(panel).toHaveCount(0);

  // Moving focus into the panel's own search field must keep it mounted.
  await insertAt.tap();
  await expect(panel).toBeVisible();
  await expect(textarea).toBeFocused();
  await panel.getByRole('option', { name: /^Files\b/ }).tap();
  await expect(panel.getByRole('textbox', { name: 'Search' })).toBeFocused();
  await expect(panel).toBeVisible();
});
