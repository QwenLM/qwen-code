/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export class WorktreeRetentionFlushError extends AggregateError {
  constructor(errors: readonly unknown[]) {
    super(
      errors,
      'Worktree retention ownership capture is incomplete after shutdown',
    );
    this.name = 'WorktreeRetentionFlushError';
  }
}

export function isWorktreeRetentionFlushError(error: unknown): boolean {
  return (
    error instanceof WorktreeRetentionFlushError ||
    (error instanceof AggregateError &&
      error.errors.some(isWorktreeRetentionFlushError))
  );
}
