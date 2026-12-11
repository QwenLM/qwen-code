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
  DaemonWorkspaceSessionLiveState,
} from '@qwen-code/sdk/daemon';
import { useWorkspaceSessionLiveState } from './workspace-session-live-state';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function batchSnapshot(
  cwd: string,
  revision: number,
): DaemonWorkspaceSessionLiveState & { workspace: string; cwd: string } {
  return {
    workspace: cwd,
    cwd,
    v: 1,
    catalogVersion: { generation: 'gen-1', revision },
    sessions: [
      {
        sessionId: 'session-a',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
    ],
  };
}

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
});

describe('useWorkspaceSessionLiveState priority ordering and bounded concurrency', () => {
  it('reconciles workspaces in caller priority order with bounded concurrency and skips redundant refreshes on reorder or single-group growth', async () => {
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

    const getSessionsLiveState = vi.fn().mockImplementation(async (req) => ({
      workspaces: req.workspaces.map((cwd: string) => batchSnapshot(cwd, 1)),
    }));
    const getLiveState = vi.fn().mockImplementation(async (cwd: string) => ({
      v: 1,
      catalogVersion: { generation: 'gen-1', revision: 1 },
      sessions: [],
      cwd,
    }));
    const workspaceByCwd = vi.fn((cwd: string) => ({
      getSessionsLiveState: () => getLiveState(cwd),
      listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
      listSessionGroups: vi.fn(async () => {
        groupCalls.set(cwd, (groupCalls.get(cwd) ?? 0) + 1);
        reconcileStartOrder.push(cwd);
        activeReconciles += 1;
        peakReconciles = Math.max(peakReconciles, activeReconciles);
        await new Promise<void>((resolve) => {
          pendingGroups.set(cwd, resolve);
        });
        activeReconciles -= 1;
        return { groups: [], colorOptions: [] };
      }),
    }));
    const priorityClient = {
      getSessionsLiveState,
      getWorkspaceSessionLiveState: getLiveState,
      workspaceByCwd,
    } as unknown as DaemonClient;

    let currentCwds = priorityCwds;
    let currentGroupCwds = priorityCwds.slice(0, 5);

    function PriorityProbe() {
      useWorkspaceSessionLiveState(priorityClient, {
        enabled: true,
        batchEnabled: true,
        workspaceCwds: currentCwds,
        groupWorkspaceCwds: currentGroupCwds,
      });
      return null;
    }

    await act(async () => {
      root.render(<PriorityProbe />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Batch preserves caller visual priority rather than alphabetical sort.
    expect(getSessionsLiveState).toHaveBeenCalledWith({
      workspaces: priorityCwds,
    });
    // At most 3 reconciles run concurrently, starting with the top 3 in priority order.
    expect(peakReconciles).toBeLessThanOrEqual(3);
    expect(reconcileStartOrder.slice(0, 3)).toEqual(priorityCwds.slice(0, 3));

    // Drain all 5 initial expanded workspaces.
    for (let round = 0; round < 5 && pendingGroups.size > 0; round += 1) {
      const resolvers = [...pendingGroups.values()];
      pendingGroups.clear();
      await act(async () => {
        for (const resolve of resolvers) resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    expect(reconcileStartOrder).toEqual(priorityCwds.slice(0, 5));
    expect(groupCalls.get('/work/c-sixth')).toBeUndefined();

    // Reordering workspaces does not tear down polling state or trigger another batch poll.
    currentCwds = [...priorityCwds].reverse();
    await act(async () => {
      root.render(<PriorityProbe />);
      await Promise.resolve();
    });
    expect(getSessionsLiveState).toHaveBeenCalledTimes(1);

    // Expanding the 6th collapsed workspace only fetches groups for '/work/c-sixth'.
    currentGroupCwds = [...priorityCwds];
    await act(async () => {
      root.render(<PriorityProbe />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const resolveSixth = pendingGroups.get('/work/c-sixth');
    expect(resolveSixth).toBeDefined();
    await act(async () => {
      resolveSixth?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(groupCalls.get('/work/c-sixth')).toBe(1);
    expect(groupCalls.get('/work/z-first')).toBe(1);
  });
});
