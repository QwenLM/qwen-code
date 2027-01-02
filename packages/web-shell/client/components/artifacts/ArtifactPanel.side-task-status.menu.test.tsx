/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  cleanupReact,
  mountReact,
  rerenderReact,
} from '../../test/reactHarness';
import {
  archiveTasks,
  child,
  client,
  connection,
  live,
  openSideTaskMenu,
  panel,
  pointerEvent,
  pressKey,
  publish,
  store,
} from '../../test/side-task-status-harness';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { SideTaskHistory } from './SideTaskHistory';
import { suppressReopen } from './SideTaskSubMenu';

const icon = '[data-web-shell-session-status-icon]';
const { suppressReopenSpy } = vi.hoisted(() => ({
  suppressReopenSpy: vi.fn(),
}));
vi.mock('./SideTaskSubMenu', async (original) => {
  const actual = await original<typeof import('./SideTaskSubMenu')>();
  suppressReopenSpy.mockImplementation(actual.suppressReopen);
  return { ...actual, suppressReopen: suppressReopenSpy };
});
vi.mock('../../daemon/session/DaemonSessionProvider', async (original) => ({
  ...(await original<
    typeof import('../../daemon/session/DaemonSessionProvider')
  >()),
  useDaemonPromptSettled: () => undefined,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useWorkspace: () => ({ client }),
  useWorkspaceActions: () => ({}),
  useConnection: () => connection,
  useActions: () => ({}),
  usePromptStatus: () => 'idle',
  useTranscriptBlocks: () => [],
  useTranscriptHistory: () => ({}),
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../ChatPane', () => ({ ChatPane: () => null }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => {
  Object.assign(connection, child, { status: 'connected', catchingUp: false });
  const mutableConnection = connection as unknown as Record<string, unknown>;
  delete mutableConnection.backgroundTurn;
  delete mutableConnection.loadingTranscript;
  delete mutableConnection.retryStatus;
  archiveTasks.mockClear();
});
afterEach(() => {
  cleanupReact();
  store.markWorkspaceLiveStateUnavailable('/w');
});
it('bridges Tab between filter fields and leaves the menu from a row or input', () => {
  const root = mountReact(panel(false));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  openSideTaskMenu(root);
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const select = document.querySelector<HTMLSelectElement>('select')!;
  act(() => search.focus());
  const forward = pressKey(search, 'Tab');
  expect(forward.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(select);
  const toRow = pressKey(select, 'Tab');
  expect(toRow.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(row);
  const rowBackward = pressKey(row, 'Tab', true);
  expect(rowBackward.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(select);
  pressKey(select, 'Tab', true);
  expect(document.activeElement).toBe(search);
  const leaveBackward = pressKey(search, 'Tab', true);
  expect(leaveBackward.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(trigger);

  openSideTaskMenu(root);
  const nextRow = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  act(() => nextRow.focus());
  const rowForward = pressKey(nextRow, 'Tab');
  expect(rowForward.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(trigger);
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

it('moves focus from a menu row to the next visible control outside', () => {
  const root = mountReact(panel(false));
  openSideTaskMenu(root);
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  const next = document.createElement('button');
  next.textContent = 'After menu';
  Object.defineProperty(next, 'getClientRects', {
    value: () => [{}],
  });
  const guard = document.createElement('span');
  guard.setAttribute('data-radix-focus-guard', '');
  guard.tabIndex = 0;
  Object.defineProperty(guard, 'getClientRects', {
    value: () => [{}],
  });
  document.body.append(guard, next);
  try {
    act(() => row.focus());
    const event = pressKey(row, 'Tab');
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(next);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  } finally {
    guard.remove();
    next.remove();
  }
});

it('moves focus to the control before the trigger on Shift+Tab from filter', () => {
  const root = mountReact(panel(false));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  const prev = document.createElement('button');
  prev.textContent = 'Before menu';
  Object.defineProperty(prev, 'getClientRects', {
    value: () => [{}],
  });
  trigger.before(prev);
  try {
    openSideTaskMenu(root);
    const search = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    act(() => search.focus());
    const event = pressKey(search, 'Tab', true);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(prev);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  } finally {
    prev.remove();
  }
});

it('enters the filter forward and leaves backward when the menu container receives Tab', () => {
  const root = mountReact(panel(false));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  openSideTaskMenu(root);
  const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  act(() => menu.focus());
  expect(document.activeElement).toBe(menu);
  const event = pressKey(menu, 'Tab');
  expect(event.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(search);
  const prev = document.createElement('button');
  prev.textContent = 'Before menu';
  Object.defineProperty(prev, 'getClientRects', {
    value: () => [{}],
  });
  trigger.before(prev);
  try {
    act(() => menu.focus());
    const backward = pressKey(menu, 'Tab', true);
    expect(backward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(prev);
  } finally {
    prev.remove();
  }
});

it('keeps filter focus while hover opens a task submenu and leaves the row', async () => {
  const root = mountReact(panel(false, 'parent', true));
  openSideTaskMenu(root);
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  act(() => search.focus());
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  expect(document.activeElement).toBe(search);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
  expect(document.activeElement).toBe(search);
  const openItem = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Open'))!;
  const submenu = openItem.closest<HTMLElement>('[role="menu"]')!;
  act(() => openItem.dispatchEvent(pointerEvent('pointermove')));
  expect(document.activeElement).toBe(search);
  act(() =>
    submenu.dispatchEvent(
      new MouseEvent('mouseout', {
        bubbles: true,
        relatedTarget: document.body,
      }),
    ),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.body.contains(submenu)).toBe(true);
  expect(document.activeElement).toBe(search);
  const rootMenu = document.querySelector<HTMLElement>('[role="menu"]')!;
  act(() =>
    rootMenu.dispatchEvent(
      new MouseEvent('mouseout', {
        bubbles: true,
        relatedTarget: document.body,
      }),
    ),
  );
  act(() =>
    row.dispatchEvent(
      pointerEvent('pointerout', { relatedTarget: document.body }),
    ),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.body.contains(rootMenu)).toBe(true);
  expect(document.activeElement).toBe(search);
});

it('keeps filter focus when pointer enters an open submenu', async () => {
  const root = mountReact(panel(false, 'parent', true));
  openSideTaskMenu(root);
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  act(() => search.focus());
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  const openItem = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Open'))!;
  act(() => openItem.dispatchEvent(pointerEvent('pointermove')));
  expect(document.activeElement).toBe(search);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.body.contains(openItem)).toBe(true);
  expect(document.activeElement).toBe(search);
});

it('returns from a submenu item and leaves the menu on Tab', async () => {
  const root = mountReact(panel(false, 'parent', true));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  openSideTaskMenu(root);
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  act(() => search.focus());
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  let openItem = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Open'))!;
  act(() => openItem.dispatchEvent(pointerEvent('pointermove')));
  expect(document.activeElement).toBe(search);
  const backward = pressKey(openItem, 'Tab', true);
  expect(backward.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(row);

  await act(async () => {
    row.click();
    await Promise.resolve();
  });
  openItem = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Open'))!;
  act(() => openItem.focus());
  const forward = pressKey(openItem, 'Tab');
  expect(forward.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(trigger);
});

it('closes the previous submenu when hovering another row', async () => {
  const root = mountReact(panel(false, 'parent', true));
  openSideTaskMenu(root);
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const rows = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-testid="side-task-history"] [role="menuitem"]',
    ),
  );
  const build = rows.find((row) => row.textContent?.includes('Build'))!;
  const other = rows.find((row) => row.textContent?.includes('Other'))!;
  act(() => search.focus());
  act(() => build.dispatchEvent(pointerEvent('pointermove')));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(build.getAttribute('aria-expanded')).toBe('true');
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
  act(() => build.dispatchEvent(pointerEvent('pointermove')));
  expect(document.activeElement).toBe(search);
  expect(build.getAttribute('aria-expanded')).toBe('true');
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
  const buildOpen = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Open'))!;
  act(() => buildOpen.dispatchEvent(pointerEvent('pointermove')));
  expect(document.activeElement).toBe(search);
  act(() => other.dispatchEvent(pointerEvent('pointermove')));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(build.getAttribute('aria-expanded')).toBe('false');
  expect(other.getAttribute('aria-expanded')).toBe('true');
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
});

it('ignores Escape while the filter input is composing with a submenu open', async () => {
  const root = mountReact(panel(false, 'parent', true));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  act(() => input.focus());
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
  const composing = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(composing, 'isComposing', { value: true });
  act(() => input.dispatchEvent(composing));
  expect(composing.defaultPrevented).toBe(false);
  expect(composing.key).toBe('Escape');
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
  const escape = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  act(() => input.dispatchEvent(escape));
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

it('does not blur a composing filter input when hovering a row', () => {
  const root = mountReact(panel(false, 'parent', true));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  let blurred = false;
  input.addEventListener('blur', () => {
    blurred = true;
  });
  act(() => {
    input.focus();
    input.dispatchEvent(
      new Event('compositionstart', { bubbles: true, composed: true }),
    );
    row.dispatchEvent(pointerEvent('pointermove'));
  });
  expect(blurred).toBe(false);
  expect(document.activeElement).toBe(input);
  act(() =>
    input.dispatchEvent(
      new Event('compositionend', { bubbles: true, composed: true }),
    ),
  );
});

it('allows hover after a WebKit keyCode 229 submit keydown', async () => {
  const root = mountReact(panel(false, 'parent', true));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  act(() => {
    input.focus();
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    input.dispatchEvent(new Event('compositionend', { bubbles: true }));
  });
  const submit = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(submit, 'keyCode', { value: 229 });
  act(() => input.dispatchEvent(submit));
  expect(submit.defaultPrevented).toBe(false);
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
  expect(document.activeElement).toBe(input);
});

it('prevents non-IME Enter in the title search', () => {
  const root = mountReact(panel(false));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  act(() => input.focus());
  const enter = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  });
  act(() => input.dispatchEvent(enter));
  expect(enter.defaultPrevented).toBe(true);
  const composing = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(composing, 'isComposing', { value: true });
  act(() => input.dispatchEvent(composing));
  expect(composing.defaultPrevented).toBe(false);
});

it('ignores Escape on a WebKit keyCode 229 composition cancel', () => {
  const root = mountReact(panel(false));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  act(() => input.focus());
  const escape = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(escape, 'keyCode', { value: 229 });
  act(() => input.dispatchEvent(escape));
  expect(escape.defaultPrevented).toBe(false);
  expect(escape.key).toBe('Escape');
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
});

it('cancels a pending submenu hover open when composition starts', async () => {
  const root = mountReact(panel(false, 'parent', true));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  act(() => input.focus());
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  act(() =>
    input.dispatchEvent(
      new Event('compositionstart', { bubbles: true, composed: true }),
    ),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
  expect(document.activeElement).toBe(input);
  act(() =>
    input.dispatchEvent(
      new Event('compositionend', { bubbles: true, composed: true }),
    ),
  );
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
  expect(document.activeElement).toBe(input);
});

it('cancels a pending submenu hover open on keydown', async () => {
  const root = mountReact(panel(false, 'parent', true));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  act(() => input.focus());
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  act(() =>
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'a', bubbles: true }),
    ),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
  expect(document.activeElement).toBe(input);
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
  expect(document.activeElement).toBe(input);
});

it('lets hover focus rows after the filter blurred to nothing', () => {
  const root = mountReact(panel(false));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  act(() => input.focus());
  act(() => input.blur());
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  expect(document.activeElement).toBe(row);
});

it('resets filters after closing and reopening the menu', async () => {
  const root = mountReact(panel(false));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const select = document.querySelector<HTMLSelectElement>('select')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'bu');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    select.value = 'error';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  openSideTaskMenu(root);
  const nextInput = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const nextSelect = document.querySelector<HTMLSelectElement>('select')!;
  expect(nextInput).not.toBe(input);
  expect(nextInput.value).toBe('');
  expect(nextSelect.value).toBe('');
});

it('only suppresses a trusted reopen within the short window', () => {
  expect(suppressReopen(true, 1000, 1059)).toBe(true);
  expect(suppressReopen(true, 1000, 1060)).toBe(false);
  expect(suppressReopen(false, 1000, 1001)).toBe(false);
});

it('shares global listeners and removes them when the last submenu unmounts', () => {
  const add = vi.spyOn(document, 'addEventListener');
  const remove = vi.spyOn(document, 'removeEventListener');
  const captures = (type: string, calls = add.mock.calls) =>
    calls.filter(
      ([eventType, , options]) =>
        eventType === type &&
        (options === true ||
          (options as AddEventListenerOptions | undefined)?.capture === true),
    );
  try {
    let root = mountReact(panel(false, 'parent', true));
    openSideTaskMenu(root);
    const withSubmenus = {
      keydown: captures('keydown').length,
      composition: captures('compositionstart').length,
    };
    const compositionListeners = captures('compositionstart').map(
      (call) => call[1],
    );
    cleanupReact();
    const removed = new Set(
      captures('compositionstart', remove.mock.calls).map((call) => call[1]),
    );
    for (const listener of compositionListeners) {
      expect(removed.has(listener)).toBe(true);
    }
    add.mockClear();
    remove.mockClear();
    root = mountReact(panel(false, 'parent', false));
    openSideTaskMenu(root);
    expect(withSubmenus.keydown - captures('keydown').length).toBe(1);
    expect(withSubmenus.composition - captures('compositionstart').length).toBe(
      1,
    );
  } finally {
    add.mockRestore();
    remove.mockRestore();
  }
});

it('resets filters when reopened without remounting', () => {
  const tasks = [{ sessionId: 'a', title: 'Alpha' }];
  const render = (open: boolean) => (
    <I18nProvider language="en">
      <DropdownMenu open>
        <DropdownMenuTrigger asChild>
          <button type="button">menu</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <SideTaskHistory
            open={open}
            tasks={tasks}
            status={() => undefined}
            paused={false}
          >
            {(task) => (
              <DropdownMenuItem key={task.sessionId}>
                {task.title}
              </DropdownMenuItem>
            )}
          </SideTaskHistory>
        </DropdownMenuContent>
      </DropdownMenu>
    </I18nProvider>
  );
  const root = mountReact(render(false));
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const select = document.querySelector<HTMLSelectElement>('select')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'bu');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    select.value = 'error';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(input.value).toBe('bu');
  expect(select.value).toBe('error');
  rerenderReact(root, render(false));
  expect(document.querySelector('input[type="search"]')).toBe(input);
  expect(input.value).toBe('bu');
  rerenderReact(root, render(true));
  expect(document.querySelector('input[type="search"]')).toBe(input);
  expect(input.value).toBe('');
  expect(select.value).toBe('');
});

it('routes trigger hover suppression through the reopen guard', () => {
  const root = mountReact(panel(false));
  openSideTaskMenu(root);
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  act(() => search.focus());
  act(() =>
    search.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  expect(document.querySelector('[role="menu"]')).toBeNull();
  suppressReopenSpy.mockClear();
  suppressReopenSpy.mockReturnValueOnce(true);
  act(() =>
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
  );
  expect(suppressReopenSpy).toHaveBeenCalledWith(false, expect.any(Number));
  expect(document.querySelector('[role="menu"]')).toBeNull();
  suppressReopenSpy.mockReturnValueOnce(false);
  act(() =>
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
  );
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
});

it('clears the close timestamp on an explicit reopen', () => {
  const root = mountReact(panel(false));
  openSideTaskMenu(root);
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  act(() => search.focus());
  pressKey(search, 'Escape');
  expect(document.querySelector('[role="menu"]')).toBeNull();
  act(() => trigger.dispatchEvent(pointerEvent('pointerdown', { button: 0 })));
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  suppressReopenSpy.mockClear();
  act(() =>
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
  );
  expect(suppressReopenSpy).toHaveBeenCalledWith(false, 0);
});

it('does not close the menu if focus enters the filter before the close timer', async () => {
  const root = mountReact(panel(false, 'parent', true));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const row = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  act(() => input.focus());
  act(() => row.dispatchEvent(pointerEvent('pointermove')));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  const openItem = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Open'))!;
  const submenu = openItem.closest<HTMLElement>('[role="menu"]')!;
  act(() => openItem.dispatchEvent(pointerEvent('pointermove')));
  expect(document.activeElement).toBe(input);
  act(() =>
    submenu.dispatchEvent(
      new MouseEvent('mouseout', {
        bubbles: true,
        relatedTarget: document.body,
      }),
    ),
  );
  act(() => input.focus());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
});

it('keeps filter focus inside a shadow-DOM portal', async () => {
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const portal = document.createElement('div');
  shadow.appendChild(portal);
  document.body.appendChild(host);
  try {
    const root = mountReact(panel(false, 'parent', true, undefined, portal));
    openSideTaskMenu(root);
    const input = portal.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    const row = portal.querySelector<HTMLElement>('[role="menuitem"]')!;
    act(() => input.focus());
    act(() => row.dispatchEvent(pointerEvent('pointermove')));
    expect(shadow.activeElement).toBe(input);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(portal.querySelectorAll('[role="menu"]')).toHaveLength(2);
    expect(shadow.activeElement).toBe(input);
    const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Side task'),
    )!;
    const leave = pressKey(input, 'Tab', true);
    expect(leave.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(trigger);
  } finally {
    host.remove();
  }
});

it('allows programmatic focus of a menu item while filtering', () => {
  const load = vi.fn();
  const root = mountReact(
    panel(false, 'parent', false, {
      sideTaskMore: { loading: false, failed: true, load },
    }),
  );
  openSideTaskMenu(root);
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const retry = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((row) => row.textContent?.includes('Load more'))!;
  act(() => search.focus());
  act(() => retry.focus());
  expect(document.activeElement).toBe(retry);
  pressKey(retry, 'Enter');
  expect(load).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(search);
});

it('returns focus to search after keyboard activating Load more', () => {
  const load = vi.fn();
  const root = mountReact(
    panel(false, 'parent', false, {
      sideTaskMore: { loading: false, failed: false, load },
    }),
  );
  openSideTaskMenu(root);
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const more = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((row) => row.textContent?.trim() === 'Load more')!;
  act(() => more.focus());
  pressKey(more, 'Enter');
  expect(load).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(search);
});

it('closes the menu and resets filters when the parent changes', () => {
  const root = mountReact(panel(false));
  openSideTaskMenu(root);
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const select = document.querySelector<HTMLSelectElement>('select')!;
  act(() => {
    select.value = 'error';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'bu');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(input.value).toBe('bu');
  expect(select.value).toBe('error');
  rerenderReact(root, panel(false, 'other-parent'));
  expect(document.querySelector('[role="menu"]')).toBeNull();
  openSideTaskMenu(root);
  const resetInput = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const resetSelect = document.querySelector<HTMLSelectElement>('select')!;
  expect(resetInput).not.toBe(input);
  expect(resetInput.value).toBe('');
  expect(resetSelect.value).toBe('');
});

it('combines title and live status without archiving hidden rows', () => {
  publish(
    live({ hasTurnError: true }),
    live({ sessionId: 'other', hasTurnError: true }),
  );
  const root = mountReact(panel(false, 'parent', true));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const select = document.querySelector<HTMLSelectElement>(
    'select[aria-label="Status"]',
  )!;
  act(() => {
    select.value = 'error';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, '  BuIL ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const menu = () => document.querySelector('[role="menu"]')!.textContent;
  expect(menu()).toContain('Build');
  expect(menu()).not.toContain('Other');
  publish(live({ hasActivePrompt: true }));
  expect(menu()).toContain('No results');
  expect(menu()).not.toContain('Archive completed');
  publish(live({ hasTurnError: true }));
  const bulk = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((row) => row.textContent?.includes('Archive completed'))!;
  act(() => bulk.click());
  expect(archiveTasks).toHaveBeenCalledExactlyOnceWith([
    { ...child, archivable: true },
  ]);
});

it('disables bulk archive when matching rows have no archivable task', () => {
  const root = mountReact(panel(false, 'parent', true));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() =>
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
  );
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'Foreign');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const bulk = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((row) => row.textContent?.includes('Archive completed'))!;
  expect(bulk.hasAttribute('data-disabled')).toBe(true);
  act(() => bulk.click());
  expect(archiveTasks).not.toHaveBeenCalled();
});

it.each([true, false])(
  'shows only scoped live rows, without reordering (archive %s)',
  (archive) => {
    publish(
      live({ hasActivePrompt: true }),
      live({ sessionId: 'foreign', hasTurnError: true }),
    );
    const root = mountReact(panel(false, 'parent', archive));
    const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Side task'),
    )!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const rows = Array.from(
      document.querySelectorAll('[role="menuitem"]'),
    ).slice(0, 3);
    expect(rows.map((row) => row.textContent)).toEqual([
      'Build',
      'Other',
      'Foreign',
    ]);
    expect(rows[0]?.querySelector(icon)?.getAttribute('aria-label')).toBe(
      'Running',
    );
    expect(document.querySelectorAll(icon)).toHaveLength(1);
    publish(
      live({ isWaitingForPermission: true, hasActivePrompt: true }),
      live({ sessionId: 'other', isWaitingForUserQuestion: true }),
    );
    expect(rows[0]?.querySelector(icon)?.getAttribute('title')).toBe(
      'Waiting for approval',
    );
    expect(rows[1]?.querySelector(icon)?.getAttribute('aria-label')).toBe(
      'User input needed',
    );
    publish(live({ hasTurnError: true }));
    expect(rows[0]?.querySelector(icon)?.getAttribute('aria-label')).toBe(
      'Error',
    );
    expect(rows[1]?.querySelector(icon)).toBeNull();
    act(() => store.markWorkspaceLiveStateUnavailable('/w'));
    expect(document.querySelector(icon)).toBeNull();
  },
);
