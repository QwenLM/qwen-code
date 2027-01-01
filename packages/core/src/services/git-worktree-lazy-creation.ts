/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runGitWithFilterNeutralization } from '../utils/git-safe-exec.js';
import {
  initializeLazyCheckout,
  planLazyCheckout,
  type LazyPlan,
} from './lazy-worktree.js';

export interface LazyWorktreeCreation {
  readonly lazy: LazyPlan | undefined;
  worktreeAddArgs(
    worktreePath: string,
    base: string,
    branchName: string,
  ): string[];
  initializeCheckout(worktreePath: string, base: string): Promise<void>;
  decisionCode(): string;
}

export async function prepareLazyWorktreeCreation({
  requested,
  detached,
  defaultRoot,
  symlinkDirectoryCount,
  hasDirtyStateSource,
  sourceRepoPath,
  base,
}: {
  requested: boolean;
  detached: boolean;
  defaultRoot: boolean;
  symlinkDirectoryCount: number;
  hasDirtyStateSource: boolean;
  sourceRepoPath: string;
  base: string;
}): Promise<LazyWorktreeCreation> {
  const plan =
    requested &&
    detached &&
    defaultRoot &&
    symlinkDirectoryCount === 0 &&
    !hasDirtyStateSource
      ? await planLazyCheckout(sourceRepoPath, base)
      : undefined;
  const lazy = typeof plan === 'object' ? plan : undefined;
  return {
    lazy,
    worktreeAddArgs(worktreePath, baseCommit, branchName) {
      return detached
        ? [
            'worktree',
            'add',
            '--detach',
            ...(lazy ? ['--no-checkout'] : []),
            worktreePath,
            baseCommit,
          ]
        : ['worktree', 'add', '-b', branchName, worktreePath, baseCommit];
    },
    async initializeCheckout(worktreePath, baseCommit) {
      if (lazy) {
        await initializeLazyCheckout(worktreePath, baseCommit, lazy);
      }
    },
    decisionCode() {
      if (!requested) return 'eager:unsupported-options';
      return lazy
        ? lazy.huskyRoot
          ? 'deferred:idle-husky'
          : 'deferred:eligible'
        : `eager:${plan ?? 'unsupported-options'}`;
    },
  };
}

export async function prepareAndAddWorktree({
  requested,
  detached,
  defaultRoot,
  symlinkDirectoryCount,
  hasDirtyStateSource,
  sourceRepoPath,
  base,
  worktreePath,
  branchName,
  signal,
  rawAdd,
  onBeforeAdd,
  onAdded,
}: {
  requested: boolean;
  detached: boolean;
  defaultRoot: boolean;
  symlinkDirectoryCount: number;
  hasDirtyStateSource: boolean;
  sourceRepoPath: string;
  base: string;
  worktreePath: string;
  branchName: string;
  signal?: AbortSignal;
  rawAdd: (args: string[]) => Promise<unknown>;
  onBeforeAdd: () => void;
  onAdded?: () => void;
}): Promise<LazyWorktreeCreation> {
  const lazyCheckout = await prepareLazyWorktreeCreation({
    requested,
    detached,
    defaultRoot,
    symlinkDirectoryCount,
    hasDirtyStateSource,
    sourceRepoPath,
    base,
  });
  signal?.throwIfAborted();
  onBeforeAdd();
  const worktreeAddArgs = lazyCheckout.worktreeAddArgs(
    worktreePath,
    base,
    branchName,
  );
  if (lazyCheckout.lazy) {
    await runGitWithFilterNeutralization(sourceRepoPath, worktreeAddArgs);
  } else {
    await rawAdd(worktreeAddArgs);
  }
  onAdded?.();
  await lazyCheckout.initializeCheckout(worktreePath, base);
  return lazyCheckout;
}
