// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionMoveResult,
  DaemonSessionTransferResult,
} from '@qwen-code/sdk/daemon';
import { WebShellNavigationBoundary } from '../../navigation';
import {
  invalidateNavigationApproval,
  registerUnsavedNavigationGuard,
} from '../../unsaved-navigation-guard';
import { updateTransfers } from '../dialogs/session-transfer';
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
const transferFeature = 'workspace_session_transfer_v1';
const moveFeatures = ['session_move_v1', transferFeature];
const transferClient = {
  listSessionTransferLinks: vi.fn().mockResolvedValue(['team']),
  discoverSessionTransferTarget: vi.fn(),
  getSessionTransferStatus: vi.fn(),
  moveSessionToDaemon: vi.fn(),
};
const workspaceById = vi.fn(() => transferClient);
Object.assign(workspace.client, { workspaceById });

const capabilities = (features: string[]) => ({
  qwenCodeVersion: '1.2.3',
  features: [
    'workspace_session_metadata',
    'workspace_qualified_rest_core',
    ...features,
  ],
  workspaces: [
    {
      id: 'p',
      cwd: '/tmp/project',
      primary: true,
      trusted: true,
      workspaceGeneration: 'source-generation',
    },
    { id: 'o', cwd: OTHER_CWD, primary: false, trusted: true },
  ],
});

let root: Root;
let container: HTMLDivElement;
let reportSession: (sessionId: string | undefined) => void;

function renderSidebar(
  props: Partial<ComponentProps<typeof WebShellSidebar>> = {},
  navigationSessionId?: string,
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
      navigationSessionId ? (
        <WebShellNavigationBoundary
          options={{}}
          externalTarget={{ sessionId: navigationSessionId }}
        >
          {(_, onChange) => {
            reportSession = onChange;
            return sidebar;
          }}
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

function pressKey(element: HTMLElement, key: string): void {
  element.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
  );
}

function targetButton(label: string): HTMLButtonElement | undefined {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ).find((button) => button.textContent?.includes(label));
}

function sessionRow() {
  return container
    .querySelector('[data-web-shell-session-title]')!
    .closest<HTMLElement>('[role="button"]')!;
}

function startSessionDrag() {
  const row = sessionRow();
  expect(row.draggable).toBe(true);
  const data = new Map<string, string>();
  const dataTransfer = {
    get types() {
      return [...data.keys()];
    },
    setData: (key: string, value: string) => data.set(key, value),
    getData: (key: string) => data.get(key) ?? '',
    dropEffect: 'none',
  };
  function dispatch(type: string, cwd?: string) {
    const target = cwd
      ? container.querySelector(
          `[data-sidebar-workspace="${cwd}"] button[aria-expanded]`,
        )!
      : row;
    const event = new Event(type, { bubbles: true, cancelable: true });
    act(() => target.dispatchEvent(Object.assign(event, { dataTransfer })));
    return event;
  }
  dispatch('dragstart');
  return { dispatch, dataTransfer };
}

function dropOnOtherWorkspace() {
  const { dispatch, dataTransfer } = startSessionDrag();
  expect(dispatch('dragover', OTHER_CWD).defaultPrevented).toBe(true);
  expect(dataTransfer.dropEffect).toBe('move');
  dispatch('drop', OTHER_CWD);
  dispatch('dragend');
}

async function startPendingMove() {
  const response = Promise.withResolvers<DaemonSessionMoveResult>();
  workspace.client.moveSession.mockReturnValue(response.promise);
  const menu = await openSessionMenu();
  act(() => click(menuItem(menu, 'Move to workspace…')!));
  await flushSidebar();
  await act(async () => click(targetButton(OTHER_CWD)!));
  expect(workspace.client.moveSession).toHaveBeenCalledTimes(1);
  return (movedSessionIds?: string[]) =>
    response.resolve({
      sessionId: 's1',
      workspaceCwd: OTHER_CWD,
      movedSessionIds,
    });
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = null;
  Object.assign(connection, { status: 'connected' });
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = capabilities(['session_move_v1']);
  workspace.capabilities = connection.capabilities;
  active.sessions = [makeSession('s1')];
  active.data = active.sessions;
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  loadSession.mockReset();
  workspaceById.mockClear();
  transferClient.listSessionTransferLinks.mockClear();
  transferClient.getSessionTransferStatus.mockReset();
  transferClient.moveSessionToDaemon.mockReset();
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
  it('moves directly on a workspace header drop without session references', async () => {
    renderSidebar();
    await flushSidebar();
    dropOnOtherWorkspace();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await flushSidebar();

    expect(workspace.client.moveSession).toHaveBeenCalledExactlyOnceWith('s1', {
      targetCwd: OTHER_CWD,
      workspaceCwd: '/tmp/project',
    });
    expect(refreshWorkspace).toHaveBeenCalledWith('/tmp/project');
    expect(refreshWorkspace).toHaveBeenCalledWith(OTHER_CWD);
  });

  it('ignores the source workspace and drag data after cancellation', async () => {
    renderSidebar();
    await flushSidebar();
    const { dispatch } = startSessionDrag();
    dispatch('dragover', '/tmp/project');
    dispatch('drop', '/tmp/project');
    dispatch('dragend');
    dispatch('dragstart');
    dispatch('dragover', OTHER_CWD);
    dispatch('dragleave', OTHER_CWD);
    dispatch('dragend');
    dispatch('drop', OTHER_CWD);
    await flushSidebar();
    expect(workspace.client.moveSession).not.toHaveBeenCalled();
  });

  it('does not offer a move drag for a running session', async () => {
    active.sessions[0]!.hasActivePrompt = true;
    renderSidebar();
    await flushSidebar();
    expect(sessionRow().draggable).toBe(false);
  });

  it('stops accepting a drag if the session starts running', async () => {
    renderSidebar();
    await flushSidebar();
    const { dispatch, dataTransfer } = startSessionDrag();
    dispatch('dragover', OTHER_CWD);
    expect(dataTransfer.dropEffect).toBe('move');

    active.sessions = [{ ...makeSession('s1'), hasActivePrompt: true }];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    dispatch('dragover', OTHER_CWD);
    expect(dataTransfer.dropEffect).toBe('none');
    dispatch('drop', OTHER_CWD);
    dispatch('dragend');
    expect(container.querySelector('[data-session-drop-active]')).toBeNull();
    expect(workspace.client.moveSession).not.toHaveBeenCalled();
  });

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

  it.each(['menu', 'drag then edit'])(
    'guards the open session move via %s',
    async (action) => {
      connection.sessionId = 's1';
      renderSidebar({}, 's1');
      await flushSidebar();
      const response = Promise.withResolvers<DaemonSessionMoveResult>();
      workspace.client.moveSession.mockReturnValue(response.promise);
      const guard = vi.fn<(proceed: () => void) => void>();
      const unregister = registerUnsavedNavigationGuard(guard);
      try {
        if (action === 'menu') {
          const menu = await openSessionMenu();
          act(() => click(menuItem(menu, 'Move to workspace…')!));
          await flushSidebar();
          await act(async () => click(targetButton(OTHER_CWD)!));
        } else dropOnOtherWorkspace();
        expect(guard).toHaveBeenCalledOnce();
        expect(workspace.client.moveSession).not.toHaveBeenCalled();
        expect(loadSession).not.toHaveBeenCalled();
        await act(async () => guard.mock.calls[0]![0]());
        expect(workspace.client.moveSession).toHaveBeenCalledOnce();
        expect(loadSession).not.toHaveBeenCalled();
        if (action !== 'menu') invalidateNavigationApproval();
        await act(async () =>
          response.resolve({ sessionId: 's1', workspaceCwd: OTHER_CWD }),
        );
        if (action !== 'menu') {
          expect(guard).toHaveBeenCalledTimes(2);
          expect(loadSession).not.toHaveBeenCalled();
          await act(async () => guard.mock.calls[1]![0]());
        }
        expect(loadSession).toHaveBeenCalledOnce();
        expect(workspace.client.moveSession).toHaveBeenCalledOnce();
      } finally {
        unregister();
      }
    },
  );
  it.each(['drag', 'bulk'])(
    'reports a held source close when the user declines to follow a %s move',
    async (action) => {
      connection.sessionId = 's1';
      renderSidebar({}, 's1');
      await flushSidebar();
      act(() => reportSession('s1'));
      const response = Promise.withResolvers<DaemonSessionMoveResult>();
      workspace.client.moveSession.mockReturnValue(response.promise);
      const guard = vi.fn<(proceed: () => void, cancel: () => void) => void>();
      const unregister = registerUnsavedNavigationGuard(guard);
      try {
        if (action === 'drag') dropOnOtherWorkspace();
        else {
          act(() =>
            click(
              container.querySelector('button[aria-label="Select sessions"]')!,
            ),
          );
          await flushSidebar();
          act(() => click(container.querySelector('[role="checkbox"]')!));
          await flushSidebar();
          act(() =>
            click(
              container.querySelector('[data-web-shell-sidebar-bulk-move]')!,
            ),
          );
          await flushSidebar();
          await act(async () => click(targetButton(OTHER_CWD)!));
        }
        await act(async () => guard.mock.calls[0]![0]());
        expect(workspace.client.moveSession).toHaveBeenCalledOnce();
        invalidateNavigationApproval();
        act(() => reportSession(undefined));
        await act(async () =>
          response.resolve({ sessionId: 's1', workspaceCwd: OTHER_CWD }),
        );
        expect(guard).toHaveBeenCalledTimes(2);
        expect(location.pathname).toBe('/session/s1');
        await act(async () => guard.mock.calls[1]![1]());
        expect(loadSession).not.toHaveBeenCalled();
        expect(location.pathname).toBe('/');
        expect(workspace.client.moveSession).toHaveBeenCalledOnce();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
      } finally {
        unregister();
      }
    },
  );
  it('replaces the current history entry when following a move', async () => {
    connection.sessionId = 's1';
    renderSidebar({}, 's1');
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

  it('follows a moved child after its source closes and repairs family history', async () => {
    connection.sessionId = 'child';
    renderSidebar({}, 'child');
    await flushSidebar();
    const completeMove = await startPendingMove();

    connection.sessionId = null;
    renderSidebar({}, 'child');
    await act(async () => completeMove(['s1', 'child']));
    expect(loadSession).toHaveBeenCalledExactlyOnceWith(
      'child',
      OTHER_CWD,
      undefined,
      'replace',
    );
    for (const id of ['s1', 'child']) {
      act(() => {
        window.history.replaceState(null, '', `/session/${id}`);
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(window.location.search).toBe('?workspace=o');
    }
  });

  it('ignores the same child ID open in another workspace', async () => {
    connection.sessionId = 'child';
    connection.workspaceCwd = OTHER_CWD;
    renderSidebar();
    await flushSidebar();
    const completeMove = await startPendingMove();

    connection.sessionId = null;
    renderSidebar();
    await act(async () => completeMove(['s1', 'child']));
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('keeps the open session if only the selected parent moved', async () => {
    connection.sessionId = 'child';
    renderSidebar();
    await flushSidebar();
    const completeMove = await startPendingMove();
    await act(async () => completeMove());
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('does not record a pending move against a different daemon', async () => {
    connection.sessionId = 'child';
    renderSidebar({}, 'child');
    await flushSidebar();
    const completeMove = await startPendingMove();
    window.history.replaceState(
      null,
      '',
      '/session/child?daemon=https://other.example',
    );
    await act(async () => completeMove(['s1', 'child']));

    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(window.location.search).not.toContain('workspace=');
    expect(loadSession).not.toHaveBeenCalled();
  });

  it.each(['s1', 'child'])(
    'keeps the newer selection when switching away from %s during a move',
    async (id) => {
      connection.sessionId = id;
      renderSidebar();
      await flushSidebar();
      const completeMove = await startPendingMove();

      connection.sessionId = 's2';
      renderSidebar();
      await act(async () => completeMove(['s1', 'child']));

      expect(loadSession).not.toHaveBeenCalled();
      expect(refreshWorkspace).toHaveBeenCalledWith('/tmp/project');
      expect(refreshWorkspace).toHaveBeenCalledWith(OTHER_CWD);
    },
  );

  it('follows the open session after moving from a non-chat route', async () => {
    connection.sessionId = 's1';
    renderSidebar({}, 's1');
    await flushSidebar();
    window.history.replaceState(null, '', '/settings');
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    const completeMove = await startPendingMove();
    connection.sessionId = null;
    renderSidebar({}, 's1');
    await act(async () => completeMove());
    expect(loadSession).toHaveBeenCalledExactlyOnceWith('s1', OTHER_CWD);
  });

  it('does not follow a non-chat-route move after another in-app navigation', async () => {
    connection.sessionId = 's1';
    renderSidebar({}, 's1');
    await flushSidebar();
    window.history.replaceState(null, '', '/settings');
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    const completeMove = await startPendingMove();
    window.history.replaceState(null, '', '/');
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    connection.sessionId = null;
    renderSidebar({}, 's1');
    await act(async () => completeMove());
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('does not follow the move while browser history navigation is still loading', async () => {
    connection.sessionId = 's1';
    renderSidebar({}, 's1');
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

  it('shows the daemon error in the move dialog after a rejected drop', async () => {
    workspace.client.moveSession.mockRejectedValue(new Error('Move refused'));
    renderSidebar();
    await flushSidebar();
    dropOnOtherWorkspace();
    await flushSidebar();
    expect(
      document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
    ).toBe('Move refused');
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
    expect(sessionRow().draggable).toBe(false);

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeUndefined();
    expect(menu.textContent).not.toContain('Move to another instance');
  });

  it('discovers transfer targets without another local workspace or local move support', async () => {
    const options = capabilities([transferFeature]);
    options.workspaces = options.workspaces.filter((entry) => entry.primary);
    connection.capabilities = options;
    workspace.capabilities = options;
    renderSidebar({ sessionActions: { items: ['move'] } });
    await flushSidebar();
    expect(sessionRow().draggable).toBe(false);

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeUndefined();
    expect(transferClient.listSessionTransferLinks).not.toHaveBeenCalled();
    const transfer = menuItem(menu, 'Move to another instance');
    expect(transfer).toBeDefined();
    act(() => click(transfer!));
    await flushSidebar();
    expect(workspaceById).toHaveBeenCalledWith('p');
    expect(transferClient.listSessionTransferLinks).toHaveBeenCalledOnce();
    expect(workspace.client.moveSession).not.toHaveBeenCalled();
    expect(transferClient.moveSessionToDaemon).not.toHaveBeenCalled();
  });

  it.each([
    ['omits move', { sessionActions: { items: ['rename'] } }],
    ['locks the workspace', { lockedWorkspaceCwd: '/tmp/project' }],
  ] as const)('hides both move actions when the host %s', async (_, props) => {
    connection.capabilities = capabilities(moveFeatures);
    workspace.capabilities = connection.capabilities;
    renderSidebar(props);
    await flushSidebar();
    expect(sessionRow().draggable).toBe(false);

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeUndefined();
    expect(menu.textContent).not.toContain('Move to another instance');
  });

  it('hides both move actions for an SSH source workspace', async () => {
    const options = capabilities(moveFeatures);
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
    expect(menu.textContent).not.toContain('Move to another instance');
  });

  it('offers both moves in the desktop menu when move is the only configured action', async () => {
    connection.capabilities = capabilities(moveFeatures);
    workspace.capabilities = connection.capabilities;
    renderSidebar({ sessionActions: { items: ['move'] } });
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeDefined();
    expect(menuItem(menu, 'Move to another instance')).toBeDefined();
  });

  it('offers both moves in the touch sheet when move is the only configured action', async () => {
    connection.capabilities = capabilities(moveFeatures);
    workspace.capabilities = connection.capabilities;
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
    expect(sheet?.textContent).toContain('Move to another instance');
  });

  it.each(['keyboard', 'touch'] as const)(
    'returns focus to the session action button when the %s transfer is cancelled',
    async (input) => {
      connection.capabilities = capabilities(moveFeatures);
      workspace.capabilities = connection.capabilities;
      renderSidebar({
        mobileOpen: input === 'touch',
        sessionActions: { items: ['move'] },
      });
      await flushSidebar();

      const trigger = sessionRow().querySelector<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      )!;
      act(() => {
        trigger.focus();
        if (input === 'touch') click(trigger);
        else pressKey(trigger, 'Enter');
      });
      await flushSidebar();
      const menu = document.querySelector<HTMLElement>(
        input === 'touch'
          ? '[data-web-shell-session-action-sheet]'
          : '[role="menu"]',
      )!;
      const item = Array.from(
        menu.querySelectorAll<HTMLElement>('button, [role="menuitem"]'),
      ).find(
        (element) => element.textContent?.trim() === 'Move to another instance',
      )!;
      await act(async () => {
        item.focus();
        if (input === 'touch') item.click();
        else pressKey(item, 'Enter');
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const cancel = targetButton('cancel');
      expect(cancel).toBeDefined();
      act(() => {
        if (input === 'touch') cancel!.click();
        else pressKey(cancel!, 'Escape');
      });
      await flushSidebar();
      expect(targetButton('cancel')).toBeUndefined();
      expect(document.activeElement).toBe(trigger);
    },
  );

  it.each(['closed source', 'another session', 'new draft'] as const)(
    'handles a completed transfer after the connection changed to %s',
    async (landing) => {
      connection.sessionId = 's1';
      connection.capabilities = capabilities(moveFeatures);
      workspace.capabilities = connection.capabilities;
      const onSessionArchived = vi.fn();
      const transfer = {
        operationId: 'original',
        sessionId: 's1',
        linkName: 'team',
        receiverId: 'receiver',
        targetWorkspaceId: 'remote-workspace',
        targetWorkspaceGeneration: 'remote-generation',
        includeArtifacts: false,
      };
      const receipt = {
        ...transfer,
        workspaceId: transfer.targetWorkspaceId,
        sourceWorkspaceId: 'p',
        artifacts: [],
      };
      updateTransfers(window.location.origin, 'p', transfer);
      transferClient.getSessionTransferStatus.mockResolvedValue({
        ...receipt,
        status: 'cleanup_pending',
      });
      let resolveMove!: (receipt: DaemonSessionTransferResult) => void;
      transferClient.moveSessionToDaemon.mockReturnValue(
        new Promise<DaemonSessionTransferResult>((resolve) => {
          resolveMove = resolve;
        }),
      );
      renderSidebar({ onSessionArchived });
      await flushSidebar();
      expect(onSessionArchived).not.toHaveBeenCalled();
      act(() => targetButton('Retry move')!.click());
      expect(transferClient.moveSessionToDaemon).toHaveBeenCalledOnce();

      connection.sessionId = landing === 'another session' ? 's2' : null;
      Object.assign(connection, {
        status: landing === 'closed source' ? 'disconnected' : 'idle',
      });
      renderSidebar({ onSessionArchived });
      await act(async () => resolveMove({ ...receipt, status: 'completed' }));

      expect(refreshWorkspace).toHaveBeenCalledWith('/tmp/project');
      if (landing === 'closed source')
        expect(onSessionArchived).toHaveBeenCalledExactlyOnceWith(
          's1',
          '/tmp/project',
        );
      else expect(onSessionArchived).not.toHaveBeenCalled();
    },
  );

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
      ...moveFeatures,
      'session_move_worktree_v1',
    ]);
    workspace.capabilities = connection.capabilities;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Move to workspace…')).toBeDefined();
    expect(menu.textContent).not.toContain('Move to another instance');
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

  it('keeps the bulk dialog open when the guard cancels the move', async () => {
    connection.sessionId = 's1';
    active.sessions = [
      { ...makeSession('s1', 'First'), workspaceCwd: '/tmp/project' },
      { ...makeSession('s2', 'Second'), workspaceCwd: '/tmp/project' },
    ];
    renderSidebar({}, 's1');
    await flushSidebar();
    const unregister = registerUnsavedNavigationGuard((_proceed, cancel) => {
      cancel();
    });
    try {
      act(() =>
        click(
          container.querySelector<HTMLButtonElement>(
            'button[aria-label="Select sessions"]',
          )!,
        ),
      );
      await flushSidebar();
      const checkboxes = [
        ...container.querySelectorAll<HTMLElement>('[role="checkbox"]'),
      ];
      act(() => {
        click(checkboxes[0]!);
        click(checkboxes[1]!);
      });
      await flushSidebar();
      act(() =>
        click(
          container.querySelector<HTMLButtonElement>(
            '[data-web-shell-sidebar-bulk-move]',
          )!,
        ),
      );
      await flushSidebar();
      const target = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
      ).find((button) => button.textContent?.includes('/tmp/other'))!;
      await act(async () => click(target));
      await flushSidebar();
      expect(workspace.client.moveSession).not.toHaveBeenCalled();
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    } finally {
      unregister();
    }
  });
  it('moves the parent group even when the child is selected first', async () => {
    active.sessions = [
      {
        ...makeSession('parent', 'Parent'),
        workspaceCwd: '/tmp/project',
      },
      {
        ...makeSession('child', 'Child'),
        parentSessionId: 'parent',
        workspaceCwd: '/tmp/project',
      },
    ];
    workspace.client.moveSession.mockResolvedValue({
      sessionId: 'parent',
      workspaceCwd: OTHER_CWD,
      movedSessionIds: ['parent', 'child'],
    });
    renderSidebar();
    await flushSidebar();

    const selectToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select sessions"]',
    );
    expect(selectToggle).not.toBeNull();
    act(() => click(selectToggle!));
    await flushSidebar();

    const toggle = container.querySelector<HTMLElement>(
      '[class*="sessionTreeToggle"]',
    );
    act(() => click(toggle!));
    await flushSidebar();
    const checkboxes = [
      ...container.querySelectorAll<HTMLElement>('[role="checkbox"]'),
    ];
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    act(() => {
      click(checkboxes[1]!);
      click(checkboxes[0]!);
    });
    await flushSidebar();

    const bulkMoveBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-bulk-move]',
    );
    expect(bulkMoveBtn).not.toBeNull();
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

    expect(workspace.client.moveSession).toHaveBeenCalledTimes(1);
    expect(workspace.client.moveSession).toHaveBeenCalledWith('parent', {
      targetCwd: '/tmp/other',
      workspaceCwd: '/tmp/project',
    });
  });

  it('does not follow the starting session when navigation changes during a bulk move', async () => {
    connection.sessionId = 's2';
    active.sessions = [makeSession('s1'), makeSession('s2')];
    active.data = active.sessions;
    const firstMove = Promise.withResolvers<DaemonSessionMoveResult>();
    workspace.client.moveSession.mockImplementation((sessionId: string) =>
      sessionId === 's1'
        ? firstMove.promise
        : Promise.resolve({ sessionId, workspaceCwd: OTHER_CWD }),
    );
    renderSidebar({}, 's2');
    await flushSidebar();

    const selectToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select sessions"]',
    )!;
    act(() => click(selectToggle));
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
    )!;
    act(() => click(bulkMoveBtn));
    await flushSidebar();
    const targetBtn = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((btn) => btn.textContent?.includes('/tmp/other'))!;
    await act(async () => {
      click(targetBtn);
      await Promise.resolve();
    });
    expect(workspace.client.moveSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.history.replaceState(null, '', '/session/s9');
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
    });
    await act(async () => {
      firstMove.resolve({ sessionId: 's1', workspaceCwd: OTHER_CWD });
    });
    await flushSidebar();

    expect(workspace.client.moveSession).toHaveBeenCalledTimes(2);
    expect(loadSession).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/session/s9');
  });
});
