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
    const listSessions = vi.fn(async () => ({ sessions: [] }));
    const getLiveState = vi.fn(async () => snapshot(1));
    const client = {
      getWorkspaceSessionLiveState: getLiveState,
      getSessionsLiveState: vi.fn(async () => ({
        workspaces: [{ workspace: '/work', cwd: '/work', ...snapshot(1) }],
      })),
      workspaceByCwd: () => ({
        listWorkspaceSessionsPage: listSessions,
        listSessionGroups: vi.fn(async () => ({
          groups: [],
          colorOptions: [],
        })),
      }),
    } as unknown as DaemonClient;
    const store = getSessionCatalogStore(client);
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

    // Initial load settles: the active page and the group catalog are fresh.
    await act(async () => {
      root.render(<Probe />);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    // The next poll sees a new revision and enters reconcile; hold its staged
    // page so a refresh request can land while the poll is in flight.
    getLiveState.mockImplementation(async () => snapshot(2));
    let resolveStaged!: (page: DaemonSessionListPage) => void;
    listSessions.mockImplementationOnce(
      () =>
        new Promise<DaemonSessionListPage>((resolve) => {
          resolveStaged = resolve;
        }),
    );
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
    const sessionsBeforeResolve = listSessions.mock.calls.length;
    await act(async () => {
      resolveStaged({ sessions: [] });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work')).toBe(false);
    expect(store.workspaceNeedsCatalogRefresh('/work')).toBe(false);

    // A consumed request must not drive a redundant reconcile on the next
    // tick; deleting the consume branch leaves the request queued and the
    // next poll re-fetches the already-fresh page. The revision is unchanged
    // so only a leftover request (not a version bump) could trigger a fetch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work')).toBe(false);
    expect(listSessions.mock.calls.length).toBe(sessionsBeforeResolve);
    unsubscribeActive();
  });

  it('serves a group-coverage refresh recorded in flight instead of consuming it as moot', async () => {
    const listSessions = vi.fn(async () => ({ sessions: [] }));
    const getLiveState = vi.fn(async () => snapshot(1));
    const listGroups = vi.fn(async () => ({ groups: [], colorOptions: [] }));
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
    const store = getSessionCatalogStore(client);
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
    const unsubscribeActive = store.subscribe(activeQuery, () => undefined, {
      autoLoad: true,
    });

    let groupCwds: string[] = [];
    function Probe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        workspaceCwds: ['/work'],
        groupWorkspaceCwds: groupCwds,
      });
      return null;
    }

    // Initial load with no group coverage: sessions fresh, groups never fetched.
    await act(async () => {
      root.render(<Probe />);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(listGroups).toHaveBeenCalledTimes(0);

    // Next poll enters reconcile; hold its staged page.
    getLiveState.mockImplementation(async () => snapshot(2));
    let resolveStaged!: (page: DaemonSessionListPage) => void;
    listSessions.mockImplementationOnce(
      () =>
        new Promise<DaemonSessionListPage>((resolve) => {
          resolveStaged = resolve;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    // Group coverage expands while the poll is in flight: the growth refresh
    // is recorded and its wake refused. Session pages are fresh, so only the
    // group-coverage arm of the predicate can keep this from being moot.
    groupCwds = ['/work'];
    await act(async () => {
      root.render(<Probe />);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    await act(async () => {
      resolveStaged({ sessions: [] });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    // The newly covered workspace's groups must actually be fetched.
    expect(listGroups.mock.calls.length).toBeGreaterThanOrEqual(1);
    unsubscribeActive();
  });
});
