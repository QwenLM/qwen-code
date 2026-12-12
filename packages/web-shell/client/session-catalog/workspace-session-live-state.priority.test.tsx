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
    // Reconciles start in caller priority order, not alphabetical order.
    expect(reconcileStartOrder.slice(0, 3)).toEqual(priorityCwds.slice(0, 3));
    expect(peakReconciles).toBeGreaterThan(0);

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

  it('still delivers groups after live-state is disabled and re-enabled', async () => {
    // The remembered group set is intentionally kept across the outage; the
    // restart's own poll supplies each target once, so a growth-refresh that
    // coalesces with it must not fetch the same workspace twice.
    const cwds = ['/work/one', '/work/two'];
    const grownCwds = [...cwds, '/work/three'];
    const groupCalls = new Map<string, number>();
    const client = {
      getSessionsLiveState: vi.fn(async ({ workspaces }) => ({
        workspaces: workspaces.map((cwd: string) => batchSnapshot(cwd, 1)),
      })),
      getWorkspaceSessionLiveState: vi.fn(async () => ({
        v: 1,
        catalogVersion: { generation: 'gen-1', revision: 1 },
        sessions: [],
      })),
      workspaceByCwd: (cwd: string) => ({
        listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
        listSessionGroups: vi.fn(async () => {
          groupCalls.set(cwd, (groupCalls.get(cwd) ?? 0) + 1);
          return { groups: [], colorOptions: [] };
        }),
      }),
    } as unknown as DaemonClient;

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

    const settle = async () => {
      await act(async () => {
        root.render(<ToggleProbe />);
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });
    };

    await settle();
    expect([...groupCalls.keys()].sort()).toEqual([...cwds].sort());

    // The group set grows while live-state is off, so nothing is fetched yet.
    enabled = false;
    groupCwds = grownCwds;
    await settle();
    expect(groupCalls.get('/work/three')).toBeUndefined();

    enabled = true;
    await settle();
    // The restart polls every target once. Remembering the pre-outage group
    // set would additionally request a refresh for the newly covered member
    // and fetch it twice.
    expect(groupCalls.get('/work/three')).toBe(1);
    expect(groupCalls.get('/work/one')).toBe(2);
    expect(groupCalls.get('/work/two')).toBe(2);
  });
});
