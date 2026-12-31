/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionLiveState,
} from '@qwen-code/sdk/daemon';
import type { DaemonPromptSettledListener } from '../../daemon/session/types';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  cleanupReact,
  mountReact,
  rerenderReact,
} from '../../test/reactHarness';
import { ArtifactPanel } from './ArtifactPanel';
import { SideTaskHistory } from './SideTaskHistory';
import { suppressReopen } from './SideTaskSubMenu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';

const client = {} as DaemonClient;
const store = getSessionCatalogStore(client);
const child = { sessionId: 'child', title: 'Build', workspaceCwd: '/w' };
const tab = {
  ...child,
  kind: 'side_task' as const,
  id: 'tab',
  parentSessionId: 'parent',
};
const connection = { ...child, status: 'connected', catchingUp: false };
let prompt = 'idle';
let blocks: unknown[] = [];
let settle: DaemonPromptSettledListener;
vi.mock('../../daemon/session/DaemonSessionProvider', async (original) => ({
  ...(await original<
    typeof import('../../daemon/session/DaemonSessionProvider')
  >()),
  useDaemonPromptSettled: (listener: DaemonPromptSettledListener) => {
    settle = listener;
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useWorkspace: () => ({ client }),
  useWorkspaceActions: () => ({}),
  useConnection: () => connection,
  useActions: () => ({}),
  usePromptStatus: () => prompt,
  useTranscriptBlocks: () => blocks,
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
  blocks = [];
  prompt = 'idle';
});
afterEach(() => {
  cleanupReact();
  store.markWorkspaceLiveStateUnavailable('/w');
});
function live(
  patch: Partial<DaemonSessionLiveState> = {},
): DaemonSessionLiveState {
  return {
    sessionId: 'child',
    clientCount: 1,
    hasActivePrompt: false,
    activeWorkState: 'idle',
    hasTurnError: false,
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}
function publish(...rows: DaemonSessionLiveState[]) {
  act(() => {
    store.applyLiveState('/w', rows, performance.now());
  });
}
const archiveTasks = vi.fn();
function panel(
  open = true,
  parent = 'parent',
  archive = false,
  props: Partial<ComponentProps<typeof ArtifactPanel>> = {},
  portalRoot?: HTMLElement,
) {
  const content = (
    <ArtifactPanel
      artifacts={[]}
      tabs={open ? [tab] : []}
      activeTabId={open ? 'tab' : null}
      reviewChanges={[]}
      selectedReviewPath={null}
      currentSessionId={parent}
      workspaceCwd="/w"
      sideTaskAvailable
      sideTaskLiveStateEnabled
      sideTasks={[
        { ...child, archivable: true },
        { ...child, sessionId: 'other', title: 'Other', archivable: true },
        {
          ...child,
          sessionId: 'foreign',
          workspaceCwd: '/other',
          title: 'Foreign',
        },
      ]}
      onCreateSideTask={vi.fn()}
      onArchiveSideTasks={archive ? archiveTasks : undefined}
      onSelectTab={vi.fn()}
      onCloseTab={vi.fn()}
      onOpenFilePreview={vi.fn()}
      onClose={vi.fn()}
      {...props}
    />
  );
  return (
    <I18nProvider language="en">
      {portalRoot ? (
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {content}
        </WebShellPortalRootContext.Provider>
      ) : (
        content
      )}
    </I18nProvider>
  );
}
function openSideTaskMenu(root: HTMLElement) {
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
}
function pressKey(target: HTMLElement, key: string, shiftKey = false) {
  const event = new KeyboardEvent('keydown', {
    key,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}
function pointerEvent(type: string, props: MouseEventInit = {}) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: 1,
    clientY: 1,
    ...props,
  });
  Object.defineProperty(event, 'pointerType', { value: 'mouse' });
  return event;
}
const icon = '[data-web-shell-session-status-icon]';
function status() {
  return document
    .querySelector(`[role="tab"] ${icon}`)
    ?.getAttribute('data-web-shell-session-status-icon');
}
function setConnectionField(key: string, value: unknown) {
  (connection as unknown as Record<string, unknown>)[key] = value;
}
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
  expect(trigger.closest('[role="menu"]')).toBeNull();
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

it('enters the filter when the menu container receives Tab', () => {
  const root = mountReact(panel(false));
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

it('resets filters when the parent changes while the menu is open', () => {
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
it('requires an observed terminal transition, never initial idle, missing or unknown', () => {
  publish(live());
  const root = mountReact(panel());
  expect(status()).toBeUndefined();
  publish(live({ hasActivePrompt: true }));
  expect(status()).toBe('running');
  publish(live({ activeWorkState: 'unknown' }));
  expect(status()).toBeUndefined();
  publish(live());
  expect(status()).toBe('unread');
  expect(root.querySelector('[role="tab"]')?.getAttribute('title')).toBe(
    'Build · Finished',
  );
  publish(live({ hasActivePrompt: true }));
  publish(live({ hasTurnError: true }));
  expect(status()).toBe('error');
  publish(live());
  expect(status()).toBeUndefined();
  publish(live({ hasActivePrompt: true }));
  publish(live());
  expect(status()).toBe('unread');
  rerenderReact(root, panel(true, 'different'));
  expect(status()).toBeUndefined();
  rerenderReact(root, panel());
  expect(status()).toBe('unread');
  publish(live({ hasRunningBackgroundTasks: true }));
  expect(status()).toBe('background');
  publish();
  expect(status()).toBeUndefined();
});
it('does not infer completion when hasTurnError is missing', () => {
  mountReact(panel());
  const active = live({ hasActivePrompt: true });
  delete active.hasTurnError;
  publish(active);
  expect(status()).toBe('running');
  const idle = live();
  delete idle.hasTurnError;
  publish(idle);
  expect(status()).toBeUndefined();
});
it('keeps a failed panel override when hasTurnError is missing', () => {
  mountReact(panel());
  act(() =>
    settle({ sessionId: 'child', promptId: 'failed', outcome: 'failed' }),
  );
  expect(status()).toBe('error');
  const idle = live();
  delete idle.hasTurnError;
  publish(idle);
  expect(status()).toBe('error');
});
it('keeps a snapshot background state over an active panel finish', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  const started = performance.now();
  prompt = 'idle';
  rerenderReact(root, panel());
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'turn',
      outcome: 'completed',
    }),
  );
  act(() => {
    store.applyLiveState(
      '/w',
      [live({ hasRunningBackgroundTasks: true })],
      started,
    );
  });
  expect(status()).toBe('background');
});
it('does not let an older snapshot attention state override a finished panel', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  const started = performance.now();
  prompt = 'idle';
  rerenderReact(root, panel());
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'turn',
      outcome: 'completed',
    }),
  );
  act(() => {
    store.applyLiveState(
      '/w',
      [live({ hasActivePrompt: true, isWaitingForPermission: true })],
      started,
    );
  });
  expect(status()).toBe('unread');
});
it('records cancellation immediately while reconnecting', () => {
  const root = mountReact(panel());
  publish(live({ hasActivePrompt: true }));
  publish(live());
  expect(status()).toBe('unread');
  connection.status = 'connecting';
  rerenderReact(root, panel());
  expect(status()).toBe('unread');
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'turn',
      outcome: 'cancelled',
      replay: true,
    }),
  );
  expect(status()).toBeUndefined();
  rerenderReact(root, panel(false));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const menuRow = Array.from(
    document.querySelectorAll('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Build'));
  expect(menuRow?.querySelector(icon)).toBeNull();
});
it('ignores queued prompt terminals while a turn is active', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  publish(live({ hasActivePrompt: true }));
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'queued',
      outcome: 'cancelled',
      queued: true,
    }),
  );
  rerenderReact(root, panel(false));
  publish(live());
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const menuRow = Array.from(
    document.querySelectorAll('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Build'));
  expect(
    menuRow
      ?.querySelector(icon)
      ?.getAttribute('data-web-shell-session-status-icon'),
  ).toBe('unread');
});
it('records cancellation before an active prompt transitions to idle', () => {
  const root = mountReact(panel());
  publish(live({ hasActivePrompt: true }));
  prompt = 'streaming';
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  act(() =>
    settle({ sessionId: 'child', promptId: 'turn', outcome: 'cancelled' }),
  );
  rerenderReact(root, panel(false));
  publish(live());
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const menuRow = Array.from(
    document.querySelectorAll('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Build'));
  expect(menuRow?.querySelector(icon)).toBeNull();
});
it('keeps a snapshot error while the open child reports no local status', () => {
  publish(live({ hasTurnError: true }));
  mountReact(panel());
  expect(status()).toBe('error');
});
it('ignores an in-flight response but accepts the next identical observation', () => {
  mountReact(panel());
  const running = live({ hasActivePrompt: true });
  const started = performance.now();
  act(() => settle({ sessionId: 'child', promptId: 'one', outcome: 'failed' }));
  act(() => {
    store.applyLiveState('/w', [running], started);
  });
  expect(status()).toBe('error');
  publish(running);
  expect(status()).toBe('running');
  publish(live());
  expect(status()).toBe('unread');
  act(() =>
    settle({ sessionId: 'child', promptId: 'two', outcome: 'cancelled' }),
  );
  expect(status()).toBeUndefined();
  publish(live({ hasTurnError: true }));
  expect(status()).toBe('error');
});
it('applies a replay settlement buffered while reconnecting', () => {
  const root = mountReact(panel());
  connection.status = 'connecting';
  rerenderReact(root, panel());
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'turn',
      outcome: 'failed',
      replay: true,
    }),
  );
  expect(status()).toBeUndefined();
  connection.status = 'connected';
  rerenderReact(root, panel());
  expect(status()).toBe('error');
});
it('keeps cancelled children undecorated after their tab unmounts until new work', () => {
  const root = mountReact(panel());
  publish(live({ hasActivePrompt: true }));
  publish(live());
  expect(status()).toBe('unread');
  act(() =>
    settle({ sessionId: 'child', promptId: 'turn', outcome: 'cancelled' }),
  );
  expect(status()).toBeUndefined();
  rerenderReact(root, panel(false));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const menuRow = () =>
    Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes('Build'),
    );
  expect(menuRow()?.querySelector(icon)).toBeNull();
  publish(live({ hasActivePrompt: true }));
  expect(
    menuRow()
      ?.querySelector(icon)
      ?.getAttribute('data-web-shell-session-status-icon'),
  ).toBe('running');
  publish(live());
  expect(
    menuRow()
      ?.querySelector(icon)
      ?.getAttribute('data-web-shell-session-status-icon'),
  ).toBe('unread');
});
it('does not let an older live observation clear cancellation', () => {
  const root = mountReact(panel());
  const startedBefore = performance.now();
  act(() =>
    settle({ sessionId: 'child', promptId: 'turn', outcome: 'cancelled' }),
  );
  expect(status()).toBeUndefined();
  act(() => {
    store.applyLiveState(
      '/w',
      [live({ hasActivePrompt: true })],
      startedBefore,
    );
  });
  expect(status()).toBeUndefined();
  act(() => {
    store.applyLiveState('/w', [live()], performance.now());
  });
  expect(status()).toBeUndefined();
  rerenderReact(root, panel(false));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const menuRow = () =>
    Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes('Build'),
    );
  expect(menuRow()?.querySelector(icon)).toBeNull();
  publish(live({ hasActivePrompt: true }));
  expect(
    menuRow()
      ?.querySelector(icon)
      ?.getAttribute('data-web-shell-session-status-icon'),
  ).toBe('running');
});
it('does not infer completion from non-prompt activity', () => {
  mountReact(panel());
  publish(live({ hasRunningBackgroundTasks: true }));
  expect(status()).toBe('background');
  publish(live());
  expect(status()).toBeUndefined();
  publish(live({ activeWorkState: 'active' }));
  expect(status()).toBe('running');
  publish(live());
  expect(status()).toBeUndefined();
});
it('keeps local active and attention statuses across a stale idle snapshot', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  publish(live());
  expect(status()).toBe('running');
  blocks = [{ kind: 'permission', sessionId: 'child' }];
  rerenderReact(root, panel());
  expect(status()).toBe('approval');
  publish(live());
  expect(status()).toBe('approval');
  blocks = [
    {
      kind: 'permission',
      sessionId: 'child',
      toolCall: { rawInput: { questions: [] } },
    },
  ];
  rerenderReact(root, panel());
  expect(status()).toBe('question');
  publish(live());
  expect(status()).toBe('question');
});
it('keeps a settlement observed while an active kind is still visible', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'turn',
      outcome: 'completed',
    }),
  );
  expect(status()).toBe('running');
  prompt = 'idle';
  rerenderReact(root, panel());
  expect(status()).toBe('unread');
  prompt = 'waiting';
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  prompt = 'idle';
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
});
it('accepts locally bound replay settlements and filters foreign outcomes', () => {
  const root = mountReact(panel());
  const terminal = {
    sessionId: 'child',
    promptId: 'turn',
    outcome: 'completed' as const,
  };
  act(() => settle({ ...terminal, replay: true }));
  expect(status()).toBe('unread');
  act(() => settle({ ...terminal, sessionId: 'parent', outcome: 'failed' }));
  expect(status()).toBe('unread');
  prompt = 'streaming';
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  blocks = [
    {
      kind: 'permission',
      sessionId: 'child',
      toolCall: { rawInput: { questions: [] } },
    },
  ];
  rerenderReact(root, panel());
  expect(status()).toBe('question');
  blocks = [{ kind: 'permission', sessionId: 'child' }];
  rerenderReact(root, panel());
  expect(status()).toBe('approval');
  blocks = [{ kind: 'permission', toolCall: { rawInput: { questions: [] } } }];
  rerenderReact(root, panel());
  expect(status()).toBe('question');
  blocks = [{ kind: 'permission' }];
  rerenderReact(root, panel());
  expect(status()).toBe('approval');
  blocks = [{ kind: 'permission', sessionId: 'another' }];
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  blocks = [
    {
      kind: 'permission',
      sessionId: 'child',
      resolved: 'allow_once',
      toolCall: { rawInput: { questions: [] } },
    },
  ];
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  blocks = [];
  prompt = 'idle';
  rerenderReact(root, panel());
  act(() => settle(terminal));
  expect(status()).toBe('unread');
  prompt = 'waiting';
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  prompt = 'idle';
  rerenderReact(root, panel());
  act(() => settle({ ...terminal, outcome: 'failed' }));
  expect(status()).toBe('error');
  connection.status = 'disconnected';
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
  connection.status = 'connected';
  connection.sessionId = 'another';
  prompt = 'streaming';
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
});
it('keeps unread across identical idle polls and clears it on a newer updatedAt', () => {
  mountReact(panel());
  publish(live({ hasActivePrompt: true }));
  publish(live());
  expect(status()).toBe('unread');
  publish(live(), live({ sessionId: 'other', hasActivePrompt: true }));
  expect(status()).toBe('unread');
  publish(live({ updatedAt: '2026-01-01T00:00:01.000Z' }));
  expect(status()).toBeUndefined();
});
it('prunes active work when the child leaves the live snapshot', () => {
  mountReact(panel());
  publish(live({ hasActivePrompt: true }));
  publish(live({ sessionId: 'other' }));
  publish(live());
  expect(status()).toBeUndefined();
});
it('keeps a panel override when a newer live snapshot omits the child', () => {
  mountReact(panel());
  act(() =>
    settle({ sessionId: 'child', promptId: 'turn', outcome: 'failed' }),
  );
  expect(status()).toBe('error');
  act(() => {
    store.applyLiveState(
      '/w',
      [live({ sessionId: 'other' })],
      performance.now(),
    );
  });
  expect(status()).toBe('error');
});
it('clears a failed panel override on a later explicit idle snapshot', () => {
  mountReact(panel());
  act(() =>
    settle({ sessionId: 'child', promptId: 'turn', outcome: 'failed' }),
  );
  expect(status()).toBe('error');
  publish(live());
  expect(status()).toBeUndefined();
});
it.each<[string, Partial<DaemonSessionLiveState>, string]>([
  [
    'approval',
    { hasActivePrompt: true, isWaitingForPermission: true },
    'approval',
  ],
  ['running', { hasActivePrompt: true }, 'running'],
])(
  'retires a completed panel override on a later %s snapshot',
  (_label, patch, expected) => {
    mountReact(panel());
    act(() =>
      settle({ sessionId: 'child', promptId: 'turn', outcome: 'completed' }),
    );
    expect(status()).toBe('unread');
    act(() => {
      store.applyLiveState('/w', [live(patch)], performance.now());
    });
    expect(status()).toBe(expected);
  },
);
it('masks bridge status while catching up or loading the transcript', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  setConnectionField('catchingUp', true);
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
  setConnectionField('catchingUp', false);
  setConnectionField('loadingTranscript', true);
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
  setConnectionField('loadingTranscript', false);
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  setConnectionField('workspaceCwd', '/other');
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
  setConnectionField('workspaceCwd', '/w');
  rerenderReact(root, panel());
  expect(status()).toBe('running');
});
it('maps retryStatus and backgroundTurn connection state', () => {
  const root = mountReact(panel());
  prompt = 'waiting';
  setConnectionField('retryStatus', {
    attempt: 1,
    maxRetries: 3,
    delayMs: 100,
    retryAt: 1,
  });
  rerenderReact(root, panel());
  expect(status()).toBe('retrying');
  expect(
    document.querySelector('[role="tab"]')?.getAttribute('title'),
  ).toContain('Retrying');
  setConnectionField('retryStatus', undefined);
  prompt = 'idle';
  setConnectionField('backgroundTurn', { turnId: 'bg' });
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  setConnectionField('backgroundTurn', undefined);
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
});
it('maps snapshot retryStatus', () => {
  publish(
    live({
      hasActivePrompt: true,
      retryStatus: {
        attempt: 1,
        maxRetries: 3,
        delayMs: 100,
        retryAt: 1,
      },
    }),
  );
  mountReact(panel());
  expect(status()).toBe('retrying');
});
it('does not subscribe or show status when live state is disabled', () => {
  publish(live({ hasActivePrompt: true }));
  const subscribeSpy = vi.spyOn(store, 'subscribeLiveSessionObservations');
  mountReact(panel(true, 'parent', false, { sideTaskLiveStateEnabled: false }));
  expect(status()).toBeUndefined();
  expect(subscribeSpy).not.toHaveBeenCalled();
  subscribeSpy.mockRestore();
});
it('does not show snapshot status without parent or workspace', () => {
  publish(live({ hasActivePrompt: true }));
  const subscribeSpy = vi.spyOn(store, 'subscribeLiveSessionObservations');
  const root = mountReact(
    panel(true, 'parent', false, { currentSessionId: undefined }),
  );
  expect(status()).toBeUndefined();
  rerenderReact(
    root,
    panel(true, 'parent', false, { workspaceCwd: undefined }),
  );
  expect(status()).toBeUndefined();
  expect(subscribeSpy).not.toHaveBeenCalled();
  subscribeSpy.mockRestore();
});
it('keeps the tab status icon decorative', () => {
  mountReact(panel());
  publish(live({ hasActivePrompt: true }));
  publish(live());
  const tabElement = document.querySelector('[role="tab"]');
  const tabIcon = tabElement?.querySelector(icon);
  expect(tabIcon?.getAttribute('aria-hidden')).toBe('true');
  expect(tabIcon?.hasAttribute('role')).toBe(false);
  expect(tabIcon?.hasAttribute('aria-label')).toBe(false);
  expect(tabElement?.textContent).toContain('Build · Finished');
});
it('keeps a settlement across an active kind change before idle', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  act(() =>
    settle({ sessionId: 'child', promptId: 'turn', outcome: 'completed' }),
  );
  blocks = [{ kind: 'permission', sessionId: 'child' }];
  rerenderReact(root, panel());
  expect(status()).toBe('approval');
  blocks = [];
  prompt = 'idle';
  rerenderReact(root, panel());
  expect(status()).toBe('unread');
});
