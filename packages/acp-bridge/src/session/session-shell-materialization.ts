/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { materializeLazyWorktree } from '@qwen-code/qwen-code-core/services/lazy-worktree.js';

export async function materializeShellCwd(
  cwd: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await materializeLazyWorktree(cwd, signal);
    return !signal?.aborted;
  } catch (error) {
    if (signal?.aborted) return false;
    throw error;
  }
}
