// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionListPage } from '@qwen-code/sdk/daemon';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  getSessionCatalogStore,
  isSessionCatalogDeleted,
} from '../../session-catalog/session-catalog-store';

const mocks = createSidebarMocks({
  colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  searchWorkspaceSessions: true,
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  active,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;

const refreshWorkspaceMock = vi.fn();

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: refreshWorkspaceMock,
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: useSidebarSessionCatalogQuery,
  useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const FULL_FEATURES = [
  'session_organization',
  'session_delete_idle_guard',
  'session_delete_include_children',
];

let root: Root;
let container: HTMLDivElement;
let onError: ReturnType<typeof vi.fn>;
let onSessionsDeleted: ReturnType<typeof vi.fn>;
let deleteSessionsDataMock: ReturnType<typeof vi.fn>;
let listWorkspaceSessionsPageMock: ReturnType<typeof vi.fn>;

function renderSidebar(): void {
  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={null}>
        <I18nProvider language="en">
          <WebShellSidebar
            collapsed={false}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onNewSession={() => false}
            onLoadSession={loadSession}
            onSessionsDeleted={onSessionsDeleted}
            onError={onError}
            sessionActions={{ inlineItems: ['delete'] }}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

function openSessionDeleteDialog(sessionLabel: string): void {
  const row = [
    ...container.querySelectorAll<HTMLElement>('[role="button"]'),
  ].find((candidate) => candidate.textContent?.includes(sessionLabel));
  if (!row) throw new Error(`Row not found for ${sessionLabel}`);
  const deleteBtn = row.querySelector<HTMLButtonElement>(
    'button[aria-label="Delete"]',
  );
  if (!deleteBtn)
    throw new Error(`Delete button not found for ${sessionLabel}`);
  click(deleteBtn);
}

function getIncludeChildrenCheckbox(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(
    '[data-testid="delete-include-children-checkbox"]',
  );
}

function getConfirmDialog(): HTMLElement {
  const dialog = document.querySelector<HTMLElement>(
    '[role="dialog"], [role="alertdialog"]',
  );
  if (!dialog) throw new Error('Confirm dialog not found');
  return dialog;
}

function clickConfirmDelete(): void {
  const dialog = getConfirmDialog();
  const confirmBtn = [
    ...dialog.querySelectorAll<HTMLButtonElement>('button'),
  ].find((btn) => btn.textContent?.trim() === 'Delete');
  if (!confirmBtn) throw new Error('Confirm Delete button not found');
  click(confirmBtn);
}

function clickCancelDelete(): void {
  const dialog = getConfirmDialog();
  const cancelBtn = [
    ...dialog.querySelectorAll<HTMLButtonElement>('button'),
  ].find((btn) => /^cancel$/i.test(btn.textContent?.trim() ?? ''));
  if (!cancelBtn) throw new Error('Cancel Delete button not found');
  click(cancelBtn);
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  onError = vi.fn();
  onSessionsDeleted = vi.fn();
  refreshWorkspaceMock.mockReset();
  deleteSessionsDataMock = vi.fn(async (ids: string[]) => ({
    removed: ids,
    notFound: [],
    errors: [],
  }));
  listWorkspaceSessionsPageMock = vi.fn(
    async (): Promise<DaemonSessionListPage> => ({
      sessions: [],
    }),
  );
  const caps = { qwenCodeVersion: '1.2.3', features: [...FULL_FEATURES] };
  connection.sessionId = 'other';
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = caps;
  workspace.capabilities = caps;
  workspace.client = {
    ...workspace.client,
    deleteSessionsData: deleteSessionsDataMock,
    listWorkspaceSessionsPage: listWorkspaceSessionsPageMock,
  } as typeof workspace.client;
  active.sessions = [];
  active.deleteSession.mockReset();
  active.deleteSession.mockResolvedValue(true);
});

afterEach(() => {
  getSessionCatalogStore(workspace.client).dispose();
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('WebShellSidebar parent-child session deletion', () => {
  it('renders no sub-session checkbox or extra hint when deleting a leaf session', async () => {
    active.sessions = [makeSession('leaf-1', { displayName: 'Leaf Session' })];
    renderSidebar();
    await flushSidebar();

    openSessionDeleteDialog('Leaf Session');
    await flushSidebar();

    expect(getIncludeChildrenCheckbox()).toBeNull();
    expect(getConfirmDialog().textContent).not.toContain('sub-session');
  });

  it('defaults the sub-session checkbox to unchecked and deletes only the parent when left unchecked', async () => {
    active.sessions = [
      makeSession('parent-1', { displayName: 'Parent Alpha' }),
      makeSession('child-1', {
        displayName: 'Child One',
        parentSessionId: 'parent-1',
      }),
      makeSession('child-2', {
        displayName: 'Child Two',
        parentSessionId: 'parent-1',
      }),
    ];
    renderSidebar();
    await flushSidebar();

    openSessionDeleteDialog('Parent Alpha');
    await flushSidebar();

    const checkbox = getIncludeChildrenCheckbox();
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(false);
    expect(getConfirmDialog().textContent).toContain(
      'Also delete 2 sub-sessions',
    );

    clickConfirmDelete();
    await flushSidebar();

    expect(active.deleteSession).toHaveBeenCalledWith('parent-1');
    expect(deleteSessionsDataMock).not.toHaveBeenCalled();
    expect(onSessionsDeleted).toHaveBeenCalledWith(['parent-1'], {
      attachedSessionId: undefined,
    });
    expect(
      isSessionCatalogDeleted(workspace.client, 'parent-1', '/tmp/project'),
    ).toBe(true);
  });

  it('resets the sub-session checkbox to unchecked after cancelling and reopening the same dialog', async () => {
    active.sessions = [
      makeSession('parent-reopen', { displayName: 'Parent Reopen' }),
      makeSession('child-reopen', {
        displayName: 'Child Reopen',
        parentSessionId: 'parent-reopen',
      }),
    ];
    renderSidebar();
    await flushSidebar();

    openSessionDeleteDialog('Parent Reopen');
    await flushSidebar();
    const firstCheckbox = getIncludeChildrenCheckbox();
    expect(firstCheckbox).not.toBeNull();
    click(firstCheckbox!);
    await flushSidebar();
    expect(firstCheckbox!.checked).toBe(true);

    clickCancelDelete();
    await flushSidebar();
    expect(
      document.querySelector(
        '[data-testid="delete-include-children-checkbox"]',
      ),
    ).toBeNull();

    openSessionDeleteDialog('Parent Reopen');
    await flushSidebar();
    const reopenedCheckbox = getIncludeChildrenCheckbox();
    expect(reopenedCheckbox).not.toBeNull();
    expect(reopenedCheckbox!.checked).toBe(false);
  });

  it('shows dynamic worktree, current-open-child, and active-child hints and cascades delete when checked', async () => {
    connection.sessionId = 'child-idle';
    active.sessions = [
      makeSession('parent-1', { displayName: 'Parent Beta' }),
      makeSession('child-idle', {
        displayName: 'Idle Child',
        parentSessionId: 'parent-1',
        worktree: {
          path: '/tmp/project/.qwen/worktrees/child-idle',
          branch: 'feat/child',
        },
      }),
      makeSession('child-running', {
        displayName: 'Running Child',
        parentSessionId: 'parent-1',
        hasActivePrompt: true,
        activeWorkState: 'active',
      }),
    ];
    deleteSessionsDataMock.mockResolvedValue({
      removed: ['parent-1', 'child-idle'],
      notFound: [],
      errors: [{ sessionId: 'child-running', error: 'Session is busy' }],
    });

    renderSidebar();
    await flushSidebar();

    openSessionDeleteDialog('Parent Beta');
    await flushSidebar();

    const dialog = getConfirmDialog();
    const checkbox = getIncludeChildrenCheckbox()!;
    expect(checkbox.checked).toBe(false);
    // Unchecked: parent itself has no worktree, but active child warns about undeliverable results.
    expect(dialog.textContent).toContain('Also delete 1 sub-session');
    expect(dialog.textContent).not.toContain('Managed worktrees');
    expect(dialog.textContent).not.toContain('currently open');
    expect(dialog.textContent).toContain('1 sub-session is still active');

    // Check includeChildren -> child worktree + open-child + skipped-child hints appear.
    click(checkbox);
    await flushSidebar();
    expect(checkbox.checked).toBe(true);
    expect(dialog.textContent).toContain('Managed worktrees');
    expect(dialog.textContent).toContain('currently open');
    expect(dialog.textContent).toContain(
      '1 active or protected sub-session will be skipped',
    );

    clickConfirmDelete();
    await flushSidebar();

    expect(deleteSessionsDataMock).toHaveBeenCalledWith(['parent-1'], {
      includeChildren: true,
    });
    expect(onSessionsDeleted).toHaveBeenCalledWith(['parent-1', 'child-idle'], {
      attachedSessionId: 'child-idle',
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          'Deleted parent session; skipped 1 active or protected sub-session',
        ),
      }),
      'Failed to delete session',
    );
    expect(
      isSessionCatalogDeleted(workspace.client, 'child-idle', '/tmp/project'),
    ).toBe(true);
  });

  it('withdraws consent when the checkbox disappears because a child started work', async () => {
    const parent = makeSession('parent', { displayName: 'Changing parent' });
    const child = makeSession('child', {
      parentSessionId: 'parent',
      activeWorkState: 'idle',
    });
    active.sessions = [parent, child];
    renderSidebar();
    await flushSidebar();
    openSessionDeleteDialog('Changing parent');
    await flushSidebar();
    click(getIncludeChildrenCheckbox()!);
    await flushSidebar();
    expect(getIncludeChildrenCheckbox()?.checked).toBe(true);
    active.sessions = [parent, { ...child, hasActivePrompt: true }];
    renderSidebar();
    await flushSidebar();
    expect(getIncludeChildrenCheckbox()).toBeNull();
    clickConfirmDelete();
    await flushSidebar();
    expect(active.deleteSession).toHaveBeenCalledWith('parent');
    expect(deleteSessionsDataMock).not.toHaveBeenCalled();
  });

  it('uses a lower bound while discovery is pending and reports post-delete maintenance errors as such', async () => {
    active.sessions = [
      makeSession('p', { displayName: 'Preview pending' }),
      makeSession('c', { parentSessionId: 'p' }),
    ];
    const page = Promise.withResolvers<DaemonSessionListPage>();
    listWorkspaceSessionsPageMock.mockReturnValue(page.promise);
    renderSidebar();
    await flushSidebar();
    openSessionDeleteDialog('Preview pending');
    await flushSidebar();
    const pendingText = getConfirmDialog().textContent;
    page.resolve({ sessions: [] });
    await flushSidebar();
    expect(pendingText).toContain('Also delete 1+ sub-sessions');
    expect(getConfirmDialog().textContent).toContain(
      'Also delete 1 sub-session',
    );
    const message = 'Scheduled task lifecycle update failed.';
    deleteSessionsDataMock.mockResolvedValue({
      removed: ['p'],
      notFound: [],
      errors: [{ sessionId: 'c', error: message }],
    });
    click(getIncludeChildrenCheckbox()!);
    await flushSidebar();
    clickConfirmDelete();
    await flushSidebar();
    expect(onSessionsDeleted).toHaveBeenCalledWith(['p'], {
      attachedSessionId: undefined,
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message }),
      'Failed to delete session',
    );
  });

  it('discovers off-page archived descendants asynchronously via listWorkspaceSessionsPage', async () => {
    active.sessions = [
      makeSession('parent-arch', { displayName: 'Parent Offpage' }),
    ];
    listWorkspaceSessionsPageMock.mockImplementation(
      async (
        _cwd: string,
        opts?: { parentSessionId?: string; archiveState?: string },
      ) => {
        if (
          opts?.parentSessionId === 'parent-arch' &&
          opts.archiveState === 'archived'
        ) {
          return {
            sessions: [
              makeSession('arch-child-1', {
                parentSessionId: 'parent-arch',
                isArchived: true,
              }),
            ],
            nextCursor: 'page-2',
          };
        }
        return { sessions: [] };
      },
    );

    renderSidebar();
    await flushSidebar();

    openSessionDeleteDialog('Parent Offpage');
    await flushSidebar();

    const checkbox = getIncludeChildrenCheckbox();
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(false);
    // Truncated discovery must report a lower bound ("1+"), never an exact count.
    expect(getConfirmDialog().textContent).toContain(
      'Also delete 1+ sub-sessions',
    );
  });

  it('renders an explicit unknown-count cascade option when discovery is truncated with zero known descendants', async () => {
    active.sessions = [
      makeSession('parent-unknown', { displayName: 'Parent Unknown' }),
    ];
    listWorkspaceSessionsPageMock.mockImplementation(async () => ({
      sessions: [],
      nextCursor: 'page-2',
    }));

    renderSidebar();
    await flushSidebar();

    openSessionDeleteDialog('Parent Unknown');
    await flushSidebar();

    const checkbox = getIncludeChildrenCheckbox();
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(false);
    expect(getConfirmDialog().textContent).toContain(
      'Also delete sub-sessions (discovery incomplete)',
    );
  });

  it('never offers an unguarded child batch on daemons without either deletion capability', async () => {
    const caps = {
      qwenCodeVersion: '1.1.0',
      features: ['session_organization'],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    active.sessions = [
      makeSession('parent', { displayName: 'Legacy parent' }),
      makeSession('child', {
        parentSessionId: 'parent',
        activeWorkState: 'idle',
      }),
    ];
    renderSidebar();
    await flushSidebar();
    openSessionDeleteDialog('Legacy parent');
    await flushSidebar();
    expect(getIncludeChildrenCheckbox()).toBeNull();
    clickConfirmDelete();
    await flushSidebar();
    expect(active.deleteSession).toHaveBeenCalledWith('parent');
    expect(deleteSessionsDataMock).not.toHaveBeenCalled();
  });

  it('falls back to explicit child batch deletion on older daemons without session_delete_include_children', async () => {
    const legacyCaps = {
      qwenCodeVersion: '1.2.0',
      features: ['session_organization', 'session_delete_idle_guard'],
    };
    connection.capabilities = legacyCaps;
    workspace.capabilities = legacyCaps;
    active.sessions = [
      makeSession('parent-legacy', { displayName: 'Legacy Parent' }),
      makeSession('child-legacy', {
        displayName: 'Legacy Child',
        parentSessionId: 'parent-legacy',
      }),
    ];
    renderSidebar();
    await flushSidebar();

    openSessionDeleteDialog('Legacy Parent');
    await flushSidebar();

    const checkbox = getIncludeChildrenCheckbox()!;
    click(checkbox);
    await flushSidebar();
    clickConfirmDelete();
    await flushSidebar();

    expect(deleteSessionsDataMock).toHaveBeenNthCalledWith(1, [
      'parent-legacy',
    ]);
    expect(deleteSessionsDataMock).toHaveBeenNthCalledWith(
      2,
      ['child-legacy'],
      { requireIdle: true },
    );
  });

  it('clears the attached legacy parent even if the child request rejects', async () => {
    const capabilities = {
      qwenCodeVersion: '1.2.0',
      features: ['session_delete_idle_guard'],
    };
    connection.capabilities = capabilities;
    workspace.capabilities = capabilities;
    connection.sessionId = 'parent';
    active.sessions = [
      makeSession('parent', {
        displayName: 'Attached parent',
        activeWorkState: 'idle',
      }),
      makeSession('child', { parentSessionId: 'parent' }),
    ];
    const failure = new Error('Child request disconnected');
    deleteSessionsDataMock
      .mockResolvedValueOnce({ removed: ['parent'], notFound: [], errors: [] })
      .mockRejectedValueOnce(failure);
    renderSidebar();
    await flushSidebar();
    openSessionDeleteDialog('Attached parent');
    await flushSidebar();
    click(getIncludeChildrenCheckbox()!);
    await flushSidebar();
    clickConfirmDelete();
    await flushSidebar();

    expect(onSessionsDeleted).toHaveBeenCalledWith(['parent'], {
      attachedSessionId: 'parent',
    });
    expect(
      isSessionCatalogDeleted(workspace.client, 'parent', '/tmp/project'),
    ).toBe(true);
    expect(
      isSessionCatalogDeleted(workspace.client, 'child', '/tmp/project'),
    ).toBe(false);
    expect(onError).toHaveBeenCalledWith(failure, 'Failed to delete session');
    expect(refreshWorkspaceMock).toHaveBeenCalledWith('/tmp/project');
  });

  it('does not delete children on a legacy daemon when deleting the parent fails', async () => {
    const legacyCaps = {
      qwenCodeVersion: '1.2.0',
      features: ['session_organization', 'session_delete_idle_guard'],
    };
    connection.capabilities = legacyCaps;
    workspace.capabilities = legacyCaps;
    active.sessions = [
      makeSession('parent-fail', { displayName: 'Failing Parent' }),
      makeSession('child-safe', {
        displayName: 'Safe Child',
        parentSessionId: 'parent-fail',
      }),
    ];
    deleteSessionsDataMock.mockResolvedValueOnce({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 'parent-fail', error: 'Parent locked' }],
    });

    renderSidebar();
    await flushSidebar();

    openSessionDeleteDialog('Failing Parent');
    await flushSidebar();
    click(getIncludeChildrenCheckbox()!);
    await flushSidebar();
    clickConfirmDelete();
    await flushSidebar();

    expect(deleteSessionsDataMock).toHaveBeenCalledTimes(1);
    expect(deleteSessionsDataMock).toHaveBeenCalledWith(['parent-fail']);
    expect(onError).toHaveBeenCalled();
  });

  it('preserves tree indentation and sibling expand/collapse toggle in multi-select mode and offers unchecked cascade delete for collapsed children', async () => {
    active.sessions = [
      makeSession('parent-ms', {
        displayName: 'Parent MS',
        activeWorkState: 'idle',
      }),
      makeSession('child-ms-1', {
        displayName: 'Child MS 1',
        parentSessionId: 'parent-ms',
        activeWorkState: 'idle',
      }),
      makeSession('child-ms-2', {
        displayName: 'Child MS 2',
        parentSessionId: 'parent-ms',
        activeWorkState: 'idle',
      }),
    ];
    renderSidebar();
    await flushSidebar();

    // Enter multi-select mode via the workspace Select button.
    const selectBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.getAttribute('aria-label') === 'Select sessions');
    if (!selectBtn) throw new Error('Select sessions button not found');
    click(selectBtn);
    await flushSidebar();

    const parentCheckbox = container.querySelector<HTMLButtonElement>(
      '[role="checkbox"][aria-label="Select Parent MS"]',
    );
    expect(parentCheckbox).not.toBeNull();
    // Must not nest interactive buttons inside the checkbox button.
    expect(parentCheckbox!.querySelector('button')).toBeNull();

    // Parent row has a sibling expand/collapse button in multi-select mode.
    const toggleBtn =
      parentCheckbox!.parentElement?.querySelector<HTMLButtonElement>(
        '[class*="sessionTreeToggle"]',
      );
    expect(toggleBtn).not.toBeNull();

    // Expanding shows children with tree depth indentation WITHOUT checking Parent MS.
    click(toggleBtn!);
    await flushSidebar();
    expect(parentCheckbox!.getAttribute('aria-checked')).toBe('false');
    const childRow = container.querySelector(
      '[role="checkbox"][aria-label="Select Child MS 1"]',
    )?.parentElement;
    const lastChildRow = container.querySelector(
      '[role="checkbox"][aria-label="Select Child MS 2"]',
    )?.parentElement;
    expect(childRow).toBeInstanceOf(HTMLDivElement);
    expect(lastChildRow).toBeInstanceOf(HTMLDivElement);
    expect(childRow!.getAttribute('data-session-tree-depth')).toBe('1');
    expect(childRow!.getAttribute('data-session-tree-last-child')).toBeNull();
    expect(lastChildRow!.getAttribute('data-session-tree-depth')).toBe('1');
    expect(lastChildRow!.getAttribute('data-session-tree-last-child')).toBe(
      'true',
    );

    // Collapse again, check Parent MS, and trigger bulk delete.
    click(toggleBtn!);
    await flushSidebar();
    click(parentCheckbox!);
    await flushSidebar();
    expect(parentCheckbox!.getAttribute('aria-checked')).toBe('true');

    const bulkDeleteBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent?.trim() === 'Delete');
    if (!bulkDeleteBtn) throw new Error('Bulk Delete button not found');
    click(bulkDeleteBtn);
    await flushSidebar();

    const checkbox = getIncludeChildrenCheckbox();
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(false);
    expect(getConfirmDialog().textContent).toContain(
      'Also delete 2 unselected sub-sessions',
    );

    deleteSessionsDataMock.mockResolvedValue({
      removed: ['parent-ms', 'child-ms-1', 'child-ms-2'],
      notFound: [],
      errors: [],
    });

    click(checkbox!);
    await flushSidebar();
    clickConfirmDelete();
    await flushSidebar();

    expect(deleteSessionsDataMock).toHaveBeenCalledWith(['parent-ms'], {
      requireIdle: true,
      includeChildren: true,
    });
    expect(onSessionsDeleted).toHaveBeenCalledWith(
      ['parent-ms', 'child-ms-1', 'child-ms-2'],
      { attachedSessionId: undefined },
    );
  });

  it.each([true, false])(
    'legacy daemon bulk cascade only expands parents still admitted at confirmation (parent became busy: %s)',
    async (becameBusy) => {
      const legacyCaps = {
        qwenCodeVersion: '1.2.0',
        features: ['session_organization', 'session_delete_idle_guard'],
      };
      connection.capabilities = legacyCaps;
      workspace.capabilities = legacyCaps;
      active.sessions = [
        makeSession('parent-ms-legacy', {
          displayName: 'Parent MS Legacy',
          activeWorkState: 'idle',
        }),
        makeSession('child-ms-legacy', {
          displayName: 'Child MS Legacy',
          parentSessionId: 'parent-ms-legacy',
          activeWorkState: 'idle',
        }),
      ];

      renderSidebar();
      await flushSidebar();

      const selectBtn = [
        ...container.querySelectorAll<HTMLButtonElement>('button'),
      ].find((btn) => btn.getAttribute('aria-label') === 'Select sessions');
      if (!selectBtn) throw new Error('Select sessions button not found');
      click(selectBtn);
      await flushSidebar();

      const parentCheckbox = container.querySelector<HTMLButtonElement>(
        '[role="checkbox"][aria-label="Select Parent MS Legacy"]',
      );
      if (!parentCheckbox) throw new Error('Parent checkbox not found');
      click(parentCheckbox);
      await flushSidebar();

      const bulkDeleteBtn = [
        ...container.querySelectorAll<HTMLButtonElement>('button'),
      ].find((btn) => btn.textContent?.trim() === 'Delete');
      if (!bulkDeleteBtn) throw new Error('Bulk Delete button not found');
      click(bulkDeleteBtn);
      await flushSidebar();

      const checkbox = getIncludeChildrenCheckbox();
      expect(checkbox).not.toBeNull();
      expect(checkbox!.checked).toBe(false);
      expect(getConfirmDialog().textContent).toContain(
        'Also delete 1 unselected sub-session',
      );

      click(checkbox!);
      await flushSidebar();
      if (becameBusy) {
        active.sessions = active.sessions.map((session) =>
          session.sessionId === 'parent-ms-legacy'
            ? { ...session, hasActivePrompt: true }
            : session,
        );
        renderSidebar();
        await flushSidebar();
      }
      clickConfirmDelete();
      await flushSidebar();
      if (becameBusy) {
        expect(deleteSessionsDataMock).not.toHaveBeenCalled();
        expect(onSessionsDeleted).not.toHaveBeenCalled();
        return;
      }

      expect(deleteSessionsDataMock).toHaveBeenCalledWith(
        ['parent-ms-legacy', 'child-ms-legacy'],
        { requireIdle: true },
      );
      expect(onSessionsDeleted).toHaveBeenCalledWith(
        ['parent-ms-legacy', 'child-ms-legacy'],
        { attachedSessionId: undefined },
      );
    },
  );
});
