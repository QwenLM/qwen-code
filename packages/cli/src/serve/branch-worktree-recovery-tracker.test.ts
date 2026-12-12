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
import * as worktreeRoot from './server/worktree-root.js';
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
  it('drains only the named generation when two generations share one cwd', async () => {
    const tracker = createBranchWorktreeRecoveryTracker();
    const guardA = createWorkspaceGenerationGuard();
    const guardB = createWorkspaceGenerationGuard();
    const gateA = createDeferred<void>();
    const gateB = createDeferred<void>();
    const cwd = '/ws/shared-cwd';
    let bSettled = false;
    const runB = vi.fn(async () => {
      await gateB.promise;
      bSettled = true;
    });

    tracker.schedule({
      workspaceCwd: cwd,
      generationGuard: guardA,
      run: async () => {
        await gateA.promise;
      },
    });
    tracker.schedule({
      workspaceCwd: cwd,
      generationGuard: guardB,
      run: runB,
    });
    tracker.startPending();

    // B is genuinely IN FLIGHT: its body has started but not settled. A
    // synchronous body is already done before the drain, which would leave
    // the "must not wait on B" half of the claim untested.
    await vi.waitFor(() => expect(runB).toHaveBeenCalledTimes(1));
    expect(bSettled).toBe(false);

    // Draining A must settle without waiting on or cancelling B.
    guardA.close();
    gateA.resolve();
    await tracker.drainWorkspace(cwd, guardA);
    expect(bSettled).toBe(false);
    expect(guardB.closed).toBe(false);

    // B is still tracked and settles on its own drain.
    gateB.resolve();
    await tracker.drainWorkspace(cwd, guardB);
    expect(bSettled).toBe(true);
  });

  it('cancels a pending entry of the named generation without touching the sibling', async () => {
    const tracker = createBranchWorktreeRecoveryTracker();
    const guardA = createWorkspaceGenerationGuard();
    const guardB = createWorkspaceGenerationGuard();
    const cwd = '/ws/pending-shared';
    const runA = vi.fn(async () => {});
    const runB = vi.fn(async () => {});

    tracker.schedule({ workspaceCwd: cwd, generationGuard: guardA, run: runA });
    tracker.schedule({ workspaceCwd: cwd, generationGuard: guardB, run: runB });

    await tracker.drainWorkspace(cwd, guardA);
    tracker.startPending();
    await tracker.drainAll();

    expect(runA).not.toHaveBeenCalled();
    expect(runB).toHaveBeenCalledTimes(1);
  });

  it('passes the generation assertion into the deferred recovery body', async () => {
    const onError = vi.fn();
    const tracker = createBranchWorktreeRecoveryTracker({ onError });
    const guard = createWorkspaceGenerationGuard();
    const generationGuard = {
      get closed() {
        return guard.closed;
      },
      assertOpen: vi.fn(() => guard.assertOpen()),
    };
    let reachedAfterAssertion = false;

    const waitForRecovery = tracker.schedule({
      workspaceCwd: '/ws/old-generation',
      generationGuard,
      run: async (assertGenerationOpen) => {
        guard.close();
        assertGenerationOpen();
        reachedAfterAssertion = true;
      },
    });
    tracker.startPending();
    await waitForRecovery();

    expect(generationGuard.assertOpen).toHaveBeenCalledTimes(1);
    expect(reachedAfterAssertion).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('runBranchWorktreeRecoveryPass', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('wires isWorktreeOccupied against bridge session effectiveCwds and fails closed on snapshot errors', async () => {
    let observedOccupied: ((worktreePath: string) => boolean) | undefined;
    let observedWorkspaceCwd: string | undefined;
    vi.spyOn(
      branchPreparation,
      'recoverBranchWorktreePreparations',
    ).mockImplementation(async (args) => {
      observedOccupied = args.isWorktreeOccupied;
      observedWorkspaceCwd = args.workspaceCwd;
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
      // Only this runtime's own workspace has sessions: a pass that queried
      // any other workspace would see an empty list and report every
      // candidate worktree free.
      listWorkspaceSessions: vi.fn((workspaceCwd: string) =>
        workspaceCwd === '/tmp/repo-main' ? sessions : [],
      ),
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
    expect(observedWorkspaceCwd).toBe('/tmp/repo-main');
    expect(observedOccupied!('/tmp/worktrees/wt-busy')).toBe(true);
    expect(observedOccupied!('/tmp/worktrees/wt-free')).toBe(false);
    expect(bridge.listWorkspaceSessions).toHaveBeenCalledWith('/tmp/repo-main');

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

  it('forwards the resolved worktree root to service construction and recovery', async () => {
    const expectedRoot = '/tmp/forged-recovery-root';
    const resolver = vi
      .spyOn(worktreeRoot, 'resolveRuntimeWorktreeRootSetting')
      .mockReturnValue(expectedRoot);
    const recover = vi
      .spyOn(branchPreparation, 'recoverBranchWorktreePreparations')
      .mockResolvedValue(undefined);
    const runtime = {
      workspaceId: 'ws-primary',
      workspaceCwd: '/tmp/repo-main',
      sessionRuntimeBaseDir: '/tmp/runtime',
      primary: true,
      trusted: true,
      env: {},
    };
    const createSessionService = vi.fn(async () => ({}) as never);

    await runBranchWorktreeRecoveryPass({
      runtime: runtime as never,
      bridge: {} as never,
      assertOpen: () => {},
      createSessionService,
      warn: vi.fn(),
    });

    expect(resolver).toHaveBeenCalledWith(runtime);
    expect(createSessionService).toHaveBeenCalledWith(runtime, expectedRoot);
    expect(recover).toHaveBeenCalledWith(
      expect.objectContaining({ worktreeRoot: expectedRoot }),
    );
  });

  it('binds isWorktreeOccupied to the bridge passed on each call', async () => {
    const predicates: Array<(p: string) => boolean> = [];
    vi.spyOn(
      branchPreparation,
      'recoverBranchWorktreePreparations',
    ).mockImplementation(async (args) => {
      predicates.push(args.isWorktreeOccupied!);
    });
    const mkBridge = (cwd: string) => ({
      listWorkspaceSessions: vi.fn(() => [{ sessionId: 's' }]),
      getSessionExecutionSnapshot: vi.fn(() => ({ effectiveCwd: cwd })),
    });
    const bridgeOne = mkBridge('/tmp/wt-one');
    const bridgeTwo = mkBridge('/tmp/wt-two');
    const runtime = {
      workspaceId: 'ws-primary',
      workspaceCwd: '/tmp/repo-main',
      sessionRuntimeBaseDir: '/tmp/runtime',
      primary: true,
      trusted: true,
      env: {},
    };
    for (const bridge of [bridgeOne, bridgeTwo]) {
      await runBranchWorktreeRecoveryPass({
        runtime: runtime as never,
        bridge: bridge as never,
        assertOpen: () => {},
        createSessionService: vi.fn(async () => ({}) as never),
        warn: vi.fn(),
      });
    }
    expect(predicates).toHaveLength(2);
    // Each predicate must consult its own call's bridge, not a captured one.
    expect(predicates[0]!('/tmp/wt-one')).toBe(true);
    expect(predicates[0]!('/tmp/wt-two')).toBe(false);
    expect(predicates[1]!('/tmp/wt-two')).toBe(true);
    expect(predicates[1]!('/tmp/wt-one')).toBe(false);
    expect(bridgeOne.getSessionExecutionSnapshot).toHaveBeenCalled();
    expect(bridgeTwo.getSessionExecutionSnapshot).toHaveBeenCalled();
  });
});
