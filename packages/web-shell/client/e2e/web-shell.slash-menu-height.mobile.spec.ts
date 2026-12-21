/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The mobile slash menu must spend the visible room above the soft keyboard
// on rows, not on chrome: it covers the editing-keys row (unreachable while
// the menu is open) and drops the inter-row gap, group divider and two-line
// description. At iPhone size with the keyboard open that buys six fully
// visible rows where the composer-top-anchored panel showed four.

import { expect, isIosMobileProject, test, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

const KEYBOARD_TOP = 437.5;
const COMPOSER_TEXTAREA = 'textarea[data-web-shell-composer-editor]';
const SKILL_COUNT = 50;

async function installKeyboard(page: Page): Promise<void> {
  await page.addInitScript((keyboardTop) => {
    let open = false;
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
          return open ? keyboardTop : window.innerHeight;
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
          const entries = listeners.get(type) ?? new Set<EventListener>();
          entries.add(listener);
          listeners.set(type, entries);
        },
        removeEventListener(type: string, listener: EventListener) {
          listeners.get(type)?.delete(listener);
        },
      },
    });
    const setKeyboard = (next: boolean) => {
      if (open === next) return;
      open = next;
      document.querySelector('[data-test-software-keyboard]')?.remove();
      if (open) {
        const band = document.createElement('div');
        band.dataset.testSoftwareKeyboard = '';
        Object.assign(band.style, {
          position: 'fixed',
          top: `${keyboardTop}px`,
          right: '0',
          bottom: '0',
          left: '0',
          zIndex: '10000',
          background: '#25272a',
          pointerEvents: 'auto',
        });
        document.body.append(band);
      }
      emit('resize');
    };
    (
      window as typeof window & {
        __setTestSoftwareKeyboard: (visible: boolean) => void;
      }
    ).__setTestSoftwareKeyboard = setKeyboard;
  }, KEYBOARD_TOP);
}

async function setKeyboard(page: Page, open: boolean): Promise<void> {
  await page.evaluate((next) => {
    (
      window as typeof window & {
        __setTestSoftwareKeyboard: (visible: boolean) => void;
      }
    ).__setTestSoftwareKeyboard(next);
  }, open);
}

async function openSlashMenu(page: Page): Promise<void> {
  const names = Array.from({ length: SKILL_COUNT }, (_, i) => {
    const base = `height-skill-${String(i + 1).padStart(2, '0')}`;
    // Real catalogs mix short names with long unbroken ones and long argument
    // hints; those must not wrap into a second line on mobile.
    return i % 5 === 2 ? `${base}-with-a-very-long-unbroken-suffix` : base;
  });
  const scenario = createWebShellDaemonScenario({
    supportedCommands: {
      availableCommands: names.map((name, i) => ({
        name,
        description: `Description for ${name} that is reasonably long.`,
        input: {
          hint:
            i % 5 === 2
              ? '[en|zh-CN|zh-TW|ru|ar|fr|de|es|pt|it|ja|ko]'
              : '<args>',
        },
        _meta: { source: 'skill' },
      })),
      availableSkills: names,
    },
    skills: {
      skills: names.map((name) => ({
        kind: 'skill' as const,
        name,
        description: `Description for ${name} that is reasonably long.`,
        argumentHint: '<args>',
        level: 'project' as const,
        status: 'ok' as const,
        modelInvocable: true,
      })),
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(test.info().project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: 0,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
  await page.locator(COMPOSER_TEXTAREA).tap();
  await page.keyboard.type('/');
  await expect(
    page.locator(
      '[data-web-shell-slash-menu][data-web-shell-mobile-slash-menu]',
    ),
  ).toBeVisible();
}

function measure(page: Page) {
  return page.evaluate(() => {
    const rect = (selector: string) => {
      const el = document.querySelector(selector);
      return el ? el.getBoundingClientRect() : null;
    };
    const menu = rect('[data-web-shell-slash-menu]')!;
    const list = document.querySelector<HTMLElement>(
      '[data-web-shell-slash-menu] [class*="slashList"]',
    )!;
    const listRect = list.getBoundingClientRect();
    const options = Array.from(
      list.querySelectorAll<HTMLElement>('[role="option"]'),
    ).map((option) => option.getBoundingClientRect());
    return {
      menu: { top: menu.top, bottom: menu.bottom, height: menu.height },
      textarea: rect('textarea[data-web-shell-composer-editor]')!,
      editingRow: rect('[data-web-shell-mobile-editing-actions]')!,
      send: rect('[data-web-shell-composer-submit]')!,
      listHeight: list.clientHeight,
      rowHeights: options.slice(0, 8).map((r) => Math.round(r.height)),
      optionCount: options.length,
      fullyVisible: options.filter(
        (r) => r.top >= listRect.top - 0.5 && r.bottom <= listRect.bottom + 0.5,
      ).length,
    };
  });
}

test('keyboard-open slash menu shows six rows and covers the keys row above the input @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installKeyboard(page);
  await openSlashMenu(page);
  await setKeyboard(page, true);
  await expect
    .poll(async () => (await measure(page)).fullyVisible)
    .toBeGreaterThanOrEqual(6);

  const m = await measure(page);
  expect(m.optionCount).toBe(SKILL_COUNT);
  // The panel stops above the input and reaches down over the editing-keys
  // row, which is what pays for the extra rows.
  expect(m.menu.bottom).toBeLessThanOrEqual(m.textarea.top);
  expect(m.menu.bottom).toBeGreaterThanOrEqual(m.editingRow.bottom - 1);
  expect(m.menu.top).toBeGreaterThanOrEqual(0);
  // Send stays reachable below the panel and above the keyboard.
  expect(m.send.top).toBeGreaterThanOrEqual(m.menu.bottom);
  expect(m.send.bottom).toBeLessThanOrEqual(KEYBOARD_TOP);
  // Long names/hints ellipsize instead of wrapping: every unselected row is
  // exactly one 44px touch target (row 0 carries the selected description).
  expect(m.rowHeights.slice(1).every((h) => h === 44)).toBe(true);

  // The covered keys are really unreachable: tapping a covered tail button
  // lands on the panel and accepts a row instead of activating the key.
  const isIosProject = isIosMobileProject(testInfo);
  const coveredButtonName = isIosProject ? 'Expand editor' : 'Hide keyboard';
  if (isIosProject) {
    await expect(
      page.getByRole('button', { name: 'Hide keyboard', exact: true }),
    ).toHaveCount(0);
  }
  const covered = await page
    .getByRole('button', { name: coveredButtonName, exact: true })
    .boundingBox();
  expect(covered).not.toBeNull();
  await page.touchscreen.tap(
    covered!.x + covered!.width / 2,
    covered!.y + covered!.height / 2,
  );
  await expect(page.locator('[data-web-shell-slash-menu]')).toBeHidden();
  await expect(page.locator(COMPOSER_TEXTAREA)).toHaveValue(
    /^\/height-skill-\d\d $/,
  );

  // Accepting restores the editing keys: the cover is menu-scoped.
  if (isIosProject) {
    await page
      .getByRole('button', { name: 'Expand editor', exact: true })
      .tap();
    await expect(
      page.locator('[data-web-shell-expanded-editor]'),
    ).toBeVisible();
  } else {
    await page
      .getByRole('button', { name: 'Hide keyboard', exact: true })
      .tap();
    await expect(page.locator(COMPOSER_TEXTAREA)).not.toBeFocused();
  }
});

test('a grown multiline draft never lets the panel cover the input', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installKeyboard(page);
  await openSlashMenu(page);
  await setKeyboard(page, true);
  await expect
    .poll(async () => (await measure(page)).fullyVisible)
    .toBeGreaterThanOrEqual(6);

  // Growing the draft moves the composer's top edge up; the panel's bottom
  // must track the textarea's top, not stay where the short draft put it.
  await page.locator(COMPOSER_TEXTAREA).fill('one\ntwo\nthree\nfour\nfive\n/');
  await expect(page.locator('[data-web-shell-slash-menu]')).toBeVisible();
  await expect
    .poll(async () => {
      const m = await measure(page);
      return m.textarea.height;
    })
    .toBeGreaterThan(80);
  const m = await measure(page);
  expect(m.menu.bottom).toBeLessThanOrEqual(m.textarea.top);
  expect(m.menu.top).toBeGreaterThanOrEqual(0);
  expect(m.send.bottom).toBeLessThanOrEqual(KEYBOARD_TOP);
});

test('slash menu cap tracks the keyboard opening and closing while open', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installKeyboard(page);
  await openSlashMenu(page);
  await setKeyboard(page, true);
  await expect
    .poll(async () => (await measure(page)).fullyVisible)
    .toBeGreaterThanOrEqual(6);

  // Dismissing the keyboard while the menu stays open must hand the freed
  // room to the list, up to the panel's own 460px maximum…
  await setKeyboard(page, false);
  await expect
    .poll(async () => (await measure(page)).fullyVisible)
    .toBeGreaterThanOrEqual(9);
  const tall = await measure(page);
  expect(tall.menu.height).toBeLessThanOrEqual(460 + 12);
  expect(tall.menu.bottom).toBeLessThanOrEqual(tall.textarea.top);

  // …and raising it again must shrink the panel back over the keys row.
  await setKeyboard(page, true);
  await expect
    .poll(async () => (await measure(page)).fullyVisible)
    .toBeGreaterThanOrEqual(6);
  const shut = await measure(page);
  expect(shut.menu.bottom).toBeLessThanOrEqual(shut.textarea.top);
  expect(shut.menu.bottom).toBeGreaterThanOrEqual(shut.editingRow.bottom - 1);
});
