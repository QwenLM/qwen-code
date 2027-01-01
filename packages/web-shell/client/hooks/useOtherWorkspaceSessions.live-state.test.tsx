// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let capabilities: {
  workspaces: DaemonWorkspaceCapability[];
};
let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
let qualifiedListWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
let getWorkspaceSessionLiveState: ReturnType<typeof vi.fn>;
let client: {
  listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
  workspaceByCwd: ReturnType<typeof vi.fn>;
  getWorkspaceSessionLiveState: ReturnType<typeof vi.fn>;
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client, capabilities }),
}));

const { useOtherWorkspaceSessions } = await import(
  './useOtherWorkspaceSessions'
);
const { useWorkspaceSessionLiveState } = await import(
  '../session-catalog/workspace-session-live-state'
);

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let latest: ReturnType<typeof useOtherWorkspaceSessions>;

const secondarySession = {
  sessionId: 's-sec',
  displayName: 'Secondary task',
  workspaceCwd: '/b',
  clientCount: 1,
  hasActivePrompt: true,
  updatedAt: '2026-12-15T00:00:00.000Z',
  sourceType: 'default',
} as unknown as DaemonSessionSummary;

function OtherWorkspaceFold() {
  latest = useOtherWorkspaceSessions(true);
  return null;
}

function Harness({ showOther }: { showOther: boolean }) {
  useWorkspaceSessionLiveState(client, {
    enabled: true,
    workspaceCwds: ['/b'],
    groupWorkspaceCwds: [],
  });
  return showOther ? <OtherWorkspaceFold /> : null;
}

async function flush(ticks = 12): Promise<void> {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
  });
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  capabilities = {
    workspaces: [
      { id: '/w', cwd: '/w', primary: true, trusted: true },
      { id: '/b', cwd: '/b', primary: false, trusted: true },
    ],
  };
  listWorkspaceSessionsPage = vi.fn(async () => ({ sessions: [] }));
  qualifiedListWorkspaceSessionsPage = vi.fn(async () => ({
    sessions: [secondarySession],
  }));
  getWorkspaceSessionLiveState = vi.fn(async () => {
    throw new Error('GET /workspaces/b/sessions/live-state: HTTP 500');
  });
  client = {
    listWorkspaceSessionsPage,
    workspaceByCwd: vi.fn(() => ({
      listWorkspaceSessionsPage: qualifiedListWorkspaceSessionsPage,
    })),
    getWorkspaceSessionLiveState,
  };
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

it('still loads a delayed catalog subscription when live-state fails after another entry fell back', async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const store = getSessionCatalogStore(
    client as unknown as Parameters<typeof getSessionCatalogStore>[0],
  );
  const unsubscribeQualified = store.subscribe(
    {
      routeKind: 'qualified',
      workspaceCwd: '/b',
      options: {
        pageSize: 100,
        archiveState: 'active',
        sourceType: 'default',
      },
    },
    () => {},
    { autoLoad: true },
  );
  await flush();
  expect(qualifiedListWorkspaceSessionsPage).toHaveBeenCalled();

  await act(async () => {
    root!.render(<Harness showOther={false} />);
  });
  await flush();
  expect(store.getLiveStateError('/b')).toBeUndefined();

  listWorkspaceSessionsPage.mockResolvedValue({
    sessions: [secondarySession],
  });
  await act(async () => {
    root!.render(<Harness showOther />);
  });
  await flush();

  expect(latest.sessions.map((session) => session.sessionId)).toEqual([
    's-sec',
  ]);
  expect(latest.erroredCwds).toEqual([]);
  expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
  unsubscribeQualified();
});

it('reports a live-state failure that lands before the catalog query subscribes when the fallback list also fails', async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const store = getSessionCatalogStore(
    client as unknown as Parameters<typeof getSessionCatalogStore>[0],
  );
  listWorkspaceSessionsPage.mockRejectedValue(new Error('list failed'));

  await act(async () => {
    root!.render(<Harness showOther={false} />);
  });
  await flush();
  expect(store.getLiveStateError('/b')).toBeDefined();

  await act(async () => {
    root!.render(<Harness showOther />);
  });
  await flush();

  expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
  expect(latest.erroredCwds).toEqual(['/b']);
});

it('clears a recorded live-state error once a fallback catalog page commits', async () => {
  const store = getSessionCatalogStore(
    client as unknown as Parameters<typeof getSessionCatalogStore>[0],
  );
  const release = store.retainWorkspaceLiveState('/b');
  store.recordLiveStateFailure('/b');
  store.recordLiveStateError('/b', new Error('live down'));
  expect(store.getLiveStateError('/b')).toBeDefined();

  listWorkspaceSessionsPage.mockResolvedValue({
    sessions: [secondarySession],
  });
  const unsubscribe = store.subscribe(
    {
      routeKind: 'legacy',
      workspaceCwd: '/b',
      options: {
        pageSize: 100,
        archiveState: 'active',
        sourceType: 'default',
      },
    },
    () => {},
    { autoLoad: true },
  );
  await flush();

  expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
  expect(store.getLiveStateError('/b')).toBeUndefined();
  unsubscribe();
  release();
});
