/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBranchWorktreeRecoveryPass } from './branch-worktree-recovery-tracker.js';
import * as branchPreparation from './branch-worktree-preparation.js';
import {
  createWorkspaceGenerationGuard,
  WorkspaceGenerationClosedError,
} from './workspace-registry.js';

const importHold = vi.hoisted(() => {
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { markEntered, entered, release, gate, importAttempts: 0 };
});

vi.mock('./server/worktree-root.js', async (importOriginal) => {
  importHold.importAttempts += 1;
  importHold.markEntered();
  await importHold.gate;
  return await importOriginal<typeof import('./server/worktree-root.js')>();
});

describe('recovery import generation boundary', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not start dynamic imports when generation is already closed', async () => {
    const attemptsBefore = importHold.importAttempts;
    const guard = createWorkspaceGenerationGuard();
    guard.close();
    const createSessionService = vi.fn(async () => ({}));
    const recover = vi
      .spyOn(branchPreparation, 'recoverBranchWorktreePreparations')
      .mockImplementation(async () => {});
    const promise = runBranchWorktreeRecoveryPass({
      runtime: {
        workspaceCwd: '/tmp/recovery-boundary',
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
    await Promise.race([
      promise.catch(() => false),
      importHold.entered.then(() => true),
    ]);
    if (importHold.importAttempts > attemptsBefore) importHold.release();
    await expect(promise).rejects.toThrow(WorkspaceGenerationClosedError);
    expect(importHold.importAttempts).toBe(attemptsBefore);
    expect(createSessionService).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'checks generation before module use (closed=%s)',
    async (closed) => {
      const guard = createWorkspaceGenerationGuard();
      const createSessionService = vi.fn(async () => ({}));
      const recover = vi
        .spyOn(branchPreparation, 'recoverBranchWorktreePreparations')
        .mockImplementation(async () => {});
      const promise = runBranchWorktreeRecoveryPass({
        runtime: {
          workspaceCwd: '/tmp/recovery-boundary',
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

      await importHold.entered;
      if (closed) guard.close();
      importHold.release();
      if (closed) {
        await expect(promise).rejects.toThrow(WorkspaceGenerationClosedError);
        expect(createSessionService).not.toHaveBeenCalled();
        expect(recover).not.toHaveBeenCalled();
      } else {
        await promise;
        expect(createSessionService).toHaveBeenCalledTimes(1);
        expect(recover).toHaveBeenCalledTimes(1);
      }
    },
  );
});
