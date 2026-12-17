/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { WorktreeSession } from '@qwen-code/qwen-code-core';
import {
  WorktreeCheckoutMissingError,
  WorktreeMarkerInvalidError,
  WorktreeSidecarForeignWorkspaceError,
  WorktreeSidecarInvalidError,
  WorktreeSidecarMissingError,
  WorktreeSidecarPathInvalidError,
} from './server/worktree-restore-errors.js';
import { restoreColdWorktreeFollowUp } from './sub-session-worktree-follow-up.js';

const sessionId = '11111111-1111-4111-8111-111111111111';
const sidecar = {
  worktreePath: '/repo/.qwen/worktrees/task',
} as WorktreeSession;

function followUpWithRestoreError(error: Error): Promise<unknown> {
  return restoreColdWorktreeFollowUp({
    sessionId,
    boundWorkspace: '/repo',
    sidecars: [sidecar],
    isTrusted: true,
    restore: () => Promise.reject(error),
  });
}

describe('restoreColdWorktreeFollowUp typed integrity refusal mapping', () => {
  it.each([
    [
      new WorktreeCheckoutMissingError(sessionId),
      /destination worktree checkout is missing or inaccessible.*not sent to the main workspace/s,
    ],
    [
      new WorktreeMarkerInvalidError(sessionId),
      /ownership marker is invalid or belongs to another session.*not sent to the main workspace/s,
    ],
    [
      new WorktreeSidecarInvalidError(sessionId),
      /destination worktree state is missing or invalid.*not sent to the main workspace/s,
    ],
    [
      new WorktreeSidecarForeignWorkspaceError(sessionId),
      /belongs to another workspace.*not sent to the main workspace/s,
    ],
    [
      new WorktreeSidecarMissingError(sessionId),
      /workspace directory is missing or inaccessible.*not sent to the main workspace/s,
    ],
    [
      new WorktreeSidecarPathInvalidError(sessionId),
      /outside the allowed worktree roots.*not sent to the main workspace/s,
    ],
  ])('maps %s to an actionable refusal', async (error, pattern) => {
    await expect(followUpWithRestoreError(error)).rejects.toThrow(pattern);
  });

  it('keys on the stable error name, not the volatile message text', async () => {
    // Upstream may reword the integrity message again (it already embedded
    // the session id and a safe path once). The refusal mapping must survive
    // that because it switches on the error name, not the message.
    const reworded = new WorktreeCheckoutMissingError(sessionId);
    Object.defineProperty(reworded, 'message', {
      value: 'A future upstream wording that no longer matches the old text.',
    });
    await expect(followUpWithRestoreError(reworded)).rejects.toThrow(
      /destination worktree checkout is missing or inaccessible.*not sent to the main workspace/s,
    );
  });

  it.each([
    [
      new Error('legacy sidecar belongs to another workspace'),
      /destination worktree belongs to another workspace\. Open the destination session in that workspace, then retry\. The follow-up was not sent to the main workspace\./,
    ],
    [
      new Error('worktree sidecar path failed containment'),
      /destination worktree path is outside the allowed worktree roots\. Fix the sidecar or worktree\.root setting before retrying\. The follow-up was not sent to the main workspace\./,
    ],
  ])(
    'maps legacy plain error "%s" to an actionable refusal',
    async (error, pattern) => {
      await expect(followUpWithRestoreError(error)).rejects.toThrow(pattern);
    },
  );
});
