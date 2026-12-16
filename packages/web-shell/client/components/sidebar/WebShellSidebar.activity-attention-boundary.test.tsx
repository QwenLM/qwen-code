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

// A retained secondary page committed long before the visible window. While
// the surface is hidden it is the only attention source; the compatibility
// root is mocked empty so the dot must come from this page iff it is fresh.
const secondaryState: {
  snapshots: Snapshot[];
  sessions: DaemonSessionSummary[];
} = {
  snapshots: [retainedSnapshot()],
  sessions: [waitingSession],
};

// Pinned copies are never polled; the compatibility root is the polled source.
// The call site must consult the polled root ahead of the pins so a stale pin
// cannot decide the dot for an identity the root carries fresher.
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
  it('R5-1: a sidebar that mounts collapsed does not certify a pre-visible retained page on first open', async () => {
    // Mount collapsed: the hidden→visible transition has not happened yet.
    // Open: stamps visibleSince=now, far after the retained page's commit (1000).
    // The stale waiting row must not light the bell.
    await mountHiddenThenOpen();
    expect(dotPresent()).toBe(false);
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

  it('R7-2: a live-state patch since the visible window re-certifies the retained page', async () => {
    await mountHiddenThenOpen();
    expect(dotPresent()).toBe(false);
    // The live-state pump patches the page in place after the visible window.
    secondaryState.snapshots = [
      retainedSnapshot({ liveStateAppliedAt: Date.now() }),
    ];
    renderSidebar(false);
    await flushSidebar();
    expect(dotPresent()).toBe(true);
  });

  it('R8-2: the polled compatibility root outranks a stale pinned copy for the same identity', async () => {
    // No retained secondary contribution; the dot must come from the fallback.
    secondaryState.snapshots = [];
    secondaryState.sessions = [];
    const resolvedTwin = makeSession('secondary-waiting', {
      workspaceCwd: '/tmp/project',
      isWaitingForPermission: false,
    });
    // A stale pinned copy still says waiting; the polled root reports resolved.
    fallbackState.pinned = [waitingSession];
    fallbackState.compat = [resolvedTwin];
    await mountHiddenThenOpen();
    expect(dotPresent()).toBe(false);

    // Reverse: the pinned copy is resolved but the polled root says waiting —
    // the fresher polled root must light the bell.
    fallbackState.pinned = [resolvedTwin];
    fallbackState.compat = [waitingSession];
    renderSidebar(false);
    await flushSidebar();
    expect(dotPresent()).toBe(true);

    // Ordering alone does not pin the pins' participation: both arms above
    // resolve the same identity from the polled root, so deleting the pinned
    // terms entirely would keep them green. A waiting session the root does
    // not carry must still light the bell from the pins.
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
