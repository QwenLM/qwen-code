// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import type { ManagedSidebarWorkspaceOption } from '../managed/managed-sidebar-bridge';
import type { WorkspaceSlot } from './MixedWorkspaceList';
import { SIDEBAR_NESTED_OVERLAY_SELECTOR } from './sidebar-drawer-overlays';
import {
  SessionSortMenu,
  readSessionGroupBy,
  readSessionSort,
  resolveSessionSort,
  sessionSortStamp,
  readWorkspaceFilter,
  writeSessionGroupBy,
  writeSessionSort,
  writeWorkspaceFilter,
  type SessionGroupBy,
  type SessionSort,
  type SessionView,
  type WorkspaceFilter,
} from './SessionSortMenu';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.PointerEvent)
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
if (!Element.prototype.hasPointerCapture)
  Element.prototype.hasPointerCapture = () => false;
if (!Element.prototype.setPointerCapture)
  Element.prototype.setPointerCapture = () => {};
if (!Element.prototype.releasePointerCapture)
  Element.prototype.releasePointerCapture = () => {};
if (!Element.prototype.scrollIntoView)
  Element.prototype.scrollIntoView = () => {};

const managedWorkspaces: ManagedSidebarWorkspaceOption[] = [
  { workspaceId: 'ws-cloud', label: 'Cloud Alpha' },
];

const workspaces: DaemonWorkspaceCapability[] = [
  {
    id: 'qwen',
    cwd: '/tmp/qwen-code',
    displayName: 'Qwen Code',
    primary: true,
    trusted: true,
  },
  {
    id: 'opencode',
    cwd: '/tmp/opencode',
    primary: false,
    trusted: true,
  },
  {
    id: 'live',
    cwd: '/tmp/conversations',
    primary: false,
    trusted: true,
    kind: 'live',
  },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

async function renderMenu({
  view,
  onViewChange,
  value = 'updatedAt',
  workspaceValue = 'all',
  groupValue = 'workspace',
  onChange = vi.fn(),
  onWorkspaceChange = vi.fn(),
  onGroupChange = vi.fn(),
  sortEnabled = true,
  recencyEnabled = false,
  createdAtEnabled = false,
  groupEnabled = true,
  touchFriendly = false,
  detailed = false,
  managedWorkspaces = [],
  onDetailedChange = vi.fn(),
  questionEnabled,
  menuWorkspaces = workspaces,
  menuWorkspaceOrder = [],
  menuWorkspaceSlots,
  menuManagedWorkspaceOrder,
  menuManagedSourcePresent,
}: {
  view?: SessionView;
  onViewChange?: (view: SessionView) => void;
  value?: SessionSort;
  workspaceValue?: WorkspaceFilter;
  groupValue?: SessionGroupBy;
  onChange?: (value: SessionSort) => void;
  onWorkspaceChange?: (value: WorkspaceFilter) => void;
  onGroupChange?: (value: SessionGroupBy) => void;
  sortEnabled?: boolean;
  recencyEnabled?: boolean;
  createdAtEnabled?: boolean;
  groupEnabled?: boolean;
  touchFriendly?: boolean;
  detailed?: boolean;
  managedWorkspaces?: readonly ManagedSidebarWorkspaceOption[];
  onDetailedChange?: (next: boolean) => void;
  questionEnabled?: boolean;
  menuWorkspaces?: readonly DaemonWorkspaceCapability[];
  menuWorkspaceOrder?: readonly string[];
  menuWorkspaceSlots?: readonly WorkspaceSlot[];
  menuManagedWorkspaceOrder?: readonly string[];
  menuManagedSourcePresent?: boolean;
} = {}) {
  const resolvedManagedSource =
    menuManagedSourcePresent ?? managedWorkspaces.length > 0;
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <SessionSortMenu
          view={view}
          onViewChange={onViewChange}
          detailed={detailed}
          onDetailedChange={onDetailedChange}
          value={value}
          onChange={onChange}
          workspaceValue={workspaceValue}
          onWorkspaceChange={onWorkspaceChange}
          groupValue={groupValue}
          onGroupChange={onGroupChange}
          groupEnabled={groupEnabled}
          workspaces={menuWorkspaces}
          managedWorkspaces={managedWorkspaces}
          managedSourcePresent={resolvedManagedSource}
          workspaceOrder={menuWorkspaceOrder}
          workspaceSlots={menuWorkspaceSlots}
          managedWorkspaceOrder={menuManagedWorkspaceOrder}
          sortEnabled={sortEnabled}
          recencyEnabled={recencyEnabled}
          questionEnabled={questionEnabled}
          touchFriendly={touchFriendly}
          createdAtEnabled={createdAtEnabled}
        />
      </I18nProvider>,
    ),
  );
}

async function click(element: HTMLElement): Promise<void> {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.click();
  await Promise.resolve();
}

async function openMenu(): Promise<void> {
  const button = container.querySelector<HTMLElement>(
    'button[aria-label="Display options"]',
  );
  expect(button).not.toBeNull();
  await act(async () => click(button!));
}

function menuItem(label: string): HTMLElement | undefined {
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.startsWith(label));
}

async function openSubmenu(label: string): Promise<void> {
  const trigger = menuItem(label);
  expect(trigger).toBeDefined();
  await act(async () => {
    trigger!.focus();
    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
    await Promise.resolve();
  });
}

function radioItems(): HTMLElement[] {
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  );
}

async function tap(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
}

function sortSheet(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>(
    '[data-web-shell-session-sort-sheet]',
  );
}

function radioByText(
  root: ParentNode,
  text: string,
): HTMLButtonElement | undefined {
  return Array.from(
    root.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
  ).find((btn) => btn.textContent?.includes(text));
}

const workspaceTrigger = (sheet: ParentNode) =>
  sheet.querySelector<HTMLButtonElement>(
    '[data-web-shell-session-sort-workspace-trigger]',
  )!;

describe('SessionSortMenu', () => {
  it('uses the list filter icon for display options', async () => {
    await renderMenu();
    const trigger = container.querySelector(
      'button[aria-label="Display options"] svg',
    );
    expect(trigger?.classList.contains('lucide-list-filter')).toBe(true);
  });

  it.each([false, true])(
    'switches views without changing workspace preferences (touch=%s)',
    async (touchFriendly) => {
      const onViewChange = vi.fn();
      const onChange = vi.fn();
      const onGroupChange = vi.fn();
      const props = { touchFriendly, onViewChange, onChange, onGroupChange };
      const viewGroup = () =>
        document.body.querySelector('[role="group"][aria-label="View by"]');
      await renderMenu({ touchFriendly });
      await openMenu();
      expect(viewGroup()).toBeNull();
      await renderMenu(props);
      const options = viewGroup()!.querySelectorAll<HTMLElement>(
        '[role="menuitemradio"]',
      );
      expect(Array.from(options, (item) => item.textContent)).toEqual([
        'Workspace',
        'Recently visited',
        'Recent activity',
      ]);
      expect(options[0]!.getAttribute('aria-checked')).toBe('true');
      expect(document.body.textContent).toContain('Group by');
      expect(document.body.textContent).toContain('Sort by');
      await tap(options[1]!);
      expect(onViewChange).toHaveBeenCalledWith('visited');
      const trigger = container.querySelector(
        'button[aria-label="Display options"]',
      );
      await vi.waitFor(() => {
        expect(viewGroup()).toBeNull();
        expect(document.activeElement).toBe(trigger);
      });
      await renderMenu({ ...props, view: 'visited' });
      await openMenu();
      expect(
        viewGroup()!.querySelector('[aria-checked="true"]')?.textContent,
      ).toBe('Recently visited');
      expect(document.body.textContent).not.toContain('Group by');
      expect(document.body.textContent).not.toContain('Sort by');
      expect(menuItem('Workspace')).toBeDefined();
      expect(document.body.textContent).toContain('Session layout');
      await tap(radioByText(viewGroup()!, 'Recent activity')!);
      expect(onViewChange).toHaveBeenLastCalledWith('activity');
      expect(onChange).not.toHaveBeenCalled();
      expect(onGroupChange).not.toHaveBeenCalled();

      await renderMenu({ ...props, view: 'activity' });
      await openMenu();
      await tap(menuItem('Restore defaults')!);
      expect(onViewChange).toHaveBeenLastCalledWith('workspace');
      expect(onChange).toHaveBeenCalledWith('updatedAt');
      expect(onGroupChange).toHaveBeenCalledWith('workspace');
    },
  );

  it('keeps session sorting in a submenu and persists it per host', async () => {
    expect(readSessionSort('a')).toBe('updatedAt');
    writeSessionSort('a', 'lastUserPromptAt');
    expect(readSessionSort('a')).toBe('lastUserPromptAt');
    expect(readSessionSort('b')).toBe('updatedAt');
    const onChange = vi.fn();
    await renderMenu({ onChange });
    await openMenu();
    await openSubmenu('Sort by');
    const items = radioItems();
    expect(items.map((item) => item.textContent)).toEqual([
      'Recent activity',
      'Last question',
    ]);
    expect(items[0]!.getAttribute('aria-checked')).toBe('true');
    await act(async () => click(items[1]!));
    expect(onChange).toHaveBeenCalledWith('lastUserPromptAt');
  });

  it('offers creation order only when supported and preserves it across fallback', async () => {
    const onChange = vi.fn();
    await renderMenu({ onChange, createdAtEnabled: true });
    await openMenu();
    await openSubmenu('Sort by');
    const created = radioItems().find((item) => item.textContent === 'Created');
    expect(created).toBeDefined();
    await act(async () => click(created!));
    expect(onChange).toHaveBeenCalledWith('createdAt');
    writeSessionSort('a', 'createdAt');
    expect(readSessionSort('a')).toBe('createdAt');
    expect(resolveSessionSort('a', ['session_recency_sort'])).toBe('recencyAt');
    expect(resolveSessionSort('a', [])).toBe('updatedAt');
    expect(resolveSessionSort('a', ['session_created_at_sort'])).toBe(
      'createdAt',
    );
    expect(resolveSessionSort('b', ['session_created_at_sort'])).toBe(
      'updatedAt',
    );
  });

  it('persists activity-date grouping per host and ignores invalid values', () => {
    expect(readSessionGroupBy('a')).toBe('workspace');
    writeSessionGroupBy('a', 'activityDate');
    expect(readSessionGroupBy('a')).toBe('activityDate');
    expect(readSessionGroupBy('b')).toBe('workspace');
    localStorage.setItem('web-shell:session-group-by:a', 'invalid');
    expect(readSessionGroupBy('a')).toBe('workspace');
  });

  it('lists grouping choices with the current selection and label', async () => {
    const onGroupChange = vi.fn();
    await renderMenu({ onGroupChange });
    await openMenu();
    await openSubmenu('Group by');
    const items = radioItems();
    expect(items.map((item) => item.textContent)).toEqual([
      'Workspace',
      'Activity date',
    ]);
    expect(items[0]!.getAttribute('aria-checked')).toBe('true');
    await act(async () => click(items[1]!));
    expect(onGroupChange).toHaveBeenCalledWith('activityDate');

    await renderMenu({ groupValue: 'activityDate', onGroupChange });
    await openMenu();
    expect(menuItem('Group by')?.textContent).toContain('Activity date');
    await openSubmenu('Group by');
    expect(radioItems()[1]!.getAttribute('aria-checked')).toBe('true');
  });

  it('emits a submenu slot the sidebar nested-overlay selector matches', async () => {
    // The sidebar's hover-close guard and its interact-outside guard both ask
    // SIDEBAR_NESTED_OVERLAY_SELECTOR whether the pointer is in a nested
    // overlay. Pin that contract against a real Radix submenu: if the slot name
    // drifts on either side, moving into an open sort submenu would classify as
    // outside and close the surface under the cursor.
    await renderMenu();
    await openMenu();
    await openSubmenu('Group by');
    const subContent = document.body.querySelector(
      '[data-slot="dropdown-menu-sub-content"]',
    );
    expect(subContent).not.toBeNull();
    const item = radioItems()[0]!;
    expect(subContent!.contains(item)).toBe(true);
    expect(item.closest(SIDEBAR_NESTED_OVERLAY_SELECTOR)).toBe(subContent);
  });

  it('pushes every submenu value label to the inline end', async () => {
    await renderMenu();
    await openMenu();
    for (const label of ['Group by', 'Sort by', 'Workspace']) {
      const value = menuItem(label)?.querySelector('span.truncate');
      expect(value?.className).toContain('ms-auto');
    }
  });

  it('lists workspace choices with the current selection and label', async () => {
    const onWorkspaceChange = vi.fn();
    await renderMenu({ onWorkspaceChange });
    await openMenu();
    await openSubmenu('Workspace');
    const items = radioItems();
    expect(items.map((item) => item.textContent)).toEqual([
      'All',
      'No workspace',
      'Qwen Code',
      'opencode',
      'Live sessions',
    ]);
    expect(items[0]!.getAttribute('aria-checked')).toBe('true');
    await act(async () => click(items[2]!));
    expect(onWorkspaceChange).toHaveBeenCalledWith('workspace:/tmp/qwen-code');
    await renderMenu({
      workspaceValue: 'workspace:/tmp/qwen-code',
      onWorkspaceChange,
    });
    await openMenu();
    expect(menuItem('Workspace')?.textContent).toContain('Qwen Code');
    await openSubmenu('Workspace');
    const selectedItems = radioItems();
    expect(selectedItems[0]!.getAttribute('aria-checked')).toBe('false');
    expect(selectedItems[2]!.getAttribute('aria-checked')).toBe('true');
  });

  it('labels the internal Live workspace as Live sessions', async () => {
    await renderMenu({ workspaceValue: 'workspace:/tmp/conversations' });
    await openMenu();
    expect(menuItem('Workspace')?.textContent).toContain('Live sessions');
    await openSubmenu('Workspace');
    expect(radioItems()[4]!.getAttribute('aria-checked')).toBe('true');
  });

  it('persists workspace filtering per host and ignores invalid values', () => {
    expect(readWorkspaceFilter('a')).toBe('all');
    writeWorkspaceFilter('a', 'standalone');
    writeWorkspaceFilter('b', 'workspace:/tmp/qwen-code');
    expect(readWorkspaceFilter('a')).toBe('standalone');
    expect(readWorkspaceFilter('b')).toBe('workspace:/tmp/qwen-code');
    localStorage.setItem('web-shell:workspace-filter:a', 'invalid');
    expect(readWorkspaceFilter('a')).toBe('all');
    localStorage.setItem('web-shell:workspace-filter:a', 'workspace:');
    expect(readWorkspaceFilter('a')).toBe('all');
  });

  it('restores defaults when optional submenus are unavailable', async () => {
    const onChange = vi.fn();
    const onWorkspaceChange = vi.fn();
    const onGroupChange = vi.fn();
    await renderMenu({
      sortEnabled: false,
      groupEnabled: false,
      groupValue: 'activityDate',
      onChange,
      onWorkspaceChange,
      onGroupChange,
    });
    await openMenu();
    expect(menuItem('Sort by')).toBeUndefined();
    expect(menuItem('Group by')).toBeUndefined();
    await act(async () => click(menuItem('Restore defaults')!));
    expect(onWorkspaceChange).toHaveBeenCalledWith('all');
    expect(onChange).toHaveBeenCalledWith('updatedAt');
    expect(onGroupChange).toHaveBeenCalledWith('workspace');
  });

  it.each([false, true])(
    'restores defaults for recency capability %s',
    async (recencyEnabled) => {
      const onChange = vi.fn();
      const onWorkspaceChange = vi.fn();
      const onGroupChange = vi.fn();
      await renderMenu({
        value: 'lastUserPromptAt',
        recencyEnabled,
        workspaceValue: 'standalone',
        groupValue: 'activityDate',
        onChange,
        onWorkspaceChange,
        onGroupChange,
      });
      await openMenu();
      const restore = menuItem('Restore defaults');
      expect(restore).toBeDefined();
      await act(async () => click(restore!));
      expect(onWorkspaceChange).toHaveBeenCalledWith('all');
      expect(onChange).toHaveBeenCalledWith(
        recencyEnabled ? 'recencyAt' : 'updatedAt',
      );
      expect(onGroupChange).toHaveBeenCalledWith('workspace');
    },
  );
});

describe('recency sorting compatibility', () => {
  it('defaults capable hosts to recency and leaves older hosts on updatedAt', () => {
    expect(resolveSessionSort('new', ['session_recency_sort'])).toBe(
      'recencyAt',
    );
    expect(resolveSessionSort('old', [])).toBe('updatedAt');
    writeSessionSort('new', 'updatedAt');
    expect(resolveSessionSort('new', ['session_recency_sort'])).toBe(
      'updatedAt',
    );
    writeSessionSort('new', 'lastUserPromptAt');
    expect(
      resolveSessionSort('new', [
        'session_recency_sort',
        'session_last_user_prompt_sort',
      ]),
    ).toBe('lastUserPromptAt');
    writeSessionSort('old', 'recencyAt');
    expect(resolveSessionSort('old', [])).toBe('updatedAt');
  });

  it('picks the timestamp matching the active sort key with safe fallbacks', () => {
    const full = {
      sessionId: 's1',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-03T00:00:00Z',
      recencyAt: '2026-12-04T00:00:00Z',
      lastUserPromptAt: '2026-12-02T00:00:00Z',
    } as DaemonSessionSummary;
    expect(sessionSortStamp(full, 'createdAt')).toBe('2026-12-01T00:00:00Z');
    expect(sessionSortStamp(full, 'recencyAt')).toBe('2026-12-04T00:00:00Z');
    expect(sessionSortStamp(full, 'lastUserPromptAt')).toBe(
      '2026-12-02T00:00:00Z',
    );
    expect(sessionSortStamp(full, 'updatedAt')).toBe('2026-12-03T00:00:00Z');

    const missingOptional = {
      sessionId: 's2',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-03T00:00:00Z',
    } as DaemonSessionSummary;
    expect(sessionSortStamp(missingOptional, 'recencyAt')).toBe(
      '2026-12-03T00:00:00Z',
    );
    expect(sessionSortStamp(missingOptional, 'lastUserPromptAt')).toBe(
      '2026-12-03T00:00:00Z',
    );

    const archived = { ...full, isArchived: true } as DaemonSessionSummary;
    expect(sessionSortStamp(archived, 'createdAt')).toBe(
      '2026-12-03T00:00:00Z',
    );
    expect(sessionSortStamp(archived, 'recencyAt')).toBe(
      '2026-12-03T00:00:00Z',
    );
  });
});

it('applies a saved local order when no managed source is present', async () => {
  await renderMenu({
    menuWorkspaceOrder: ['/tmp/opencode', '/tmp/qwen-code'],
  });
  await openMenu();
  await openSubmenu('Workspace');
  expect(radioItems().map((item) => item.textContent)).toEqual([
    'All',
    'No workspace',
    'opencode',
    'Qwen Code',
    'Live sessions',
  ]);
});

it('keeps the sidebar order while the managed catalog is empty', async () => {
  await renderMenu({
    menuManagedSourcePresent: true,
    managedWorkspaces: [],
  });
  await openMenu();
  await openSubmenu('Workspace');
  expect(radioItems().map((item) => item.textContent)).toEqual([
    'All',
    'No workspace',
    'opencode',
    'Qwen Code',
    'Live sessions',
  ]);
});

it.each([
  ['desktop', false],
  ['touch', true],
] as const)(
  'orders mixed workspace options by the saved slots and managed order in the %s menu',
  async (_mode, touchFriendly) => {
    await renderMenu({
      touchFriendly,
      managedWorkspaces: [
        { workspaceId: 'ws-cloud', label: 'Cloud Alpha' },
        { workspaceId: 'ws-zulu', label: 'Zulu Cloud' },
      ],
      menuManagedWorkspaceOrder: ['ws-zulu', 'ws-cloud'],
      menuWorkspaceSlots: ['managed', 'managed', 'local'],
    });
    await openMenu();
    let picker: ParentNode = document.body;
    if (touchFriendly) {
      await tap(workspaceTrigger(sortSheet()!));
      picker = sortSheet()!;
    } else {
      await openSubmenu('Workspace');
    }
    const labels = [...picker.querySelectorAll('[role="menuitemradio"]')]
      .map((item) => item.textContent)
      .filter((label) =>
        /Cloud Alpha|Zulu Cloud|Qwen Code|opencode/.test(label ?? ''),
      );
    expect(labels).toEqual([
      'Zulu CloudManaged',
      'Cloud AlphaManaged',
      'opencodeLocal',
      'Qwen CodeLocal',
    ]);
  },
);

it.each([
  ['desktop', false],
  ['touch', true],
] as const)(
  'keeps worker status in the %s option and its accessible name',
  async (_mode, touchFriendly) => {
    await renderMenu({
      touchFriendly,
      managedWorkspaces: [
        {
          workspaceId: 'ws-remote',
          label: 'fastjson2',
          executionLabel: 'MacBook Pro',
          executionStatus: { state: 'BUSY', suffix: ' (Busy)' },
          remoteWorker: true,
        },
      ],
    });
    await openMenu();
    if (touchFriendly) await tap(workspaceTrigger(sortSheet()!));
    else await openSubmenu('Workspace');
    const remote = radioByText(document.body, 'fastjson2');
    expect(remote?.textContent).toContain('MacBook Pro (Busy)');
    expect(remote?.getAttribute('aria-label')).toBe(
      'fastjson2 · Managed · MacBook Pro (Busy)',
    );
  },
);

it.each([false, true])(
  'keeps the host hint in the option accessible name when the worker has no status (touch=%s)',
  async (touchFriendly) => {
    await renderMenu({
      touchFriendly,
      managedWorkspaces: [
        {
          workspaceId: 'ws-remote',
          label: 'fastjson2',
          executionLabel: 'MacBook Pro',
          remoteWorker: true,
        },
      ],
    });
    await openMenu();
    if (touchFriendly) await tap(workspaceTrigger(sortSheet()!));
    else await openSubmenu('Workspace');
    const remote = radioByText(document.body, 'fastjson2');
    expect(remote?.textContent).toContain('MacBook Pro');
    expect(remote?.getAttribute('aria-label')).toBe(
      'fastjson2 · Managed · MacBook Pro',
    );
  },
);

it.each([
  ['desktop', false],
  ['touch', true],
] as const)(
  'lists managed workspaces and resolves their selected label in the %s menu',
  async (mode, touchFriendly) => {
    const onWorkspaceChange = vi.fn();
    const findCloud = (root: ParentNode) => radioByText(root, 'Cloud Alpha');
    const openWorkspacePicker = async () => {
      await openMenu();
      if (!touchFriendly) {
        await openSubmenu('Workspace');
        return document.body;
      }
      const sheet = sortSheet()!;
      await tap(workspaceTrigger(sheet));
      return sheet;
    };
    await renderMenu({
      touchFriendly,
      managedWorkspaces: [
        ...managedWorkspaces,
        { workspaceId: 'same', label: 'Qwen Code' },
      ],
      onWorkspaceChange,
    });
    const picker = await openWorkspacePicker();
    const options = [...picker.querySelectorAll('[role="menuitemradio"]')]
      .map((item) => item.textContent)
      .filter((label) => /Cloud Alpha|Qwen Code|opencode/.test(label ?? ''));
    expect(options).toEqual([
      'Cloud AlphaManaged',
      'opencodeLocal',
      'Qwen CodeLocal',
      'Qwen CodeManaged',
    ]);
    const managed = findCloud(picker);
    expect(managed).toBeDefined();
    expect(managed!.getAttribute('aria-checked')).toBe('false');
    if (touchFriendly) await tap(managed!);
    else await act(async () => click(managed!));
    expect(onWorkspaceChange).toHaveBeenCalledWith('managed:ws-cloud');
    await renderMenu({
      touchFriendly,
      managedWorkspaces,
      workspaceValue: 'managed:ws-cloud',
    });
    await openMenu();
    if (!touchFriendly) {
      expect(menuItem('Workspace')?.textContent).toContain('Cloud Alpha');
      await openSubmenu('Workspace');
      expect(findCloud(document.body)?.getAttribute('aria-checked')).toBe(
        'true',
      );
    } else {
      const sheet = sortSheet()!;
      expect(workspaceTrigger(sheet).textContent).toContain('Cloud Alpha');
      await tap(workspaceTrigger(sheet));
      expect(findCloud(sheet)?.getAttribute('aria-checked')).toBe('true');
    }
  },
);

describe('SessionSortMenu touchFriendly Bottom Sheet', () => {
  it('renders a scrollable Bottom Sheet with inline Group/Sort radios, an in-sheet Workspace picker, and Restore defaults', async () => {
    const onChange = vi.fn();
    const onWorkspaceChange = vi.fn();
    const onGroupChange = vi.fn();
    await renderMenu({
      value: 'recencyAt',
      recencyEnabled: true,
      questionEnabled: true,
      touchFriendly: true,
      onChange,
      onWorkspaceChange,
      onGroupChange,
      menuWorkspaces: [
        {
          id: 'ws-1',
          cwd: '/home/user/git/qwen-code',
          primary: true,
          trusted: true,
        },
        {
          id: 'ws-2',
          cwd: '/home/user/git/qwen-code-x1',
          primary: false,
          trusted: true,
        },
      ],
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Display options"]',
    )!;
    await tap(trigger);
    const sheet = sortSheet()!;
    expect(sheet.hasAttribute('data-web-shell-session-action-sheet')).toBe(
      true,
    );
    expect(sheet.style.touchAction).toBe('pan-y');
    // Direct radio items without cascading horizontal submenus.
    const radios = Array.from(
      sheet.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    );
    expect(
      radios.some((btn) => btn.textContent?.includes('Last question')),
    ).toBe(true);
    expect(radios.every((btn) => btn.className.includes('min-h-11'))).toBe(
      true,
    );

    // Navigate into the in-sheet Workspace sub-page and pick a workspace.
    await tap(workspaceTrigger(sheet));
    const backBtn = sheet.querySelector<HTMLButtonElement>(
      'button[aria-label="back"]',
    );
    expect(backBtn).not.toBeNull();
    const firstRadio = () =>
      sheet.querySelector<HTMLElement>('[role="menuitemradio"]');
    expect(document.activeElement).toBe(firstRadio());
    await tap(backBtn!);
    expect(sheet.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(firstRadio());
    await tap(workspaceTrigger(sheet));
    const wsChoice = radioByText(sheet, 'qwen-code-x1');
    expect(wsChoice).toBeDefined();
    await tap(wsChoice!);
    expect(onWorkspaceChange).toHaveBeenCalledWith(
      'workspace:/home/user/git/qwen-code-x1',
    );

    // Reopen and verify direct Sort selection + Restore defaults.
    await tap(trigger);
    const reopenedSheet = sortSheet()!;
    await tap(radioByText(reopenedSheet, 'Last question')!);
    expect(onChange).toHaveBeenCalledWith('lastUserPromptAt');
    await tap(trigger);
    const restoreBtn = Array.from(
      sortSheet()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((btn) => btn.textContent?.includes('Restore defaults'))!;
    await tap(restoreBtn);
    expect(onGroupChange).toHaveBeenCalledWith('workspace');
    expect(onWorkspaceChange).toHaveBeenCalledWith('all');
    expect(onChange).toHaveBeenCalledWith('recencyAt');
  });

  it('R12-1: the touch sheet is exempt from the sidebar nested-overlay close guard', async () => {
    // The touch branch portals a modal sheet instead of rendering the dropdown
    // inside the selector. A pointermove inside it lands outside the collapsed
    // preview's contentRef, so unless the sheet marker is in the exemption the
    // preview closes and takes the open sheet with it.
    await renderMenu({ touchFriendly: true });
    await openMenu();
    const sheet = sortSheet();
    expect(sheet).not.toBeNull();
    const inner = sheet!.querySelector<HTMLElement>(
      '[data-web-shell-session-sort-sheet-scroll]',
    );
    expect(inner).not.toBeNull();
    expect(inner!.closest(SIDEBAR_NESTED_OVERLAY_SELECTOR)).toBe(sheet);
  });

  it('restores focus to the trigger after Escape', async () => {
    await renderMenu({ touchFriendly: true });
    await openMenu();
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Display options"]',
    )!;
    await act(async () => {
      sortSheet()!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await vi.waitFor(() => {
      expect(sortSheet()).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
  });

  it.each([
    [true, true],
    [false, false],
  ])(
    'R6-1: touch sheet Created sort with capability %s present=%s',
    async (createdAtEnabled, expected) => {
      await renderMenu({
        touchFriendly: true,
        createdAtEnabled,
        value: 'createdAt',
      });
      await openMenu();
      const created = radioItems().find((item) =>
        item.textContent?.startsWith('Created'),
      );
      if (!expected) {
        expect(created).toBeUndefined();
        return;
      }
      expect(created).toBeDefined();
      expect(created!.getAttribute('aria-checked')).toBe('true');
    },
  );

  it.each([
    [true, 'Detailed', 'Compact'],
    [false, 'Compact', 'Detailed'],
  ])(
    'R8-1: touch sheet reflects persisted layout detailed=%s',
    async (detailed, checkedLabel, uncheckedLabel) => {
      const onDetailedChange = vi.fn();
      await renderMenu({
        touchFriendly: true,
        detailed,
        onDetailedChange,
      });
      await openMenu();
      const detailedRadio = radioItems().find((item) =>
        item.textContent?.startsWith('Detailed'),
      );
      const compactRadio = radioItems().find((item) =>
        item.textContent?.startsWith('Compact'),
      );
      expect(detailedRadio).toBeDefined();
      expect(compactRadio).toBeDefined();
      expect(
        (checkedLabel === 'Detailed'
          ? detailedRadio
          : compactRadio)!.getAttribute('aria-checked'),
      ).toBe('true');
      expect(
        (uncheckedLabel === 'Detailed'
          ? detailedRadio
          : compactRadio)!.getAttribute('aria-checked'),
      ).toBe('false');
      await act(async () => click(detailedRadio!, true));
      expect(onDetailedChange).toHaveBeenCalledWith(true);
    },
  );
});
