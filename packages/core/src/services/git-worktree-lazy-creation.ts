/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
