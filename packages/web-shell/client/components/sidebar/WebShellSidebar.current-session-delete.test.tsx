/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import * as React from 'react';
import { act } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import {
  McpAppGeneratedUiOwnerContext,
  type McpAppGeneratedUiOwner,
} from '../../mcpAppHostContext';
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
const archiveSelections = vi.fn();
const deleteSelections = vi.fn();
Object.assign(workspace.client, {
  archiveSessionsData: archiveSelections,
  deleteSessionsData: deleteSelections,
});
// Stable identity across renders: the sidebar's useLayoutEffect depends on
// the controller object, and a fresh literal per render re-runs the effect
// (extra refreshQueries) on each render.
const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
  peekSessionSummary: vi.fn(),
};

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
  useSessionCatalogController: () => sessionCatalogController,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

const standaloneArchiveFailure = vi.hoisted(() => ({ current: false }));
vi.mock('./StandaloneRecents', () => ({
  StandaloneRecents: ({
    archiveState,
    onStatusChange,
  }: {
    archiveState?: string;
    onStatusChange?: (status: {
      count: number;
      loading: boolean;
      error: boolean;
    }) => void;
  }) => {
    React.useEffect(() => {
      onStatusChange?.({
        count: 0,
        loading: false,
        error: archiveState === 'archived' && standaloneArchiveFailure.current,
      });
    }, [archiveState, onStatusChange]);
    return archiveState === 'archived' ? (
      <span data-testid="standalone-archive">Standalone archive</span>
    ) : null;
  },
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;
let archivedSessionsTarget: HTMLDivElement;
let generatedUiOwner: McpAppGeneratedUiOwner | undefined;
const defaultWorkspaceByCwd =
  workspace.client.workspaceByCwd.getMockImplementation()!;

function renderSidebar(
  props: {
    onError?: (error: unknown, message?: string) => void;
    onSessionsDeleted?: (sessionIds: string[]) => void;
    currentSessionActive?: boolean;
    managedWorkspaces?: React.ReactNode;
    sessionContent?: React.ReactNode;
    managedArchivedSessions?: React.ComponentProps<
      typeof WebShellSidebar
    >['managedArchivedSessions'];
    archivedSessionsTarget?: HTMLElement | null;
    onSearchQueryChange?: (query: string) => void;
    onLoadStandaloneSession?: (sessionId: string) => void;
    onStandaloneNotice?: (message: string) => void;
    onCommit?: () => void;
    lockedWorkspaceCwd?: string;
    workspaces?: React.ComponentProps<typeof WebShellSidebar>['workspaces'];
    sessionActions?: React.ComponentProps<
      typeof WebShellSidebar
    >['sessionActions'];
  } = {},
): void {
  const onError = props.onError ?? (() => {});
  act(() => {
    root.render(
      <React.Profiler id="sidebar" onRender={() => props.onCommit?.()}>
        <I18nProvider language="en">
          <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
            <WebShellSidebar
              archivedSessionsTarget={props.archivedSessionsTarget}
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
              onError={onError}
              onSessionsDeleted={props.onSessionsDeleted}
              currentSessionActive={props.currentSessionActive}
              managedWorkspaces={props.managedWorkspaces}
              sessionContent={props.sessionContent}
              managedArchivedSessions={props.managedArchivedSessions}
              onSearchQueryChange={props.onSearchQueryChange}
              onLoadStandaloneSession={props.onLoadStandaloneSession}
              onStandaloneNotice={props.onStandaloneNotice}
              lockedWorkspaceCwd={props.lockedWorkspaceCwd}
              workspaces={props.workspaces}
              // Surface delete as an inline hover button so the row's disabled
              // state is directly assertable without opening the dropdown.
              sessionActions={
                props.sessionActions ?? { inlineItems: ['delete'] }
              }
            />
          </McpAppGeneratedUiOwnerContext.Provider>
        </I18nProvider>
      </React.Profiler>,
    );
  });
}

function findSessionDeleteButton(displayName: string): HTMLButtonElement {
  const titles = Array.from(
    container.querySelectorAll('[data-web-shell-session-title]'),
  ).filter((node) => node.textContent === displayName);
  expect(titles.length).toBeGreaterThan(0);
  for (const title of titles) {
    let node: HTMLElement | null = title as HTMLElement;
    while (node) {
      const button = node.querySelector<HTMLButtonElement>(
        'button[aria-label="Delete"]',
      );
      if (button) return button;
      node = node.parentElement;
    }
  }
  throw new Error(`No delete button found for ${displayName}`);
}

// The delete confirmation renders through a radix portal (document.body when
// no WebShellPortalRoot provider is mounted), not inside the sidebar root.
function confirmDeleteButton(): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll('button')).find(
    (button) => button.textContent === 'Delete',
  );
}

function deletionOwner(
  captureSessionDeletion: McpAppGeneratedUiOwner['captureSessionDeletion'],
): McpAppGeneratedUiOwner {
  return {
    scopeId: 'sidebar-owner',
    workspaceCwd: '/tmp/project',
    subscribeInvalidation: () => () => {},
    invalidate: vi.fn(),
    captureSessionDeletion,
  };
}

function secondaryDeletion(
  locked: boolean,
  secondaryOverrides: Partial<DaemonSessionSummary> = {},
) {
  connection.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['multi_workspace_sessions', 'workspace_qualified_rest_core'],
  };
  workspace.capabilities = connection.capabilities;
  active.sessions = [makeSession('same', { displayName: 'Primary same ID' })];
  active.data = active.sessions;
  const secondary = makeSession('same', {
    workspaceCwd: '/tmp/other',
    displayName: 'Secondary same ID',
    ...secondaryOverrides,
  });
  const deleteSessionsData = vi.fn().mockResolvedValue({
    removed: ['same'],
    notFound: [],
    errors: [],
  });
  workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
    ...defaultWorkspaceByCwd(cwd),
    archiveSessionsData: archiveSelections,
    listWorkspaceSessions: vi.fn().mockResolvedValue([secondary]),
    deleteSessionsData,
  }));
  return {
    deleteSessionsData,
    props: {
      lockedWorkspaceCwd: locked ? '/tmp/other' : undefined,
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'secondary', cwd: '/tmp/other', primary: false, trusted: true },
      ],
    },
  };
}

async function expandSecondaryWorkspace(): Promise<void> {
  await flushSidebar();
  const button = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
  ).find((candidate) => candidate.textContent?.includes('other'));
  expect(button).toBeDefined();
  if (button!.getAttribute('aria-expanded') !== 'true') {
    act(() => click(button!));
  }
  await flushSidebar();
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container.appendChild(document.createElement('div')));
  archivedSessionsTarget = container.appendChild(document.createElement('div'));
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = undefined;
  workspace.capabilities = undefined;
  workspace.client.workspaceByCwd
    .mockReset()
    .mockImplementation(defaultWorkspaceByCwd);
  generatedUiOwner = undefined;
  archiveSelections.mockReset().mockImplementation(async (ids: string[]) => ({
    archived: ids,
    alreadyArchived: [],
    notFound: [],
    errors: [],
  }));
  deleteSelections.mockReset().mockImplementation(async (ids: string[]) => ({
    removed: ids,
    notFound: [],
    errors: [],
  }));
  workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
    ...defaultWorkspaceByCwd(cwd),
    archiveSessionsData: archiveSelections,
    deleteSessionsData: deleteSelections,
  }));
  active.sessions = [];
  active.data = active.sessions;
  active.deleteSession.mockClear();
  active.deleteSession.mockResolvedValue(true);
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  loadSession.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

describe('sidebar session selection', () => {
  function button(label: string): HTMLButtonElement {
    const result = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${label}"]`,
    );
    expect(result).not.toBeNull();
    return result!;
  }

  function selection(name: string): HTMLElement {
    const result = container.querySelector<HTMLElement>(
      `[role="checkbox"][aria-label="Select ${name}"]`,
    );
    expect(result).not.toBeNull();
    return result!;
  }

  function action(label: string): HTMLButtonElement {
    const result = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === label,
    );
    expect(result).toBeDefined();
    return result!;
  }

  async function enterSelection(): Promise<void> {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        ...(connection.capabilities?.features ?? []),
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    };
    workspace.capabilities = connection.capabilities;
    active.sessions = [
      makeSession('first', { displayName: 'First session' }),
      makeSession('second', { displayName: 'Second session' }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    act(() => click(button('Select sessions')));
  }

  async function selectWorkspaceFilter(label: string): Promise<void> {
    await act(async () => click(button('Display options'), true));
    const workspaceTrigger = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.startsWith('Workspace'));
    expect(workspaceTrigger).toBeDefined();
    await act(async () => {
      workspaceTrigger!.focus();
      workspaceTrigger!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    const option = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((item) => item.textContent === label);
    expect(option).toBeDefined();
    await act(async () => click(option!, true));
    await flushSidebar();
  }

  function dialogAction(label: string): HTMLButtonElement {
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const result = Array.from(dialog!.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === label,
    );
    expect(result).toBeDefined();
    return result!;
  }

  it('clears the selection when the workspace filter changes', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    const archive = action('Archive');
    const workspaceCatalog = [
      {
        id: 'primary',
        cwd: '/tmp/project',
        primary: true,
        trusted: true,
      },
      {
        id: 'secondary',
        cwd: '/tmp/other',
        primary: false,
        trusted: true,
      },
    ];
    connection.capabilities = {
      ...connection.capabilities!,
      workspaces: workspaceCatalog,
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar({ workspaces: workspaceCatalog });
    await flushSidebar();
    await selectWorkspaceFilter('other');
    expect(button('Select sessions').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(archive.isConnected).toBe(false);
    expect(archiveSelections).not.toHaveBeenCalled();
  });
  it('counts selected sessions without navigating and clears them on exit', async () => {
    await enterSelection();
    expect(action('Pin').disabled).toBe(true);
    expect(action('Archive').disabled).toBe(true);
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    expect(container.textContent).toContain('2 sessions selected');
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'true',
    );
    act(() => click(selection('First session')));
    expect(container.textContent).toContain('1 session selected');
    expect(loadSession).not.toHaveBeenCalled();
    act(() => click(button('Exit selection')));
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    act(() => click(button('Select sessions')));
    expect(container.textContent).toContain('0 sessions selected');
  });

  it('keeps the selection toggle visible and clears selection when toggled off', async () => {
    await enterSelection();
    expect(button('Select sessions').getAttribute('aria-pressed')).toBe('true');
    act(() => click(selection('First session')));
    act(() => click(button('Select sessions')));
    expect(button('Select sessions').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    act(() => click(button('Select sessions')));
    expect(container.textContent).toContain('0 sessions selected');
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'false',
    );
  });

  it('exits selection with Escape', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => {
      selection('First session').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    expect(button('Select sessions')).toBeDefined();
  });

  it('archives selected sessions immediately without confirmation or deletion', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    await act(async () => click(action('Archive')));
    await flushSidebar();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(archiveSelections).toHaveBeenCalledWith(['first'], {
      requireIdle: true,
    });
    expect(archiveSelections).toHaveBeenCalledWith(['second'], {
      requireIdle: true,
    });
    expect(active.deleteSession).not.toHaveBeenCalled();
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
  });

  it('keeps unsuccessful archives selected for retry', async () => {
    archiveSelections.mockImplementation(async ([id]: string[]) => {
      if (id === 'second') throw new Error('Archive failed');
      return { archived: [id], alreadyArchived: [], notFound: [], errors: [] };
    });
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    await act(async () => click(action('Archive')));
    await flushSidebar();
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'false',
    );
    expect(selection('Second session').getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(container.textContent).toContain('1 session selected');
  });

  it('keeps missing sessions selected rather than reporting archive success', async () => {
    archiveSelections.mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: ['first'],
      errors: [],
    });
    await enterSelection();
    act(() => click(selection('First session')));
    await act(async () => click(action('Archive')));
    await flushSidebar();
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'true',
    );
  });

  it('does not archive the current session even when idle', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization'],
    };
    connection.sessionId = 'first';
    await enterSelection();
    act(() => click(selection('First session')));
    expect(container.textContent).toContain('1 session selected');
    expect(action('Archive').disabled).toBe(true);
    expect(archiveSelections).not.toHaveBeenCalled();
  });

  it('disables bulk archive when the daemon cannot guarantee idle-only archive', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    connection.capabilities!.features = ['session_archive'];
    renderSidebar();
    await flushSidebar();
    expect(action('Archive').disabled).toBe(true);
    expect(archiveSelections).not.toHaveBeenCalled();
  });

  it('retains failed pins while preserving successful pins', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization'],
    };
    workspaceActions.updateSessionOrganization
      .mockReset()
      .mockImplementation(async (id: string) => {
        if (id === 'second') throw new Error('Pin failed');
        return {};
      });
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    await act(async () => click(action('Pin')));
    await flushSidebar();
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('1 session selected');
    expect(selection('Second session').getAttribute('aria-checked')).toBe(
      'true',
    );
  });

  it('skips a session that starts running while the delete confirmation dialog is open', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    act(() => click(action('Delete')));
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    const onError = vi.fn();
    renderSidebar({ onError });
    await flushSidebar();

    // First session starts running before the user confirms deletion.
    active.sessions = active.sessions.map((session) =>
      session.sessionId === 'first'
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    active.data = active.sessions;
    renderSidebar({ onError });
    await flushSidebar();

    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();

    expect(deleteSelections).toHaveBeenCalledExactlyOnceWith(['second'], {
      requireIdle: true,
    });
    expect(onError).toHaveBeenCalled();
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(selection('Second session').getAttribute('aria-checked')).toBe(
      'false',
    );
  });

  it('disables bulk delete when the host hides delete from sessionActions', async () => {
    await enterSelection();
    renderSidebar({ sessionActions: { items: ['pin', 'archive'] } });
    await flushSidebar();
    act(() => click(selection('First session')));
    expect(action('Archive').disabled).toBe(false);
    expect(action('Delete').disabled).toBe(true);
    expect(deleteSelections).not.toHaveBeenCalled();
  });

  it('pins unpinned selections without toggling already pinned sessions off', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    workspaceActions.updateSessionOrganization.mockReset();
    workspaceActions.updateSessionOrganization.mockResolvedValue({});
    pinned.sessions = [
      makeSession('pinned', { displayName: 'Already pinned', isPinned: true }),
    ];
    pinned.data = pinned.sessions;
    await enterSelection();
    act(() => click(selection('Already pinned')));
    expect(action('Pin').disabled).toBe(true);
    act(() => click(selection('First session')));
    expect(action('Pin').disabled).toBe(false);
    await act(async () => click(action('Pin')));
    await flushSidebar();
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledTimes(1);
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'first',
      { isPinned: true },
    );
  });

  it('grades "current" by workspace-qualified identity, not session id', async () => {
    // The dialog compares session ids; the sidebar must not. A same-id row in
    // another workspace is not the runtime this client would tear down, so a
    // turn there does not block its Delete.
    const { props } = secondaryDeletion(false, { hasActivePrompt: true });
    // Both rows run a turn, so only the notion of "current" separates them.
    active.sessions = [
      makeSession('same', {
        displayName: 'Primary same ID',
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'same';
    connection.workspaceCwd = '/tmp/project';
    renderSidebar(props);
    await expandSecondaryWorkspace();
    expect(findSessionDeleteButton('Primary same ID').disabled).toBe(true);
    const secondary = findSessionDeleteButton('Secondary same ID');
    expect(secondary.disabled).toBe(false);
    // The eligibility check must agree with the button: clicking it has to
    // reach the confirmation, not be swallowed by an id-based "current".
    act(() => click(secondary));
    await flushSidebar();
    expect(confirmDeleteButton()).toBeDefined();
  });

  it('blocks a same-id row in another workspace once it has background work', async () => {
    // Background work blocks any row, so the identity distinction above must
    // not turn into a blanket exemption for other workspaces.
    const { props } = secondaryDeletion(false, {
      hasRunningBackgroundTasks: true,
      activeWorkState: 'idle',
    });
    connection.sessionId = 'same';
    connection.workspaceCwd = '/tmp/project';
    renderSidebar(props);
    await expandSecondaryWorkspace();
    const secondary = findSessionDeleteButton('Secondary same ID');
    expect(secondary.disabled).toBe(true);
    expect(secondary.getAttribute('title')).toBe(
      'A session with background work cannot be deleted; deleting would stop it',
    );
  });

  it('keeps matching session IDs in different workspaces separate', async () => {
    const { props } = secondaryDeletion(false);
    connection.capabilities!.features.push(
      'session_archive',
      'session_archive_idle_guard',
    );
    renderSidebar(props);
    await expandSecondaryWorkspace();
    act(() => click(button('Select sessions')));
    act(() => click(selection('Primary same ID')));
    expect(selection('Secondary same ID').getAttribute('aria-checked')).toBe(
      'false',
    );
    act(() => click(selection('Secondary same ID')));
    expect(container.textContent).toContain('2 sessions selected');
    await act(async () => click(action('Archive')));
    await flushSidebar();
    expect(archiveSelections).toHaveBeenCalledTimes(2);
    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith('/tmp/other');
  });

  it('disables archiving when a selected idle session starts running', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    expect(action('Archive').disabled).toBe(false);
    active.sessions = active.sessions.map((session) =>
      session.sessionId === 'first'
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(action('Archive').disabled).toBe(true);
    expect(active.deleteSession).not.toHaveBeenCalled();
  });

  it.each(['live', 'detached'])(
    'tracks %s background work changes in a selected idle session',
    async (kind) => {
      // The toolbar reads the selection's own copy, so the refresh contract has
      // to carry the background flag in both directions — a monitor grades idle
      // and would otherwise be archived with its work still running.
      await enterSelection();
      act(() => click(selection('First session')));
      expect(action('Archive').disabled).toBe(false);
      const setBackground = async (running: boolean) => {
        active.sessions = active.sessions.map((session) =>
          session.sessionId === 'first'
            ? {
                ...session,
                ...(kind === 'live'
                  ? { hasRunningBackgroundTasks: running }
                  : {
                      detachedBackgroundWork: running
                        ? ('running' as const)
                        : ('unknown' as const),
                    }),
                activeWorkState: 'idle' as const,
              }
            : session,
        );
        active.data = active.sessions;
        renderSidebar();
        await flushSidebar();
      };
      await setBackground(true);
      expect(action('Delete').disabled).toBe(true);
      expect(action('Archive').disabled).toBe(true);
      await setBackground(false);
      expect(action('Delete').disabled).toBe(false);
      expect(action('Archive').disabled).toBe(false);
    },
  );

  it('does not restore failed selections after changing session content during archiving', async () => {
    let rejectArchive!: (reason: Error) => void;
    archiveSelections.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectArchive = reject;
        }),
    );
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => click(action('Archive')));
    renderSidebar({ sessionContent: <div>Replacement sessions</div> });
    await act(async () => rejectArchive(new Error('Archive failed')));
    await flushSidebar();
    renderSidebar();
    await flushSidebar();
    act(() => click(button('Select sessions')));
    expect(container.textContent).toContain('0 sessions selected');
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'false',
    );
  });

  it('requires confirmation and idle guard before bulk deleting sessions', async () => {
    const onSessionsDeleted = vi.fn();
    const invalidate = vi.fn();
    const captureSessionDeletion = vi.fn(
      (_workspaceCwd?: string) => invalidate,
    );
    generatedUiOwner = deletionOwner(captureSessionDeletion);
    await enterSelection();
    expect(action('Delete').disabled).toBe(true);
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    expect(action('Delete').disabled).toBe(false);

    act(() => click(action('Delete')));
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('Delete 2 sessions?');
    expect(dialog!.textContent).toContain(
      '2 selected sessions and their conversation history will be permanently deleted. This cannot be undone.',
    );
    expect(dialog!.textContent).not.toContain(
      'Includes the current conversation',
    );
    expect(deleteSelections).not.toHaveBeenCalled();

    // Escape dispatched inside the dialog closes only the dialog and keeps selection mode.
    act(() => {
      dialog!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[role="checkbox"]')).not.toBeNull();
    expect(deleteSelections).not.toHaveBeenCalled();

    // Re-open and dismiss with Cancel: dialog closes without deleting.
    act(() => click(action('Delete')));
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    act(() => click(dialogAction('cancel')));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(deleteSelections).not.toHaveBeenCalled();

    renderSidebar({ onSessionsDeleted });
    await flushSidebar();
    act(() => click(action('Delete')));
    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();

    expect(deleteSelections).toHaveBeenCalledExactlyOnceWith(
      ['first', 'second'],
      { requireIdle: true },
    );
    expect(captureSessionDeletion).toHaveBeenCalledExactlyOnceWith(
      '/tmp/project',
    );
    expect(invalidate).toHaveBeenCalledWith(['first', 'second']);
    expect(onSessionsDeleted).toHaveBeenCalledWith(['first', 'second'], {
      attachedSessionId: undefined,
    });
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
  });

  it('disables bulk delete when the daemon lacks session_delete_idle_guard', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    connection.capabilities!.features = [
      'session_archive',
      'session_archive_idle_guard',
    ];
    renderSidebar();
    await flushSidebar();
    expect(action('Delete').disabled).toBe(true);
    expect(deleteSelections).not.toHaveBeenCalled();
  });

  it('warns and forwards attachedSessionId when bulk delete includes an idle current session', async () => {
    const onSessionsDeleted = vi.fn();
    connection.sessionId = 'first';
    await enterSelection();
    renderSidebar({ onSessionsDeleted });
    await flushSidebar();
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    act(() => click(action('Delete')));

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(
      'Includes the current conversation, which will be closed after deletion.',
    );

    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();

    expect(deleteSelections).toHaveBeenCalledExactlyOnceWith(
      ['first', 'second'],
      { requireIdle: true },
    );
    expect(onSessionsDeleted).toHaveBeenCalledWith(['first', 'second'], {
      attachedSessionId: 'first',
    });
  });

  it('skips non-archivable and running sessions under scheme A while keeping them selected', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_organization',
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    };
    workspace.capabilities = connection.capabilities;
    connection.sessionId = 'current';
    active.sessions = [
      makeSession('current', { displayName: 'Current session' }),
      makeSession('running', {
        displayName: 'Running session',
        hasActivePrompt: true,
      }),
      makeSession('idle', { displayName: 'Idle session' }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    act(() => click(button('Select sessions')));

    act(() => click(selection('Current session')));
    act(() => click(selection('Running session')));
    act(() => click(selection('Idle session')));

    // Archive is enabled because at least one selected session is archivable.
    expect(action('Archive').disabled).toBe(false);
    await act(async () => click(action('Archive')));
    await flushSidebar();
    expect(archiveSelections).toHaveBeenCalledExactlyOnceWith(['idle'], {
      requireIdle: true,
    });
    // Skipped sessions remain selected so nothing appears silently archived.
    expect(container.textContent).toContain('2 sessions selected');
    expect(selection('Current session').getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(selection('Running session').getAttribute('aria-checked')).toBe(
      'true',
    );

    // Delete skips the running session and discloses the skip in the dialog.
    expect(action('Delete').disabled).toBe(false);
    act(() => click(action('Delete')));
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Delete 1 session?');
    expect(dialog?.textContent).toContain(
      '1 selected session is running or cannot be deleted and will be skipped.',
    );
    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();
    expect(deleteSelections).toHaveBeenCalledExactlyOnceWith(['current'], {
      requireIdle: true,
    });
    expect(container.textContent).toContain('1 session selected');
    expect(selection('Running session').getAttribute('aria-checked')).toBe(
      'true',
    );
  });

  it('re-checks idle state on confirm and retains failed deletions for retry', async () => {
    const onError = vi.fn();
    deleteSelections.mockResolvedValueOnce({
      removed: ['first'],
      notFound: [],
      errors: [{ sessionId: 'second', error: 'Session is busy' }],
    });
    await enterSelection();
    renderSidebar({ onError });
    await flushSidebar();
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    act(() => click(action('Delete')));

    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();

    expect(onError).toHaveBeenCalled();
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'false',
    );
    expect(selection('Second session').getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(container.textContent).toContain('1 session selected');
  });

  it('routes bulk deletes across workspaces and chunks batches at 100 sessions', async () => {
    const { deleteSessionsData: secondaryDelete, props } =
      secondaryDeletion(false);
    const captureSessionDeletion = vi.fn((_workspaceCwd?: string) => vi.fn());
    generatedUiOwner = deletionOwner(captureSessionDeletion);
    connection.capabilities!.features!.push(
      'session_archive',
      'session_archive_idle_guard',
      'session_delete_idle_guard',
    );
    const manyPrimary = Array.from({ length: 105 }, (_, index) =>
      makeSession(`p-${index}`, { displayName: `Primary ${index}` }),
    );
    active.sessions = manyPrimary;
    active.data = manyPrimary;
    renderSidebar(props);
    await expandSecondaryWorkspace();

    // Expand all incremental preview pages so workspace Select all selects all 105.
    while (true) {
      const more = Array.from(container.querySelectorAll('button')).find(
        (item) => /^Show \d+ more$/.test(item.textContent?.trim() ?? ''),
      );
      if (!more) break;
      act(() => click(more));
      await flushSidebar();
    }
    act(() => click(button('Select sessions')));
    act(() => click(button('Select all visible sessions in project')));
    act(() => click(button('Select all visible sessions in other')));
    expect(container.textContent).toContain('106 sessions selected');

    act(() => click(action('Delete')));
    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();

    expect(deleteSelections).toHaveBeenCalledTimes(2);
    expect(deleteSelections.mock.calls[0]?.[0]).toHaveLength(100);
    expect(deleteSelections.mock.calls[0]?.[1]).toEqual({ requireIdle: true });
    expect(deleteSelections.mock.calls[1]?.[0]).toHaveLength(5);
    expect(deleteSelections.mock.calls[1]?.[1]).toEqual({ requireIdle: true });
    expect(secondaryDelete).toHaveBeenCalledExactlyOnceWith(['same'], {
      requireIdle: true,
    });
    expect(captureSessionDeletion.mock.calls.map(([cwd]) => cwd)).toEqual([
      '/tmp/project',
      '/tmp/project',
      '/tmp/other',
    ]);
  });

  it('selects and deselects only currently visible sessions per workspace', async () => {
    const { props } = secondaryDeletion(false);
    connection.capabilities!.features!.push(
      'session_archive',
      'session_archive_idle_guard',
      'session_delete_idle_guard',
      'session_organization',
    );
    const primarySessions = Array.from({ length: 7 }, (_, index) =>
      makeSession(`s-${index}`, { displayName: `Session ${index}` }),
    );
    active.sessions = primarySessions;
    active.data = primarySessions;
    pinned.sessions = [
      makeSession('pinned-1', { displayName: 'Pinned one', isPinned: true }),
    ];
    pinned.data = pinned.sessions;
    renderSidebar(props);
    await expandSecondaryWorkspace();

    // Not shown outside selection mode.
    expect(
      container.querySelector(
        'button[aria-label="Select all visible sessions in project"]',
      ),
    ).toBeNull();

    act(() => click(button('Select sessions')));

    // Primary preview shows only the first 5 sessions: Select all must not
    // silently select the 2 hidden sessions or the lifted pinned session.
    act(() => click(button('Select all visible sessions in project')));
    expect(container.textContent).toContain('5 sessions selected');
    expect(selection('Pinned one').getAttribute('aria-checked')).toBe('false');
    expect(
      container.querySelector(
        'button[aria-label="Deselect all visible sessions in project"]',
      ),
    ).not.toBeNull();

    // Select secondary workspace too, then deselect only secondary: primary stays selected.
    act(() => click(button('Select all visible sessions in other')));
    expect(container.textContent).toContain('6 sessions selected');
    act(() => click(button('Deselect all visible sessions in other')));
    expect(container.textContent).toContain('5 sessions selected');

    // Expanding "Show 2 more" reveals 2 more sessions, flipping the toggle back to Select all.
    act(() => click(action('Show 2 more')));
    await flushSidebar();
    act(() => click(button('Select all visible sessions in project')));
    expect(container.textContent).toContain('7 sessions selected');

    // Deselecting primary clears its 7 sessions without affecting pinned.
    act(() => click(selection('Pinned one')));
    expect(container.textContent).toContain('8 sessions selected');
    act(() => click(button('Deselect all visible sessions in project')));
    expect(container.textContent).toContain('1 session selected');
    expect(selection('Pinned one').getAttribute('aria-checked')).toBe('true');
  });

  it('respects group preview limits and excludes pinned group members on primary Select all', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_organization',
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    };
    workspace.capabilities = connection.capabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        {
          id: 'g-1',
          name: 'Design',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    });
    const pinnedMember = makeSession('pinned-in-group', {
      displayName: 'Pinned design',
      groupId: 'g-1',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    const groupSessions = [
      pinnedMember,
      ...Array.from({ length: 6 }, (_, index) =>
        makeSession(`design-${index}`, {
          displayName: `Design ${index}`,
          groupId: 'g-1',
        }),
      ),
    ];
    active.sessions = groupSessions;
    active.data = groupSessions;
    pinned.sessions = [pinnedMember];
    pinned.data = [pinnedMember];
    renderSidebar();
    await flushSidebar();

    act(() => click(button('Select sessions')));
    // First 5 rows rendered inside Design are [pinned-in-group, design-0..3]:
    // Select all must exclude pinned-in-group and stop at the 5-row preview (4 selected).
    act(() => click(button('Select all visible sessions in project')));
    expect(container.textContent).toContain('4 sessions selected');
    expect(selection('Pinned design').getAttribute('aria-checked')).toBe(
      'false',
    );

    // Expanding Show 2 more reveals design-4 and design-5 -> 6 non-pinned selected.
    act(() => click(action('Show 2 more')));
    await flushSidebar();
    act(() => click(button('Select all visible sessions in project')));
    expect(container.textContent).toContain('6 sessions selected');
    expect(selection('Pinned design').getAttribute('aria-checked')).toBe(
      'false',
    );
  });

  it('excludes unknown and unsupported activeWorkState rows from bulk delete count while allowing cold sessions', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_organization',
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    };
    workspace.capabilities = connection.capabilities;
    active.sessions = [
      makeSession('cold', { displayName: 'Cold session' }),
      makeSession('idle-live', {
        displayName: 'Idle live session',
        activeWorkState: 'idle',
      }),
      makeSession('unknown-live', {
        displayName: 'Unknown work session',
        activeWorkState: 'unknown',
      }),
      makeSession('unsupported-live', {
        displayName: 'Unsupported work session',
        activeWorkState: 'unsupported',
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    act(() => click(button('Select sessions')));
    act(() => click(button('Select all visible sessions in project')));
    expect(container.textContent).toContain('4 sessions selected');

    act(() => click(action('Delete')));
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Delete 2 sessions?');
    expect(dialog?.textContent).toContain(
      '2 selected sessions are running or cannot be deleted and will be skipped.',
    );

    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();
    expect(deleteSelections).toHaveBeenCalledExactlyOnceWith(
      ['cold', 'idle-live'],
      { requireIdle: true },
    );
    expect(container.textContent).toContain('2 sessions selected');
  });

  it('stops deleting subsequent workspaces when selection context changes mid-batch', async () => {
    const { deleteSessionsData: secondaryDelete, props } =
      secondaryDeletion(false);
    connection.capabilities!.features!.push(
      'session_archive',
      'session_archive_idle_guard',
      'session_delete_idle_guard',
    );
    let resolvePrimary!: (value: {
      removed: string[];
      notFound: string[];
      errors: Array<{ sessionId: string; error: string }>;
    }) => void;
    deleteSelections.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePrimary = resolve;
        }),
    );
    active.sessions = [makeSession('first', { displayName: 'First session' })];
    active.data = active.sessions;
    renderSidebar(props);
    await expandSecondaryWorkspace();

    act(() => click(button('Select sessions')));
    act(() => click(button('Select all visible sessions in project')));
    act(() => click(button('Select all visible sessions in other')));
    act(() => click(action('Delete')));
    act(() => click(dialogAction('Delete')));

    // Switch sidebar sessionContent while primary workspace delete is in flight.
    renderSidebar({ ...props, sessionContent: <div>Other view</div> });
    await act(async () => {
      resolvePrimary({ removed: ['first'], notFound: [], errors: [] });
    });
    await flushSidebar();

    expect(deleteSelections).toHaveBeenCalledOnce();
    expect(secondaryDelete).not.toHaveBeenCalled();
  });

  it('clears selection and still calls onSessionsDeleted when delete removes transcript with a maintenance error', async () => {
    const onSessionsDeleted = vi.fn();
    const onError = vi.fn();
    connection.sessionId = 'first';
    deleteSelections.mockResolvedValueOnce({
      removed: ['first'],
      notFound: [],
      errors: [
        {
          sessionId: 'first',
          error: 'Scheduled task lifecycle update failed.',
        },
      ],
    });
    await enterSelection();
    renderSidebar({ onSessionsDeleted, onError });
    await flushSidebar();

    act(() => click(selection('First session')));
    act(() => click(action('Delete')));
    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();

    expect(onError).toHaveBeenCalled();
    expect(onSessionsDeleted).toHaveBeenCalledWith(['first'], {
      attachedSessionId: 'first',
    });
    // Removed row is cleared from selection so no ghost "1 selected" remains.
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
  });

  it('clears selection when a notFound id also carries a maintenance error (F5)', async () => {
    const onSessionsDeleted = vi.fn();
    const onError = vi.fn();
    deleteSelections.mockResolvedValueOnce({
      removed: [],
      notFound: ['first'],
      errors: [
        {
          sessionId: 'first',
          error: 'Scheduled task lifecycle update failed.',
        },
      ],
    });
    await enterSelection();
    renderSidebar({ onSessionsDeleted, onError });
    await flushSidebar();

    act(() => click(selection('First session')));
    act(() => click(action('Delete')));
    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();

    expect(onError).toHaveBeenCalled();
    expect(onSessionsDeleted).toHaveBeenCalledWith(['first'], {
      attachedSessionId: undefined,
    });
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    expect(container.textContent).not.toContain('1 session selected');
  });

  it('re-reads latest loaded catalog on confirm even after the row unmounts on workspace collapse (D7/M10)', async () => {
    const onError = vi.fn();
    await enterSelection();
    renderSidebar({ onError });
    await flushSidebar();

    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    // Collapse the primary workspace so SelectableSessionRow unmounts and
    // stops syncing state changes into selectedSessionsRef.
    const wsHeader = Array.from(container.querySelectorAll('button')).find(
      (btn) =>
        btn.getAttribute('aria-expanded') === 'true' &&
        btn.textContent?.includes('project'),
    );
    expect(wsHeader).toBeDefined();
    act(() => click(wsHeader!));
    await flushSidebar();
    expect(container.querySelector('[role="checkbox"]')).toBeNull();

    // Open confirmation while both rows are unmounted, then mark First session
    // active in the loaded catalog before confirming.
    act(() => click(action('Delete')));
    active.sessions = active.sessions.map((session) =>
      session.sessionId === 'first'
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    active.data = active.sessions;
    renderSidebar({ onError });
    await flushSidebar();

    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();

    expect(deleteSelections).toHaveBeenCalledExactlyOnceWith(['second'], {
      requireIdle: true,
    });
    expect(onError).toHaveBeenCalled();
    expect(container.textContent).toContain('1 session selected');
  });

  it('handles notFound, request rejection, cross-batch partial failure, and refused attached session', async () => {
    const onSessionsDeleted = vi.fn();
    const onError = vi.fn();
    const invalidate = vi.fn();
    generatedUiOwner = deletionOwner(() => invalidate);

    // 1. notFound: treated as completed, invalidates generated UI, clears selection.
    deleteSelections.mockResolvedValueOnce({
      removed: [],
      notFound: ['first'],
      errors: [],
    });
    await enterSelection();
    renderSidebar({ onSessionsDeleted, onError });
    await flushSidebar();
    act(() => click(selection('First session')));
    act(() => click(action('Delete')));
    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();
    expect(invalidate).toHaveBeenCalledWith(['first']);
    expect(onSessionsDeleted).toHaveBeenCalledWith(['first'], {
      attachedSessionId: undefined,
    });
    expect(container.querySelector('[role="checkbox"]')).toBeNull();

    // 2. Request rejection: reports error and keeps every selected row checked.
    onError.mockClear();
    onSessionsDeleted.mockClear();
    deleteSelections.mockRejectedValueOnce(new Error('Network down'));
    act(() => click(button('Select sessions')));
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    act(() => click(action('Delete')));
    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();
    expect(onError).toHaveBeenCalled();
    expect(onSessionsDeleted).not.toHaveBeenCalled();
    expect(container.textContent).toContain('2 sessions selected');

    // 3. Refused attached session: deletes non-current sibling without closing current session.
    onError.mockClear();
    onSessionsDeleted.mockClear();
    connection.sessionId = 'first';
    deleteSelections.mockResolvedValueOnce({
      removed: ['second'],
      notFound: [],
      errors: [{ sessionId: 'first', error: 'Session is busy' }],
    });
    renderSidebar({ onSessionsDeleted, onError });
    await flushSidebar();
    act(() => click(action('Delete')));
    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();
    expect(onError).toHaveBeenCalled();
    expect(onSessionsDeleted).toHaveBeenCalledWith(['second'], {
      attachedSessionId: undefined,
    });
    expect(container.textContent).toContain('1 session selected');
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'true',
    );

    // 4. Cross-batch bookkeeping (105 rows: batch 1 has 1 error, batch 2 succeeds -> only 1 stays selected).
    connection.sessionId = null;
    onError.mockClear();
    const many = Array.from({ length: 105 }, (_, index) =>
      makeSession(`cb-${index}`, { displayName: `CrossBatch ${index}` }),
    );
    active.sessions = many;
    active.data = many;
    deleteSelections
      .mockImplementationOnce(async (ids: string[]) => ({
        removed: ids.filter((id) => id !== 'cb-1'),
        notFound: [],
        errors: [{ sessionId: 'cb-1', error: 'Locked by writer' }],
      }))
      .mockImplementationOnce(async (ids: string[]) => ({
        removed: ids,
        notFound: [],
        errors: [],
      }));
    renderSidebar({ onSessionsDeleted, onError });
    await flushSidebar();
    act(() => click(button('Exit selection')));
    while (true) {
      const more = Array.from(container.querySelectorAll('button')).find(
        (item) => /^Show \d+ more$/.test(item.textContent?.trim() ?? ''),
      );
      if (!more) break;
      act(() => click(more));
      await flushSidebar();
    }
    act(() => click(button('Select sessions')));
    act(() => click(button('Select all visible sessions in project')));
    expect(container.textContent).toContain('105 sessions selected');
    act(() => click(action('Delete')));
    await act(async () => click(dialogAction('Delete')));
    await flushSidebar();
    expect(container.textContent).toContain('1 session selected');
    expect(selection('CrossBatch 1').getAttribute('aria-checked')).toBe('true');
  });

  it('resets primary per-group preview count when the primary workspace collapses and re-expands', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_organization',
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    };
    workspace.capabilities = connection.capabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        {
          id: 'g-1',
          name: 'Design',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    });
    const groupSessions = Array.from({ length: 7 }, (_, index) =>
      makeSession(`pg-${index}`, {
        displayName: `PrimaryGroup ${index}`,
        groupId: 'g-1',
      }),
    );
    active.sessions = groupSessions;
    active.data = groupSessions;
    renderSidebar();
    await flushSidebar();

    act(() => click(button('Select sessions')));
    act(() => click(action('Show 2 more')));
    await flushSidebar();
    act(() => click(button('Select all visible sessions in project')));
    expect(container.textContent).toContain('7 sessions selected');
    act(() => click(button('Deselect all visible sessions in project')));
    expect(container.textContent).toContain('0 sessions selected');

    // Collapse and re-expand the primary workspace -> per-group preview resets to 5.
    const wsHeader = Array.from(container.querySelectorAll('button')).find(
      (btn) =>
        btn.getAttribute('aria-expanded') === 'true' &&
        btn.textContent?.includes('project'),
    );
    expect(wsHeader).toBeDefined();
    act(() => click(wsHeader!));
    await flushSidebar();
    const wsCollapsedHeader = Array.from(
      container.querySelectorAll('button'),
    ).find(
      (btn) =>
        btn.getAttribute('aria-expanded') === 'false' &&
        btn.textContent?.includes('project'),
    );
    expect(wsCollapsedHeader).toBeDefined();
    act(() => click(wsCollapsedHeader!));
    await flushSidebar();

    expect(action('Show 2 more')).toBeDefined();
    act(() => click(button('Select all visible sessions in project')));
    expect(container.textContent).toContain('5 sessions selected');
  });
});

it('excludes standalone archives and their errors from the Channels archive filter', async () => {
  connection.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['session_source_metadata'],
  };
  workspace.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['standalone_sessions_v1'],
  };
  standaloneArchiveFailure.current = true;
  renderSidebar({
    archivedSessionsTarget,
    onLoadStandaloneSession: vi.fn(),
    onStandaloneNotice: vi.fn(),
  });
  await flushSidebar();
  expect(
    archivedSessionsTarget.querySelector('[data-testid="standalone-archive"]'),
  ).not.toBeNull();
  expect(archivedSessionsTarget.textContent).toContain('Failed to load');
  const trigger = archivedSessionsTarget.querySelector<HTMLButtonElement>(
    'button[aria-label="Filter and sort archived conversations"]',
  )!;
  expect(trigger).not.toBeNull();
  const selectArchivedOption = async (label: string) => {
    await act(async () => {
      click(trigger, true);
      await flushSidebar();
    });
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((candidate) => candidate.textContent?.trim() === label)!;
    expect(item).toBeDefined();
    await act(async () => {
      click(item, true);
      await flushSidebar();
    });
  };
  await selectArchivedOption('Channels');
  expect(
    archivedSessionsTarget.querySelector('[data-testid="standalone-archive"]'),
  ).toBeNull();
  expect(archivedSessionsTarget.textContent).not.toContain('Failed to load');
  expect(archivedSessionsTarget.textContent).toContain('No archived sessions.');
  standaloneArchiveFailure.current = false;
  const commits: string[] = [];
  renderSidebar({
    archivedSessionsTarget,
    onLoadStandaloneSession: vi.fn(),
    onStandaloneNotice: vi.fn(),
    onCommit: () => commits.push(archivedSessionsTarget.textContent ?? ''),
  });
  commits.length = 0;
  await selectArchivedOption('Tasks');
  expect(commits[0]).not.toContain('Failed to load');
});

it('clears a previous standalone archive error before the next visit commits', async () => {
  workspace.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['standalone_sessions_v1'],
  };
  const standaloneProps = {
    onLoadStandaloneSession: vi.fn(),
    onStandaloneNotice: vi.fn(),
  };
  standaloneArchiveFailure.current = true;
  renderSidebar({ ...standaloneProps, archivedSessionsTarget });
  await flushSidebar();
  expect(archivedSessionsTarget.textContent).toContain('Failed to load');
  renderSidebar(standaloneProps);
  standaloneArchiveFailure.current = false;
  const commits: string[] = [];
  renderSidebar({
    ...standaloneProps,
    archivedSessionsTarget,
    onCommit: () => commits.push(archivedSessionsTarget.textContent ?? ''),
  });
  expect(commits.length).toBeGreaterThan(0);
  expect(commits[0]).not.toContain('Failed to load');
});

it('renders the untitled label instead of an id for a nameless session', async () => {
  active.sessions = [makeSession('nameless', { displayName: '' })];
  active.data = active.sessions;
  renderSidebar();
  await flushSidebar();

  const titles = Array.from(
    container.querySelectorAll('[data-web-shell-session-title]'),
  );
  expect(titles.some((node) => node.textContent === 'Untitled session')).toBe(
    true,
  );
  expect(titles.some((node) => node.textContent === 'nameless')).toBe(false);
});

describe('WebShellSidebar current-session delete (issue #12619)', () => {
  it('keeps Managed navigation visible when local Workspaces are collapsed', async () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:projects',
      'false',
    );
    renderSidebar({
      managedWorkspaces: (
        <nav data-testid="managed-navigation">Managed sessions</nav>
      ),
    });
    await flushSidebar();

    const managedNavigation = container.querySelector(
      '[data-testid="managed-navigation"]',
    );
    expect(managedNavigation).not.toBeNull();
    expect(managedNavigation?.closest('[hidden]')).toBeNull();
  });

  it('renders Managed and Local archives only in the settings target', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_archive'],
    };
    archived.sessions = [
      makeSession('local-archive', { displayName: 'Local archive' }),
    ];
    archived.data = archived.sessions;
    renderSidebar({
      managedWorkspaces: <div>Managed workspace</div>,
      managedArchivedSessions: {
        content: <div data-managed-archive>Managed archive</div>,
        count: 1,
        loading: false,
        error: false,
      },
    });
    await flushSidebar();
    expect(container.querySelector('[data-managed-archive]')).toBeNull();
    const archiveProps = {
      archivedSessionsTarget,
      managedWorkspaces: <div>Managed workspace</div>,
      managedArchivedSessions: {
        content: <div data-managed-archive>Managed archive</div>,
        count: 1,
        loading: false,
        error: false,
      },
    };
    renderSidebar(archiveProps);
    await flushSidebar();
    expect(archivedSessionsTarget.textContent).toContain('Managed archive');
    expect(archivedSessionsTarget.textContent).toContain('Local archive');
    expect(container.textContent).toContain('Managed workspace');

    const switchOrigin = async (label: string) => {
      const trigger = archivedSessionsTarget.querySelector<HTMLButtonElement>(
        'button[aria-label="Filter and sort archived conversations"]',
      )!;
      await act(async () => {
        click(trigger, true);
        await flushSidebar();
      });
      const item = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ).find((candidate) => candidate.textContent?.trim() === label)!;
      expect(item).toBeDefined();
      await act(async () => {
        click(item, true);
        await flushSidebar();
      });
    };

    await switchOrigin('Local');
    expect(archivedSessionsTarget.textContent).toContain('Local archive');
    expect(archivedSessionsTarget.textContent).not.toContain('Managed archive');

    await switchOrigin('Cloud');
    expect(archivedSessionsTarget.textContent).toContain('Managed archive');
    expect(archivedSessionsTarget.textContent).not.toContain('Local archive');

    renderSidebar({ ...archiveProps, archivedSessionsTarget: null });
    await flushSidebar();
    expect(archivedSessionsTarget.textContent).toBe('');
  });

  it('keeps New task plain and labels daemon workspaces when Managed is available', async () => {
    renderSidebar({
      currentSessionActive: false,
      managedWorkspaces: <div>Managed workspace</div>,
    });
    await flushSidebar();
    const newTask = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    )!;
    expect(newTask.textContent).toBe('New session');
    expect(
      [...container.querySelectorAll('button')].some(
        (item) =>
          item.textContent?.includes('project') &&
          item.textContent.includes('Local'),
      ),
    ).toBe(true);
    renderSidebar({
      currentSessionActive: true,
      managedWorkspaces: <div>Managed workspace</div>,
    });
    await flushSidebar();
    expect(newTask.textContent).toBe('New session');
  });
  it('keeps Local history beside Managed workspace content without selecting the hidden Local conversation', async () => {
    active.sessions = [
      makeSession('session-current', { displayName: 'Current session' }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';
    renderSidebar({
      currentSessionActive: false,
      managedWorkspaces: <div data-managed-workspaces>Managed workspace</div>,
    });
    await flushSidebar();
    expect(
      container.querySelector('[data-managed-workspaces]')?.textContent,
    ).toBe('Managed workspace');
    expect(
      container.querySelector('[data-web-shell-session-title]')?.textContent,
    ).toBe('Current session');
    const localRow = container
      .querySelector('[data-web-shell-session-title]')!
      .closest('[role="button"]')!;
    expect(localRow.getAttribute('aria-current')).toBeNull();
    renderSidebar({ currentSessionActive: true });
    await flushSidebar();
    expect(localRow.getAttribute('aria-current')).toBe('page');
  });

  it('keeps mutation ownership for a running Local session while Managed is selected', async () => {
    active.sessions = [
      makeSession('session-current', {
        displayName: 'Current session',
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';
    renderSidebar({ currentSessionActive: false });
    await flushSidebar();
    expect(findSessionDeleteButton('Current session').disabled).toBe(true);
    expect(active.deleteSession).not.toHaveBeenCalled();
  });

  it('gates the attached session row Delete on background work alone', async () => {
    // Paired with the idle case so this cannot pass by blocking every attached
    // session: #12619 keeps it deletable once nothing runs.
    const renderCurrent = async (overrides: Partial<DaemonSessionSummary>) => {
      active.sessions = [
        makeSession('session-current', {
          displayName: 'Current session',
          ...overrides,
        }),
      ];
      active.data = active.sessions;
      connection.sessionId = 'session-current';
      renderSidebar({ currentSessionActive: false });
      await flushSidebar();
    };
    await renderCurrent({ activeWorkState: 'idle' });
    expect(findSessionDeleteButton('Current session').disabled).toBe(false);
    await renderCurrent({
      hasRunningBackgroundTasks: true,
      activeWorkState: 'idle',
    });
    const busy = findSessionDeleteButton('Current session');
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute('title')).toBe(
      'The current session is running and cannot be deleted',
    );
    expect(active.deleteSession).not.toHaveBeenCalled();
  });

  it('gates a non-attached row Delete on background work too', async () => {
    // Single-session delete does not pass `requireIdle`, so a background-only
    // row that is not the attached session would otherwise kill work it
    // advertises — while the Session Overview card already refuses the same
    // session.
    const renderOther = async (overrides: Partial<DaemonSessionSummary>) => {
      active.sessions = [
        makeSession('other-session', {
          displayName: 'Other session',
          ...overrides,
        }),
      ];
      active.data = active.sessions;
      connection.sessionId = 'session-current';
      renderSidebar({ currentSessionActive: false });
      await flushSidebar();
    };
    await renderOther({ activeWorkState: 'idle' });
    expect(findSessionDeleteButton('Other session').disabled).toBe(false);
    await renderOther({
      hasRunningBackgroundTasks: true,
      activeWorkState: 'idle',
    });
    const busy = findSessionDeleteButton('Other session');
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute('title')).toBe(
      'A session with background work cannot be deleted; deleting would stop it',
    );
    expect(active.deleteSession).not.toHaveBeenCalled();
  });

  it('shares dialog search text with Managed navigation and resets it on close', async () => {
    const onSearchQueryChange = vi.fn();
    renderSidebar({
      managedWorkspaces: <div data-managed-workspaces />,
      onSearchQueryChange,
    });
    await flushSidebar();
    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Search sessions"]',
        )!,
      ),
    );
    await flushSidebar();
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    )!;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Managed needle');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushSidebar();
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('Managed needle');
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('');
  });

  it('clears the host query when search closes without the dialog', async () => {
    const onSearchQueryChange = vi.fn();

    function CollapsibleHost() {
      const [collapsed, setCollapsed] = React.useState(false);
      return (
        <I18nProvider language="en">
          <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
            <WebShellSidebar
              archivedSessionsTarget={null}
              collapsed={collapsed}
              onCollapsedChange={setCollapsed}
              onOpenSettings={() => {}}
              onOpenDaemonStatus={() => {}}
              onOpenScheduledTasks={() => {}}
              onOpenGoals={() => {}}
              onOpenSessions={() => {}}
              onOpenSplitView={() => {}}
              onNewSession={() => false}
              onLoadSession={loadSession}
              onError={() => {}}
              onSearchQueryChange={onSearchQueryChange}
              sessionActions={{ inlineItems: ['delete'] }}
            />
          </McpAppGeneratedUiOwnerContext.Provider>
        </I18nProvider>
      );
    }

    act(() => root.render(<CollapsibleHost />));
    await flushSidebar();
    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Search sessions"]',
        )!,
      ),
    );
    await flushSidebar();
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Managed needle');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushSidebar();
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('Managed needle');

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-sidebar-collapse]',
        )!,
      ),
    );
    await flushSidebar();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('');
  });

  it('closes session search when a Managed row arrives through a portal', async () => {
    const onSearchQueryChange = vi.fn();
    const selected: string[] = [];

    function PortalHost() {
      const [target, setTarget] = React.useState<HTMLElement | null>(null);
      return (
        <>
          <I18nProvider language="en">
            <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
              <WebShellSidebar
                archivedSessionsTarget={null}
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
                managedWorkspaces={<div ref={setTarget} />}
                onSearchQueryChange={onSearchQueryChange}
                sessionActions={{ inlineItems: ['delete'] }}
              />
            </McpAppGeneratedUiOwnerContext.Provider>
          </I18nProvider>
          {target
            ? createPortal(
                <div
                  data-managed-session-id="managed-1"
                  role="button"
                  tabIndex={0}
                  onClick={() => selected.push('managed-1')}
                >
                  Managed session
                </div>,
                target,
              )
            : null}
        </>
      );
    }

    act(() => root.render(<PortalHost />));
    await flushSidebar();
    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Search sessions"]',
        )!,
      ),
    );
    await flushSidebar();
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    )!;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Managed needle');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushSidebar();
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('Managed needle');
    const row = document.querySelector('[data-managed-session-id="managed-1"]');
    expect(row).not.toBeNull();
    act(() => (row as HTMLElement).click());
    await flushSidebar();
    expect(selected).toEqual(['managed-1']);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('');
  });

  it('keeps the Managed navigation mounted across search open and close', async () => {
    const mounts: number[] = [];

    function ManagedNavigation() {
      React.useEffect(() => {
        mounts.push(1);
      }, []);
      return <div data-managed-session-id="managed-1">Managed session</div>;
    }

    function PortalHost() {
      const [target, setTarget] = React.useState<HTMLElement | null>(null);
      return (
        <>
          <I18nProvider language="en">
            <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
              <WebShellSidebar
                archivedSessionsTarget={null}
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
                managedWorkspaces={<div ref={setTarget} />}
                sessionActions={{ inlineItems: ['delete'] }}
              />
            </McpAppGeneratedUiOwnerContext.Provider>
          </I18nProvider>
          {target ? createPortal(<ManagedNavigation />, target) : null}
        </>
      );
    }

    act(() => root.render(<PortalHost />));
    await flushSidebar();
    expect(mounts).toHaveLength(1);
    expect(
      container.querySelector('[data-managed-session-id="managed-1"]'),
    ).not.toBeNull();

    const searchButton = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Search sessions"]',
      )!;
    act(() => click(searchButton()));
    await flushSidebar();
    expect(mounts).toHaveLength(1);
    expect(
      document.querySelector(
        '[role="dialog"] [data-managed-session-id="managed-1"]',
      ),
    ).not.toBeNull();

    await act(async () => {
      document
        .querySelector<HTMLInputElement>('input[aria-label="Search sessions"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    await flushSidebar();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mounts).toHaveLength(1);
    expect(
      container.querySelector('[data-managed-session-id="managed-1"]'),
    ).not.toBeNull();

    act(() => click(searchButton()));
    await flushSidebar();
    expect(mounts).toHaveLength(1);
    expect(
      document.querySelector(
        '[role="dialog"] [data-managed-session-id="managed-1"]',
      ),
    ).not.toBeNull();
  });

  it('deletes the current session from the sidebar row when it is idle', async () => {
    active.sessions = [
      makeSession('session-current', { displayName: 'Current session' }),
      makeSession('session-other', { displayName: 'Other session' }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';
    const onSessionsDeleted = vi.fn();

    renderSidebar({ onSessionsDeleted });
    await flushSidebar();

    const deleteButton = findSessionDeleteButton('Current session');
    expect(deleteButton.disabled).toBe(false);
    // No "current session cannot be deleted" tooltip anymore.
    expect(deleteButton.title).toBe('Delete');

    act(() => click(deleteButton));
    await flushSidebar();

    const confirm = confirmDeleteButton();
    expect(confirm).toBeDefined();
    await act(async () => {
      confirm!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(active.deleteSession).toHaveBeenCalledWith('session-current');
    // The row is the attached one, so the sidebar reports the id it captured
    // at confirm time: the daemon's terminal `session_closed` frame clears the
    // attachment before the delete response resolves (#12619).
    expect(onSessionsDeleted).toHaveBeenCalledWith(['session-current'], {
      attachedSessionId: 'session-current',
    });
  });

  it('re-checks a stale main-list row against the catalog cache on confirm', async () => {
    active.sessions = [
      makeSession('session-current', { displayName: 'Current session' }),
      makeSession('session-other', { displayName: 'Other session' }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';
    const onSessionsDeleted = vi.fn();

    const onError = vi.fn();
    renderSidebar({ onSessionsDeleted, onError });
    await flushSidebar();

    const deleteButton = findSessionDeleteButton('Other session');
    act(() => click(deleteButton));
    await flushSidebar();
    const confirm = confirmDeleteButton();
    expect(confirm).toBeDefined();

    // A later catalog refresh settled detached background work for this row
    // while the main list still holds the stale copy. The cache read at
    // confirm time must win over the stale pool hit (#17819).
    sessionCatalogController.peekSessionSummary.mockReturnValue(
      makeSession('session-other', {
        displayName: 'Other session',
        detachedBackgroundWork: 'running',
      }),
    );

    await act(async () => {
      confirm!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(active.deleteSession).not.toHaveBeenCalled();
    expect(onSessionsDeleted).not.toHaveBeenCalled();
    // The refusal must surface through the error channel instead of closing
    // the dialog silently, or the retry loop repeats invisibly (R1-7).
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][1]).toBe(
      'Detached background work is still running for this session. Wait for it to exit.',
    );
    sessionCatalogController.peekSessionSummary.mockReset();
  });

  it('disables delete for the current session while it is running', async () => {
    active.sessions = [
      makeSession('session-current', {
        displayName: 'Current session',
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';

    renderSidebar();
    await flushSidebar();

    expect(findSessionDeleteButton('Current session').disabled).toBe(true);
  });

  it('still deletes a non-current session unchanged', async () => {
    active.sessions = [
      makeSession('session-current', { displayName: 'Current session' }),
      makeSession('session-other', { displayName: 'Other session' }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';
    const onSessionsDeleted = vi.fn();

    renderSidebar({ onSessionsDeleted });
    await flushSidebar();

    const deleteButton = findSessionDeleteButton('Other session');
    expect(deleteButton.disabled).toBe(false);

    act(() => click(deleteButton));
    await flushSidebar();

    const confirm = confirmDeleteButton();
    expect(confirm).toBeDefined();
    await act(async () => {
      confirm!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(active.deleteSession).toHaveBeenCalledWith('session-other');
    expect(onSessionsDeleted).toHaveBeenCalledWith(['session-other'], {
      attachedSessionId: undefined,
    });
  });
});

describe('WebShellSidebar Generated UI deletion cleanup', () => {
  it.each([
    { locked: false, outcome: 'removed' },
    { locked: false, outcome: 'notFound' },
    { locked: true, outcome: 'removed' },
    { locked: true, outcome: 'notFound' },
  ])(
    'cleans up a $outcome secondary session in its own workspace (locked: $locked)',
    async ({ locked, outcome }) => {
      const { deleteSessionsData, props } = secondaryDeletion(locked);
      deleteSessionsData.mockResolvedValue({
        removed: outcome === 'removed' ? ['same'] : [],
        notFound: outcome === 'notFound' ? ['same'] : [],
        errors: [],
      });
      const deleted = vi.fn();
      const capture = vi.fn(() => deleted);
      generatedUiOwner = deletionOwner(capture);
      const onSessionsDeleted = vi.fn();
      renderSidebar({ ...props, onSessionsDeleted });
      await expandSecondaryWorkspace();

      act(() => click(findSessionDeleteButton('Secondary same ID')));
      await flushSidebar();
      expect(capture).not.toHaveBeenCalled();
      act(() => click(confirmDeleteButton()!));
      await flushSidebar();

      expect(capture).toHaveBeenCalledExactlyOnceWith('/tmp/other');
      expect(capture.mock.invocationCallOrder[0]).toBeLessThan(
        deleteSessionsData.mock.invocationCallOrder[0]!,
      );
      expect(deleteSessionsData).toHaveBeenCalledExactlyOnceWith(['same']);
      expect(deleted).toHaveBeenCalledExactlyOnceWith(['same']);
      expect(active.deleteSession).not.toHaveBeenCalled();
      expect(onSessionsDeleted).toHaveBeenCalledWith(['same'], {
        attachedSessionId: undefined,
      });
      if (!locked) {
        expect(container.textContent).toContain('Primary same ID');
      }
    },
  );

  it.each([false, true])(
    'uses the captured owner when a delayed secondary delete finishes (locked: %s)',
    async (locked) => {
      const { deleteSessionsData, props } = secondaryDeletion(locked);
      const deleted = vi.fn();
      const capture = vi.fn(() => deleted);
      generatedUiOwner = deletionOwner(capture);
      const result = { removed: ['same'], notFound: [], errors: [] };
      let resolveDeletion!: (value: typeof result) => void;
      deleteSessionsData.mockReturnValue(
        new Promise<typeof result>((resolve) => {
          resolveDeletion = resolve;
        }),
      );
      renderSidebar(props);
      await expandSecondaryWorkspace();
      act(() => click(findSessionDeleteButton('Secondary same ID')));
      await flushSidebar();
      act(() => click(confirmDeleteButton()!));
      expect(capture).toHaveBeenCalledExactlyOnceWith('/tmp/other');
      expect(deleteSessionsData).toHaveBeenCalledExactlyOnceWith(['same']);
      expect(deleted).not.toHaveBeenCalled();

      const nextDeleted = vi.fn();
      const nextCapture = vi.fn(() => nextDeleted);
      generatedUiOwner = {
        ...deletionOwner(nextCapture),
        scopeId: 'replacement-owner',
        workspaceCwd: '/replacement',
      };
      renderSidebar(props);
      await act(async () => resolveDeletion(result));
      await flushSidebar();

      expect(deleted).toHaveBeenCalledExactlyOnceWith(['same']);
      expect(nextCapture).not.toHaveBeenCalled();
      expect(nextDeleted).not.toHaveBeenCalled();
    },
  );

  it.each([
    { locked: false, failure: 'item error' },
    { locked: false, failure: 'request rejection' },
    { locked: true, failure: 'item error' },
    { locked: true, failure: 'request rejection' },
  ])(
    'keeps retained secondary sessions after $failure (locked: $locked)',
    async ({ locked, failure }) => {
      const { deleteSessionsData, props } = secondaryDeletion(locked);
      if (failure === 'item error') {
        deleteSessionsData.mockResolvedValue({
          removed: [],
          notFound: [],
          errors: [{ sessionId: 'same', error: 'daemon denied delete' }],
        });
      } else {
        deleteSessionsData.mockRejectedValue(new Error('daemon denied delete'));
      }
      const deleted = vi.fn<(sessionIds: readonly string[]) => void>();
      const capture = vi.fn(() => deleted);
      generatedUiOwner = deletionOwner(capture);
      const onError = vi.fn();
      const onSessionsDeleted = vi.fn();
      renderSidebar({ ...props, onError, onSessionsDeleted });
      await expandSecondaryWorkspace();
      act(() => click(findSessionDeleteButton('Secondary same ID')));
      await flushSidebar();
      act(() => click(confirmDeleteButton()!));
      await flushSidebar();

      expect(capture).toHaveBeenCalledExactlyOnceWith('/tmp/other');
      expect(deleted.mock.calls.flatMap(([ids]) => ids)).toEqual([]);
      expect(active.deleteSession).not.toHaveBeenCalled();
      expect(onSessionsDeleted).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'daemon denied delete' }),
        'Failed to delete session',
      );
    },
  );
});
