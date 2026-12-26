/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AcpSessionBridge,
  BridgeWorkspaceRuntimeLifecycleSnapshot,
} from './acp-session-bridge.js';
import type { WorkspaceRuntime } from './workspace-registry.js';
import { WorkspaceRuntimeCoordinator } from './workspace-runtime-coordinator.js';

function makeWakeupHarness(opts?: { withSubscribable?: boolean }) {
  let snapshot: BridgeWorkspaceRuntimeLifecycleSnapshot = {
    state: 'idle',
    runtimeLive: true,
    runtimeEpoch: 1,
    activeWork: false,
  };
  let discoveryState: 'not_started' | 'in_progress' | 'completed' =
    'in_progress';
  const listeners = new Set<() => void>();
  const unsubSpies: Array<ReturnType<typeof vi.fn>> = [];
  const getWorkspaceMcpStatus = vi.fn(async () => ({
    v: 1 as const,
    workspaceCwd: '/workspace',
    initialized: true,
    runtimeEpoch: snapshot.runtimeEpoch,
    source: 'live' as const,
    discoveryState,
    servers: [],
  }));
  const initializeWorkspaceMcp = vi.fn(async () => ({ accepted: true }));
  const subscribeWorkspaceMcpStatus = vi.fn((listener: () => void) => {
    listeners.add(listener);
    const unsub = vi.fn(() => {
      listeners.delete(listener);
    });
    unsubSpies.push(unsub);
    return unsub;
  });

  const bridge = {
    sessionCount: 0,
    preheat: vi.fn(async () => {}),
    invokeWorkspaceCommand: vi.fn(async () => ({
      sessionsRefreshed: 0,
      sessionsFailed: 0,
      configsRefreshed: 1,
      configsFailed: 0,
    })),
    initializeWorkspaceMcp,
    reloadWorkspaceMcp: vi.fn(async () => ({ accepted: true })),
    getWorkspaceRuntimeLifecycleSnapshot: () => snapshot,
  } as unknown as AcpSessionBridge;

  const runtime = {
    workspaceCwd: '/workspace',
    bridge,
    workspaceService: {
      getWorkspaceSkillsRuntimeStatus: vi.fn(async () => ({
        v: 1 as const,
        workspaceCwd: '/workspace',
        initialized: true,
        runtimeEpoch: snapshot.runtimeEpoch,
        skills: [],
      })),
      invalidateWorkspaceSkillsStatus: vi.fn(),
      getWorkspaceMcpStatus,
      ...(opts?.withSubscribable ? { subscribeWorkspaceMcpStatus } : {}),
    },
  } as unknown as WorkspaceRuntime;

  return {
    coordinator: new WorkspaceRuntimeCoordinator(
      runtime,
      bridge as unknown as ConstructorParameters<
        typeof WorkspaceRuntimeCoordinator
      >[1],
    ),
    getWorkspaceMcpStatus,
    subscribeWorkspaceMcpStatus,
    listeners,
    unsubSpies,
    setDiscoveryState(next: 'not_started' | 'in_progress' | 'completed') {
      discoveryState = next;
    },
    emitMcpEvent() {
      for (const l of [...listeners]) l();
    },
    setSnapshot(update: Partial<BridgeWorkspaceRuntimeLifecycleSnapshot>) {
      snapshot = { ...snapshot, ...update };
    },
  };
}

describe('WorkspaceRuntimeCoordinator MCP wakeup & fast backoff', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses fast exponential backoff [10, 20, 40, ...] instead of fixed 250ms polling', async () => {
    vi.useFakeTimers();
    const h = makeWakeupHarness();
    let calls = 0;
    h.getWorkspaceMcpStatus.mockImplementation(async () => {
      calls += 1;
      return {
        v: 1 as const,
        workspaceCwd: '/workspace',
        initialized: true,
        runtimeEpoch: 1,
        source: 'live' as const,
        discoveryState: calls >= 3 ? 'completed' : 'in_progress',
        servers: [],
      };
    });

    const p = h.coordinator.ensure(5_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    // 10ms first backoff triggers call #2 (much earlier than old 250ms poll).
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toBe(2);

    // 20ms second backoff triggers call #3 and settles immediately.
    await vi.advanceTimersByTimeAsync(20);
    await p;
    expect(calls).toBe(3);
    expect(h.coordinator.status().capabilities?.mcp?.state).toBe('ready');
  });

  it('wakes immediately on subscribeWorkspaceMcpStatus notification and cleans up listeners', async () => {
    vi.useFakeTimers();
    const h = makeWakeupHarness({ withSubscribable: true });
    const p = h.coordinator.ensure(5_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.subscribeWorkspaceMcpStatus).toHaveBeenCalledOnce();
    expect(h.listeners.size).toBe(1);

    // Move past 10 + 20 + 40 = 70ms so the next backoff wait is 80ms.
    await vi.advanceTimersByTimeAsync(70);
    const beforeEvent = h.getWorkspaceMcpStatus.mock.calls.length;

    // Complete discovery and emit event — wakes immediately without waiting 80ms!
    h.setDiscoveryState('completed');
    h.emitMcpEvent();
    await vi.advanceTimersByTimeAsync(0);
    await p;

    expect(h.getWorkspaceMcpStatus.mock.calls.length).toBe(beforeEvent + 1);
    expect(h.listeners.size).toBe(0);
    expect(h.unsubSpies[0]).toHaveBeenCalledOnce();
  });

  it('wakes immediately and cleans up listeners on dispose() or reconcileMcpConfiguration()', async () => {
    vi.useFakeTimers();
    const h = makeWakeupHarness({ withSubscribable: true });
    const p = h.coordinator.ensure(5_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.listeners.size).toBe(1);

    h.coordinator.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await p.catch(() => {});
    expect(h.listeners.size).toBe(0);
    expect(h.unsubSpies[0]).toHaveBeenCalledOnce();

    // Also verify revision bump wakes and exits cleanly without waiting for timer.
    const h2 = makeWakeupHarness({ withSubscribable: true });
    const p2 = h2.coordinator.ensure(5_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(h2.listeners.size).toBe(1);
    h2.setDiscoveryState('completed');
    h2.coordinator.reconcileMcpConfiguration();
    await vi.advanceTimersByTimeAsync(0);
    await p2;
    expect(h2.listeners.size).toBe(0);
  });
});
