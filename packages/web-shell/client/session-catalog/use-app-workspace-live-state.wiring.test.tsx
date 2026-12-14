// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonCapabilities, DaemonClient } from '@qwen-code/sdk/daemon';

const probe = vi.hoisted(() => ({
  options: undefined as
    | { enabled?: boolean; maxBatchWorkspaces?: number }
    | undefined,
}));

vi.mock('./workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: (
    _client: unknown,
    options: { enabled?: boolean; maxBatchWorkspaces?: number },
  ) => {
    probe.options = options;
    return new Map();
  },
}));

vi.mock('./session-catalog-hooks', () => ({
  useWorkspaceLiveStateCoverage: () => ({
    getUserCount: () => 0,
    isEnabled: () => false,
  }),
}));

import { useAppWorkspaceLiveState } from './use-app-workspace-live-state';

const client = {
  getWorkspaceSessionLiveState: vi.fn(),
  getSessionsLiveState: vi.fn(),
} as unknown as DaemonClient;

describe('useAppWorkspaceLiveState live-state batch capability wiring', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    probe.options = undefined;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function Probe({ capabilities }: { capabilities: DaemonCapabilities }) {
    useAppWorkspaceLiveState(client, {
      connection: {
        capabilities,
        sessionId: 's1',
        sessionContext: undefined,
        workspaceCwd: '/w',
      },
      sidebarEnabled: true,
      workspaces: [],
      trustedLiveWorkspaces: [],
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: [],
      activePanel: null,
    });
    return null;
  }

  it('forwards limits.maxSessionLiveStateBatchWorkspaces into the live-state hook', async () => {
    await act(async () => {
      root.render(
        <Probe
          capabilities={
            {
              features: ['workspace_session_live_state'],
              limits: { maxSessionLiveStateBatchWorkspaces: 100 },
            } as DaemonCapabilities
          }
        />,
      );
    });
    expect(probe.options?.maxBatchWorkspaces).toBe(100);

    await act(async () => {
      root.render(
        <Probe
          capabilities={
            {
              features: ['workspace_session_live_state'],
            } as DaemonCapabilities
          }
        />,
      );
    });
    expect(probe.options?.maxBatchWorkspaces).toBeUndefined();
  });
});
