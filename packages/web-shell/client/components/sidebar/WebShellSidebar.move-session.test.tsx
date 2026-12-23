// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WebShellNavigationBoundary } from '../../navigation';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  useResolvedWebShellSessions,
  sidebarSessionPage,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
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

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useStreamingState: () => 'idle',
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

const { refreshWorkspace } = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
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
    refreshWorkspace,
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const OTHER_CWD = '/tmp/other';
const capabilities = (features: string[]) => ({
  qwenCodeVersion: '1.2.3',
  features: [
    'workspace_session_metadata',
    'workspace_qualified_rest_core',
    ...features,
  ],
  workspaces: [
    { id: 'p', cwd: '/tmp/project', primary: true, trusted: true },
    { id: 'o', cwd: OTHER_CWD, primary: false, trusted: true },
  ],
});

let root: Root;
let container: HTMLDivElement;

function renderSidebar(
  props: Partial<ComponentProps<typeof WebShellSidebar>> = {},
  withNavigation = false,
): void {
  const sidebar = (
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
        onError={() => {}}
        {...props}
      />
    </I18nProvider>
  );
  act(() => {
    root.render(
      withNavigation ? (
        <WebShellNavigationBoundary
          options={{}}
          externalTarget={{ sessionId: 's1' }}
        >
          {() => sidebar}
        </WebShellNavigationBoundary>
      ) : (
        sidebar
      ),
    );
  });
}

async function openSessionMenu(): Promise<HTMLElement> {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="More actions"]',
  );
  expect(trigger).not.toBeNull();
  act(() => {
    trigger!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  await flushSidebar();
  return document.querySelector<HTMLElement>('[role="menu"]')!;
}

function menuItem(menu: HTMLElement, label: string): HTMLElement | undefined {
  return Array.from(
    menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.trim() === label);
}

function targetButton(label: string): HTMLButtonElement | undefined {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ).find((button) => button.textContent?.includes(label));
}

async function startPendingMove(): Promise<() => void> {
  const response = Promise.withResolvers<{
    sessionId: string;
    workspaceCwd: string;
  }>();
  workspace.client.moveSession.mockReturnValue(response.promise);
  const menu = await openSessionMenu();
  act(() => click(menuItem(menu, 'Move to workspace…')!));
  await flushSidebar();
  await act(async () => click(targetButton(OTHER_CWD)!));
  expect(workspace.client.moveSession).toHaveBeenCalledTimes(1);
  return () => response.resolve({ sessionId: 's1', workspaceCwd: OTHER_CWD });
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = capabilities(['session_move_v1']);
  workspace.capabilities = connection.capabilities;
  active.sessions = [makeSession('s1')];
  active.data = active.sessions;
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  loadSession.mockReset();
  workspace.client.moveSession.mockReset();
  workspace.client.moveSession.mockResolvedValue({
    sessionId: 's1',
    workspaceCwd: OTHER_CWD,
  });
  refreshWorkspace.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('WebShellSidebar move session', () => {
  it('moves a session to the chosen workspace and refreshes both lists', async () => {
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Move to workspace…')!));
    await flushSidebar();
    expect(targetButton('/tmp/project')).toBeUndefined();
    await act(async () => click(targetButton(OTHER_CWD)!));
    await flushSidebar();

    expect(workspace.client.moveSession).toHaveBeenCalledWith('s1', {
      targetCwd: OTHER_CWD,
      workspaceCwd: '/tmp/project',
    });
    expect(refreshWorkspace).toHaveBeenCalledWith('/tmp/project');
    expect(refreshWorkspace).toHaveBeenCalledWith(OTHER_CWD);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('follows the open session after the daemon closes its source attachment', async () => {
    connection.sessionId = 's1';
    renderSidebar();
    await flushSidebar();
    const completeMove = await startPendingMove();

    connection.sessionId = null;
    renderSidebar();
    await act(async () => completeMove());

    expect(loadSession).toHaveBeenCalledExactlyOnceWith('s1', OTHER_CWD);
  });

  it('replaces the current history entry when following a move', async () => {
    connection.sessionId = 's1';
    renderSidebar({}, true);
    await flushSidebar();
    const completeMove = await startPendingMove();
    await act(async () => completeMove());

    expect(loadSession).toHaveBeenCalledExactlyOnceWith(
      's1',
      OTHER_CWD,
      undefined,
      'replace',
    );
  });

  it('leaves a newer open session selected after a pending move completes', async () => {
    connection.sessionId = 's1';
    renderSidebar();
    await flushSidebar();
    const completeMove = await startPendingMove();

    connection.sessionId = 's2';
    renderSidebar();
    await act(async () => completeMove());

    expect(loadSession).not.toHaveBeenCalled();
    expect(refreshWorkspace).toHaveBeenCalledWith('/tmp/project');
    expect(refreshWorkspace).toHaveBeenCalledWith(OTHER_CWD);
  });

  it('does not follow the move while browser history navigation is still loading', async () => {
    connection.sessionId = 's1';
    renderSidebar({}, true);
    await flushSidebar();
    const completeMove = await startPendingMove();

    await act(async () => {
      window.history.replaceState(null, '', '/session/s2');
      window.dispatchEvent(new PopStateEvent('popstate'));
      completeMove();
    });

    expect(loadSession).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/session/s2');
  });

  it('keeps the dialog open with the daemon reason when the move fails', async () => {
    workspace.client.moveSession.mockRejectedValue(
      new Error('Session s1 has active or unconfirmed work'),
    );
    renderSidebar();
    await flushSidebar();
    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Move to workspace…')!));
    await flushSidebar();
    await act(async () => click(targetButton(OTHER_CWD)!));
    await flushSidebar();

    expect(
      document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
    ).toBe('Session s1 has active or unconfirmed work');
  });

  it('explains a busy refusal in the UI language', async () => {
    workspace.client.moveSession.mockRejectedValue(
      Object.assign(new Error('Session s1 has active or unconfirmed work'), {
        body: { code: 'session_busy' },
      }),
    );
    renderSidebar();
    await flushSidebar();
    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Move to workspace…')!));
    await flushSidebar();
    await act(async () => click(targetButton(OTHER_CWD)!));
    await flushSidebar();

    expect(
      document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
    ).toBe('Wait for the session to finish before moving it');
  });

  it('hides the action when the daemon cannot move sessions', async () => {
    connection.capabilities = capabilities([]);
    workspace.capabilities = connection.capabilities;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeUndefined();
  });

  it('hides the action when the host locks the workspace', async () => {
    renderSidebar({ lockedWorkspaceCwd: '/tmp/project' });
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeUndefined();
  });

  it('hides the action for an SSH source workspace', async () => {
    const options = capabilities(['session_move_v1']);
    connection.capabilities = {
      ...options,
      workspaces: options.workspaces.map((entry) =>
        entry.primary
          ? {
              ...entry,
              ssh: { host: 'example.test', directory: '/tmp/project' },
            }
          : entry,
      ),
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeUndefined();
  });

  it('shows the desktop menu when move is the only configured action', async () => {
    renderSidebar({ sessionActions: { items: ['move'] } });
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeDefined();
  });

  it('shows the touch action sheet when move is the only configured action', async () => {
    renderSidebar({ mobileOpen: true, sessionActions: { items: ['move'] } });
    await flushSidebar();

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    expect(trigger).not.toBeNull();
    act(() => click(trigger!));
    await flushSidebar();

    const sheet = document.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet?.textContent).toContain('Move to workspace…');
  });

  it('hides Move to workspace for worktree sessions when session_move_worktree_v1 is not advertised', async () => {
    active.sessions = [
      {
        ...makeSession('wt-1', 'Worktree session'),
        workspaceCwd: '/tmp/project',
        worktree: {
          slug: 'feat-wt',
          path: '/tmp/project/.qwen/worktrees/feat-wt',
          branch: 'feat/wt',
        },
      },
    ];
    connection.capabilities = capabilities(['session_move_v1']);
    workspace.capabilities = connection.capabilities;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeUndefined();
  });

  it('shows Move to workspace for worktree sessions when session_move_worktree_v1 is advertised', async () => {
    active.sessions = [
      {
        ...makeSession('wt-1', 'Worktree session'),
        workspaceCwd: '/tmp/project',
        worktree: {
          slug: 'feat-wt',
          path: '/tmp/project/.qwen/worktrees/feat-wt',
          branch: 'feat/wt',
        },
      },
    ];
    connection.capabilities = capabilities([
      'session_move_v1',
      'session_move_worktree_v1',
    ]);
    workspace.capabilities = connection.capabilities;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeDefined();
  });

  it('moves multiple selected sessions via the multi-select bulk move action', async () => {
    active.sessions = [
      {
        ...makeSession('s1', 'First'),
        workspaceCwd: '/tmp/project',
      },
      {
        ...makeSession('s2', 'Second'),
        workspaceCwd: '/tmp/project',
      },
    ];
    workspace.client.moveSession.mockImplementation(
      async (sessionId: string, opts: { targetCwd: string }) => ({
        sessionId,
        workspaceCwd: opts.targetCwd,
      }),
    );
    renderSidebar();
    await flushSidebar();

    const selectToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select sessions"]',
    );
    expect(selectToggle).not.toBeNull();
    act(() => click(selectToggle!));
    await flushSidebar();

    const checkboxes = [
      ...container.querySelectorAll<HTMLElement>('[role="checkbox"]'),
    ];
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    act(() => {
      click(checkboxes[0]!);
      click(checkboxes[1]!);
    });
    await flushSidebar();

    const bulkMoveBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-bulk-move]',
    );
    expect(bulkMoveBtn).not.toBeNull();
    expect(bulkMoveBtn?.disabled).toBe(false);
    act(() => click(bulkMoveBtn!));
    await flushSidebar();

    const targetButton = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((btn) => btn.textContent?.includes('/tmp/other'));
    expect(targetButton).toBeDefined();
    await act(async () => {
      click(targetButton!);
      await Promise.resolve();
    });
    await flushSidebar();

    expect(workspace.client.moveSession).toHaveBeenCalledTimes(2);
    expect(workspace.client.moveSession).toHaveBeenCalledWith('s1', {
      targetCwd: '/tmp/other',
      workspaceCwd: '/tmp/project',
    });
    expect(workspace.client.moveSession).toHaveBeenCalledWith('s2', {
      targetCwd: '/tmp/other',
      workspaceCwd: '/tmp/project',
    });
  });
});
