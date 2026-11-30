// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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

function renderSidebar(): void {
  act(() => {
    root.render(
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
        />
      </I18nProvider>,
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
  });

  it('follows the open session into the target workspace', async () => {
    connection.sessionId = 's1';
    const opened = vi.fn();
    window.addEventListener('qwen:open-session', opened);
    try {
      renderSidebar();
      await flushSidebar();
      const menu = await openSessionMenu();
      act(() => click(menuItem(menu, 'Move to workspace…')!));
      await flushSidebar();
      await act(async () => click(targetButton(OTHER_CWD)!));
      await flushSidebar();
    } finally {
      window.removeEventListener('qwen:open-session', opened);
    }

    expect(opened).toHaveBeenCalledTimes(1);
    expect((opened.mock.calls[0]![0] as CustomEvent).detail).toEqual({
      sessionId: 's1',
      workspaceCwd: OTHER_CWD,
    });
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
});
