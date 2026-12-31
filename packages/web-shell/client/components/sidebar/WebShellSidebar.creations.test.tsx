// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { TOUCH_SIDEBAR_MEDIA_QUERY } from './use-touch-sidebar-actions';
import type { SidebarCreations } from './PendingSessions';
import styles from './WebShellSidebar.module.css';

const mocks = createSidebarMocks({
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
  useStreamingState: () => 'idle',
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
    refreshWorkspace: vi.fn(),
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

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => null,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const fullCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'session_organization',
    'session_export',
    'session_archive',
    'workspace_session_metadata',
  ],
};

let root: Root | undefined;
let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let originalMatchMedia: typeof window.matchMedia;

function setTouchMedia(matches: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query === TOUCH_SIDEBAR_MEDIA_QUERY ? matches : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

function renderSidebar(
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
): void {
  act(() => {
    root?.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <WebShellSidebar
            collapsed={false}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onOpenPlugins={() => {}}
            onOpenChannels={() => {}}
            onOpenWorkflows={() => {}}
            theme="light"
            onThemeChange={() => {}}
            onLeaveCurrentStandaloneForDelete={async () => false}
            onNewSession={() => false}
            onLoadSession={loadSession}
            onError={() => {}}
            {...props}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
}

function makeCreations(expectsSecondaryMeta: boolean): SidebarCreations {
  return {
    rows: [
      {
        key: 1,
        client: workspace.client as unknown as DaemonClient,
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
        displayName: 'Pending primary',
        expectsSecondaryMeta,
        startedAt: Date.now(),
      },
    ],
    remove: vi.fn(),
  };
}

beforeEach(() => {
  window.localStorage.clear();
  originalMatchMedia = window.matchMedia;
  setTouchMedia(false);
  connection.capabilities = fullCapabilities;
  connection.sessionId = 'other-current';
  connection.workspaceCwd = '/tmp/project';
  workspace.capabilities = {
    ...fullCapabilities,
    workspaceCwd: '/tmp/project',
  };
  workspace.client.workspaceByCwd.mockImplementation(() => ({
    listWorkspaceSessions: vi.fn().mockResolvedValue([]),
    listSessionGroups: workspaceActions.listSessionGroups,
    updateSessionMetadata: vi.fn().mockResolvedValue({}),
    updateSessionOrganization: workspaceActions.updateSessionOrganization,
    gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
  }));
  active.sessions = [];
  active.data = [];
  pinned.sessions = [];
  pinned.data = [];
  archived.sessions = [];
  archived.data = [];
  loadSession.mockClear();
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container?.remove();
  portalRoot?.remove();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
});

describe('WebShellSidebar primary workspace creations', () => {
  it('reserves touch two-line layout when secondary metadata is expected', async () => {
    setTouchMedia(true);
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 390,
      creations: makeCreations(true),
    });
    await flushSidebar();

    const pending = container.querySelector(
      '[role="status"][aria-disabled="true"]',
    );
    expect(pending?.textContent).toContain('Pending primary');
    expect(pending?.classList.contains(styles.sessionRowTwoLine)).toBe(true);
    expect(
      pending?.querySelector(`.${styles.sessionSecondaryMetaPlaceholder}`),
    ).not.toBeNull();
  });

  it('keeps touch pending rows single-line when secondary metadata is not expected', async () => {
    setTouchMedia(true);
    renderSidebar({
      mobileOpen: true,
      layout: 'rail',
      containerWidth: 390,
      creations: makeCreations(false),
    });
    await flushSidebar();

    const pending = container.querySelector(
      '[role="status"][aria-disabled="true"]',
    );
    expect(pending?.textContent).toContain('Pending primary');
    expect(pending?.classList.contains(styles.sessionRowTwoLine)).toBe(false);
    expect(
      pending?.querySelector(`.${styles.sessionSecondaryMeta}`),
    ).toBeNull();
  });

  it('keeps an optimistic created row out of the primary skeleton while the first page is unresolved', async () => {
    mocks.active.loading = true;
    mocks.active.data = undefined;
    renderSidebar({
      creations: {
        rows: [
          {
            key: 1,
            client: workspace.client as unknown as DaemonClient,
            workspaceCwd: '/tmp/project',
            sourceType: 'default',
            displayName: 'Freshly created task',
            session: makeSession('optimistic-created', {
              displayName: 'Freshly created task',
              workspaceCwd: '/tmp/project',
              sourceType: 'default',
            }),
          },
        ],
        remove: vi.fn(),
      },
    });
    await flushSidebar();
    expect(container.textContent).toContain('Freshly created task');
    expect(
      container.querySelector('[data-web-shell-workspace-sessions-loading]'),
    ).toBeNull();
    mocks.active.loading = false;
  });
});
