/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorktreeRetentionController } from './worktree-retention.js';

/**
 * Stops one workspace's worktree retention controller and tracks the pending
 * stop so shutdown can drain it, removing the map entry only if it still holds
 * the controller this call stopped.
 */
export function createRetentionStopTracker(
  retentions: Map<string, WorktreeRetentionController>,
  retentionStops: Set<Promise<void>>,
  retentionStopFailures: Set<unknown>,
): (workspaceCwd: string) => Promise<void> | undefined {
  return (workspaceCwd) => {
    const controller = retentions.get(workspaceCwd);
    if (!controller) return undefined;
    const stopped = controller.stop();
    retentionStops.add(stopped);
    void stopped
      .finally(() => retentionStops.delete(stopped))
      .catch((error: unknown) => {
        retentionStopFailures.add(error);
      });
    const remove = () => {
      if (retentions.get(workspaceCwd) === controller) {
        retentions.delete(workspaceCwd);
      }
    };
    void stopped.then(remove, remove);
    return stopped;
  };
}
