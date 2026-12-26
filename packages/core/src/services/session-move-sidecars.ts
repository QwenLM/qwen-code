/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function cleanupWorktreeSidecarsAfterPublish(params: {
  sessionId: string;
  sourceSidecarPath: string;
  targetSidecarPath: string;
  hasRelocation: boolean;
  relocationHasWorktree: boolean;
  assertCleanupOwned: () => void;
  removeFileIfExists: (path: string) => void;
  warn: (message: string) => void;
}): void {
  if (params.hasRelocation) {
    try {
      params.assertCleanupOwned();
      params.removeFileIfExists(params.sourceSidecarPath);
    } catch (error) {
      params.warn(
        `moveSessions: failed to remove moved worktree sidecar for ${params.sessionId}: ${error}`,
      );
    }
  }
  if (!params.relocationHasWorktree) {
    try {
      params.assertCleanupOwned();
      params.removeFileIfExists(params.targetSidecarPath);
    } catch (error) {
      params.warn(
        `moveSessions: failed to remove stale target worktree sidecar for ${params.sessionId}: ${error}`,
      );
    }
  }
}
