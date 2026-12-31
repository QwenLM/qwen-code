// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import {
  type DaemonClient,
  type DaemonSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  clickSidebarElement,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  installSidebarDomShims,
  resolveWebShellSessions,
} from '../../test/sidebarHarness';
import { setLivePresence } from '../../live/live-presence';

// This suite keeps the module-scoped fixtures (instead of vi.hoisted) because
// its catalog mock also carries the custom client and listener registry; the
// vi.mock factories are only reached through the static import above, so every
// fixture read in a factory body must be deferred to render time.
const mocks = createSidebarMocks({
  workspaceBaseUrl: '',
  includePageData: false,
  connection: {
    capabilities: undefined,
    sessionContext: undefined,
    supportedCommands: undefined,
  },
});
const {
  connection,
  active,
  archived,
  actions: sessionActions,
  refreshSessionCatalogQueries,
} = mocks;

const listWorkspaceSessions = vi.fn().mockResolvedValue([]);
const archiveSessionsData = vi.fn().mockResolvedValue({
  archived: [],
  alreadyArchived: [],
  notFound: [],
  errors: [],
});
const unarchiveSessionsData = vi.fn().mockResolvedValue({
  unarchived: [],
  alreadyActive: [],
  notFound: [],
  errors: [],
});
const deleteSessionsData = vi.fn().mockResolvedValue({
  removed: [],
  notFound: [],
  errors: [],
});
const updateSessionOrganization = vi.fn().mockResolvedValue({});
const updateSessionMetadata = vi.fn().mockResolvedValue({});
const exportSession = vi.fn();
const exportArchivedSession = vi.fn();
const useSessions = vi.fn(
  (options?: { archiveState?: string; sourceType?: string; group?: string }) =>
    options?.archiveState === 'archived' ? archived : active,
);
const channelState = {
  error: undefined as Error | undefined,
  data: undefined as
    | {
        catalog: Array<{
          type: string;
          displayName: string;
          manageable: boolean;
          fields: [];
        }>;
        snapshot: { revision: string; instances: Record<string, unknown> };
      }
    | undefined,
  catalog: [] as Array<{
    type: string;
    displayName: string;
    manageable: boolean;
    fields: [];
  }>,
  channels: {} as Record<string, unknown>,
  reload: vi.fn().mockResolvedValue(undefined),
};
const useChannels = vi.fn((_options?: unknown) => channelState);
const invalidateSessionCatalog = vi.fn();
const refreshWorkspaceSessionCatalog = vi.fn();
const renameSessionCatalog = vi.fn();
const useSessionCatalogPollingSpy = vi.fn();
const listStandaloneSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
const catalogListeners = new Set<(workspaceCwd: string) => void>();
// Module-level so every render sees the same controller object: the
// sidebar's useLayoutEffect depends on it, and a fresh literal per render
// re-runs the effect (extra refreshQueries) on each render.
const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: (workspaceCwd: string) => {
    invalidateSessionCatalog(workspaceCwd);
    for (const listener of catalogListeners) listener(workspaceCwd);
  },
  refreshWorkspace: (workspaceCwd: string) => {
    refreshWorkspaceSessionCatalog(workspaceCwd);
    for (const listener of catalogListeners) listener(workspaceCwd);
  },
  renamed: (workspaceCwd: string, sessionId: string, displayName: string) => {
    renameSessionCatalog(workspaceCwd, sessionId, displayName);
    for (const listener of catalogListeners) listener(workspaceCwd);
  },
  // These tests render pages straight from listWorkspaceSessions, so the
  // store-owned pin toggle has no loaded catalog pages to patch.
  toggleSessionPinned: vi.fn(),
};

const workspace = {
  baseUrl: '',
  capabilities: undefined as
    | {
        qwenCodeVersion: string;
        features: string[];
        workspaceCwd?: string;
        workspaces?: DaemonWorkspaceCapability[];
      }
    | undefined,
  client: {
    listStandaloneSessionsPage,
    listWorkspaceSessionsPage,
    archiveStandaloneSessions: archiveSessionsData,
    unarchiveStandaloneSessions: unarchiveSessionsData,
    workspaceByCwd: vi.fn(() => ({
      listWorkspaceSessions,
      // The header actions poll git; answer as a non-git workspace.
      workspaceGit: vi
        .fn()
        .mockResolvedValue({ v: 2, workspaceCwd: '', branch: null }),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      workspaceChannelTypes: vi.fn().mockResolvedValue([]),
      workspaceChannels: vi
        .fn()
        .mockResolvedValue({ revision: '0', instances: {} }),
      archiveSessionsData,
      unarchiveSessionsData,
      exportArchivedSession,
      updateSessionMetadata,
    })),
  },
  refreshCapabilities: vi.fn(),
};
const workspaceActions = {
  addWorkspace: vi.fn(),
  updateWorkspace: vi.fn(),
  removeWorkspace: vi.fn(),
  listSessionGroups: vi.fn(),
  createSessionGroup: vi.fn(),
  updateSessionOrganization,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => connection,
  useActions: () => sessionActions,
  useStreamingState: () => 'idle',
  useWorkspace: () => workspace,
  useWorkspaceActions: () => workspaceActions,
  useSessions: (options?: {
    archiveState?: string;
    sourceType?: string;
    group?: string;
  }) => useSessions(options),
  useChannels: (...args: unknown[]) => useChannels(...args),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => {
  return {
    useWebShellSessions: (options?: {
      enabled?: boolean;
      archiveState?: string;
      sourceType?: string;
    }) => {
      const state = useSessions(options);
      const catalogQuery = {
        routeKind: 'legacy',
        workspaceCwd: connection.workspaceCwd,
        options,
      };
      return resolveWebShellSessions(
        state,
        options?.enabled !== false,
        catalogQuery,
      );
    },
    useSessionCatalogController: () => sessionCatalogController,
    useSessionCatalogPolling: (...args: unknown[]) =>
      useSessionCatalogPollingSpy(...args),
    useSessionCatalogQuery: (
      client: typeof workspace.client,
      query: { workspaceCwd: string; options?: Record<string, unknown> },
      options: { autoLoad?: boolean; enabled?: boolean },
    ) => {
      const [snapshot, setSnapshot] = React.useState({
        sessions: [] as DaemonSessionSummary[],
        loading: false,
        error: undefined as Error | undefined,
      });
      const reload = React.useCallback(async () => {
        const sessions = await client
          .workspaceByCwd(query.workspaceCwd)
          .listWorkspaceSessions(query.options);
        setSnapshot({ sessions, loading: false, error: undefined });
        return { sessions };
      }, [client, query.options, query.workspaceCwd]);
      React.useEffect(() => {
        if (options.enabled === false || !options.autoLoad) return;
        void reload().catch((error: Error) => {
          setSnapshot((current) => ({ ...current, loading: false, error }));
        });
      }, [options.autoLoad, options.enabled, reload]);
      React.useEffect(() => {
        if (options.enabled === false) return;
        const listener = (workspaceCwd: string) => {
          if (workspaceCwd === query.workspaceCwd) void reload();
        };
        catalogListeners.add(listener);
        return () => catalogListeners.delete(listener);
      }, [options.enabled, query.workspaceCwd, reload]);
      return { ...snapshot, reload };
    },
    useSessionCatalogQueries: (
      client: typeof workspace.client,
      queries: Array<{
        workspaceCwd: string;
        options?: Record<string, unknown>;
      }>,
      options: { autoLoad?: boolean; enabled?: boolean },
    ) => {
      const [snapshots, setSnapshots] = React.useState<
        Array<{
          page?: { sessions: DaemonSessionSummary[] };
          loading: boolean;
          stale: boolean;
          error?: Error;
        }>
      >([]);
      const reload = React.useCallback(async () => {
        if (options.enabled === false || !options.autoLoad) {
          setSnapshots([]);
          return;
        }
        setSnapshots(queries.map(() => ({ loading: true, stale: true })));
        const next = await Promise.all(
          queries.map(async (query) => {
            try {
              const sessions = await client
                .workspaceByCwd(query.workspaceCwd)
                .listWorkspaceSessions(query.options);
              return { page: { sessions }, loading: false, stale: false };
            } catch (error) {
              return {
                loading: false,
                stale: true,
                error:
                  error instanceof Error ? error : new Error(String(error)),
              };
            }
          }),
        );
        setSnapshots(next);
      }, [client, options.autoLoad, options.enabled, queries]);
      React.useEffect(() => {
        void reload();
      }, [reload]);
      React.useEffect(() => {
        if (options.enabled === false) return;
        const listener = (workspaceCwd: string) => {
          if (queries.some((query) => query.workspaceCwd === workspaceCwd)) {
            void reload();
          }
        };
        catalogListeners.add(listener);
        return () => catalogListeners.delete(listener);
      }, [options.enabled, queries, reload]);
      return snapshots;
    },
  };
});

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
type WorkspaceManagementTarget =
  import('./WebShellSidebar').WorkspaceManagementTarget;

installSidebarDomShims();

const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'multi_workspace_sessions',
    'workspace_runtime_removal',
    'session_archive',
    'workspace_qualified_rest_core',
    'workspace_session_metadata',
    'session_source_metadata',
  ],
  workspaces: [
    {
      id: 'primary',
      cwd: '/tmp/project',
      primary: true,
      trusted: true,
      removable: false,
    },
    {
      id: 'secondary',
      cwd: '/tmp/other',
      primary: false,
      trusted: true,
      removable: true,
    },
    {
      id: 'untrusted',
      cwd: '/tmp/danger',
      primary: false,
      trusted: false,
      removable: true,
    },
  ],
} satisfies NonNullable<typeof workspace.capabilities>;

let root: Root;
let container: HTMLDivElement;
let archivedSessionsTarget: HTMLDivElement;

let archiveSettingsOpen = false;

function renderSidebar(
  overrides: {
    layout?: Parameters<typeof WebShellSidebar>[0]['layout'];
    activePage?: Parameters<typeof WebShellSidebar>[0]['activePage'];
    primaryNav?: Parameters<typeof WebShellSidebar>[0]['primaryNav'];
    selectedWorkspaceCwd?: string;
    onSelectWorkspace?: (cwd: string | undefined) => void;
    onError?: (error: unknown, message: string) => void;
    onOpenGoals?: () => void;
    onOpenWorkflows?: () => void;
    onOpenWorkspaceManagement?: (
      target: WorkspaceManagementTarget,
      workspaceCwd: string,
    ) => void;
    workspaceOverview?:
      | false
      | {
          items?: readonly (
            | 'mcp'
            | 'skills'
            | 'extensions'
            | 'channels'
            | 'context'
            | 'hooks'
          )[];
        };
    onNewWorktreeSession?: (cwd?: string) => void;
    onOpenAddWorkspace?: () => void;
    onOpenWorkspacesOverview?: () => void;
    footer?: Parameters<typeof WebShellSidebar>[0]['footer'];
    onNewSession?: (workspaceCwd?: string) => boolean;
    onNewStandaloneSession?: () => Promise<boolean> | boolean;
    standaloneSessionsReloadToken?: number;
    onLoadSession?: (sessionId: string, workspaceCwd?: string) => void;
    onAddSessionToSplitView?: (sessionId: string) => void;
    canOpenSplitView?: boolean;
    splitSessionIds?: readonly string[];
    onLoadStandaloneSession?: (sessionId: string) => void;
    onStandaloneNotice?: (message: string) => void;
    workspaces?: DaemonWorkspaceCapability[];
    lockedWorkspaceCwd?: string;
    lockedWorkspace?: {
      render?: (workspace: DaemonWorkspaceCapability) => ReactNode;
    };
    showSessionSourceSwitch?: boolean;
    showLive?: boolean;
    projectFeaturesEnabled?: boolean;
    sessionActions?: {
      items?: readonly (
        | 'pin'
        | 'archive'
        | 'details'
        | 'rename'
        | 'group'
        | 'export'
        | 'delete'
        | 'split'
      )[];
      inlineItems?: readonly ('pin' | 'rename' | 'export' | 'delete')[];
    };
  } = {},
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          archivedSessionsTarget={
            archiveSettingsOpen ? archivedSessionsTarget : null
          }
          layout={overrides.layout}
          activePage={overrides.activePage}
          primaryNav={overrides.primaryNav}
          collapsed={false}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenWorkflows={overrides.onOpenWorkflows ?? (() => {})}
          onOpenGoals={overrides.onOpenGoals ?? (() => {})}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onAddSessionToSplitView={overrides.onAddSessionToSplitView}
          canOpenSplitView={overrides.canOpenSplitView}
          splitSessionIds={overrides.splitSessionIds}
          onLeaveCurrentStandaloneForDelete={async () => false}
          onNewSession={overrides.onNewSession ?? (() => false)}
          onNewStandaloneSession={overrides.onNewStandaloneSession}
          standaloneSessionsReloadToken={
            overrides.standaloneSessionsReloadToken
          }
          onLoadSession={overrides.onLoadSession ?? (() => {})}
          onLoadStandaloneSession={overrides.onLoadStandaloneSession}
          onStandaloneNotice={overrides.onStandaloneNotice}
          onError={overrides.onError ?? (() => {})}
          selectedWorkspaceCwd={overrides.selectedWorkspaceCwd}
          onSelectWorkspace={overrides.onSelectWorkspace}
          onOpenAddWorkspace={overrides.onOpenAddWorkspace}
          onOpenWorkspacesOverview={overrides.onOpenWorkspacesOverview}
          footer={overrides.footer}
          onOpenWorkspaceManagement={overrides.onOpenWorkspaceManagement}
          workspaceOverview={overrides.workspaceOverview}
          onNewWorktreeSession={overrides.onNewWorktreeSession}
          workspaces={overrides.workspaces}
          lockedWorkspaceCwd={overrides.lockedWorkspaceCwd}
          lockedWorkspace={overrides.lockedWorkspace}
          showSessionSourceSwitch={overrides.showSessionSourceSwitch}
          showLive={overrides.showLive}
          projectFeaturesEnabled={overrides.projectFeaturesEnabled}
          sessionActions={overrides.sessionActions}
        />
      </I18nProvider>,
    );
  });
}

function click(element: HTMLElement): void {
  clickSidebarElement(element, true);
}

beforeEach(() => {
  archiveSettingsOpen = false;
  setLivePresence(workspace.client as unknown as DaemonClient, undefined);
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container.appendChild(document.createElement('div')));
  archivedSessionsTarget = container.appendChild(document.createElement('div'));
  connection.sessionId = null;
  connection.sessionContext = undefined;
  connection.workspaceCwd = '/tmp/project';
  connection.supportedCommands = undefined;
  connection.capabilities = capabilities;
  workspace.capabilities = capabilities;
  workspace.baseUrl = '';
  workspace.refreshCapabilities.mockReset();
  workspace.refreshCapabilities.mockResolvedValue(capabilities);
  workspace.client.workspaceByCwd.mockReset();
  workspace.client.listWorkspaceSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  listWorkspaceSessions.mockReset();
  listWorkspaceSessions.mockResolvedValue([]);
  listStandaloneSessionsPage.mockReset();
  listStandaloneSessionsPage.mockResolvedValue({ sessions: [] });
  archiveSessionsData.mockReset();
  archiveSessionsData.mockResolvedValue({
    archived: [],
    alreadyArchived: [],
    notFound: [],
    errors: [],
  });
  unarchiveSessionsData.mockReset();
  unarchiveSessionsData.mockResolvedValue({
    unarchived: [],
    alreadyActive: [],
    notFound: [],
    errors: [],
  });
  deleteSessionsData.mockReset();
  deleteSessionsData.mockResolvedValue({
    removed: [],
    notFound: [],
    errors: [],
  });
  updateSessionOrganization.mockReset();
  updateSessionOrganization.mockResolvedValue({});
  updateSessionMetadata.mockReset();
  updateSessionMetadata.mockResolvedValue({});
  exportSession.mockReset();
  sessionActions.renameSession.mockReset();
  sessionActions.renameSession.mockResolvedValue(undefined);
  exportArchivedSession.mockReset();
  workspace.client.workspaceByCwd.mockImplementation(() => ({
    listWorkspaceSessions,
    // The header actions poll git; answer as a non-git workspace so the
    // default harness exercises the known-no-branch path without warnings.
    workspaceGit: vi
      .fn()
      .mockResolvedValue({ v: 2, workspaceCwd: '', branch: null }),
    listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
    workspaceChannelTypes: vi.fn().mockResolvedValue([]),
    workspaceChannels: vi
      .fn()
      .mockResolvedValue({ revision: '0', instances: {} }),
    archiveSessionsData,
    unarchiveSessionsData,
    deleteSessionsData,
    updateSessionOrganization,
    updateSessionMetadata,
    exportSession,
    exportArchivedSession,
  }));
  workspaceActions.createSessionGroup.mockReset();
  workspaceActions.removeWorkspace.mockReset();
  workspaceActions.removeWorkspace.mockResolvedValue({ removed: true });
  workspaceActions.addWorkspace.mockReset();
  workspaceActions.addWorkspace.mockResolvedValue({ persisted: true });
  invalidateSessionCatalog.mockReset();
  refreshWorkspaceSessionCatalog.mockReset();
  renameSessionCatalog.mockReset();
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogPollingSpy.mockReset();
  active.reload.mockReset();
  active.reload.mockResolvedValue(undefined);
  active.deleteSession.mockReset();
  active.deleteSession.mockResolvedValue(true);
  active.archiveSession.mockReset();
  active.archiveSession.mockResolvedValue(true);
  active.unarchiveSession.mockReset();
  active.unarchiveSession.mockResolvedValue(true);
  active.exportSession.mockReset();
  archived.reload.mockReset();
  archived.reload.mockResolvedValue(undefined);
  useSessions.mockClear();
  useSessions.mockImplementation((options?: { archiveState?: string }) =>
    options?.archiveState === 'archived' ? archived : active,
  );
  useChannels.mockClear();
  active.sessions.length = 0;
  active.loading = false;
  active.error = null;
  archived.sessions.length = 0;
  channelState.error = undefined;
  channelState.data = undefined;
  channelState.catalog = [];
  channelState.channels = {};
  channelState.reload.mockReset();
  channelState.reload.mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('WebShellSidebar hooks overview (untrusted)', () => {
  it('opens only the Hooks overview for an untrusted workspace', async () => {
    const onOpenWorkspaceManagement = vi.fn();
    workspace.capabilities = {
      qwenCodeVersion: '0.29.9',
      features: [],
      workspaces: [
        { id: 'danger', cwd: '/tmp/danger', primary: false, trusted: false },
      ],
    };
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    const workspaceHooks = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/tmp/danger',
      initialized: true,
      disabled: false,
      writable: false,
      hooks: [],
      events: {},
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceHooks,
    }));
    renderSidebar({ onOpenWorkspaceManagement });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const header = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ).find((button) => button.textContent?.includes('danger'));
    expect(header).toBeDefined();
    vi.useFakeTimers();
    await act(async () => {
      header!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    vi.useRealTimers();
    let hooks: HTMLButtonElement | null;
    await vi.waitFor(() => {
      hooks = document.querySelector<HTMLButtonElement>(
        'button[data-web-shell-workspace-overview="hooks"]',
      );
      expect(hooks).not.toBeNull();
    });
    expect(
      document.querySelector('button[data-web-shell-workspace-overview="mcp"]'),
    ).toBeNull();
    act(() => click(hooks!));
    expect(onOpenWorkspaceManagement).toHaveBeenCalledWith(
      'hooks',
      '/tmp/danger',
    );
  });
});
