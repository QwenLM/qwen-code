/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { isEditableTarget } from '../../utils/dom';
import { DialogShell } from '../dialogs/DialogShell';
import { clearPaletteStore } from './command-palette-frecency';
import {
  continueGuardedNavigation,
  registerUnsavedNavigationGuard,
} from '../../unsaved-navigation-guard';
import { SessionSearchDialog } from './SessionSearchDialog';
import { useSessionSearch } from './use-session-search';

vi.mock('./use-session-search', () => ({ useSessionSearch: vi.fn() }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type Props = ComponentProps<typeof SessionSearchDialog>;
let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;
let trigger: HTMLButtonElement;
let props: Props;
let search: ReturnType<typeof useSessionSearch>;
const fakeClient = {} as NonNullable<Props['client']>;

function Host({ options }: { options: Props }) {
  const [open, setOpen] = useState(true);
  return (
    <I18nProvider language="en">
      <WebShellPortalRootContext.Provider value={portal}>
        {open && (
          <SessionSearchDialog
            {...options}
            onClose={() => {
              options.onClose();
              setOpen(false);
            }}
          />
        )}
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
}

async function render(overrides: Partial<Props> = {}) {
  await act(async () =>
    root.render(<Host options={{ ...props, ...overrides }} />),
  );
}

function input() {
  return portal.querySelector<HTMLInputElement>('input')!;
}

async function key(key: string, options: KeyboardEventInit = {}) {
  let dispatched!: KeyboardEvent;
  await act(async () => {
    dispatched = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      composed: true,
      cancelable: true,
      ...options,
    });
    input().dispatchEvent(dispatched);
  });
  return dispatched;
}

async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  container = document.createElement('div');
  portal = document.createElement('div');
  trigger = document.createElement('button');
  trigger.textContent = 'Search';
  document.body.append(container, portal, trigger);
  trigger.focus();
  root = createRoot(container);
  search = {
    entries: [
      {
        session: { sessionId: 'same', displayName: 'First chat' },
        workspaceCwd: '/a',
      },
      {
        session: { sessionId: 'same', displayName: 'Second chat' },
        workspaceCwd: '/b',
      },
    ],
    loading: false,
    failed: false,
    retry: vi.fn(),
    progress: undefined,
    stopped: false,
    stop: vi.fn(),
  };
  vi.mocked(useSessionSearch).mockImplementation(() => search);
  props = {
    client: undefined,
    initialSessions: [],
    workspaces: [
      { cwd: '/a', displayName: 'Alpha' },
      { cwd: '/b', displayName: 'Beta' },
    ],
    includeStandalone: false,
    organizationEnabled: true,
    qualified: true,
    catalogKey: '',
    onClose: vi.fn(),
    onSelect: vi.fn(),
    onQueryChange: vi.fn(),
    restoreFocus: trigger,
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  portal.remove();
  trigger.remove();
  clearPaletteStore();
  vi.clearAllMocks();
});

it('focuses the real input through its ref and renders in the scoped portal', async () => {
  await render({ client: fakeClient });
  expect(vi.mocked(useSessionSearch).mock.lastCall?.[0].client).toBe(
    fakeClient,
  );
  expect(document.activeElement).toBe(input());
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(input().getAttribute('aria-activedescendant')).toBe(
    portal.querySelector('[role="option"]')!.id,
  );
});

it('navigates results and opens the selected workspace even when IDs collide', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await render();
    await key('ArrowDown');
    await key('ArrowUp');
    expect(
      portal.querySelector('[aria-selected="true"]')?.textContent,
    ).toContain('First chat');
    await key('ArrowDown');
    await key('Enter');
    expect(props.onSelect).toHaveBeenCalledExactlyOnceWith(search.entries[1]);
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(portal.querySelector('[role="dialog"]')).toBeNull();
    expect(
      consoleError.mock.calls
        .map((args) => args.join(' '))
        .filter((message) => message.includes('same key')),
    ).toEqual([]);
  } finally {
    consoleError.mockRestore();
  }
});

it('leaves modified arrow keys to the text input', async () => {
  await render();
  expect((await key('ArrowDown', { shiftKey: true })).defaultPrevented).toBe(
    false,
  );
  expect(portal.querySelector('[aria-selected="true"]')?.textContent).toContain(
    'First chat',
  );
});

it('highlights the original text when lowercasing changes its length', async () => {
  search.entries = [
    {
      session: { sessionId: 'istanbul', displayName: 'İstanbul session' },
      workspaceCwd: '/a',
    },
  ];
  await render();
  await type('session');
  const marks = portal.querySelectorAll('mark');
  expect(marks).toHaveLength(1);
  expect(marks[0].textContent).toBe('session');
});

it('closes with Escape and restores focus to the search trigger', async () => {
  await render();
  await key('Escape');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(props.onClose).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(trigger);
});

it('does not write session selections into command frecency', async () => {
  await render({ commandPalette: { commands: [] } });
  const sessionRow = portal.querySelector<HTMLElement>('[role="option"]')!;
  await act(async () => sessionRow.click());
  expect(props.onSelect).toHaveBeenCalledOnce();
  const raw = window.localStorage.getItem(
    'qwen-web-shell:command-palette-frecency:v1',
  );
  expect(raw ?? '').not.toContain('session:');
});

it('does not restore the trigger when a palette command takes over focus', async () => {
  const onRunCommand = vi.fn();
  await render({
    commandPalette: {
      commands: [
        {
          name: 'theme',
          description: 'Switch the theme',
          argumentHint: 'light|dark',
        },
      ],
      onRunCommand,
    },
  });
  await type('/theme');
  await key('Enter');
  expect(onRunCommand).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'theme' }),
    'insert',
  );
  expect(props.onClose).toHaveBeenCalledOnce();
  expect(portal.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(document.activeElement).not.toBe(trigger);
});

it('does not restore the trigger after opening a setting target', async () => {
  const onOpenSettingTarget = vi.fn();
  const fontSizeSetting = {
    key: 'ui.fontSize',
    category: 'UI',
    type: 'number',
    label: 'Font size',
    description: 'Base font size',
    default: 14,
    values: { effective: 14 },
    requiresRestart: false,
    writableScopes: ['workspace', 'user'],
  } as unknown as NonNullable<
    NonNullable<Props['commandPalette']>['workspaceSettings']
  >[number];
  await render({
    commandPalette: {
      workspaceSettings: [fontSizeSetting],
      settingsAvailable: true,
      workspaceSettingsWritable: true,
      onOpenSettingTarget,
    },
  });
  await type('Font size');
  const row = portal.querySelector<HTMLElement>(
    '[data-palette-item-id="setting:ui.fontSize"]',
  );
  expect(row).not.toBeNull();
  await act(async () => row!.click());
  expect(onOpenSettingTarget).toHaveBeenCalledOnce();
  expect(props.onClose).toHaveBeenCalledOnce();
  expect(portal.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(document.activeElement).not.toBe(trigger);
});

it('returns focus to the search input after keyboard-activating a filter tab', async () => {
  const onRunCommand = vi.fn();
  const originalScroll = Element.prototype.scrollIntoView;
  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
    scrolled.push(this);
  });
  try {
    await render({
      commandPalette: {
        commands: [
          { name: 'agents', description: 'List agents', autoSubmit: true },
          {
            name: 'theme',
            description: 'Switch the theme',
            argumentHint: 'light|dark',
          },
        ],
        onRunCommand,
      },
    });
    await type('/');
    scrolled.length = 0;
    const tab = portal.querySelector<HTMLButtonElement>(
      '[data-palette-filter="commands"]',
    )!;
    tab.focus();
    expect(document.activeElement).toBe(tab);
    await act(async () => tab.click());
    expect(document.activeElement).toBe(input());
    const activeAfterFilter = portal.querySelector(
      '[role="option"][aria-selected="true"]',
    );
    expect(activeAfterFilter).not.toBeNull();
    expect(scrolled.at(-1)).toBe(activeAfterFilter);
    await key('ArrowDown');
    const activeAfterArrow = portal.querySelector(
      '[role="option"][aria-selected="true"]',
    );
    expect(activeAfterArrow?.getAttribute('data-palette-item-id')).toBe(
      'command:theme',
    );
    expect(scrolled.at(-1)).toBe(activeAfterArrow);
    await key('Enter');
    expect(onRunCommand).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'theme' }),
      'insert',
    );
  } finally {
    Element.prototype.scrollIntoView = originalScroll;
  }
});

it('keeps clamped selection sticky across list shrink and regrow', async () => {
  await render();
  await key('ArrowDown');
  const activeIndex = () =>
    Array.from(portal.querySelectorAll('[role="option"]')).findIndex(
      (el) => el.getAttribute('aria-selected') === 'true',
    );
  expect(activeIndex()).toBe(1);

  search = { ...search, entries: [search.entries[0]] };
  await render();
  expect(activeIndex()).toBe(0);

  search = {
    ...search,
    entries: [
      search.entries[0],
      {
        session: { sessionId: 'same', displayName: 'Second chat' },
        workspaceCwd: '/b',
      },
    ],
  };
  await render();
  expect(activeIndex()).toBe(0);
});

it('carries the markers that keep the mobile drawer from swallowing gestures', async () => {
  await render();
  const panel = portal.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(panel.hasAttribute('data-web-shell-dialog')).toBe(true);
  expect(panel.hasAttribute('data-keyboard-scope')).toBe(true);

  // The drawer's document-level touchmove blocker exempts descendants of the
  // dialog marker, and its window-capture Escape handler leaves editable or
  // keyboard-scoped targets to the dialog. Both gestures can start on a row
  // or on the close button.
  const row = panel.querySelector<HTMLElement>('[role="option"]')!;
  const close = panel.querySelector<HTMLElement>('button[aria-label="close"]')!;
  expect(row.closest('[data-web-shell-dialog]')).toBe(panel);
  expect(isEditableTarget(row)).toBe(true);
  expect(isEditableTarget(close)).toBe(true);
});

it('does not open a result when Enter confirms an IME composition', async () => {
  await render();
  await key('Enter', { isComposing: true });
  await key('Enter', { keyCode: 229 });
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
});

it.each([
  ['isComposing', { isComposing: true }],
  ['keyCode 229', { keyCode: 229 }],
])(
  'keeps the dialog open when Escape cancels an IME composition (%s)',
  async (_name, init) => {
    await render();
    const escape = await key('Escape', init);
    expect(escape.defaultPrevented).toBe(false);
    expect(escape.key).toBe('Escape');
    expect(props.onClose).not.toHaveBeenCalled();
    expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  },
);

it('marks the primary workspace current when the selected workspace is omitted and switches with undefined', async () => {
  const onSelectWorkspace = vi.fn();
  props.workspaces = [
    { cwd: '/repo-a', displayName: 'Repo A', primary: true },
    { cwd: '/repo-b', displayName: 'Repo B', primary: false },
  ];
  await render({
    commandPalette: { onSelectWorkspace },
  });
  await type('Repo');
  const primary = portal.querySelector<HTMLElement>(
    '[data-palette-item-id="action:switch-workspace:/repo-a"]',
  );
  const secondary = portal.querySelector<HTMLElement>(
    '[data-palette-item-id="action:switch-workspace:/repo-b"]',
  );
  expect(primary?.textContent).toContain('Current workspace');
  expect(secondary?.textContent).not.toContain('Current workspace');
  await act(async () => primary!.click());
  expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith(undefined);
});

it('marks no workspace current when workspace context is explicitly absent', async () => {
  props.workspaces = [
    { cwd: '/repo-a', displayName: 'Repo A', primary: true },
    { cwd: '/repo-b', displayName: 'Repo B', primary: false },
  ];
  await render({
    commandPalette: {
      onSelectWorkspace: vi.fn(),
      selectedWorkspaceCwd: null,
    },
  });
  await type('Repo');
  const rows = portal.querySelectorAll(
    '[data-palette-item-id^="action:switch-workspace:"]',
  );
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.textContent).not.toContain('Current workspace');
  }
});

it('keeps the pinned item selected when pinning reorders the list', async () => {
  const actionMocks: Record<string, ReturnType<typeof vi.fn>> = {
    'action:open-skills': vi.fn(),
    'action:open-scheduled-tasks': vi.fn(),
    'action:open-event-inbox': vi.fn(),
    'action:open-token-usage': vi.fn(),
  };
  await render({
    commandPalette: {
      onNewSession: vi.fn(() => true),
      onOpenSkills: actionMocks['action:open-skills'],
      onOpenScheduledTasks: actionMocks['action:open-scheduled-tasks'],
      onOpenEventInbox: actionMocks['action:open-event-inbox'],
      onOpenTokenUsage: actionMocks['action:open-token-usage'],
    },
  });
  const rows = () =>
    Array.from(portal.querySelectorAll<HTMLElement>('[role="option"]'));
  const target = rows()[2];
  const targetId = target.getAttribute('data-palette-item-id')!;
  const targetAction = actionMocks[targetId];
  expect(targetAction).toBeDefined();
  await act(async () => {
    const event = new MouseEvent('pointermove', { bubbles: true });
    Object.defineProperty(event, 'pointerType', { value: 'mouse' });
    target.dispatchEvent(event);
  });
  expect(target.getAttribute('aria-selected')).toBe('true');

  const pin = target.querySelector<HTMLButtonElement>('[data-palette-pin]')!;
  await act(async () => {
    const event = new MouseEvent('pointermove', { bubbles: true });
    Object.defineProperty(event, 'pointerType', { value: 'mouse' });
    pin.dispatchEvent(event);
  });
  await act(async () => pin.click());
  expect(
    portal
      .querySelector('[role="option"][aria-selected="true"]')
      ?.getAttribute('data-palette-item-id'),
  ).toBe(targetId);

  await key('Enter');
  expect(targetAction).toHaveBeenCalledOnce();
  for (const [id, mock] of Object.entries(actionMocks)) {
    if (id !== targetId) expect(mock).not.toHaveBeenCalled();
  }
});

it('defers palette action activation while a navigation guard is active', async () => {
  const onOpenScheduledTasks = vi.fn();
  await render({
    commandPalette: {
      onNewSession: vi.fn(() => true),
      onOpenScheduledTasks,
    },
  });
  await type('Scheduled');
  const rows = Array.from(
    portal.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  expect(rows[0]?.getAttribute('data-palette-item-id')).toBe(
    'action:open-scheduled-tasks',
  );
  const guarded: Array<() => void> = [];
  const unregister = registerUnsavedNavigationGuard((proceed) => {
    guarded.push(proceed);
  });
  try {
    await key('Enter');
    expect(guarded).toHaveLength(1);
    expect(onOpenScheduledTasks).not.toHaveBeenCalled();
    expect(portal.querySelector('input')?.value).toBe('Scheduled');
    expect(portal.querySelector('[role="option"]')).not.toBeNull();
    await act(async () => {
      continueGuardedNavigation(guarded[0]!);
    });
    expect(onOpenScheduledTasks).toHaveBeenCalledOnce();
    expect(portal.querySelector('input')).toBeNull();
  } finally {
    unregister();
  }
});
it('runs non-navigating language actions without asking the guard', async () => {
  const change = vi.fn();
  const guard = vi.fn();
  const unregister = registerUnsavedNavigationGuard(guard);
  try {
    await render({
      commandPalette: {
        commands: [],
        languageAction: { label: 'Language', change },
      },
    });
    await type('language');
    const row = portal.querySelector<HTMLElement>(
      '[data-palette-item-id="action:language:ja"]',
    );
    expect(row).not.toBeNull();
    await act(async () => {
      row!.click();
    });
    expect(change).toHaveBeenCalledWith('ja');
    expect(guard).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledOnce();
  } finally {
    unregister();
  }
});
it('runs side-panel usage actions without asking the guard', async () => {
  const openUsage = vi.fn();
  const guard = vi.fn();
  const unregister = registerUnsavedNavigationGuard(guard);
  try {
    await render({ commandPalette: { onOpenTokenUsage: openUsage } });
    await type('token');
    const row = portal.querySelector<HTMLElement>(
      '[data-palette-item-id="action:open-token-usage"]',
    );
    expect(row).not.toBeNull();
    await act(async () => row!.click());
    expect(openUsage).toHaveBeenCalledOnce();
    expect(guard).not.toHaveBeenCalled();
  } finally {
    unregister();
  }
});
it('resets the highlight to the first result when the query changes', async () => {
  await render();
  await key('ArrowDown');
  let rows = Array.from(
    portal.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  expect(rows[1].getAttribute('aria-selected')).toBe('true');

  await type('chat');
  rows = Array.from(portal.querySelectorAll<HTMLElement>('[role="option"]'));
  expect(rows[0].getAttribute('aria-selected')).toBe('true');
  expect(rows[1].getAttribute('aria-selected')).toBe('false');
});

it('narrows the results to the workspaces whose names match the query', async () => {
  await render();
  await type('alpha');
  let rows = Array.from(
    portal.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('First chat');

  await type('beta');
  rows = Array.from(portal.querySelectorAll<HTMLElement>('[role="option"]'));
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('Second chat');

  // A query matching no workspace name is a plain session search and
  // leaves the results untouched.
  await type('zzz');
  rows = Array.from(portal.querySelectorAll<HTMLElement>('[role="option"]'));
  expect(rows).toHaveLength(2);
});

it('matches unnamed workspaces by basename and drops workspace-less rows in name mode', async () => {
  search.entries = [
    {
      session: { sessionId: 'legacy', displayName: 'Legacy chat' },
      workspaceCwd: '/tmp/legacy-api',
    },
    {
      session: { sessionId: 'other', displayName: 'Other chat' },
      workspaceCwd: '/tmp/other',
    },
    { session: { sessionId: 'free', displayName: 'Free chat' } },
  ];
  await render({
    workspaces: [{ cwd: '/tmp/legacy-api' }, { cwd: '/tmp/other' }],
  });
  await type('legacy');
  const rows = Array.from(
    portal.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('Legacy chat');
});

it('does not enter name mode on a workspace the search does not fetch', async () => {
  search.entries = [
    {
      session: { sessionId: 'a1', displayName: 'Alpha chat' },
      workspaceCwd: '/a',
    },
  ];
  await render({
    workspaces: [
      { cwd: '/a', displayName: 'Alpha' },
      { cwd: '/locked', displayName: 'Locked', trusted: false },
      { cwd: '/beta', displayName: 'Beta' },
    ],
    qualified: false,
    primaryWorkspaceCwd: '/a',
  });
  // An untrusted workspace is never in the fetch set...
  await type('locked');
  let rows = Array.from(
    portal.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('Alpha chat');
  // ...nor is a secondary workspace on a daemon without qualified search.
  await type('beta');
  rows = Array.from(portal.querySelectorAll<HTMLElement>('[role="option"]'));
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('Alpha chat');
  // A single searchable workspace keeps the session text filter.
  await type('alpha');
  rows = Array.from(portal.querySelectorAll<HTMLElement>('[role="option"]'));
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('Alpha chat');
});

it('uses the catalog only while a name match narrows the search', async () => {
  await render({ streamingSupported: true });
  await type('alpha');
  expect(vi.mocked(useSessionSearch).mock.lastCall?.[0]).toMatchObject({
    streamingSupported: false,
    exemptCwds: ['/a'],
  });
  await type('a');
  expect(vi.mocked(useSessionSearch).mock.lastCall?.[0]).toMatchObject({
    streamingSupported: true,
    exemptCwds: [],
  });
});

it('does not open a stale text hit while a name search is loading', async () => {
  search.loading = true;
  search.entries = search.entries.slice(0, 1);
  await render();
  await type('beta');
  expect(portal.querySelector('[role="option"]')).toBeNull();
  await key('Enter');
  expect(props.onSelect).not.toHaveBeenCalled();
});

it('confirms the narrowed row, not the filtered-out one', async () => {
  await render();
  await type('beta');
  await key('Enter');
  expect(props.onSelect).toHaveBeenCalledExactlyOnceWith(search.entries[1]);
  expect(props.onClose).toHaveBeenCalledOnce();
});

it('re-scrolls the active option after a query change keeps index 0', async () => {
  const original = Element.prototype.scrollIntoView;
  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
    scrolled.push(this);
  });
  try {
    await render();
    scrolled.length = 0;
    await type('chat');
    const active = portal.querySelector(
      '[role="option"][aria-selected="true"]',
    );
    expect(active).not.toBeNull();
    expect(scrolled.at(-1)).toBe(active);
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});

it('suppresses the resting row hover tint while navigating by keyboard', async () => {
  await render();
  let rows = Array.from(
    portal.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  // Pointer mode: the active row is filled, the resting row keeps the hover
  // affordance.
  expect(rows[0].classList.contains('bg-accent')).toBe(true);
  expect(rows[1].classList.contains('bg-accent')).toBe(false);
  expect(rows[1].classList.contains('hover:bg-accent/60')).toBe(true);

  await key('ArrowDown');
  rows = Array.from(portal.querySelectorAll<HTMLElement>('[role="option"]'));
  expect(rows[1].classList.contains('bg-accent')).toBe(true);
  expect(rows[1].classList.contains('hover:bg-accent/60')).toBe(false);
  expect(rows[0].classList.contains('bg-accent')).toBe(false);
  expect(rows[0].classList.contains('hover:bg-accent/60')).toBe(false);
});

it('matches a typed regex metacharacter literally', async () => {
  search.entries = [
    {
      session: { sessionId: 'paren', displayName: 'parse (legacy' },
      workspaceCwd: '/a',
    },
  ];
  await render();
  await type('(');
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  expect(portal.querySelector('mark')?.textContent).toBe('(');
});

it('ignores list keys while a dialog shell above holds focus', async () => {
  await render();
  const shellContainer = document.createElement('div');
  document.body.append(shellContainer);
  const shellRoot = createRoot(shellContainer);
  const closeShell = vi.fn();
  await act(async () =>
    shellRoot.render(
      <I18nProvider language="en">
        <DialogShell title="Rename session" onClose={closeShell}>
          <input aria-label="Rename input" />
        </DialogShell>
      </I18nProvider>,
    ),
  );
  const renameInput = document.querySelector<HTMLInputElement>(
    'input[aria-label="Rename input"]',
  )!;
  expect(document.activeElement).toBe(renameInput);
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(props.onClose).not.toHaveBeenCalled();
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => shellRoot.unmount());
  shellContainer.remove();
});

it('shows loading before the empty result and lets users retry partial failures', async () => {
  search.entries = [];
  search.loading = true;
  await render();
  await type('missing');
  expect(portal.textContent).toContain('Searching sessions…');
  expect(portal.textContent).not.toContain('No sessions found');
  search.loading = false;
  await render();
  expect(portal.textContent).toContain('No sessions found');
  expect(portal.textContent).toContain('Try a different title');
  search.failed = true;
  await render();
  expect(portal.textContent).toContain('Some sessions could not be searched.');
  expect(portal.textContent).not.toContain('No sessions found');
  search.entries = [
    {
      session: { sessionId: 'found', displayName: 'Available chat' },
      workspaceCwd: '/a',
    },
  ];
  await render();
  expect(portal.textContent).toContain('Some sessions could not be searched.');
  expect(portal.textContent).toContain('Available chat');
  const retry = Array.from(portal.querySelectorAll('button')).find(
    (button) => button.textContent === 'Try again',
  )!;
  expect(retry.closest('[role="listbox"]')).toBeNull();
  await act(async () => retry.click());
  expect(search.retry).toHaveBeenCalledOnce();
  expect(props.onClose).not.toHaveBeenCalled();
});

it('shows a useful recent-session empty state before a query', async () => {
  search.entries = [];
  await render();
  expect(portal.textContent).toContain(
    'Your recent sessions will appear here.',
  );
  expect(portal.textContent).not.toContain('No sessions found');
});

it('forwards queries to custom content without taking over its selection', async () => {
  await render({
    client: fakeClient,
    customContent: <button>Host result</button>,
  });
  expect(vi.mocked(useSessionSearch).mock.lastCall?.[0].client).toBeUndefined();
  await type('host query');
  expect(props.onQueryChange).toHaveBeenCalledExactlyOnceWith('host query');
  expect(portal.textContent).toContain('Host result');
  expect(portal.querySelector('[role="listbox"]')).toBeNull();
  expect(input().hasAttribute('aria-activedescendant')).toBe(false);
  await key('Enter');
  expect(props.onSelect).not.toHaveBeenCalled();
});

it('marks the desktop keyboard-shortcut footer for touch hiding via CSS', async () => {
  await render();
  const shortcuts = portal.querySelector<HTMLElement>(
    '[data-web-shell-search-shortcuts]',
  );
  expect(shortcuts).not.toBeNull();
  expect(shortcuts?.className).toContain('searchDialogKeyboardHints');
});

it('keeps the progress row visible after hits arrive and offers Stop', async () => {
  search = {
    ...search,
    loading: true,
    progress: {
      stage: 'content',
      completedWorkspaces: 1,
      totalWorkspaces: 3,
      activeWorkspace: '/b',
      scannedFiles: 40,
      totalFiles: 200,
      timedOutWorkspaces: [],
      truncatedWorkspaces: [],
    },
  };
  vi.mocked(useSessionSearch).mockImplementation(() => search);
  await render({ client: fakeClient });
  const status = portal.querySelector(
    '[role="region"][aria-label="Searching conversations"]',
  )!;
  expect(status.textContent).toContain('Searching conversations');
  expect(status.textContent).toContain('1/3 workspaces');
  expect(status.textContent).toContain('Beta');
  expect(status.textContent).toContain('40/200 files');
  // Hits are already on screen; the row must not disappear with the spinner.
  expect(portal.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
  const stop = [...status.querySelectorAll('button')].find(
    (button) => button.textContent === 'Stop',
  )!;
  await act(async () => stop.click());
  expect(search.stop).toHaveBeenCalledOnce();
});

it('shows a partial-result notice with retry when a workspace timed out, and hides the 200-file notice when uncapped', async () => {
  search = {
    ...search,
    progress: {
      stage: 'content',
      completedWorkspaces: 2,
      totalWorkspaces: 2,
      timedOutWorkspaces: ['/b'],
      truncatedWorkspaces: [],
    },
  };
  vi.mocked(useSessionSearch).mockImplementation(() => search);
  await render({ client: fakeClient });
  await type('needle');
  expect(portal.textContent).toContain(
    'Some workspaces timed out, so their results are partial.',
  );
  expect(portal.textContent).not.toContain(
    'Only the 200 most recent sessions per workspace are searched.',
  );
});

it('shows the 200-file cap notice only when at least one workspace was truncated', async () => {
  const progress = {
    stage: 'content' as const,
    completedWorkspaces: 2,
    totalWorkspaces: 2,
    timedOutWorkspaces: [],
    truncatedWorkspaces: ['/a'],
  };
  search = { ...search, progress };
  vi.mocked(useSessionSearch).mockImplementation(() => search);
  await render({ client: fakeClient });
  await type('needle');
  expect(portal.textContent).toContain(
    'Only the 200 most recent sessions per workspace are searched.',
  );

  // Same query, cap no longer reported: the notice must key on the truncation
  // list alone, not on the query being non-empty.
  search = { ...search, progress: { ...progress, truncatedWorkspaces: [] } };
  vi.mocked(useSessionSearch).mockImplementation(() => search);
  await render({ client: fakeClient });
  await type('needle');
  expect(portal.textContent).not.toContain(
    'Only the 200 most recent sessions per workspace are searched.',
  );
});

it('switches the workspace scope and forwards it to the hook', async () => {
  await render({ client: fakeClient });
  const group = portal.querySelector('[role="group"]')!;
  expect(group.closest('[role="listbox"]')).toBeNull();
  const buttons = [...group.querySelectorAll('button')];
  expect(buttons.map((button) => button.textContent)).toEqual([
    'All workspaces',
    'Current workspace',
  ]);
  expect(buttons[0]!.getAttribute('aria-pressed')).toBe('true');
  buttons[1]!.focus();
  expect(document.activeElement).toBe(buttons[1]);
  await act(async () => buttons[1]!.click());
  expect(buttons[1]!.getAttribute('aria-pressed')).toBe('true');
  expect(document.activeElement).toBe(input());
  expect(vi.mocked(useSessionSearch).mock.lastCall?.[0].scope).toBe('current');
});

it('re-scrolls the active option after a scope change keeps index 0', async () => {
  const original = Element.prototype.scrollIntoView;
  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
    scrolled.push(this);
  });
  try {
    await render({ client: fakeClient });
    scrolled.length = 0;
    const group = portal.querySelector('[role="group"]')!;
    const buttons = [...group.querySelectorAll('button')];
    buttons[1]!.focus();
    await act(async () => buttons[1]!.click());
    const active = portal.querySelector(
      '[role="option"][aria-selected="true"]',
    );
    expect(active).not.toBeNull();
    expect(scrolled.at(-1)).toBe(active);

    scrolled.length = 0;
    buttons[1]!.focus();
    await act(async () => buttons[1]!.click());
    const activeAfterReselect = portal.querySelector(
      '[role="option"][aria-selected="true"]',
    );
    expect(activeAfterReselect).not.toBeNull();
    expect(scrolled.at(-1)).toBe(activeAfterReselect);
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});

it('scrolls the active option inside a shadow-root portal', async () => {
  const originalScroll = Element.prototype.scrollIntoView;
  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
    scrolled.push(this);
  });
  const oldPortal = portal;
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const shadowPortal = document.createElement('div');
  shadow.append(shadowPortal);
  document.body.append(host);
  portal = shadowPortal;
  try {
    await render({
      commandPalette: {
        commands: [
          { name: 'agents', description: 'List agents', autoSubmit: true },
          { name: 'theme', description: 'Switch the theme' },
        ],
      },
    });
    scrolled.length = 0;
    await key('ArrowDown');
    const active = shadowPortal.querySelector<HTMLElement>(
      '[role="option"][aria-selected="true"]',
    );
    expect(active).not.toBeNull();
    expect(document.getElementById(active!.id)).toBeNull();
    expect(scrolled.at(-1)).toBe(active);
  } finally {
    Element.prototype.scrollIntoView = originalScroll;
    portal = oldPortal;
    host.remove();
  }
});

it('resolves the streaming capability from capabilityFeatures and respects an explicit override', async () => {
  await render({
    client: fakeClient,
    capabilityFeatures: ['session_search_stream'],
  });
  expect(
    vi.mocked(useSessionSearch).mock.lastCall?.[0].streamingSupported,
  ).toBe(true);

  await render({ client: fakeClient, capabilityFeatures: ['session_archive'] });
  expect(
    vi.mocked(useSessionSearch).mock.lastCall?.[0].streamingSupported,
  ).toBe(false);

  await render({ client: fakeClient });
  expect(
    vi.mocked(useSessionSearch).mock.lastCall?.[0].streamingSupported,
  ).toBe(false);

  await render({
    client: fakeClient,
    capabilityFeatures: ['session_search_stream'],
    streamingSupported: false,
  });
  expect(
    vi.mocked(useSessionSearch).mock.lastCall?.[0].streamingSupported,
  ).toBe(false);
});
