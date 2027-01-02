// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonWorkspaceSessionLiveState,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';
import { useWorkspaceSessionLiveState } from './workspace-session-live-state';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const sessionA = {
  sessionId: 'session-a',
  clientCount: 1,
  hasActivePrompt: false,
  isWaitingForPermission: false,
  isWaitingForUserQuestion: false,
};
function snapshot(
  revision: number,
  cwd?: string,
  sessions: DaemonWorkspaceSessionLiveState['sessions'] = [],
): DaemonWorkspaceSessionLiveState & { workspace?: string; cwd?: string } {
  return {
    ...(cwd ? { workspace: cwd, cwd } : {}),
    v: 1,
    catalogVersion: { generation: 'gen-1', revision },
    sessions,
  };
}
const activeQuery: SessionCatalogQuery = {
  routeKind: 'qualified',
  workspaceCwd: '/work',
  options: {
    pageSize: 100,
    archiveState: 'active',
    sortBy: 'recencyAt',
    view: 'organized',
    group: 'all',
  },
};
const flush = async (count = 10): Promise<void> => {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
};
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});
async function render(node: ReactElement, flushes = 1): Promise<void> {
  await act(async () => {
    root.render(node);
    await flush(flushes);
  });
}
function makeClient({
  listSessions = vi.fn(async () => ({ sessions: [] })),
  listGroups = vi.fn(async () => ({ groups: [], colorOptions: [] })),
  getLiveState = vi.fn(async () => snapshot(1)),
  batchSessions = [] as DaemonWorkspaceSessionLiveState['sessions'],
  onGroup,
}: {
  listSessions?: ReturnType<typeof vi.fn>;
  listGroups?: ReturnType<typeof vi.fn>;
  getLiveState?: ReturnType<typeof vi.fn>;
  batchSessions?: DaemonWorkspaceSessionLiveState['sessions'];
  onGroup?: (cwd: string) => unknown;
} = {}) {
  const getSessionsLiveState = vi
    .fn()
    .mockImplementation(async (req: { workspaces: string[] }) => ({
      workspaces: req.workspaces.map((cwd: string) =>
        snapshot(1, cwd, batchSessions),
      ),
    }));
  const client = {
    getWorkspaceSessionLiveState: getLiveState,
    getSessionsLiveState,
    workspaceByCwd: (cwd: string) => ({
      getSessionsLiveState: () => getLiveState(cwd),
      listWorkspaceSessionsPage: listSessions,
      listSessionGroups: onGroup
        ? vi.fn(async () => {
            await onGroup(cwd);
            return { groups: [], colorOptions: [] };
          })
        : listGroups,
    }),
  } as unknown as DaemonClient;
  return {
    client,
    listSessions,
    listGroups,
    getLiveState,
    getSessionsLiveState,
  };
}
/** Holds the next staged page open until the returned resolver is called. */
function holdNextPage(listSessions: ReturnType<typeof vi.fn>) {
  let resolveStaged!: (page: DaemonSessionListPage) => void;
  listSessions.mockImplementationOnce(
    () =>
      new Promise<DaemonSessionListPage>((resolve) => {
        resolveStaged = resolve;
      }),
  );
  return () => resolveStaged({ sessions: [] });
}
describe('workspace live-state moot refresh consumption', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  function mountProbe(client: DaemonClient, getGroupCwds: () => string[]) {
    const store = getSessionCatalogStore(client);
    const unsubscribeActive = store.subscribe(activeQuery, () => undefined, {
      autoLoad: true,
    });
    function Probe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        workspaceCwds: ['/work'],
        groupWorkspaceCwds: getGroupCwds(),
      });
      return null;
    }
    return { store, unsubscribeActive, Probe };
  }
  it('consumes a refresh request recorded in flight once every entry has landed', async () => {
    const { client, listSessions, getLiveState } = makeClient();
    const { store, unsubscribeActive, Probe } = mountProbe(client, () => [
      '/work',
    ]);
    await render(<Probe />);
    await act(async () => {
      await flush();
    });
    // Next poll enters reconcile; hold its staged page so a refresh can land in flight.
    getLiveState.mockImplementation(async () => snapshot(2));
    const resolveStaged = holdNextPage(listSessions);
    await advance(60_000);
    // Record directly: the wake is refused in flight, so only finishPoll can serve it.
    act(() => {
      store.requestWorkspaceLiveStateRefresh('/work');
    });
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work')).toBe(true);
    const sessionsBeforeResolve = listSessions.mock.calls.length;
    await act(async () => {
      resolveStaged();
      await flush();
    });
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work')).toBe(false);
    expect(store.workspaceNeedsCatalogRefresh('/work')).toBe(false);
    // A consumed request must not drive a redundant reconcile on the next tick.
    await advance(60_000);
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work')).toBe(false);
    expect(listSessions.mock.calls.length).toBe(sessionsBeforeResolve);
    unsubscribeActive();
  });
  it('serves a group-coverage refresh recorded in flight instead of consuming it as moot', async () => {
    const { client, listSessions, listGroups, getLiveState } = makeClient();
    let groupCwds: string[] = ['/work'];
    let returnedGroups: ReadonlyMap<string, unknown> = new Map();
    const base = mountProbe(client, () => groupCwds);
    const { store, unsubscribeActive } = base;
    function Probe() {
      returnedGroups = useWorkspaceSessionLiveState(client, {
        enabled: true,
        workspaceCwds: ['/work'],
        groupWorkspaceCwds: groupCwds,
      });
      return null;
    }
    const settle = async () => {
      await act(async () => {
        root.render(<Probe />);
        await flush();
      });
    };
    // Collapsing expires both the published catalog and its attempted marker.
    await settle();
    expect(listGroups).toHaveBeenCalledTimes(1);
    expect(returnedGroups.has('/work')).toBe(true);
    groupCwds = [];
    await settle();
    expect(returnedGroups.has('/work')).toBe(false);
    // Next poll enters reconcile; hold its staged page.
    getLiveState.mockImplementation(async () => snapshot(2));
    const resolveStaged = holdNextPage(listSessions);
    await advance(60_000);
    // Group growth in flight is refused; only the group-coverage arm keeps it non-moot.
    groupCwds = ['/work'];
    await settle();
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work')).toBe(true);
    await act(async () => {
      resolveStaged();
      await flush();
    });
    // The newly covered workspace groups must actually be fetched.
    expect(listGroups).toHaveBeenCalledTimes(2);
    expect(returnedGroups.has('/work')).toBe(true);
    unsubscribeActive();
  });
  it('rejects a pre-expiry staged commit late in the poll', async () => {
    let resolveStaged!: (page: DaemonSessionListPage) => void;
    const listSessions = vi
      .fn(async () => ({ sessions: [] }))
      .mockImplementationOnce(async () => ({ sessions: [] }))
      .mockImplementationOnce(
        () =>
          new Promise<DaemonSessionListPage>((resolve) => {
            resolveStaged = resolve;
          }),
      );
    const { client } = makeClient({ listSessions });
    const store = getSessionCatalogStore(client);
    const release = store.retainWorkspaceLiveState('/work');
    const query: SessionCatalogQuery = {
      routeKind: 'qualified',
      workspaceCwd: '/work',
      options: { pageSize: 100, archiveState: 'active' },
    };
    const unsubscribe = store.subscribe(query, () => undefined);
    store.commitWorkspaceRefresh(await store.stageWorkspaceRefresh('/work'));
    vi.setSystemTime(Date.now() + 2000);
    const staleStaging = store.stageWorkspaceRefresh('/work');
    const unsubscribeExpired = store.subscribe(query, () => undefined, {
      autoLoad: true,
      maxAgeMs: 1000,
    });
    expect(store.workspaceNeedsCatalogRefresh('/work')).toBe(true);
    resolveStaged({ sessions: [] });
    expect(store.commitWorkspaceRefresh(await staleStaging)).toBe(false);
    expect(store.workspaceNeedsCatalogRefresh('/work')).toBe(true);
    const freshStaging = await store.stageWorkspaceRefresh('/work');
    expect(store.commitWorkspaceRefresh(freshStaging)).toBe(true);
    expect(store.workspaceNeedsCatalogRefresh('/work')).toBe(false);
    expect(listSessions).toHaveBeenCalledTimes(3);
    unsubscribeExpired();
    unsubscribe();
    release();
  });
  it('does not republish a group result after its coverage was removed', async () => {
    let resolveGroups!: () => void;
    const listGroups = vi.fn(
      () =>
        new Promise<{ groups: { id: string }[]; colorOptions: string[] }>(
          (resolve) => {
            resolveGroups = () =>
              resolve({ groups: [{ id: 'stale' }], colorOptions: [] });
          },
        ),
    );
    const { client } = makeClient({ listGroups });
    let groupCwds = ['/work'];
    let returnedGroups: ReadonlyMap<string, unknown> = new Map();
    function Probe() {
      returnedGroups = useWorkspaceSessionLiveState(client, {
        enabled: true,
        workspaceCwds: ['/work'],
        groupWorkspaceCwds: groupCwds,
      });
      return null;
    }
    await act(async () => {
      root.render(<Probe />);
      await vi.advanceTimersByTimeAsync(0);
      await flush();
    });
    expect(listGroups).toHaveBeenCalledTimes(1);
    groupCwds = [];
    await act(async () => {
      root.render(<Probe />);
      await flush();
    });
    await act(async () => {
      resolveGroups();
      await flush();
    });
    expect(returnedGroups.has('/work')).toBe(false);
  });
});
describe('useWorkspaceSessionLiveState priority ordering', () => {
  it('reconciles workspaces in caller priority order and skips redundant refreshes on reorder or single-group growth', async () => {
    const priorityCwds = [
      '/work/z-first',
      '/work/m-second',
      '/work/a-third',
      '/work/y-fourth',
      '/work/b-fifth',
      '/work/c-sixth',
    ];
    const reconcileStartOrder: string[] = [];
    let activeReconciles = 0;
    let peakReconciles = 0;
    const pendingGroups = new Map<string, () => void>();
    const groupCalls = new Map<string, number>();
    const { client, getSessionsLiveState } = makeClient({
      batchSessions: [sessionA],
      onGroup: async (cwd) => {
        groupCalls.set(cwd, (groupCalls.get(cwd) ?? 0) + 1);
        reconcileStartOrder.push(cwd);
        activeReconciles += 1;
        peakReconciles = Math.max(peakReconciles, activeReconciles);
        await new Promise<void>((resolve) => {
          pendingGroups.set(cwd, resolve);
        });
        activeReconciles -= 1;
      },
    });
    let currentCwds = priorityCwds;
    let currentGroupCwds = priorityCwds.slice(0, 5);
    function PriorityProbe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        batchEnabled: true,
        workspaceCwds: currentCwds,
        groupWorkspaceCwds: currentGroupCwds,
      });
      return null;
    }
    await render(<PriorityProbe />, 4);
    // Batch and reconcile order preserve caller priority, not alphabetical sort.
    expect(getSessionsLiveState).toHaveBeenCalledWith({
      workspaces: priorityCwds,
    });
    expect(reconcileStartOrder.slice(0, 3)).toEqual(priorityCwds.slice(0, 3));
    expect(peakReconciles).toBeGreaterThan(0);
    // Drain all 5 initial expanded workspaces.
    for (let round = 0; round < 5 && pendingGroups.size > 0; round += 1) {
      const resolvers = [...pendingGroups.values()];
      pendingGroups.clear();
      await act(async () => {
        for (const resolve of resolvers) resolve();
        await flush(4);
      });
    }
    expect(reconcileStartOrder).toEqual(priorityCwds.slice(0, 5));
    expect(groupCalls.get('/work/c-sixth')).toBeUndefined();
    // Reordering workspaces does not tear down polling state or trigger another batch poll.
    currentCwds = [...priorityCwds].reverse();
    await render(<PriorityProbe />);
    expect(getSessionsLiveState).toHaveBeenCalledTimes(1);
    // Expanding the 6th workspace fetches groups only for it.
    currentGroupCwds = [...priorityCwds];
    await render(<PriorityProbe />, 3);
    const resolveSixth = pendingGroups.get('/work/c-sixth');
    expect(resolveSixth).toBeDefined();
    await act(async () => {
      resolveSixth?.();
      await flush(2);
    });
    expect(groupCalls.get('/work/c-sixth')).toBe(1);
    expect(groupCalls.get('/work/z-first')).toBe(1);
  });
  it('still delivers groups after live-state is disabled and re-enabled', async () => {
    // Across an outage the group set is remembered; restart must fetch each target once.
    const cwds = ['/work/one', '/work/two'];
    const grownCwds = [...cwds, '/work/three'];
    const groupCalls = new Map<string, number>();
    const { client } = makeClient({
      batchSessions: [sessionA],
      onGroup: (cwd) => {
        groupCalls.set(cwd, (groupCalls.get(cwd) ?? 0) + 1);
      },
    });
    let enabled = true;
    let groupCwds = cwds;
    function ToggleProbe() {
      useWorkspaceSessionLiveState(client, {
        enabled,
        batchEnabled: true,
        workspaceCwds: grownCwds,
        groupWorkspaceCwds: groupCwds,
      });
      return null;
    }
    const settle = () => render(<ToggleProbe />, 10);
    await settle();
    expect([...groupCalls.keys()].sort()).toEqual([...cwds].sort());
    // Group growth while off is deferred until restart.
    enabled = false;
    groupCwds = grownCwds;
    await settle();
    expect(groupCalls.get('/work/three')).toBeUndefined();
    enabled = true;
    await settle();
    // Restart polls each target once; a growth-refresh must not double-fetch.
    expect(groupCalls.get('/work/three')).toBe(1);
    expect(groupCalls.get('/work/one')).toBe(2);
    expect(groupCalls.get('/work/two')).toBe(2);
  });
});
