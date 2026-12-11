/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceGenerationGuard,
  WorkspaceGenerationClosedError,
} from './workspace-registry.js';
import * as branchPreparation from './branch-worktree-preparation.js';
import {
  createBranchWorktreeRecoveryTracker,
  runBranchWorktreeRecoveryPass,
} from './branch-worktree-recovery-tracker.js';

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createBranchWorktreeRecoveryTracker', () => {
  it('defers execution until startPending() and blocks concurrent waiters until settled', async () => {
    const tracker = createBranchWorktreeRecoveryTracker();
    const guard = createWorkspaceGenerationGuard();
    const gate = createDeferred<void>();
    const events: string[] = [];

    const waitForRecovery = tracker.schedule({
      workspaceCwd: '/ws/a',
      generationGuard: guard,
      run: async () => {
        events.push('run-start');
        await gate.promise;
        events.push('run-end');
      },
    });

    // Not started until startPending() is called.
    await Promise.resolve();
    expect(events).toEqual([]);

    tracker.startPending();
    expect(events).toEqual(['run-start']);

    let waiterResolved = false;
    const waitPromise = waitForRecovery().then(() => {
      waiterResolved = true;
    });
    await Promise.resolve();
    expect(waiterResolved).toBe(false);

    gate.resolve();
    await waitPromise;
    expect(waiterResolved).toBe(true);
    expect(events).toEqual(['run-start', 'run-end']);

    // Subsequent calls resolve immediately without re-running.
    await waitForRecovery();
    expect(events).toEqual(['run-start', 'run-end']);
  });

  it('lazily starts an unstarted recovery if a waiter arrives before startPending() and does not double-run', async () => {
    const tracker = createBranchWorktreeRecoveryTracker();
    const guard = createWorkspaceGenerationGuard();
    const gate = createDeferred<void>();
    const run = vi.fn(async () => {
      await gate.promise;
    });

    const waitForRecovery = tracker.schedule({
      workspaceCwd: '/ws/a',
      generationGuard: guard,
      run,
    });

    const waiter = waitForRecovery();
    expect(run).toHaveBeenCalledTimes(1);

    // Calling startPending() while already running must not start a second pass.
    tracker.startPending();
    expect(run).toHaveBeenCalledTimes(1);

    gate.resolve();
    await waiter;
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('cancels unstarted entries and swallows WorkspaceGenerationClosedError silently on generation close', async () => {
    const onError = vi.fn();
    const tracker = createBranchWorktreeRecoveryTracker({ onError });
    const guardPending = createWorkspaceGenerationGuard();
    const guardRunning = createWorkspaceGenerationGuard();
    const gate = createDeferred<void>();

    const pendingRun = vi.fn(async () => {});
    const waitPending = tracker.schedule({
      workspaceCwd: '/ws/pending',
      generationGuard: guardPending,
      run: pendingRun,
    });
    guardPending.close();

    tracker.startPending();
    await waitPending();
    expect(pendingRun).not.toHaveBeenCalled();

    const waitRunning = tracker.schedule({
      workspaceCwd: '/ws/running',
      generationGuard: guardRunning,
      run: async () => {
        await gate.promise;
        guardRunning.assertOpen();
      },
    });
    tracker.startPending();
    guardRunning.close();
    gate.resolve();
    await waitRunning();
    expect(onError).not.toHaveBeenCalled();

    // Non-generation errors are forwarded to onError without rejecting waiters.
    const guardErr = createWorkspaceGenerationGuard();
    const boom = new Error('git failed');
    const waitErr = tracker.schedule({
      workspaceCwd: '/ws/err',
      generationGuard: guardErr,
      run: async () => {
        throw boom;
      },
    });
    tracker.startPending();
    await waitErr();
    expect(onError).toHaveBeenCalledWith('/ws/err', boom);
  });

  it('drainWorkspace scopes cancellation/waiting to the specified generation guard and drainAll settles everything', async () => {
    const tracker = createBranchWorktreeRecoveryTracker();
    const oldGuard = createWorkspaceGenerationGuard();
    const newGuard = createWorkspaceGenerationGuard();
    const oldGate = createDeferred<void>();
    const newRun = vi.fn(async () => {});

    tracker.schedule({
      workspaceCwd: '/ws/shared',
      generationGuard: oldGuard,
      run: async () => {
        await oldGate.promise;
        throw new WorkspaceGenerationClosedError();
      },
    });
    tracker.startPending();

    // Schedule replacement generation while old generation is still in flight.
    tracker.schedule({
      workspaceCwd: '/ws/shared',
      generationGuard: newGuard,
      run: newRun,
    });

    let oldDrained = false;
    const drainOld = tracker.drainWorkspace('/ws/shared', oldGuard).then(() => {
      oldDrained = true;
    });
    await Promise.resolve();
    expect(oldDrained).toBe(false);

    oldGuard.close();
    oldGate.resolve();
    await drainOld;
    expect(oldDrained).toBe(true);

    // Replacement generation was not canceled by draining oldGuard.
    tracker.startPending();
    await tracker.drainAll();
    expect(newRun).toHaveBeenCalledTimes(1);
  });
});

describe('runBranchWorktreeRecoveryPass', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('wires isWorktreeOccupied against bridge session effectiveCwds and fails closed on snapshot errors', async () => {
    let observedOccupied: ((worktreePath: string) => boolean) | undefined;
    vi.spyOn(
      branchPreparation,
      'recoverBranchWorktreePreparations',
    ).mockImplementation(async (args) => {
      observedOccupied = args.isWorktreeOccupied;
    });

    const sessions = [
      { sessionId: 'sess-inside' },
      { sessionId: 'sess-outside' },
    ];
    const effectiveCwds: Record<string, string> = {
      'sess-inside': '/tmp/worktrees/wt-busy/subdir',
      'sess-outside': '/tmp/worktrees/wt-other',
    };
    const bridge = {
      listWorkspaceSessions: vi.fn(() => sessions),
      getSessionExecutionSnapshot: vi.fn((sessionId: string) => {
        if (sessionId === 'sess-throws') {
          throw new Error('snapshot unavailable');
        }
        return { effectiveCwd: effectiveCwds[sessionId]! };
      }),
    };
    const runtime = {
      workspaceId: 'ws-primary',
      workspaceCwd: '/tmp/repo-main',
      sessionRuntimeBaseDir: '/tmp/runtime',
      primary: true,
      trusted: true,
      env: {},
    };
    const fakeSessionService = {} as never;

    await runBranchWorktreeRecoveryPass({
      runtime: runtime as never,
      bridge: bridge as never,
      assertOpen: () => {},
      createSessionService: vi.fn(async () => fakeSessionService),
      warn: vi.fn(),
    });

    expect(observedOccupied).toBeDefined();
    expect(observedOccupied!('/tmp/worktrees/wt-busy')).toBe(true);
    expect(observedOccupied!('/tmp/worktrees/wt-free')).toBe(false);

    // Fail-closed: if getSessionExecutionSnapshot throws for a live session,
    // treat the candidate worktree as occupied so it is never deleted.
    sessions.push({ sessionId: 'sess-throws' });
    expect(observedOccupied!('/tmp/worktrees/wt-free')).toBe(true);
  });

  it('aborts before invoking recoverBranchWorktreePreparations when assertOpen throws', async () => {
    const recoverSpy = vi
      .spyOn(branchPreparation, 'recoverBranchWorktreePreparations')
      .mockResolvedValue(undefined);
    const guard = createWorkspaceGenerationGuard();
    guard.close();

    await expect(
      runBranchWorktreeRecoveryPass({
        runtime: {
          workspaceId: 'ws-primary',
          workspaceCwd: '/tmp/repo-main',
          sessionRuntimeBaseDir: '/tmp/runtime',
          primary: true,
          trusted: true,
          env: {},
        } as never,
        bridge: {
          listWorkspaceSessions: () => [],
          getSessionExecutionSnapshot: () => ({ effectiveCwd: '/tmp' }),
        } as never,
        assertOpen: () => guard.assertOpen(),
        createSessionService: vi.fn(async () => ({}) as never),
        warn: vi.fn(),
      }),
    ).rejects.toThrow(WorkspaceGenerationClosedError);
    expect(recoverSpy).not.toHaveBeenCalled();
  });
});
