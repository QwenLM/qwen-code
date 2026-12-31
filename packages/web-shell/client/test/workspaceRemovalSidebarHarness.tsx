/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  clickSidebarElement,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  installSidebarDomShims,
  resolveWebShellSessions,
} from './sidebarHarness';
import { setLivePresence } from '../live/live-presence';
import type {
  WebShellSidebar as WebShellSidebarComponent,
  WorkspaceManagementTarget,
} from '../components/sidebar/WebShellSidebar';
import type { I18nProvider as I18nProviderComponent } from '../i18n';

export const mocks = createSidebarMocks({
  workspaceBaseUrl: '',
  includePageData: false,
  connection: {
    capabilities: undefined,
    sessionContext: undefined,
    supportedCommands: undefined,
  },
});

export const {
  connection,
  active,
  archived,
  actions: sessionActions,
  refreshSessionCatalogQueries,
} = mocks;

export const listWorkspaceSessions = vi.fn().mockResolvedValue([]);
export const archiveSessionsData = vi.fn().mockResolvedValue({
  archived: [],
  alreadyArchived: [],
  notFound: [],
  errors: [],
});
export const unarchiveSessionsData = vi.fn().mockResolvedValue({
  unarchived: [],
  alreadyActive: [],
  notFound: [],
  errors: [],
});
export const deleteSessionsData = vi.fn().mockResolvedValue({
  removed: [],
  notFound: [],
  errors: [],
});
export const updateSessionOrganization = vi.fn().mockResolvedValue({});
export const updateSessionMetadata = vi.fn().mockResolvedValue({});
export const exportSession = vi.fn();
export const exportArchivedSession = vi.fn();
export const useSessions = vi.fn(
  (options?: { archiveState?: string; sourceType?: string; group?: string }) =>
    options?.archiveState === 'archived' ? archived : active,
);

export const channelState = {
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

export const useChannels = vi.fn((_options?: unknown) => channelState);
export const invalidateSessionCatalog = vi.fn();
export const refreshWorkspaceSessionCatalog = vi.fn();
export const renameSessionCatalog = vi.fn();
export const useSessionCatalogPollingSpy = vi.fn();
export const listStandaloneSessionsPage = vi
  .fn()
  .mockResolvedValue({ sessions: [] });
export const listWorkspaceSessionsPage = vi
  .fn()
  .mockResolvedValue({ sessions: [] });
export const catalogListeners = new Set<(workspaceCwd: string) => void>();

// Module-level so every render sees the same controller object: the
// sidebar's useLayoutEffect depends on it, and a fresh literal per render
// re-runs the effect (extra refreshQueries) on each render.
export const sessionCatalogController = {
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

export const workspace = {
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

export const workspaceActions = {
  addWorkspace: vi.fn(),
  updateWorkspace: vi.fn(),
  removeWorkspace: vi.fn(),
  listSessionGroups: vi.fn(),
  createSessionGroup: vi.fn(),
  updateSessionOrganization,
};

export function createDaemonSdkMock() {
  return {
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
  };
}

export function createSessionCatalogHooksMock() {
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
}

export const capabilities = {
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

export interface RenderSidebarOverrides {
  layout?: Parameters<typeof WebShellSidebarComponent>[0]['layout'];
  activePage?: Parameters<typeof WebShellSidebarComponent>[0]['activePage'];
  primaryNav?: Parameters<typeof WebShellSidebarComponent>[0]['primaryNav'];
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
  newWorkspaceLabeled?: boolean;
  onOpenWorkspacesOverview?: () => void;
  footer?: Parameters<typeof WebShellSidebarComponent>[0]['footer'];
  onNewSession?: (workspaceCwd?: string) => boolean;
  onNewStandaloneSession?: () => Promise<boolean> | boolean;
  onLeaveCurrentStandaloneForDelete?: (sessionId: string) => Promise<boolean>;
  currentSessionRunning?: boolean;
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
}

export interface WorkspaceRemovalSuiteStateHooks {
  setContainer?: (value: HTMLDivElement) => void;
  setArchivedSessionsTarget?: (value: HTMLDivElement) => void;
  getArchiveSettingsOpen?: () => boolean;
  setArchiveSettingsOpen?: (value: boolean) => void;
  setRenderedSidebarProps?: (value: RenderSidebarOverrides) => void;
}

export function setupWorkspaceRemovalSidebarSuite(
  components: {
    I18nProvider: typeof I18nProviderComponent;
    WebShellSidebar: typeof WebShellSidebarComponent;
  },
  stateHooks: WorkspaceRemovalSuiteStateHooks = {},
) {
  const { I18nProvider, WebShellSidebar } = components;
  installSidebarDomShims();

  let root: Root;
  let container: HTMLDivElement;
  let archivedSessionsTarget: HTMLDivElement;
  let renderedSidebarProps: RenderSidebarOverrides = {};
  let archiveSettingsOpen = false;

  const readArchiveSettingsOpen = () =>
    stateHooks.getArchiveSettingsOpen
      ? stateHooks.getArchiveSettingsOpen()
      : archiveSettingsOpen;
  const writeArchiveSettingsOpen = (value: boolean) => {
    archiveSettingsOpen = value;
    stateHooks.setArchiveSettingsOpen?.(value);
  };

  function renderSidebar(overrides: RenderSidebarOverrides = {}) {
    renderedSidebarProps = overrides;
    stateHooks.setRenderedSidebarProps?.(overrides);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellSidebar
            archivedSessionsTarget={
              readArchiveSettingsOpen() ? archivedSessionsTarget : null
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
            onNewSession={overrides.onNewSession ?? (() => false)}
            onNewStandaloneSession={overrides.onNewStandaloneSession}
            onLeaveCurrentStandaloneForDelete={
              overrides.onLeaveCurrentStandaloneForDelete ??
              vi.fn().mockResolvedValue(false)
            }
            currentSessionRunning={overrides.currentSessionRunning}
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
            newWorkspaceLabeled={overrides.newWorkspaceLabeled}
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

  function workspaceAction(cwd: string): HTMLButtonElement | undefined {
    return Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Workspace actions"]',
      ),
    ).find((button) =>
      button.parentElement?.parentElement?.textContent?.includes(
        cwd.split('/').at(-1)!,
      ),
    );
  }

  function menuItemLabels(): string[] {
    return Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).map((item) => item.textContent ?? '');
  }

  function click(element: HTMLElement): void {
    clickSidebarElement(element, true);
  }

  async function selectSidebarWorkspaceFilter(label: string): Promise<void> {
    const display = container.querySelector<HTMLElement>(
      'button[aria-label="Display options"]',
    );
    expect(display).not.toBeNull();
    await act(async () => click(display!));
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
    await act(async () => click(option!));
    await act(async () => {
      await Promise.resolve();
    });
  }

  function setInputValue(input: HTMLInputElement, value: string): void {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function ensureWorkspaceExpanded(name: string): Promise<void> {
    const button = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((candidate) => candidate.textContent?.includes(name));
    expect(button).toBeDefined();
    if (button?.getAttribute('aria-expanded') !== 'true') {
      await act(async () => {
        click(button);
        await Promise.resolve();
        await Promise.resolve();
      });
    } else {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    }
  }

  const expandWorkspace = ensureWorkspaceExpanded;

  function archiveButtonFor(label: string): HTMLButtonElement | undefined {
    return Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Archive"]',
      ),
    ).find((button) =>
      button.closest('[role="button"]')?.textContent?.includes(label),
    );
  }

  async function openArchiveSettings(): Promise<void> {
    writeArchiveSettingsOpen(true);
    renderSidebar(renderedSidebarProps);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      archivedSessionsTarget.querySelector('[class*="archivedList"]'),
    ).not.toBeNull();
  }

  async function switchSessionSource(
    label: 'Tasks' | 'Channels',
  ): Promise<HTMLButtonElement> {
    const tab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((button) => button.textContent?.trim() === label);
    expect(tab).toBeDefined();
    await act(async () => {
      tab!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      tab!.click();
      await Promise.resolve();
    });
    return tab!;
  }

  function enableChannelOrganization(): void {
    const channelCapabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'channel_management',
        'session_organization',
      ],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [],
      colorOptions: [],
    });
  }

  function setChannelCatalog(): void {
    channelState.catalog = [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
      {
        type: 'feishu',
        displayName: 'Feishu',
        manageable: true,
        fields: [],
      },
    ];
    channelState.channels = {
      'ding-one': {
        name: 'ding-one',
        config: { type: 'dingtalk' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'connected' },
      },
      'feishu-one': {
        name: 'feishu-one',
        config: { type: 'feishu' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'connected' },
      },
    };
    channelState.data = {
      catalog: channelState.catalog,
      snapshot: { revision: '1', instances: channelState.channels },
    };
  }

  async function settleGroupsCatalog(): Promise<void> {
    await act(async () => {
      await workspaceActions.listSessionGroups.mock.results.at(-1)?.value;
      await Promise.resolve();
    });
  }

  async function openSessionSearch(): Promise<HTMLInputElement> {
    const searchButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.getAttribute('aria-label') === 'Search sessions');
    expect(searchButton).toBeDefined();
    await act(async () => {
      click(searchButton!);
      await Promise.resolve();
    });
    const input = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input[aria-label="Search sessions"]',
    );
    expect(input).not.toBeNull();
    return input!;
  }

  function sessionAction(label: string): HTMLButtonElement | undefined {
    return Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      ),
    ).find((button) =>
      button
        .closest<HTMLElement>('[class*="sessionRow"]')
        ?.textContent?.includes(label),
    );
  }

  function inlineSessionAction(
    label: string,
    action: string,
  ): HTMLButtonElement | undefined {
    return Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        `button[aria-label="${action}"]`,
      ),
    ).find((button) =>
      button
        .closest<HTMLElement>('[class*="sessionRow"]')
        ?.textContent?.includes(label),
    );
  }

  async function openSessionMenuItem(
    label: string,
    itemLabel: string,
  ): Promise<HTMLElement> {
    const trigger = sessionAction(label);
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((candidate) => candidate.textContent?.includes(itemLabel));
    expect(item).toBeDefined();
    return item!;
  }

  async function selectSessionMenuItem(
    label: string,
    itemLabel: string,
  ): Promise<void> {
    const item = await openSessionMenuItem(label, itemLabel);
    await act(async () => {
      click(item);
      await Promise.resolve();
    });
  }

  async function openSessionMenuItems(label: string): Promise<string[]> {
    const trigger = sessionAction(label);
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });
    return Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).map((item) => item.textContent ?? '');
  }

  function useWorkspaceSessionCatalog(
    resolve: (
      cwd: string,
      options?: { archiveState?: string; group?: string },
    ) => Promise<DaemonSessionSummary[]>,
  ): {
    channelCatalogCwds: string[];
  } {
    const channelCatalogCwds: string[] = [];
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: (options?: {
        archiveState?: string;
        group?: string;
      }) => {
        void listWorkspaceSessions(cwd, options);
        return resolve(cwd, options);
      },
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      workspaceChannelTypes: vi.fn().mockImplementation(() => {
        channelCatalogCwds.push(cwd);
        return Promise.resolve([]);
      }),
      workspaceChannels: vi.fn().mockImplementation(() => {
        channelCatalogCwds.push(cwd);
        return Promise.resolve({ revision: '0', instances: {} });
      }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      updateSessionMetadata,
      exportSession,
      exportArchivedSession,
    }));
    return { channelCatalogCwds };
  }

  function openRemoval(cwd: string): void {
    const trigger = workspaceAction(cwd);
    expect(trigger).toBeDefined();
    act(() => click(trigger!));
    const item = document.body.querySelector<HTMLDivElement>(
      `[aria-label="Remove workspace: ${cwd}"]`,
    );
    expect(item).not.toBeNull();
    act(() => click(item!));
  }

  function dialogButton(label: string): HTMLButtonElement {
    const button = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((candidate) => candidate.textContent === label);
    expect(button).toBeDefined();
    return button!;
  }

  beforeEach(() => {
    writeArchiveSettingsOpen(false);
    setLivePresence(workspace.client as unknown as DaemonClient, undefined);
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container.appendChild(document.createElement('div')));
    archivedSessionsTarget = container.appendChild(
      document.createElement('div'),
    );
    stateHooks.setContainer?.(container);
    stateHooks.setArchivedSessionsTarget?.(archivedSessionsTarget);
    connection.sessionId = null;
    connection.clientId = undefined;
    connection.status = 'connected';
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

  return {
    renderSidebar,
    workspaceAction,
    menuItemLabels,
    click,
    selectSidebarWorkspaceFilter,
    setInputValue,
    ensureWorkspaceExpanded,
    expandWorkspace,
    archiveButtonFor,
    openArchiveSettings,
    switchSessionSource,
    enableChannelOrganization,
    setChannelCatalog,
    settleGroupsCatalog,
    openSessionSearch,
    sessionAction,
    inlineSessionAction,
    selectSessionMenuItem,
    openSessionMenuItem,
    openSessionMenuItems,
    useWorkspaceSessionCatalog,
    openRemoval,
    dialogButton,
  };
}
