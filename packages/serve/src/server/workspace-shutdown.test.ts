/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { WorkspaceRuntimeRemovalController } from '../routes/workspace-management.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  hasPendingForgetClaimsForApp,
  isWorktreeRetentionFlushError,
  isWorktreeRetentionUncertainTeardownError,
  shutdownWorkspaceBridgesAndDrainRetention,
  WorktreeRetentionFlushError,
  WorktreeRetentionUncertainTeardownError,
} from './workspace-shutdown.js';

function makeBridge(shutdownImpl?: () => Promise<void>): AcpSessionBridge {
  return {
    shutdown: vi.fn(shutdownImpl ?? (async () => undefined)),
    killAllSync: vi.fn(),
  } as unknown as AcpSessionBridge;
}

describe('workspace shutdown retention drain helper', () => {
  it('reports pending-forget claims from app.locals safely', () => {
    expect(hasPendingForgetClaimsForApp(undefined)).toBe(false);
    expect(hasPendingForgetClaimsForApp({ locals: {} })).toBe(false);
    expect(
      hasPendingForgetClaimsForApp({
        locals: {
          workspaceManagementHandle: {
            hasPendingForgetClaims: () => false,
          },
        },
      }),
    ).toBe(false);
    expect(
      hasPendingForgetClaimsForApp({
        locals: {
          workspaceManagementHandle: {
            hasPendingForgetClaims: () => true,
          },
        },
      }),
    ).toBe(true);
  });

  it('disposes managed runtimes once, shuts unmanaged bridges down, and forwards shutdown errors to finishDrain', async () => {
    const managedBridge = makeBridge();
    const unmanagedBridge = makeBridge();
    const managedRuntime = {
      workspaceId: 'ws-managed',
      bridge: managedBridge,
    } as WorkspaceRuntime;
    const disposeError = new Error('managed dispose failed');
    const channelError = new Error('channel shutdown failed');
    const registryError = new Error('process registry failed');
    const runtimeRemoval = {
      disposeRuntime: vi.fn().mockRejectedValueOnce(disposeError),
    } as unknown as WorkspaceRuntimeRemovalController;
    const workspaceRegistry = {
      listManaged: vi.fn(() => [managedRuntime]),
    } as unknown as WorkspaceRegistry;
    const finishDrain = vi.fn().mockResolvedValue([]);
    const logError = vi.fn();
    const shutdownBridges = new WeakSet<AcpSessionBridge>();

    const error = await shutdownWorkspaceBridgesAndDrainRetention({
      locals: {
        workspaceRuntimeRemoval: runtimeRemoval,
        workspaceRegistry,
        workspaceManagementHandle: { finishDrain },
      },
      runtimeBridges: [managedBridge, unmanagedBridge],
      shutdownBridges,
      channelWorkerShutdownError: channelError,
      processRegistryShutdown: Promise.resolve(registryError),
      logError,
    });

    expect(error).toBe(disposeError);
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledWith(
      managedRuntime,
      'daemon_shutdown',
    );
    expect(managedBridge.killAllSync).toHaveBeenCalledOnce();
    expect(managedBridge.shutdown).not.toHaveBeenCalled();
    expect(unmanagedBridge.shutdown).toHaveBeenCalledOnce();
    expect(shutdownBridges.has(unmanagedBridge)).toBe(true);
    expect(finishDrain).toHaveBeenCalledWith({
      bridgeShutdownErrors: [disposeError, channelError, registryError],
    });
  });

  it('rethrows WorktreeRetentionFlushError and returns non-retention drain errors', async () => {
    const retentionFailure = new WorktreeRetentionFlushError([
      new Error('claim blocked'),
    ]);
    await expect(
      shutdownWorkspaceBridgesAndDrainRetention({
        locals: {
          workspaceManagementHandle: {
            finishDrain: vi.fn().mockResolvedValue([retentionFailure]),
          },
        },
        runtimeBridges: [],
        shutdownBridges: new WeakSet<AcpSessionBridge>(),
        channelWorkerShutdownError: undefined,
        processRegistryShutdown: Promise.resolve(undefined),
        logError: vi.fn(),
      }),
    ).rejects.toBe(retentionFailure);
    expect(
      isWorktreeRetentionFlushError(new AggregateError([retentionFailure])),
    ).toBe(true);

    const ordinaryError = new Error('ordinary drain warning');
    const returned = await shutdownWorkspaceBridgesAndDrainRetention({
      locals: {
        workspaceManagementHandle: {
          finishDrain: vi.fn().mockResolvedValue([ordinaryError]),
        },
      },
      runtimeBridges: [],
      shutdownBridges: new WeakSet<AcpSessionBridge>(),
      channelWorkerShutdownError: undefined,
      processRegistryShutdown: Promise.resolve(undefined),
      logError: vi.fn(),
    });
    expect(returned).toBe(ordinaryError);
  });

  it('classifies the uncertain-teardown subclass at any aggregate depth (R1-3)', () => {
    const teardown = new WorktreeRetentionUncertainTeardownError([
      new Error('child refuses to exit'),
    ]);
    const flushOnly = new WorktreeRetentionFlushError([
      new Error('claim capture refused'),
    ]);

    expect(isWorktreeRetentionUncertainTeardownError(teardown)).toBe(true);
    // Off index 0, so an errors[0]-only implementation cannot pass.
    expect(
      isWorktreeRetentionUncertainTeardownError(
        new AggregateError([new Error('bridge shutdown failed'), teardown]),
      ),
    ).toBe(true);
    // Two levels deep, so a single-level implementation cannot pass.
    expect(
      isWorktreeRetentionUncertainTeardownError(
        new AggregateError([new AggregateError([teardown])]),
      ),
    ).toBe(true);
    // Three levels deep, so a traversal capped at two levels cannot pass —
    // a depth guard is one of the drifts the shared traversal exists to stop.
    expect(
      isWorktreeRetentionUncertainTeardownError(
        new AggregateError([
          new AggregateError([new AggregateError([teardown])]),
        ]),
      ),
    ).toBe(true);
    // Negative cases: a plain flush error is not the teardown subclass, and an
    // unrelated aggregate matches neither predicate.
    expect(isWorktreeRetentionUncertainTeardownError(flushOnly)).toBe(false);
    // Negatives at depth too: an inner recursion that matched the flush class
    // would accept these, since every teardown error is also a flush error.
    expect(
      isWorktreeRetentionUncertainTeardownError(
        new AggregateError([flushOnly]),
      ),
    ).toBe(false);
    expect(
      isWorktreeRetentionUncertainTeardownError(
        new AggregateError([new AggregateError([flushOnly])]),
      ),
    ).toBe(false);
    expect(
      isWorktreeRetentionUncertainTeardownError(
        new AggregateError([new Error('ordinary')]),
      ),
    ).toBe(false);
    expect(isWorktreeRetentionUncertainTeardownError(undefined)).toBe(false);
    // The invariant the escalation relies on: uncertain ⇒ flush.
    expect(isWorktreeRetentionFlushError(teardown)).toBe(true);
    expect(
      isWorktreeRetentionFlushError(
        new AggregateError([new Error('bridge shutdown failed'), teardown]),
      ),
    ).toBe(true);
    expect(isWorktreeRetentionFlushError(flushOnly)).toBe(true);
  });
});
