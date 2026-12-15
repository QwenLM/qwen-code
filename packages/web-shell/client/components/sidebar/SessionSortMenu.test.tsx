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
}: {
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
} = {}) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <SessionSortMenu
          detailed={detailed}
          onDetailedChange={onDetailedChange}
          value={value}
          onChange={onChange}
          workspaceValue={workspaceValue}
          onWorkspaceChange={onWorkspaceChange}
          groupValue={groupValue}
          onGroupChange={onGroupChange}
          groupEnabled={groupEnabled}
          workspaces={workspaces}
          managedWorkspaces={managedWorkspaces}
          sortEnabled={sortEnabled}
          recencyEnabled={recencyEnabled}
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

describe('SessionSortMenu', () => {
  it('uses the list filter icon for display options', async () => {
    await renderMenu();
    const trigger = container.querySelector(
      'button[aria-label="Display options"] svg',
    );
    expect(trigger?.classList.contains('lucide-list-filter')).toBe(true);
  });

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

  it('lists managed workspaces and resolves their selected label', async () => {
    const onWorkspaceChange = vi.fn();
    await renderMenu({ managedWorkspaces, onWorkspaceChange });
    await openMenu();
    await openSubmenu('Workspace');
    const managed = radioItems().find(
      (item) => item.textContent === 'Cloud Alpha',
    );
    expect(managed).toBeDefined();
    expect(managed!.getAttribute('aria-checked')).toBe('false');
    await act(async () => click(managed!));
    expect(onWorkspaceChange).toHaveBeenCalledWith('managed:ws-cloud');

    await renderMenu({
      managedWorkspaces,
      workspaceValue: 'managed:ws-cloud',
    });
    await openMenu();
    expect(menuItem('Workspace')?.textContent).toContain('Cloud Alpha');
    await openSubmenu('Workspace');
    expect(
      radioItems()
        .find((item) => item.textContent === 'Cloud Alpha')
        ?.getAttribute('aria-checked'),
    ).toBe('true');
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

describe('SessionSortMenu touchFriendly Bottom Sheet', () => {
  it('lists and selects managed workspaces in the touch sheet', async () => {
    const onWorkspaceChange = vi.fn();
    await renderMenu({
      touchFriendly: true,
      managedWorkspaces,
      onWorkspaceChange,
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Display options"]',
        )!
        .click();
      await Promise.resolve();
    });
    const sheet = document.body.querySelector<HTMLElement>(
      '[data-web-shell-session-sort-sheet]',
    )!;
    await act(async () => {
      sheet
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-session-sort-workspace-trigger]',
        )!
        .click();
      await Promise.resolve();
    });
    const managed = Array.from(
      sheet.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ).find((btn) => btn.textContent?.includes('Cloud Alpha'));
    expect(managed).toBeDefined();
    await act(async () => {
      managed!.click();
      await Promise.resolve();
    });
    expect(onWorkspaceChange).toHaveBeenCalledWith('managed:ws-cloud');

    await renderMenu({
      touchFriendly: true,
      managedWorkspaces,
      workspaceValue: 'managed:ws-cloud',
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Display options"]',
        )!
        .click();
      await Promise.resolve();
    });
    const reopened = document.body.querySelector<HTMLElement>(
      '[data-web-shell-session-sort-sheet]',
    )!;
    expect(
      reopened.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-sort-workspace-trigger]',
      )?.textContent,
    ).toContain('Cloud Alpha');
    await act(async () => {
      reopened
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-session-sort-workspace-trigger]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(
      Array.from(
        reopened.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
      )
        .find((btn) => btn.textContent?.includes('Cloud Alpha'))
        ?.getAttribute('aria-checked'),
    ).toBe('true');
  });

  it('renders a scrollable Bottom Sheet with inline Group/Sort radios, an in-sheet Workspace picker, and Restore defaults', async () => {
    const onChange = vi.fn();
    const onWorkspaceChange = vi.fn();
    const onGroupChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SessionSortMenu
            value="recencyAt"
            onChange={onChange}
            workspaceValue="all"
            onWorkspaceChange={onWorkspaceChange}
            groupValue="workspace"
            onGroupChange={onGroupChange}
            detailed={false}
            onDetailedChange={vi.fn()}
            groupEnabled
            workspaces={[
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
            ]}
            sortEnabled
            recencyEnabled
            questionEnabled
            touchFriendly
          />
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Display options"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
      await Promise.resolve();
    });

    const sheet = document.body.querySelector<HTMLElement>(
      '[data-web-shell-session-sort-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet?.hasAttribute('data-web-shell-session-action-sheet')).toBe(
      true,
    );
    expect(sheet?.style.touchAction).toBe('pan-y');

    // Direct radio items without cascading horizontal submenus.
    const radios = Array.from(
      sheet!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    );
    expect(
      radios.some((btn) => btn.textContent?.includes('Last question')),
    ).toBe(true);
    expect(radios.every((btn) => btn.className.includes('min-h-11'))).toBe(
      true,
    );

    // Navigate into the in-sheet Workspace sub-page and pick a workspace.
    const workspaceTrigger = sheet!.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-sort-workspace-trigger]',
    );
    expect(workspaceTrigger).not.toBeNull();
    await act(async () => {
      workspaceTrigger!.click();
      await Promise.resolve();
    });
    const backBtn = sheet!.querySelector<HTMLButtonElement>(
      'button[aria-label="back"]',
    );
    expect(backBtn).not.toBeNull();
    expect(document.activeElement).toBe(
      sheet!.querySelector<HTMLElement>('[role="menuitemradio"]'),
    );
    await act(async () => {
      backBtn!.click();
      await Promise.resolve();
    });
    expect(sheet!.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(
      sheet!.querySelector<HTMLElement>('[role="menuitemradio"]'),
    );
    const currentRootTrigger = sheet!.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-sort-workspace-trigger]',
    )!;
    await act(async () => {
      currentRootTrigger.click();
      await Promise.resolve();
    });
    const wsChoice = Array.from(
      sheet!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ).find((btn) => btn.textContent?.includes('qwen-code-x1'));
    expect(wsChoice).toBeDefined();
    await act(async () => {
      wsChoice!.click();
      await Promise.resolve();
    });
    expect(onWorkspaceChange).toHaveBeenCalledWith(
      'workspace:/home/user/git/qwen-code-x1',
    );

    // Reopen and verify direct Sort selection + Restore defaults.
    await act(async () => {
      trigger!.click();
      await Promise.resolve();
    });
    const reopenedSheet = document.body.querySelector<HTMLElement>(
      '[data-web-shell-session-sort-sheet]',
    )!;
    const questionChoice = Array.from(
      reopenedSheet.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]',
      ),
    ).find((btn) => btn.textContent?.includes('Last question'))!;
    await act(async () => {
      questionChoice.click();
      await Promise.resolve();
    });
    expect(onChange).toHaveBeenCalledWith('lastUserPromptAt');

    await act(async () => {
      trigger!.click();
      await Promise.resolve();
    });
    const restoreBtn = Array.from(
      document.body
        .querySelector<HTMLElement>('[data-web-shell-session-sort-sheet]')!
        .querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((btn) => btn.textContent?.includes('Restore defaults'))!;
    await act(async () => {
      restoreBtn.click();
      await Promise.resolve();
    });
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
    const sheet = document.body.querySelector(
      '[data-web-shell-session-sort-sheet]',
    );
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
      document
        .querySelector<HTMLElement>('[data-web-shell-session-sort-sheet]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-web-shell-session-sort-sheet]'),
      ).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
  });

  it('R6-1: offers the capability-gated Created sort in the touch sheet', async () => {
    await renderMenu({
      touchFriendly: true,
      createdAtEnabled: true,
      value: 'createdAt',
    });
    await openMenu();
    const created = radioItems().find((item) =>
      item.textContent?.startsWith('Created'),
    );
    expect(created).toBeDefined();
    expect(created!.getAttribute('aria-checked')).toBe('true');
  });

  it('R6-1: hides Created in the touch sheet when the capability is absent', async () => {
    await renderMenu({
      touchFriendly: true,
      createdAtEnabled: false,
      value: 'createdAt',
    });
    await openMenu();
    const created = radioItems().find((item) =>
      item.textContent?.startsWith('Created'),
    );
    expect(created).toBeUndefined();
  });

  it('R8-1: the touch sheet offers the Compact/Detailed layout control and reflects the persisted choice', async () => {
    const onDetailedChange = vi.fn();
    await renderMenu({
      touchFriendly: true,
      detailed: true,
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
    expect(detailedRadio!.getAttribute('aria-checked')).toBe('true');
    expect(compactRadio!.getAttribute('aria-checked')).toBe('false');
    await act(async () => click(detailedRadio!, true));
    expect(onDetailedChange).toHaveBeenCalledWith(true);
  });

  it('R8-1: the touch sheet marks Compact checked for a compact layout and switches to Detailed', async () => {
    const onDetailedChange = vi.fn();
    await renderMenu({
      touchFriendly: true,
      detailed: false,
      onDetailedChange,
    });
    await openMenu();
    const compactRadio = radioItems().find((item) =>
      item.textContent?.startsWith('Compact'),
    );
    const detailedRadio = radioItems().find((item) =>
      item.textContent?.startsWith('Detailed'),
    );
    expect(compactRadio!.getAttribute('aria-checked')).toBe('true');
    expect(detailedRadio!.getAttribute('aria-checked')).toBe('false');
    await act(async () => click(detailedRadio!, true));
    expect(onDetailedChange).toHaveBeenCalledWith(true);
  });

  it('lists managed workspaces in the touch sheet workspace picker', async () => {
    const onWorkspaceChange = vi.fn();
    await renderMenu({
      touchFriendly: true,
      managedWorkspaces: [
        { workspaceId: 'ws-managed-1', label: 'Managed Fleet' },
      ],
      onWorkspaceChange,
    });
    await openMenu();
    const sheet = document.body.querySelector<HTMLElement>(
      '[data-web-shell-session-sort-sheet]',
    )!;
    const workspaceTrigger = sheet.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-sort-workspace-trigger]',
    )!;
    await act(async () => {
      workspaceTrigger.click();
      await Promise.resolve();
    });
    const managedChoice = radioItems().find((item) =>
      item.textContent?.includes('Managed Fleet'),
    );
    expect(managedChoice).toBeDefined();
    await act(async () => {
      managedChoice!.click();
      await Promise.resolve();
    });
    expect(onWorkspaceChange).toHaveBeenCalledWith('managed:ws-managed-1');
  });
});
