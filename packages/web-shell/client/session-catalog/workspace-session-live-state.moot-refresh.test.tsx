// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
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

function snapshot(revision: number): DaemonWorkspaceSessionLiveState {
  return {
    v: 1,
    catalogVersion: { generation: 'gen-1', revision },
    sessions: [],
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

function makeClient({
  listSessions = vi.fn(async () => ({ sessions: [] })),
  listGroups = vi.fn(async () => ({ groups: [], colorOptions: [] })),
  getLiveState = vi.fn(async () => snapshot(1)),
}: {
  listSessions?: ReturnType<typeof vi.fn>;
  listGroups?: ReturnType<typeof vi.fn>;
  getLiveState?: ReturnType<typeof vi.fn>;
} = {}) {
  const client = {
    getWorkspaceSessionLiveState: getLiveState,
    getSessionsLiveState: vi.fn(async () => ({
      workspaces: [{ workspace: '/work', cwd: '/work', ...snapshot(1) }],
    })),
    workspaceByCwd: () => ({
      listWorkspaceSessionsPage: listSessions,
      listSessionGroups: listGroups,
    }),
  } as unknown as DaemonClient;
  return { client, listSessions, listGroups, getLiveState };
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

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('workspace live-state moot refresh consumption', () => {
  it('consumes a refresh request recorded in flight once every entry has landed', async () => {
    const { client, listSessions, getLiveState } = makeClient();
    const store = getSessionCatalogStore(client);
    const unsubscribeActive = store.subscribe(activeQuery, () => undefined, {
      autoLoad: true,
    });
    function Probe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        workspaceCwds: ['/work'],
        groupWorkspaceCwds: ['/work'],
      });
      return null;
    }
    await act(async () => {
      root.render(<Probe />);
      await flush();
    });

    // The next poll sees a new revision and enters reconcile; hold its staged
    // page so a refresh request can land while the poll is in flight.
    getLiveState.mockImplementation(async () => snapshot(2));
    const resolveStaged = holdNextPage(listSessions);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    // Record the request directly (no new unloaded entry): the wake is refused
    // because a poll is in flight, so only finishPoll can serve it. Every
    // subscribed entry is already staged and the group catalog was attempted,
    // which is exactly the consume arm — nothing is left to load.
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

    // A consumed request must not drive a redundant reconcile on the next
    // tick; deleting the consume branch leaves the request queued and the
    // next poll re-fetches the already-fresh page.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work')).toBe(false);
    expect(listSessions.mock.calls.length).toBe(sessionsBeforeResolve);
    unsubscribeActive();
  });

  it('serves a group-coverage refresh recorded in flight instead of consuming it as moot', async () => {
    const { client, listSessions, listGroups, getLiveState } = makeClient();
    const store = getSessionCatalogStore(client);
    const unsubscribeActive = store.subscribe(activeQuery, () => undefined, {
      autoLoad: true,
    });
    let groupCwds: string[] = ['/work'];
    let returnedGroups: ReadonlyMap<string, unknown> = new Map();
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

    // Initial group coverage commits its catalog. Collapsing must expire both
    // the published catalog and the attempted-for-this-coverage marker.
    await settle();
    expect(listGroups).toHaveBeenCalledTimes(1);
    expect(returnedGroups.has('/work')).toBe(true);

    groupCwds = [];
    await settle();
    expect(returnedGroups.has('/work')).toBe(false);

    // Next poll enters reconcile; hold its staged page.
    getLiveState.mockImplementation(async () => snapshot(2));
    const resolveStaged = holdNextPage(listSessions);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    // Group coverage expands while the poll is in flight: the growth refresh
    // is recorded and its wake refused. Session pages are fresh, so only the
    // group-coverage arm of the predicate can keep this from being moot.
    groupCwds = ['/work'];
    await settle();
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work')).toBe(true);
    await act(async () => {
      resolveStaged();
      await flush();
    });

    // The newly covered workspace's groups must actually be fetched.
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
