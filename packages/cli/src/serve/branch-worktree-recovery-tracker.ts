/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import type {
  WorkspaceGenerationGuard,
  WorkspaceRuntime,
} from './workspace-registry.js';

type RecoveryGuard = Pick<WorkspaceGenerationGuard, 'closed' | 'assertOpen'>;

function isGenerationClosedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === 'workspace_generation_closed'
  );
}

function createGenerationClosedError(): Error {
  return Object.assign(new Error('Workspace runtime generation is closed.'), {
    code: 'workspace_generation_closed',
  });
}

interface TrackedRecoveryEntry {
  readonly workspaceCwd: string;
  readonly generationGuard: RecoveryGuard;
  readonly run: (assertOpen: () => void) => Promise<void>;
  aborted: boolean;
  state: 'pending' | 'running' | 'settled';
  inFlight: Promise<void> | undefined;
}

export interface BranchWorktreeRecoveryTracker {
  /**
   * Registers a deferred branch-worktree recovery pass for a workspace
   * generation without starting it yet. Returns a barrier callback suitable
   * for `WorkspaceRuntime.waitForBranchWorktreeRecovery`.
   */
  schedule(args: {
    workspaceCwd: string;
    generationGuard: RecoveryGuard;
    run: (assertOpen: () => void) => Promise<void>;
  }): () => Promise<void>;
  /** Starts all scheduled-but-unstarted entries in the background. */
  startPending(): void;
  /**
   * Cancels unstarted entries for `workspaceCwd` scoped to `generationGuard`
   * and awaits any in-flight recovery pass to settle.
   */
  drainWorkspace(
    workspaceCwd: string,
    generationGuard: RecoveryGuard,
  ): Promise<void>;
  /**
   * Cancels all unstarted entries and awaits every in-flight recovery pass to
   * settle. Used during runtime disposal / daemon shutdown.
   */
  drainAll(): Promise<void>;
}

export function createBranchWorktreeRecoveryTracker(options?: {
  onError?: (workspaceCwd: string, error: unknown) => void;
}): BranchWorktreeRecoveryTracker {
  const entriesByWorkspace = new Map<string, Set<TrackedRecoveryEntry>>();
  const onError = options?.onError;

  const removeEntry = (entry: TrackedRecoveryEntry): void => {
    const set = entriesByWorkspace.get(entry.workspaceCwd);
    if (!set) return;
    set.delete(entry);
    if (set.size === 0) {
      entriesByWorkspace.delete(entry.workspaceCwd);
    }
  };

  const cancelPendingEntry = (entry: TrackedRecoveryEntry): void => {
    if (entry.state !== 'pending') return;
    entry.state = 'settled';
    removeEntry(entry);
  };

  const startEntry = (entry: TrackedRecoveryEntry): Promise<void> => {
    if (entry.state === 'settled') return Promise.resolve();
    if (entry.state === 'running') return entry.inFlight ?? Promise.resolve();
    if (entry.aborted || entry.generationGuard.closed) {
      cancelPendingEntry(entry);
      return Promise.resolve();
    }
    entry.state = 'running';
    const assertOpen = (): void => {
      if (entry.aborted) {
        throw createGenerationClosedError();
      }
      entry.generationGuard.assertOpen();
    };
    const task = (async () => {
      try {
        await entry.run(assertOpen);
      } catch (error) {
        if (!isGenerationClosedError(error)) {
          onError?.(entry.workspaceCwd, error);
        }
      } finally {
        entry.state = 'settled';
        entry.inFlight = undefined;
        removeEntry(entry);
      }
    })();
    entry.inFlight = task;
    return task;
  };

  const drainEntries = async (
    entries: Iterable<TrackedRecoveryEntry>,
  ): Promise<void> => {
    const running: Array<Promise<void>> = [];
    for (const entry of Array.from(entries)) {
      entry.aborted = true;
      if (entry.state === 'pending') {
        cancelPendingEntry(entry);
      } else if (entry.state === 'running' && entry.inFlight) {
        running.push(entry.inFlight);
      }
    }
    if (running.length > 0) {
      await Promise.allSettled(running);
    }
  };

  return {
    schedule({ workspaceCwd, generationGuard, run }) {
      const entry: TrackedRecoveryEntry = {
        workspaceCwd,
        generationGuard,
        run,
        aborted: false,
        state: 'pending',
        inFlight: undefined,
      };
      let set = entriesByWorkspace.get(workspaceCwd);
      if (!set) {
        set = new Set();
        entriesByWorkspace.set(workspaceCwd, set);
      }
      set.add(entry);

      return () => {
        if (entry.state === 'settled') return Promise.resolve();
        if (entry.state === 'running') {
          return entry.inFlight ?? Promise.resolve();
        }
        return startEntry(entry);
      };
    },

    startPending() {
      for (const set of Array.from(entriesByWorkspace.values())) {
        for (const entry of Array.from(set)) {
          if (entry.state === 'pending') {
            void startEntry(entry);
          }
        }
      }
    },

    async drainWorkspace(workspaceCwd, generationGuard) {
      const set = entriesByWorkspace.get(workspaceCwd);
      if (!set) return;
      const matching = Array.from(set).filter(
        (e) => e.generationGuard === generationGuard,
      );
      await drainEntries(matching);
    },

    async drainAll() {
      const all: TrackedRecoveryEntry[] = [];
      for (const set of entriesByWorkspace.values()) {
        for (const entry of set) {
          all.push(entry);
        }
      }
      await drainEntries(all);
    },
  };
}

async function createBranchRecoverySessionService(
  runtime: WorkspaceRuntime,
  worktreeRoot?: string,
): Promise<SessionService> {
  const { SessionService } = await import(
    '@qwen-code/qwen-code-core/services/sessionService.js'
  );
  return new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
  });
}

export function createBranchWorktreeRecoveryScheduler(
  tracker: BranchWorktreeRecoveryTracker,
  warn: (message: string, fields?: Record<string, unknown>) => void,
): (
  workspaceCwd: string,
  runtime: WorkspaceRuntime,
  bridge: AcpSessionBridge,
  generationGuard: WorkspaceGenerationGuard,
) => void {
  return (workspaceCwd, runtime, bridge, generationGuard) => {
    runtime.waitForBranchWorktreeRecovery = tracker.schedule({
      workspaceCwd,
      generationGuard,
      run: (assertOpen) =>
        runBranchWorktreeRecoveryPass({
          runtime,
          bridge,
          assertOpen,
          createSessionService: createBranchRecoverySessionService,
          warn,
        }),
    });
  };
}

function bridgeHasLiveSessionWithin(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  worktreePath: string,
): boolean {
  const sessions = bridge.listWorkspaceSessions(workspaceCwd);
  let canonicalWorktreePath: string;
  try {
    canonicalWorktreePath = realpathSync.native(path.resolve(worktreePath));
  } catch (error) {
    // Missing candidates still need the downstream Git/journal finalization.
    if (
      error instanceof Error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return false;
    }
    return true;
  }
  return sessions.some((session) => {
    try {
      return isWithinRoot(
        realpathSync.native(
          path.resolve(
            bridge.getSessionExecutionSnapshot(session.sessionId).effectiveCwd,
          ),
        ),
        canonicalWorktreePath,
      );
    } catch {
      return true;
    }
  });
}

export async function runBranchWorktreeRecoveryPass(args: {
  runtime: WorkspaceRuntime;
  bridge: AcpSessionBridge;
  assertOpen: () => void;
  createSessionService: (
    runtime: WorkspaceRuntime,
    worktreeRoot?: string,
  ) => Promise<SessionService>;
  warn: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<void> {
  const { runtime, bridge, assertOpen, createSessionService, warn } = args;
  assertOpen();
  const [
    { resolveRuntimeWorktreeRootSetting },
    { recoverBranchWorktreePreparations },
  ] = await Promise.all([
    import('./server/worktree-root.js'),
    import('./branch-worktree-preparation.js'),
  ]);
  assertOpen();
  const recoveryWorktreeRoot = resolveRuntimeWorktreeRootSetting(runtime);
  const sessionService = await createSessionService(
    runtime,
    recoveryWorktreeRoot,
  );
  assertOpen();
  await recoverBranchWorktreePreparations({
    workspaceCwd: runtime.workspaceCwd,
    sessionService,
    worktreeRoot: recoveryWorktreeRoot,
    assertGenerationOpen: assertOpen,
    isWorktreeOccupied: (worktreePath) =>
      bridgeHasLiveSessionWithin(bridge, runtime.workspaceCwd, worktreePath),
    warn,
  });
}
