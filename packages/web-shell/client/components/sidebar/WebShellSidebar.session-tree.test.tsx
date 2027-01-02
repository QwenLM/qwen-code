// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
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

const mocks = createSidebarMocks({
  colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  searchWorkspaceSessions: true,
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  workspaceActions,
  active,
  pinned,
  archived,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;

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

let secondarySessionsOverride: (() => DaemonSessionSummary[]) | undefined;

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => {
    const base = useSidebarSessionCatalogQuery(client, query, options);
    if (query.workspaceCwd === '/tmp/secondary' && secondarySessionsOverride) {
      return { ...base, sessions: secondarySessionsOverride() };
    }
    return base;
  },
  useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
const { writeWorkspaceExpanded } = await import('./workspaceExpansion');

installSidebarDomShims();

const flatCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: [] as string[],
};

const organizationCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: ['session_organization'],
};

let root: Root;
let container: HTMLDivElement;

function renderSidebar(collapsed = false): void {
  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={null}>
        <I18nProvider language="en">
          <WebShellSidebar
            collapsed={collapsed}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onNewSession={() => false}
            onLoadSession={loadSession}
            onError={() => {}}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

function rowOf(label: string): HTMLElement | undefined {
  return [...container.querySelectorAll<HTMLElement>('[role="button"]')].find(
    (candidate) => candidate.textContent?.includes(label),
  );
}

function toggleOf(label: string): HTMLElement | null {
  return (
    rowOf(label)?.querySelector<HTMLElement>('[class*="sessionTreeToggle"]') ??
    null
  );
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = 'other';
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = organizationCapabilities;
  workspace.capabilities = organizationCapabilities;
  active.sessions = [];
  active.data = [];
  pinned.sessions = [];
  pinned.data = [];
  archived.sessions = [];
  archived.data = [];
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [],
    colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  });
});

afterEach(() => {
  secondarySessionsOverride = undefined;
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.clearAllMocks();
});

describe('WebShellSidebar session tree enhancements', () => {
  it.each([flatCapabilities, organizationCapabilities])(
    'promotes the parent and updates its existing time slot with %j',
    async (features) => {
      connection.capabilities = features;
      workspace.capabilities = features;
      localStorage.setItem('web-shell:session-layout', 'detailed');
      const ago = (minutes: number) =>
        new Date(Date.now() - minutes * 60_000).toISOString();
      active.sessions = [
        makeSession('peer', { displayName: 'Peer row', updatedAt: ago(10) }),
        makeSession('parent', {
          displayName: 'Parent row',
          updatedAt: ago(20),
        }),
        makeSession('child', {
          displayName: 'Child row',
          updatedAt: ago(3),
          parentSessionId: 'parent',
        }),
      ];
      active.data = active.sessions;
      renderSidebar();
      await flushSidebar();
      const check = () => {
        const parent = rowOf('Parent row')!;
        expect(
          parent.compareDocumentPosition(rowOf('Peer row')!) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(parent.querySelector('time')?.textContent).toBe('3 min ago');
      };
      check();
      act(() => click(toggleOf('Parent row')!));
      await flushSidebar();
      expect(rowOf('Child row')).toBeDefined();
      check();
    },
  );

  it('uses a server-derived family time when the child is not on the loaded page', async () => {
    const features = {
      qwenCodeVersion: '1.2.3',
      features: ['session_parent_activity_sort'],
    };
    connection.capabilities = features;
    workspace.capabilities = features;
    localStorage.setItem('web-shell:session-layout', 'detailed');
    const ago = (minutes: number) =>
      new Date(Date.now() - minutes * 60_000).toISOString();
    active.sessions = [
      makeSession('peer', { displayName: 'Peer row', updatedAt: ago(10) }),
      makeSession('parent', {
        displayName: 'Parent row',
        updatedAt: ago(20),
        groupSortAt: ago(2),
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    const parent = rowOf('Parent row')!;
    expect(
      parent.compareDocumentPosition(rowOf('Peer row')!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(parent.querySelector('time')?.textContent).toBe('2 min ago');
  });

  it('keeps legacy raw creation order when no family relation exists', async () => {
    connection.capabilities = flatCapabilities;
    workspace.capabilities = flatCapabilities;
    const ago = (minutes: number) =>
      new Date(Date.now() - minutes * 60_000).toISOString();
    active.sessions = [
      makeSession('updated-old', {
        displayName: 'Updated old',
        createdAt: ago(60),
        updatedAt: ago(1),
      }),
      makeSession('created-newer', {
        displayName: 'Created newer',
        createdAt: ago(2),
        updatedAt: ago(2),
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(
      rowOf('Created newer')!.compareDocumentPosition(rowOf('Updated old')!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('previews a large family, keeps live children and resets full disclosure', async () => {
    connection.capabilities = flatCapabilities;
    workspace.capabilities = flatCapabilities;
    active.sessions = [
      makeSession('parent', { displayName: 'Parent session' }),
      ...Array.from({ length: 54 }, (_, i) =>
        makeSession(`child-${i}`, {
          displayName: `Task ${i}`,
          parentSessionId: 'parent',
          hasActivePrompt: i >= 52,
        }),
      ),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    const toggle = () => toggleOf('Parent session')!;
    const more = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-child-preview]',
      )!;
    const children = () =>
      container.querySelectorAll('[data-session-tree-depth="1"]');
    expect(toggle().textContent).toBe('2·54');
    act(() => click(toggle()));
    expect(children()).toHaveLength(5);
    expect(rowOf('Task 52')).toBeDefined();
    expect(rowOf('Task 53')).toBeDefined();
    expect(more().textContent).toContain('Show 10 more');
    act(() => more().focus());
    for (const count of [15, 25, 35, 45, 54]) {
      act(() => click(more()));
      expect(children()).toHaveLength(count);
      expect(document.activeElement).toBe(more());
    }
    expect(more().textContent).toBe('Collapse');
    act(() => click(more()));
    expect(children()).toHaveLength(5);
    expect(document.activeElement).toBe(more());
    act(() => click(more()));
    act(() => click(toggle()));
    act(() => click(toggle()));
    expect(children()).toHaveLength(5);
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('keeps a focused child mounted when a background update changes preview membership', async () => {
    connection.capabilities = flatCapabilities;
    workspace.capabilities = flatCapabilities;
    active.sessions = [
      makeSession('parent', { displayName: 'Parent session' }),
      ...Array.from({ length: 6 }, (_, i) =>
        makeSession(`child-${i}`, {
          displayName: `Task ${i}`,
          parentSessionId: 'parent',
        }),
      ),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    act(() => click(toggleOf('Parent session')!));
    const children = () =>
      container.querySelectorAll('[data-session-tree-depth="1"]');
    const labels = Array.from({ length: 6 }, (_, i) => `Task ${i}`);
    const focusedLabel = labels.filter((label) => rowOf(label)).at(-1)!;
    const hiddenLabel = labels.find((label) => !rowOf(label))!;
    const focused = rowOf(focusedLabel)!;
    act(() => focused.focus());
    expect(document.activeElement).toBe(focused);

    const hiddenId = active.sessions.find(
      (session) => session.displayName === hiddenLabel,
    )!.sessionId;
    active.sessions = active.sessions.map((session) =>
      session.sessionId === hiddenId
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(children()).toHaveLength(5);
    expect(rowOf(focusedLabel)).toBeDefined();
    expect(rowOf(hiddenLabel)).toBeDefined();
    expect(document.activeElement).toBe(focused);

    act(() => focused.blur());
    renderSidebar();
    await flushSidebar();
    expect(children()).toHaveLength(5);
    expect(rowOf(focusedLabel)).toBeUndefined();
  });

  it('keeps a mouse-opened row menu anchor mounted across preview updates', async () => {
    connection.capabilities = flatCapabilities;
    workspace.capabilities = flatCapabilities;
    active.sessions = [
      makeSession('parent', { displayName: 'Parent session' }),
      ...Array.from({ length: 6 }, (_, i) =>
        makeSession(`child-${i}`, {
          displayName: `Task ${i}`,
          parentSessionId: 'parent',
        }),
      ),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    act(() => click(toggleOf('Parent session')!));
    const row = rowOf('Task 4')!;
    const trigger = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    await act(async () => {
      click(trigger, true);
      await flushSidebar();
    });
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    expect(document.activeElement).not.toBe(row);

    active.sessions = active.sessions.map((session) =>
      session.sessionId === 'child-4'
        ? session
        : { ...session, hasActivePrompt: true },
    );
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    expect(rowOf('Task 4')).toBeDefined();
  });

  it('keeps a focused selection child when a background update changes preview', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    };
    workspace.capabilities = connection.capabilities;
    active.sessions = [
      makeSession('parent', { displayName: 'Parent session' }),
      ...Array.from({ length: 6 }, (_, i) =>
        makeSession(`child-${i}`, {
          displayName: `Task ${i}`,
          parentSessionId: 'parent',
        }),
      ),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    act(() => click(toggleOf('Parent session')!));
    const selectButton = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find(
      (button) => button.getAttribute('aria-label') === 'Select sessions',
    )!;
    act(() => click(selectButton));
    await flushSidebar();
    const checkbox = (label: string) =>
      container.querySelector<HTMLButtonElement>(
        `[role="checkbox"][aria-label="Select ${label}"]`,
      );
    const labels = Array.from({ length: 6 }, (_, i) => `Task ${i}`);
    const focusedLabel = labels.filter((label) => checkbox(label)).at(-1)!;
    const hiddenLabel = labels.find((label) => !checkbox(label))!;
    const focused = checkbox(focusedLabel)!;
    act(() => focused.focus());
    expect(document.activeElement).toBe(focused);

    const hiddenId = active.sessions.find(
      (session) => session.displayName === hiddenLabel,
    )!.sessionId;
    active.sessions = active.sessions.map((session) =>
      session.sessionId === hiddenId
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(labels.filter((label) => checkbox(label))).toHaveLength(5);
    expect(checkbox(focusedLabel)).not.toBeNull();
    expect(checkbox(hiddenLabel)).not.toBeNull();
    expect(document.activeElement).toBe(focused);
  });

  it('shows a visible child count badge and rolls up collapsed child status until expanded', async () => {
    connection.capabilities = flatCapabilities;
    workspace.capabilities = flatCapabilities;
    active.sessions = [
      makeSession('parent', { displayName: 'Parent session' }),
      makeSession('child-running', {
        displayName: 'Running child',
        parentSessionId: 'parent',
        hasActivePrompt: true,
      }),
      makeSession('child-approval', {
        displayName: 'Blocked child',
        parentSessionId: 'parent',
        isWaitingForPermission: true,
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();

    const badge = container.querySelector<HTMLElement>(
      '[data-web-shell-session-tree-count]',
    );
    expect(badge?.tagName).toBe('BUTTON');
    expect(badge?.textContent).toBe('1·2');
    expect(badge?.getAttribute('data-child-status')).toBe('approval');
    expect(toggleOf('Parent session')?.getAttribute('aria-label')).toBe(
      '2 sub-sessions · Waiting for approval: 1',
    );
    // Parent rows keep ordinary top-level left alignment (no sessionTreeRow)
    // and reserve hover-action width so the inline toggle pill never shifts on hover.
    const parentRow = rowOf('Parent session');
    expect(parentRow?.className).not.toMatch(/sessionTreeRow/);
    expect(
      parentRow?.querySelector('[class*="sessionMetaSlot"]')?.className,
    ).toMatch(/sessionMetaSlotReserved/);

    act(() => click(toggleOf('Parent session')!));
    await flushSidebar();

    const expandedBadge = container.querySelector<HTMLElement>(
      '[data-web-shell-session-tree-count]',
    );
    expect(expandedBadge?.textContent).toBe('2');
    expect(expandedBadge?.getAttribute('data-child-status')).toBeNull();
    expect(toggleOf('Parent session')?.getAttribute('aria-label')).toBe(
      '2 sub-sessions',
    );
    expect(rowOf('Running child')?.className).toMatch(/sessionTreeRow/);
  });

  it('reveals all children when expanding the 5th root without clipping', async () => {
    connection.capabilities = flatCapabilities;
    workspace.capabilities = flatCapabilities;
    const time = (slot: number) =>
      new Date(Date.UTC(2026, 0, 10 - slot)).toISOString();
    active.sessions = [
      makeSession('r1', { displayName: 'Root 1', updatedAt: time(1) }),
      makeSession('r2', { displayName: 'Root 2', updatedAt: time(2) }),
      makeSession('r3', { displayName: 'Root 3', updatedAt: time(3) }),
      makeSession('r4', { displayName: 'Root 4', updatedAt: time(4) }),
      makeSession('r5', { displayName: 'Root 5 Parent', updatedAt: time(5) }),
      makeSession('c5-1', {
        displayName: 'Fifth Child A',
        parentSessionId: 'r5',
      }),
      makeSession('c5-2', {
        displayName: 'Fifth Child B',
        parentSessionId: 'r5',
      }),
      makeSession('r6', { displayName: 'Root 6', updatedAt: time(6) }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();

    expect(container.textContent).toContain('Root 5 Parent');
    expect(container.textContent).not.toContain('Fifth Child A');
    expect(container.textContent).toContain('Show 1 more');

    act(() => click(toggleOf('Root 5 Parent')!));
    await flushSidebar();

    expect(container.textContent).toContain('Fifth Child A');
    expect(container.textContent).toContain('Fifth Child B');
    expect(container.textContent).toContain('Show 1 more');
    const childB = rowOf('Fifth Child B');
    expect(childB?.getAttribute('data-session-tree-depth')).toBe('1');
    expect(childB?.getAttribute('data-session-tree-last-child')).toBe('true');
  });

  it('widens the preview root budget to reveal an active child under the 6th root while keeping Show more for remaining roots', async () => {
    connection.capabilities = flatCapabilities;
    workspace.capabilities = flatCapabilities;
    connection.sessionId = 'c6-active';
    const time = (slot: number) =>
      new Date(Date.UTC(2026, 0, 10 - slot)).toISOString();
    active.sessions = [
      makeSession('r1', { displayName: 'Root 1', updatedAt: time(1) }),
      makeSession('r2', { displayName: 'Root 2', updatedAt: time(2) }),
      makeSession('r3', { displayName: 'Root 3', updatedAt: time(3) }),
      makeSession('r4', { displayName: 'Root 4', updatedAt: time(4) }),
      makeSession('r5', { displayName: 'Root 5', updatedAt: time(5) }),
      makeSession('r6', { displayName: 'Sixth Parent', updatedAt: time(6) }),
      makeSession('c6-active', {
        displayName: 'Deep Active Child',
        parentSessionId: 'r6',
      }),
      makeSession('r7', { displayName: 'Root 7 Hidden', updatedAt: time(7) }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();

    expect(container.textContent).toContain('Sixth Parent');
    const activeChild = rowOf('Deep Active Child');
    expect(activeChild).toBeDefined();
    expect(activeChild?.getAttribute('aria-current')).toBe('page');
    expect(activeChild?.getAttribute('data-session-tree-depth')).toBe('1');
    expect(container.textContent).not.toContain('Root 7 Hidden');
    expect(container.textContent).toContain('Show 1 more');
  });

  it('keeps organized group counts equal to root sessions on toggle and widens group preview for an active child beyond slot 5', async () => {
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        {
          id: 'g1',
          name: 'Work',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    });
    connection.sessionId = 'g-c6';
    const time = (slot: number) =>
      new Date(Date.UTC(2026, 0, 10 - slot)).toISOString();
    active.sessions = [
      makeSession('g-r1', {
        displayName: 'Group R1',
        groupId: 'g1',
        updatedAt: time(1),
      }),
      makeSession('g-r2', {
        displayName: 'Group R2',
        groupId: 'g1',
        updatedAt: time(2),
      }),
      makeSession('g-r3', {
        displayName: 'Group R3',
        groupId: 'g1',
        updatedAt: time(3),
      }),
      makeSession('g-r4', {
        displayName: 'Group R4',
        groupId: 'g1',
        updatedAt: time(4),
      }),
      makeSession('g-r5', {
        displayName: 'Group R5',
        groupId: 'g1',
        updatedAt: time(5),
      }),
      makeSession('g-r6', {
        displayName: 'Group Parent 6',
        groupId: 'g1',
        updatedAt: time(6),
      }),
      makeSession('g-c6', {
        displayName: 'Group Deep Child',
        groupId: 'g1',
        parentSessionId: 'g-r6',
      }),
      makeSession('g-r7', {
        displayName: 'Group R7',
        groupId: 'g1',
        updatedAt: time(7),
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();

    const groupBefore = container.querySelector('section[aria-label="Work"]');
    expect(groupBefore?.textContent).toContain('· 7');
    expect(groupBefore?.textContent).toContain('Group Deep Child');
    expect(groupBefore?.textContent).toContain('Show 1 more');

    act(() =>
      click(
        rowOf('Group Parent 6')!.querySelector<HTMLElement>(
          '[class*="sessionTreeToggle"]',
        )!,
      ),
    );
    await flushSidebar();
    const groupAfter = container.querySelector('section[aria-label="Work"]');
    expect(groupAfter?.textContent).not.toContain('Group Deep Child');
    expect(groupAfter?.textContent).toContain('· 7');
  });

  it('auto-expands the active child session parent without persisting it and forwards isSessionUnread to secondary workspaces', async () => {
    const primaryWs: DaemonWorkspaceCapability = {
      id: 'primary',
      cwd: '/tmp/project',
      primary: true,
      trusted: true,
      removable: false,
    };
    const secondaryWs: DaemonWorkspaceCapability = {
      id: 'secondary',
      cwd: '/tmp/secondary',
      primary: false,
      trusted: true,
      removable: true,
    };
    const multiWsCapabilities = {
      qwenCodeVersion: '1.2.3',
      features: [] as string[],
      workspaces: [primaryWs, secondaryWs],
    };
    connection.capabilities = multiWsCapabilities;
    workspace.capabilities = multiWsCapabilities;
    connection.sessionId = 'child';

    writeWorkspaceExpanded('/tmp/secondary', true);
    const secondaryParent: DaemonSessionSummary = makeSession('sec-parent', {
      workspaceCwd: '/tmp/secondary',
      displayName: 'Secondary Parent',
    });
    let secondaryChildRunning = true;
    const secondarySessions = () => [
      secondaryParent,
      makeSession('sec-child-unread', {
        workspaceCwd: '/tmp/secondary',
        parentSessionId: 'sec-parent',
        displayName: 'Secondary Unread Child',
        hasActivePrompt: secondaryChildRunning,
      }),
    ];
    secondarySessionsOverride = secondarySessions;
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi
        .fn()
        .mockImplementation(async () =>
          cwd === '/tmp/secondary' ? secondarySessions() : active.sessions,
        ),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
      }),
    }));
    useSessionCatalogQueries.mockImplementation(
      (_client: unknown, queries: ReadonlyArray<{ workspaceCwd: string }>) =>
        queries.map((query) => ({
          loading: false,
          error: undefined,
          updatedAt: Date.now(),
          page: {
            sessions:
              query.workspaceCwd === '/tmp/secondary'
                ? secondarySessions()
                : [],
            hasMore: false,
          },
        })),
    );
    active.sessions = [
      makeSession('parent', { displayName: 'Parent session' }),
      makeSession('child', {
        displayName: 'Derived session',
        parentSessionId: 'parent',
      }),
    ];
    active.data = active.sessions;

    // Step 1: sidebar is collapsed while secondary child finishes its turn
    // (running -> idle), which records it in completedUnreadIds.
    renderSidebar(true);
    await flushSidebar();
    secondaryChildRunning = false;
    renderSidebar(true);
    await flushSidebar();

    // Step 2: user opens the sidebar; primary active child auto-expands without
    // persisting, and secondary collapsed parent rolls up 'unread'.
    renderSidebar(false);
    await flushSidebar();
    await flushSidebar();

    expect(container.textContent).toContain('Derived session');
    expect(
      window.localStorage.getItem(
        'qwen.web-shell.sidebar.session-tree-expanded:primary:/tmp/project',
      ),
    ).toBeNull();

    const secBadge = rowOf('Secondary Parent')?.querySelector<HTMLElement>(
      '[data-web-shell-session-tree-count]',
    );
    expect(secBadge?.textContent).toBe('1');
    expect(secBadge?.getAttribute('data-child-status')).toBe('unread');

    // Manual collapse on the auto-expanded primary parent still works.
    act(() => click(toggleOf('Parent session')!));
    await flushSidebar();
    expect(container.textContent).not.toContain('Derived session');
  });

  it('includes expanded children in primary select-all while keeping hidden roots out', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    };
    workspace.capabilities = connection.capabilities;
    const stamp = (day: number) =>
      new Date(Date.UTC(2026, 0, day)).toISOString();
    active.sessions = [
      makeSession('root-0', { displayName: 'Root 0', updatedAt: stamp(20) }),
      makeSession('child-a', {
        displayName: 'Child A',
        parentSessionId: 'root-0',
        updatedAt: stamp(19),
      }),
      makeSession('child-b', {
        displayName: 'Child B',
        parentSessionId: 'root-0',
        updatedAt: stamp(18),
      }),
      ...Array.from({ length: 5 }, (_, index) =>
        makeSession(`root-${index + 1}`, {
          displayName: `Root ${index + 1}`,
          updatedAt: stamp(17 - index),
        }),
      ),
    ];
    active.data = active.sessions;
    const clickAction = (label: string) => {
      act(() =>
        click(
          container.querySelector<HTMLButtonElement>(
            `button[aria-label="${label}"]`,
          )!,
        ),
      );
    };

    renderSidebar();
    await flushSidebar();
    act(() => click(toggleOf('Root 0')!));
    await flushSidebar();
    expect(rowOf('Child A')).toBeDefined();
    expect(rowOf('Child B')).toBeDefined();
    expect(container.textContent).toContain('Show 1 more');

    clickAction('Select sessions');
    clickAction('Select all visible sessions in project');
    expect(container.textContent).toContain('7 sessions selected');
    expect(
      container
        .querySelector('[aria-label="Select Child A"]')
        ?.getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      container
        .querySelector('[aria-label="Select Child B"]')
        ?.getAttribute('aria-checked'),
    ).toBe('true');
    expect(container.querySelector('[aria-label="Select Root 5"]')).toBeNull();

    clickAction('Deselect all visible sessions in project');
    clickAction('Exit selection');
    await flushSidebar();
    act(() => click(toggleOf('Root 0')!));
    await flushSidebar();
    expect(rowOf('Child A')).toBeUndefined();
    clickAction('Select sessions');
    clickAction('Select all visible sessions in project');
    expect(container.textContent).toContain('5 sessions selected');
    expect(container.querySelector('[aria-label="Select Root 5"]')).toBeNull();
  });

  it('excludes hidden next-batch children from visible select-all until revealed', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    };
    workspace.capabilities = connection.capabilities;
    const stamp = (day: number) =>
      new Date(Date.UTC(2026, 0, day)).toISOString();
    active.sessions = [
      makeSession('root-0', { displayName: 'Root 0', updatedAt: stamp(20) }),
      ...Array.from({ length: 8 }, (_, i) =>
        makeSession(`child-${i}`, {
          displayName: `Child ${i}`,
          parentSessionId: 'root-0',
          updatedAt: stamp(19 - i),
        }),
      ),
    ];
    active.data = active.sessions;
    const clickAction = (label: string) => {
      act(() =>
        click(
          container.querySelector<HTMLButtonElement>(
            `button[aria-label="${label}"]`,
          )!,
        ),
      );
    };

    renderSidebar();
    await flushSidebar();
    act(() => click(toggleOf('Root 0')!));
    await flushSidebar();
    expect(container.textContent).toContain('Show 3 more');
    clickAction('Select sessions');
    clickAction('Select all visible sessions in project');
    expect(container.textContent).toContain('6 sessions selected');
    expect(container.querySelector('[aria-label="Select Child 5"]')).toBeNull();

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-child-preview]',
        )!,
      ),
    );
    await flushSidebar();
    expect(
      container.querySelector('[aria-label="Select Child 7"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('6 sessions selected');
    clickAction('Select all visible sessions in project');
    expect(container.textContent).toContain('9 sessions selected');
  });
});

describe('WebShellSidebar stacked sub-sessions', () => {
  const stackPr = (number: number, head: string, base?: string) => ({
    number,
    url: `https://github.com/o/r/pull/${number}`,
    headRefName: head,
    ...(base ? { baseRefName: base } : {}),
  });

  const childRows = () => [
    ...container.querySelectorAll<HTMLElement>('[data-session-tree-depth="1"]'),
  ];
  const rowTitle = (row: HTMLElement) =>
    row.querySelector('[data-web-shell-session-title]')?.textContent;
  const rowStack = (row: HTMLElement) =>
    row
      .querySelector('[data-web-shell-session-stack]')
      ?.getAttribute('data-web-shell-session-stack') ?? null;

  beforeEach(() => {
    connection.capabilities = flatCapabilities;
    workspace.capabilities = flatCapabilities;
  });

  it('lists stacked children bottom to top, keeps unrelated children in place, and never adds an indent level', async () => {
    const time = (minutes: number) =>
      new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
    active.sessions = [
      makeSession('parent', { displayName: 'Stack Parent' }),
      makeSession('c', {
        displayName: 'Child C',
        parentSessionId: 'parent',
        updatedAt: time(4),
        prs: [stackPr(103, 'feat/c', 'feat/b')],
      }),
      makeSession('plain', {
        displayName: 'Plain Child',
        parentSessionId: 'parent',
        updatedAt: time(3),
      }),
      makeSession('b', {
        displayName: 'Child B',
        parentSessionId: 'parent',
        updatedAt: time(2),
        prs: [stackPr(102, 'feat/b', 'feat/a')],
      }),
      makeSession('a', {
        displayName: 'Child A',
        parentSessionId: 'parent',
        updatedAt: time(1),
        prs: [stackPr(101, 'feat/a')],
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();
    act(() => click(toggleOf('Stack Parent')!));
    await flushSidebar();

    const rows = childRows();
    expect(rows.map(rowTitle)).toEqual([
      'Child A',
      'Plain Child',
      'Child B',
      'Child C',
    ]);
    expect(rows.map(rowStack)).toEqual(['1/3', null, '2/3', '3/3']);
    expect(rows.every((row) => row.className.match(/sessionTreeRow/))).toBe(
      true,
    );
    const pill = rows[0]!.querySelector('[data-web-shell-session-stack]');
    expect(pill?.getAttribute('aria-label')).toBe('Stack 1/3');
    expect(pill?.hasAttribute('title')).toBe(false);
    expect(pill?.querySelector('[title="Stack 1/3"]')).not.toBeNull();
    expect(pill?.tagName).toBe('SPAN');
  });

  it('keeps root activity order while showing each stack position', async () => {
    active.sessions = [
      makeSession('b', {
        displayName: 'Top Level B',
        updatedAt: '2026-01-02T00:00:00.000Z',
        prs: [stackPr(102, 'feat/b', 'feat/a')],
      }),
      makeSession('a', {
        displayName: 'Top Level A',
        updatedAt: '2026-01-01T00:00:00.000Z',
        prs: [stackPr(101, 'feat/a')],
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();

    const rows = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-session-tree-depth="0"]',
      ),
    ];
    expect(rows.map(rowTitle)).toEqual(['Top Level B', 'Top Level A']);
    expect(rows.map(rowStack)).toEqual(['2/2', '1/2']);
  });

  it('offers the retarget shortcut for unpinned stacks in both workspaces', async () => {
    const workspaces = ['/tmp/project', '/tmp/secondary'].map((cwd, index) => ({
      cwd,
      id: String(index),
      primary: index === 0,
      trusted: true,
      removable: index !== 0,
    }));
    const capabilities = { ...flatCapabilities, workspaces };
    connection.capabilities = capabilities;
    workspace.capabilities = capabilities;
    const [primary, secondary] = workspaces.map(({ cwd, id }) => {
      writeWorkspaceExpanded(cwd, true);
      return [
        makeSession(id + '-parent', {
          workspaceCwd: cwd,
          prs: [
            { ...stackPr(11, 'feat/up', 'release/' + id), state: 'merged' },
          ],
        }),
        makeSession(id + '-child', {
          workspaceCwd: cwd,
          prs: [{ ...stackPr(12, 'feat/down', 'feat/up'), state: 'open' }],
        }),
      ];
    });
    active.sessions = primary!;
    active.data = primary!;
    secondarySessionsOverride = () => secondary!;
    renderSidebar();
    await flushSidebar();
    for (const { id } of workspaces) {
      const child = rowOf('Session ' + id + '-child')!;
      expect(rowStack(child)).toBe('2/2');
      expect(
        child
          .querySelector('[data-testid="session-retarget-shortcut"]')
          ?.getAttribute('aria-label'),
      ).toContain('release/' + id);
    }
  });

  it('finds a merged parent loaded only in the pinned section', async () => {
    connection.capabilities = organizationCapabilities;
    workspace.capabilities = organizationCapabilities;
    active.sessions = [
      makeSession('child', {
        prs: [{ ...stackPr(12, 'feat/down', 'feat/up'), state: 'open' }],
      }),
    ];
    active.data = active.sessions;
    pinned.sessions = [
      makeSession('parent', {
        isPinned: true,
        prs: [{ ...stackPr(11, 'feat/up', 'release/1'), state: 'merged' }],
      }),
    ];
    pinned.data = pinned.sessions;
    renderSidebar();
    await flushSidebar();
    expect(
      rowOf('Session child')
        ?.querySelector('[data-testid="session-retarget-shortcut"]')
        ?.getAttribute('aria-label'),
    ).toContain('\u2066#11 · #12 feat/up → release/1\u2069');
  });

  it('shows stack pills on pinned section rows from the same stack pool as the main tree', async () => {
    const a = makeSession('a', {
      displayName: 'Stack A',
      prs: [stackPr(101, 'feat/a')],
    });
    const b = makeSession('b', {
      displayName: 'Stack B',
      prs: [stackPr(102, 'feat/b', 'feat/a')],
    });
    const pinnedOnly = makeSession('c', {
      displayName: 'Pinned Only C',
      isPinned: true,
      prs: [stackPr(103, 'feat/c', 'feat/b')],
    });
    const otherPinned = makeSession('a', {
      displayName: 'Other Workspace Pinned',
      workspaceCwd: '/other-workspace',
      isPinned: true,
      prs: [stackPr(109, 'feat/other', 'main')],
    });
    try {
      connection.capabilities = organizationCapabilities;
      workspace.capabilities = organizationCapabilities;
      active.sessions = [a, b];
      active.data = active.sessions;
      (active as unknown as { nextCursor?: string }).nextCursor = 'page-2';
      pinned.sessions = [pinnedOnly, otherPinned];
      pinned.data = pinned.sessions;

      renderSidebar();
      await flushSidebar();

      const rootRows = [
        ...container.querySelectorAll<HTMLElement>(
          '[data-session-tree-depth="0"]',
        ),
      ].filter((row) => ['Stack A', 'Stack B'].includes(rowTitle(row) ?? ''));
      expect(rootRows.map(rowStack)).toEqual(['1/3', '2/3']);

      const pinnedRows = [
        ...container.querySelectorAll<HTMLElement>(
          '[data-web-shell-pinned-list] [role="button"]',
        ),
      ];
      const pinnedBadges = pinnedRows.map((row) => [
        rowTitle(row),
        rowStack(row),
      ]);
      expect(pinnedBadges).toContainEqual(['Pinned Only C', '3/3']);
      expect(pinnedBadges).toContainEqual(['Other Workspace Pinned', null]);
    } finally {
      delete (active as unknown as Record<string, unknown>).nextCursor;
      connection.capabilities = flatCapabilities;
      workspace.capabilities = flatCapabilities;
    }
  });

  it('keeps explicit dependencies local when pins reuse primary IDs', async () => {
    connection.capabilities = organizationCapabilities;
    workspace.capabilities = organizationCapabilities;
    active.sessions = [
      makeSession('a'),
      makeSession('b', { dependsOnSessionIds: ['a'] }),
      makeSession('c'),
    ];
    active.data = active.sessions;
    const other = { workspaceCwd: '/other', isPinned: true };
    pinned.sessions = [
      makeSession('a', { ...other, displayName: 'Other A' }),
      makeSession('c', {
        ...other,
        displayName: 'Other C',
        dependsOnSessionIds: ['a'],
      }),
    ];
    pinned.data = pinned.sessions;
    try {
      (active as unknown as { nextCursor?: string }).nextCursor = 'page-2';
      renderSidebar();
      await flushSidebar();
      expect(rowOf('Other A')).toBeDefined();
      expect(rowOf('Other C')).toBeDefined();
      expect(rowStack(rowOf('Session a')!)).toBe('1/2');
      expect(rowStack(rowOf('Session b')!)).toBe('2/2');
      expect(rowStack(rowOf('Session c')!)).toBeNull();
    } finally {
      delete (active as unknown as Record<string, unknown>).nextCursor;
    }
  });

  it('shows no stack pill when no child is stacked', async () => {
    active.sessions = [
      makeSession('parent', { displayName: 'Plain Parent' }),
      makeSession('x', {
        displayName: 'Child X',
        parentSessionId: 'parent',
        prs: [stackPr(101, 'feat/x', 'main')],
      }),
      makeSession('y', {
        displayName: 'Child Y',
        parentSessionId: 'parent',
        prs: [stackPr(102, 'feat/y', 'main')],
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();
    act(() => click(toggleOf('Plain Parent')!));
    await flushSidebar();

    expect(childRows().map(rowTitle)).toEqual(['Child X', 'Child Y']);
    expect(childRows().map(rowStack)).toEqual([null, null]);
  });

  it('stacks worktree children cut from a sibling branch', async () => {
    active.sessions = [
      makeSession('parent', { displayName: 'Worktree Parent' }),
      makeSession('w-b', {
        displayName: 'Worktree B',
        parentSessionId: 'parent',
        worktree: {
          slug: 'b',
          path: '/tmp/project/b',
          branch: 'feat/b',
          baseBranch: 'feat/a',
        },
      }),
      makeSession('w-a', {
        displayName: 'Worktree A',
        parentSessionId: 'parent',
        worktree: { slug: 'a', path: '/tmp/project/a', branch: 'feat/a' },
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();
    act(() => click(toggleOf('Worktree Parent')!));
    await flushSidebar();

    expect(childRows().map(rowTitle)).toEqual(['Worktree A', 'Worktree B']);
    expect(childRows().map(rowStack)).toEqual(['1/2', '2/2']);
  });

  it('reserves the actions width for a stack-only row without a PR badge', async () => {
    active.sessions = [
      makeSession('parent', { displayName: 'Stack Only Parent' }),
      makeSession('s-b', {
        displayName: 'Stack Only B',
        parentSessionId: 'parent',
        worktree: {
          slug: 'sb',
          path: '/tmp/project/sb',
          branch: 'feat/sb',
          baseBranch: 'feat/sa',
        },
      }),
      makeSession('s-a', {
        displayName: 'Stack Only A',
        parentSessionId: 'parent',
        worktree: { slug: 'sa', path: '/tmp/project/sa', branch: 'feat/sa' },
      }),
      makeSession('s-plain', {
        displayName: 'Stack Only Plain',
        parentSessionId: 'parent',
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();
    act(() => click(toggleOf('Stack Only Parent')!));
    await flushSidebar();

    const stacked = childRows().find(
      (row) => rowTitle(row) === 'Stack Only B',
    )!;
    // No PR badge here, so the reservation must come from the stack marker
    // alone; without it the meta slot grows on hover and slides the pill left.
    expect(stacked.querySelector('[class*="sessionPrBadge"]')).toBeNull();
    expect(rowStack(stacked)).toBe('2/2');
    expect(
      stacked.querySelector('[class*="sessionMetaSlot"]')?.className,
    ).toMatch(/sessionMetaSlotReserved/);

    const plain = childRows().find(
      (row) => rowTitle(row) === 'Stack Only Plain',
    )!;
    expect(rowStack(plain)).toBeNull();
    expect(
      plain.querySelector('[class*="sessionMetaSlot"]')?.className,
    ).not.toMatch(/sessionMetaSlotReserved/);
  });
});
