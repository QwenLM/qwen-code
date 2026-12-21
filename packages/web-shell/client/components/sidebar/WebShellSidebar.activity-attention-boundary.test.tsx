// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  useResolvedWebShellSessions,
  sidebarSessionPage,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { WebShellPortalRootContext } from '../../portalRoot';
const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const { connection, refreshSessionCatalogQueries } = mocks;
const waitingSession: DaemonSessionSummary = makeSession('secondary-waiting', {
  workspaceCwd: '/tmp/project',
  isWaitingForPermission: true,
});
type Snapshot = {
  loading: boolean;
  stale: boolean;
  updatedAt?: number;
  liveStateAppliedAt?: number;
  page?: { sessions: DaemonSessionSummary[] };
};
const retainedSnapshot = (extra: Partial<Snapshot> = {}): Snapshot => ({
  loading: false,
  stale: false,
  updatedAt: 1000,
  page: { sessions: [waitingSession] },
  ...extra,
});
// A retained page is the only source while hidden; the dot depends on freshness.
const secondaryState: {
  snapshots: Snapshot[];
  sessions: DaemonSessionSummary[];
} = {
  snapshots: [retainedSnapshot()],
  sessions: [waitingSession],
};
// The call site must consult the polled root ahead of pins.
const fallbackState = {
  pinned: [] as DaemonSessionSummary[],
  compat: [] as DaemonSessionSummary[],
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
  useSessionCatalogQueries: () => [],
}));
vi.mock('./use-sidebar-secondary-catalogs', () => ({
  ACTIVE_SESSION_POLL_INTERVAL_MS: 2000,
  IDLE_SESSION_POLL_INTERVAL_MS: 30_000,
  useSidebarSecondaryCatalogs: () => ({
    liveStateGroupCatalogs: new Map(),
    primaryLiveStateGroupCatalog: undefined,
    secondaryActiveQueries: [{}],
    secondaryStatusQueriesActive: false,
    secondaryActiveSnapshots: secondaryState.snapshots,
    secondaryActiveSessions: secondaryState.sessions,
    secondaryPinnedSnapshots: [],
    secondaryPinnedSessions: fallbackState.pinned,
  }),
}));
vi.mock('./use-closed-activity-attention', () => ({
  useClosedActivityAttention: () => fallbackState.compat,
}));
const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
installSidebarDomShims();
let root: Root;
let container: HTMLDivElement;
function renderSidebar(collapsed: boolean): void {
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
            onLeaveCurrentStandaloneForDelete={async () => false}
            onNewSession={() => false}
            onLoadSession={vi.fn()}
            onError={() => {}}
            sessionActions={{ inlineItems: ['pin'] }}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}
async function mountHiddenThenOpen(): Promise<void> {
  renderSidebar(true);
  await flushSidebar();
  renderSidebar(false);
  await flushSidebar();
}
const dotPresent = (): boolean =>
  container.querySelector('[data-activity-attention]') !== null;
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = { features: ['session_organization'] };
  secondaryState.snapshots = [retainedSnapshot()];
  secondaryState.sessions = [waitingSession];
  fallbackState.pinned = [];
  fallbackState.compat = [];
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});
describe('WebShellSidebar closed-Activity freshness boundary at a hidden mount', () => {
  it('R5-1/R7-2: does not certify a pre-visible retained page, and a live-state patch re-certifies it', async () => {
    // Mount collapsed, then open past the retained page commit: the dot stays dark.
    await mountHiddenThenOpen();
    expect(dotPresent()).toBe(false);
    // A live-state patch after the visible window re-certifies the page.
    secondaryState.snapshots = [
      retainedSnapshot({ liveStateAppliedAt: Date.now() }),
    ];
    renderSidebar(false);
    await flushSidebar();
    expect(dotPresent()).toBe(true);
  });
  it('publishes the hidden→visible boundary to the catalog store so the first fresh pass wakes the bell', async () => {
    const store = getSessionCatalogStore(
      mocks.workspace.client as unknown as DaemonClient,
    );
    const noteVisible = vi.spyOn(store, 'noteStatusSurfaceVisible');
    try {
      renderSidebar(true);
      await flushSidebar();
      expect(noteVisible).not.toHaveBeenCalled();
      renderSidebar(false);
      await flushSidebar();
      expect(noteVisible).toHaveBeenCalledTimes(1);
      expect(noteVisible.mock.calls[0]?.[0]).toBeGreaterThan(0);
    } finally {
      noteVisible.mockRestore();
    }
  });
  it('R8-2: the polled compatibility root outranks a stale pinned copy for the same identity', async () => {
    // No retained contribution: the dot must come from the fallback.
    secondaryState.snapshots = [];
    secondaryState.sessions = [];
    const resolvedTwin = makeSession('secondary-waiting', {
      workspaceCwd: '/tmp/project',
      isWaitingForPermission: false,
    });
    // A stale pin says waiting while the fresh polled root says resolved: dark.
    fallbackState.pinned = [waitingSession];
    fallbackState.compat = [resolvedTwin];
    await mountHiddenThenOpen();
    expect(dotPresent()).toBe(false);
    // Reverse: fresh polled root says waiting: lit.
    fallbackState.pinned = [resolvedTwin];
    fallbackState.compat = [waitingSession];
    renderSidebar(false);
    await flushSidebar();
    expect(dotPresent()).toBe(true);
    // A waiting session only in pins must still light the bell.
    fallbackState.pinned = [
      makeSession('pinned-only-waiting', {
        workspaceCwd: '/tmp/project',
        isWaitingForPermission: true,
      }),
    ];
    fallbackState.compat = [];
    renderSidebar(false);
    await flushSidebar();
    expect(dotPresent()).toBe(true);
  });
});
