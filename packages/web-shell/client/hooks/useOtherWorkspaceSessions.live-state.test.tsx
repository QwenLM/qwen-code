// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let capabilities: {
  workspaces: DaemonWorkspaceCapability[];
};
let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
let getWorkspaceSessionLiveState: ReturnType<typeof vi.fn>;
let client: {
  listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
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
  getWorkspaceSessionLiveState = vi.fn(async () => {
    throw new Error('GET /workspaces/b/sessions/live-state: HTTP 500');
  });
  client = {
    listWorkspaceSessionsPage,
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

it('reports a live-state failure that lands before the catalog query subscribes, and clears when it recovers', async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const store = getSessionCatalogStore(
    client as unknown as Parameters<typeof getSessionCatalogStore>[0],
  );

  await act(async () => {
    root!.render(<Harness showOther={false} />);
  });
  await flush();
  expect(store.getLiveStateError('/b')).toBeDefined();

  await act(async () => {
    root!.render(<Harness showOther />);
  });
  await flush();

  expect(latest.erroredCwds).toEqual(['/b']);
  expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();

  act(() => store.clearLiveStateError('/b'));
  expect(latest.erroredCwds).toEqual([]);
});
