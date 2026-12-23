// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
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

async function render(node: ReactElement): Promise<void> {
  await act(async () => {
    root.render(node);
    await flush();
  });
}

function makeClient(getLiveState: ReturnType<typeof vi.fn>): {
  client: DaemonClient;
  listSessions: ReturnType<typeof vi.fn>;
} {
  const listSessions = vi.fn(
    async (): Promise<DaemonSessionListPage> => ({
      sessions: [],
    }),
  );
  const client = {
    getWorkspaceSessionLiveState: getLiveState,
    workspaceByCwd: () => ({
      listWorkspaceSessionsPage: listSessions,
      listSessionGroups: vi.fn(async () => ({
        groups: [],
        colorOptions: [],
      })),
    }),
  } as unknown as DaemonClient;
  return { client, listSessions };
}

describe('workspace live-state catalog verification freshness', () => {
  it('extends catalog page freshness once a defined catalogVersion matches the accepted version', async () => {
    const getLiveState = vi.fn(
      async (): Promise<DaemonWorkspaceSessionLiveState> => ({
        v: 1,
        catalogVersion: { generation: 'gen-1', revision: 1 },
        sessions: [],
      }),
    );
    const { client } = makeClient(getLiveState);
    const store = getSessionCatalogStore(client);
    const unsubscribe = store.subscribe(activeQuery, () => undefined, {
      autoLoad: true,
    });
    function Probe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        pollIntervalMs: 1_000,
        workspaceCwds: ['/work'],
        groupWorkspaceCwds: [],
      });
      return null;
    }
    await render(<Probe />);
    await act(async () => {
      await flush();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();
    });
    expect(
      store.getFreshWorkspacePage('/work', activeQuery.options, 1_500),
    ).toBeDefined();
    // Even with continuous catalogVersion-matched live polls, the extension
    // is bounded so a periodic RecentSessions refresh eventually revalidates
    // external disk changes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
      await flush();
    });
    expect(
      store.getFreshWorkspacePage('/work', activeQuery.options, 1_500),
    ).toBeUndefined();
    unsubscribe();
  });

  it('does not extend catalog page freshness when the daemon omits catalogVersion', async () => {
    const getLiveState = vi.fn(
      async (): Promise<DaemonWorkspaceSessionLiveState> => ({
        v: 1,
        catalogVersion: undefined,
        sessions: [],
      }),
    );
    const { client } = makeClient(getLiveState);
    const store = getSessionCatalogStore(client);
    const unsubscribe = store.subscribe(activeQuery, () => undefined, {
      autoLoad: true,
    });
    function Probe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        pollIntervalMs: 1_000,
        workspaceCwds: ['/work'],
        groupWorkspaceCwds: [],
      });
      return null;
    }
    await render(<Probe />);
    await act(async () => {
      await flush();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();
    });
    expect(getLiveState).toHaveBeenCalled();
    expect(
      store.getFreshWorkspacePage('/work', activeQuery.options, 1_500),
    ).toBeUndefined();
    unsubscribe();
  });

  it('does not extend a paged catalog page while a live session sits outside it', async () => {
    const getLiveState = vi.fn(
      async (): Promise<DaemonWorkspaceSessionLiveState> => ({
        v: 1,
        catalogVersion: { generation: 'gen-1', revision: 1 },
        sessions: [
          {
            sessionId: 's-1001',
            clientCount: 1,
            hasActivePrompt: false,
            isWaitingForPermission: false,
            isWaitingForUserQuestion: false,
            updatedAt: '2026-06-01T00:05:00.000Z',
          },
        ],
      }),
    );
    const listSessions = vi.fn(
      async (): Promise<DaemonSessionListPage> => ({
        sessions: [
          {
            sessionId: 's-0001',
            workspaceCwd: '/work',
            updatedAt: '2026-06-01T00:00:00.000Z',
          },
        ] as unknown as DaemonSessionListPage['sessions'],
        nextCursor: 'cursor-1',
      }),
    );
    const client = {
      getWorkspaceSessionLiveState: getLiveState,
      workspaceByCwd: () => ({
        listWorkspaceSessionsPage: listSessions,
        listSessionGroups: vi.fn(async () => ({
          groups: [],
          colorOptions: [],
        })),
      }),
    } as unknown as DaemonClient;
    const store = getSessionCatalogStore(client);
    const unsubscribe = store.subscribe(activeQuery, () => undefined, {
      autoLoad: true,
    });
    function Probe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        pollIntervalMs: 1_000,
        workspaceCwds: ['/work'],
        groupWorkspaceCwds: [],
      });
      return null;
    }
    await render(<Probe />);
    await act(async () => {
      await flush();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();
    });
    expect(getLiveState).toHaveBeenCalled();
    expect(
      store.getFreshWorkspacePage('/work', activeQuery.options, 1_500),
    ).toBeUndefined();
    unsubscribe();
  });
});
