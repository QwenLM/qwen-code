/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GitWorktreeService,
  createWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  createWorkspaceGenerationGuard,
  WorkspaceGenerationClosedError,
} from './workspace-registry.js';
import * as branchPreparation from './branch-worktree-preparation.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  createBranchWorktreeJournal,
  getBranchWorktreeJournalPath,
  updateBranchWorktreeJournal,
} from './branch-worktree-preparation.js';
import * as worktreeRoot from './server/worktree-root.js';
import {
  createBranchWorktreeRecoveryTracker,
  createBranchWorktreeRecoveryScheduler,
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

describe('runtime recovery scheduler binding', () => {
  it('preserves the supplied workspace identity and installs its barrier', () => {
    const tracker = createBranchWorktreeRecoveryTracker();
    const barrier = async () => {};
    const schedule = vi.spyOn(tracker, 'schedule').mockReturnValue(barrier);
    const runtime: {
      workspaceCwd: string;
      waitForBranchWorktreeRecovery?: () => Promise<void>;
    } = { workspaceCwd: '/tmp/canonical-runtime' };
    const generationGuard = createWorkspaceGenerationGuard();
    const bridge = { marker: 'bridge' } as never;
    const warn = vi.fn();
    try {
      createBranchWorktreeRecoveryScheduler(tracker, warn)(
        '/tmp/requested-workspace-alias',
        runtime as never,
        bridge,
        generationGuard,
      );
      expect(runtime.waitForBranchWorktreeRecovery).toBe(barrier);
      expect(schedule).toHaveBeenCalledWith({
        workspaceCwd: '/tmp/requested-workspace-alias',
        generationGuard,
        run: expect.any(Function),
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      schedule.mockRestore();
    }
  });
});

describe('recovery pass asynchronous generation checks', () => {
  it.each(['session-service', 'none'] as const)(
    'checks the generation at the service await boundary (%s)',
    async (boundary) => {
      const guard = createWorkspaceGenerationGuard();
      const recovery = vi
        .spyOn(branchPreparation, 'recoverBranchWorktreePreparations')
        .mockImplementation(async () => {});
      const createSessionService = vi.fn(async () => {
        if (boundary === 'session-service') guard.close();
        return { sessionRoot: '/tmp/no-worktrees' };
      });
      try {
        const promise = runBranchWorktreeRecoveryPass({
          runtime: {
            workspaceCwd: '/tmp/recovery-check',
            sessionRuntimeBaseDir: '/tmp/recovery-runtime',
            primary: true,
            trusted: true,
            env: {},
          } as never,
          bridge: {
            listWorkspaceSessions: () => [],
            getSessionExecutionSnapshot: () => ({ effectiveCwd: '/' }),
          } as never,
          createSessionService: createSessionService as never,
          assertOpen: () => guard.assertOpen(),
          warn: vi.fn(),
        });
        if (boundary === 'none') {
          await promise;
          expect(recovery).toHaveBeenCalledTimes(1);
        } else {
          await expect(promise).rejects.toThrow(WorkspaceGenerationClosedError);
          expect(recovery).not.toHaveBeenCalled();
        }
      } finally {
        vi.restoreAllMocks();
      }
    },
  );
});

describe('running recovery drain with an open generation guard', () => {
  const exists = async (filePath: string): Promise<boolean> => {
    try {
      await fs.lstat(filePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };

  it.each(['drainWorkspace', 'drainAll'] as const)(
    '%s preserves the real worktree after draining',
    async (drainMethod) => {
      const repo = await fs.mkdtemp(
        path.join(os.tmpdir(), `pr19900-aborted-${drainMethod}-`),
      );
      try {
        vi.stubEnv('GIT_CONFIG_GLOBAL', os.devNull);
        vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
        vi.stubEnv('GIT_CONFIG_SYSTEM', os.devNull);
        execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
        execFileSync('git', ['config', 'user.name', 'Qwen Test'], {
          cwd: repo,
        });
        execFileSync('git', ['config', 'user.email', 'qwen@example.invalid'], {
          cwd: repo,
        });
        execFileSync('git', ['commit', '--allow-empty', '-qm', 'initial'], {
          cwd: repo,
        });
        const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim();
        const slug = 'drain-race';
        const service = new GitWorktreeService(repo);
        const created = await service.createUserWorktree(slug, baseCommit);
        if (!created.success || !created.worktree) {
          throw new Error(created.error ?? 'worktree creation failed');
        }
        const targetSessionId = '11111111-1111-4111-8111-111111111111';
        const chatsDir = path.join(repo, 'chats');
        const sidecarPath = path.join(
          chatsDir,
          `${targetSessionId}.worktree.json`,
        );
        const journalPath = getBranchWorktreeJournalPath(
          sidecarPath,
          targetSessionId,
        );
        let journal = await createBranchWorktreeJournal({
          journalPath,
          targetSessionId,
          slug,
          worktreePath: created.worktree.path,
          worktreeBranch: created.worktree.branch,
          repoTop: repo,
          baseCommit,
          sidecarPath,
        });
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          'worktree-created',
        );
        await createWorktreeSessionMarker(
          created.worktree.path,
          targetSessionId,
        );
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          'marker-created',
        );
        await fs.writeFile(
          journalPath,
          `${JSON.stringify({
            ...journal,
            pid: 2_147_483_647,
            createdAt: '2000-01-01T00:00:00.000Z',
          })}\n`,
          'utf8',
        );

        const sessionCheckStarted = createDeferred<void>();
        const releaseSessionCheck = createDeferred<void>();
        let sessionChecks = 0;
        const sessionService = {
          getWorktreeSessionPath(sessionId: string) {
            return path.join(chatsDir, `${sessionId}.worktree.json`);
          },
          async sessionExistsInAnyState() {
            sessionChecks += 1;
            sessionCheckStarted.resolve();
            await releaseSessionCheck.promise;
            return false;
          },
        };
        const onErrors: unknown[] = [];
        const tracker = createBranchWorktreeRecoveryTracker({
          onError: (_workspaceCwd, error) => onErrors.push(error),
        });
        const generationGuard = createWorkspaceGenerationGuard();
        const waitForRecovery = tracker.schedule({
          workspaceCwd: repo,
          generationGuard,
          run: (assertOpen) =>
            runBranchWorktreeRecoveryPass({
              runtime: {
                workspaceId: 'ws-drain-race',
                workspaceCwd: repo,
                sessionRuntimeBaseDir: path.join(repo, '.runtime'),
                primary: true,
                trusted: true,
                env: {},
              } as never,
              bridge: {
                listWorkspaceSessions: () => [],
                getSessionExecutionSnapshot: () => ({ effectiveCwd: repo }),
              } as never,
              createSessionService: async () => sessionService as never,
              assertOpen,
              warn: () => {},
            }),
        });

        const worktreeBefore = await exists(created.worktree.path);
        const branchTipBefore =
          await service.getPreparedUserWorktreeBranchTip(slug);
        tracker.startPending();
        const barrier = waitForRecovery();
        await sessionCheckStarted.promise;
        const guardClosedBeforeDrain = generationGuard.closed;
        let drainSettled = false;
        const draining =
          drainMethod === 'drainWorkspace'
            ? tracker.drainWorkspace(repo, generationGuard)
            : tracker.drainAll();
        const observedDrain = draining.then(() => {
          drainSettled = true;
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        const drainSettledBeforeRelease = drainSettled;
        releaseSessionCheck.resolve();
        await Promise.all([observedDrain, barrier]);

        const branchTipAfter =
          await service.getPreparedUserWorktreeBranchTip(slug);
        expect({
          worktreeBefore,
          branchExistedBefore: branchTipBefore !== null,
          guardClosedBeforeDrain,
          drainSettledBeforeRelease,
          drainSettled,
          guardClosedAfterDrain: generationGuard.closed,
          worktreeAfter: await exists(created.worktree.path),
          journalAfter: await exists(journalPath),
          branchExistedAfter: branchTipAfter !== null,
          sessionChecks,
          onErrorCount: onErrors.length,
        }).toEqual({
          worktreeBefore: true,
          branchExistedBefore: true,
          guardClosedBeforeDrain: false,
          drainSettledBeforeRelease: false,
          drainSettled: true,
          guardClosedAfterDrain: false,
          worktreeAfter: true,
          journalAfter: true,
          branchExistedAfter: true,
          sessionChecks: 1,
          onErrorCount: 0,
        });
      } finally {
        vi.unstubAllEnvs();
        await fs.rm(repo, { recursive: true, force: true });
      }
    },
  );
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
    const worktreeTemp = await fs.mkdtemp(
      path.join(os.tmpdir(), 'recovery-occupied-'),
    );
    const busyWorktree = path.join(worktreeTemp, 'wt-busy');
    const freeWorktree = path.join(worktreeTemp, 'wt-free');
    const outsideCwd = path.join(worktreeTemp, 'wt-other');
    await fs.mkdir(path.join(busyWorktree, 'subdir'), { recursive: true });
    await fs.mkdir(freeWorktree);
    await fs.mkdir(outsideCwd);

    const sessions = [
      { sessionId: 'sess-inside' },
      { sessionId: 'sess-outside' },
    ];
    const effectiveCwds: Record<string, string> = {
      'sess-inside': path.join(busyWorktree, 'subdir'),
      'sess-outside': outsideCwd,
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

    try {
      await runBranchWorktreeRecoveryPass({
        runtime: runtime as never,
        bridge: bridge as never,
        assertOpen: () => {},
        createSessionService: vi.fn(async () => fakeSessionService),
        warn: vi.fn(),
      });

      expect(observedOccupied).toBeDefined();
      expect(observedWorkspaceCwd).toBe('/tmp/repo-main');
      expect(observedOccupied!(busyWorktree)).toBe(true);
      expect(observedOccupied!(freeWorktree)).toBe(false);
      expect(
        observedOccupied!(path.join(worktreeTemp, 'missing-worktree')),
      ).toBe(false);
      expect(
        observedOccupied!(path.join(worktreeTemp, 'missing\0candidate')),
      ).toBe(true);
      expect(bridge.listWorkspaceSessions).toHaveBeenCalledWith(
        '/tmp/repo-main',
      );

      sessions.push({ sessionId: 'sess-throws' });
      expect(observedOccupied!(freeWorktree)).toBe(true);
    } finally {
      await fs.rm(worktreeTemp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'treats a symlinked live-session cwd as inside the same real worktree',
    async () => {
      const temp = await fs.mkdtemp(
        path.join(os.tmpdir(), 'recovery-live-alias-'),
      );
      try {
        const workspaceCwd = path.join(temp, 'repo');
        const worktreePath = path.join(
          workspaceCwd,
          '.qwen',
          'worktrees',
          'live-alias',
        );
        const alias = path.join(temp, 'live-alias');
        await fs.mkdir(worktreePath, { recursive: true });
        await fs.symlink(worktreePath, alias, 'dir');
        expect(await fs.realpath(alias)).toBe(await fs.realpath(worktreePath));
        let occupied: boolean | undefined;
        vi.spyOn(
          branchPreparation,
          'recoverBranchWorktreePreparations',
        ).mockImplementation(async (args) => {
          occupied = args.isWorktreeOccupied?.(worktreePath);
        });
        await runBranchWorktreeRecoveryPass({
          runtime: {
            workspaceCwd,
            sessionRuntimeBaseDir: path.join(temp, 'runtime'),
            primary: true,
            trusted: true,
            env: {},
          } as never,
          bridge: {
            listWorkspaceSessions: () => [{ sessionId: 'live-other-session' }],
            getSessionExecutionSnapshot: () => ({ effectiveCwd: alias }),
          } as never,
          createSessionService: vi.fn(async () => ({}) as never),
          assertOpen: () => {},
          warn: vi.fn(),
        });
        expect(occupied).toBe(true);
      } finally {
        await fs.rm(temp, { recursive: true, force: true });
      }
    },
  );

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

  it('constructs the default recovery service with the runtime workspace and resolved root', async () => {
    const expectedRoot = '/tmp/default-scheduler-worktree-root';
    const resolver = vi
      .spyOn(worktreeRoot, 'resolveRuntimeWorktreeRootSetting')
      .mockReturnValue(expectedRoot);
    let recoveredService: SessionService | undefined;
    const recover = vi
      .spyOn(branchPreparation, 'recoverBranchWorktreePreparations')
      .mockImplementation(async (args) => {
        recoveredService = args.sessionService;
      });
    const generationGuard = createWorkspaceGenerationGuard();
    const tracker = createBranchWorktreeRecoveryTracker();
    const schedule = vi.spyOn(tracker, 'schedule');
    const warn = vi.fn();
    const runtime: {
      workspaceCwd: string;
      sessionRuntimeBaseDir: string;
      primary: boolean;
      trusted: boolean;
      env: Record<string, string>;
      waitForBranchWorktreeRecovery?: () => Promise<void>;
    } = {
      workspaceCwd: '/tmp/repo-main',
      sessionRuntimeBaseDir: '/tmp/runtime',
      primary: true,
      trusted: true,
      env: {},
    };

    try {
      createBranchWorktreeRecoveryScheduler(tracker, warn)(
        runtime.workspaceCwd,
        runtime as never,
        {} as never,
        generationGuard,
      );
      expect(runtime.waitForBranchWorktreeRecovery).toEqual(
        expect.any(Function),
      );
      await runtime.waitForBranchWorktreeRecovery?.();

      expect(schedule).toHaveBeenCalledWith({
        workspaceCwd: runtime.workspaceCwd,
        generationGuard,
        run: expect.any(Function),
      });
      expect(resolver).toHaveBeenCalledWith(runtime);
      expect(recoveredService).toBeInstanceOf(SessionService);
      expect(recoveredService?.getProjectRoot()).toBe(runtime.workspaceCwd);
      expect(recoveredService?.getWorktreeRoot()).toBe(expectedRoot);
      expect(recover).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionService: recoveredService,
          workspaceCwd: runtime.workspaceCwd,
          worktreeRoot: expectedRoot,
          warn,
        }),
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      recover.mockRestore();
      resolver.mockRestore();
      schedule.mockRestore();
    }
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
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'recovery-bridges-'));
    const one = path.join(temp, 'wt-one');
    const two = path.join(temp, 'wt-two');
    await fs.mkdir(one);
    await fs.mkdir(two);
    const bridgeOne = mkBridge(one);
    const bridgeTwo = mkBridge(two);
    const runtime = {
      workspaceId: 'ws-primary',
      workspaceCwd: '/tmp/repo-main',
      sessionRuntimeBaseDir: '/tmp/runtime',
      primary: true,
      trusted: true,
      env: {},
    };
    try {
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
      expect(predicates[0]!(one)).toBe(true);
      expect(predicates[0]!(two)).toBe(false);
      expect(predicates[1]!(two)).toBe(true);
      expect(predicates[1]!(one)).toBe(false);
      expect(bridgeOne.getSessionExecutionSnapshot).toHaveBeenCalled();
      expect(bridgeTwo.getSessionExecutionSnapshot).toHaveBeenCalled();
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  });
});
