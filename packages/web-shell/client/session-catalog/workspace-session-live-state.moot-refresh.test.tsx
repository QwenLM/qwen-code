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
  it('settles a late page with no queued refresh once every entry has landed', async () => {
    const calls: Array<{ group?: string }> = [];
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

    getLiveState.mockImplementation(async () => snapshot(2));
    let resolveStaged!: (page: DaemonSessionListPage) => void;
    listSessions.mockImplementationOnce(
      (options) =>
        new Promise<DaemonSessionListPage>((resolve) => {
          calls.push({ group: options.group });
          resolveStaged = resolve;
        }),
    );
    await act(async () => {
      root.render(<Probe />);
      await vi.advanceTimersByTimeAsync(60_000);
    });

    const pinnedQuery: SessionCatalogQuery = {
      routeKind: 'qualified',
      workspaceCwd: '/work',
      options: {
        pageSize: 100,
        archiveState: 'active',
        view: 'organized',
        group: 'pinned',
      },
    };
    let unsubscribe!: () => void;
    act(() => {
      unsubscribe = store.subscribe(pinnedQuery, () => undefined, {
        autoLoad: true,
      });
    });
    await act(async () => {
      resolveStaged({ sessions: [] });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    // Once the late page lands, finishPoll consumes its leftover request
    // instead of carrying a full refresh into the next revision.
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work')).toBe(false);
    expect(store.workspaceNeedsCatalogRefresh('/work')).toBe(false);

    getLiveState.mockImplementation(async () => snapshot(3));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(store.hasWorkspaceLiveStateRefreshRequest('/work')).toBe(false);
    unsubscribe();
    unsubscribeActive();
  });
});
