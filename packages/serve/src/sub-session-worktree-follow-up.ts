/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BridgeRestoredSession,
  BridgeSession,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { WorktreeSession } from '@qwen-code/qwen-code-core';

export type RestoreColdWorktreeSession = (input: {
  sessionId: string;
  workspaceCwd: string;
}) => Promise<BridgeRestoredSession>;

function formatWorktreeSupersededRefusal(
  sessionId: string,
  replacementSessionId?: string,
): string {
  return (
    `Session ${sessionId} was superseded by a worktree reset; send the ` +
    `follow-up to the replacement session${
      replacementSessionId ? ` ${replacementSessionId}` : ''
    } instead. The follow-up was not sent to the main workspace.`
  );
}

function formatWorktreeRetainedRefusal(sessionId: string): string {
  return (
    `Session ${sessionId} has a retained worktree snapshot. Restore it with ` +
    `POST /session/${sessionId}/worktree-restore before sending a follow-up; ` +
    'it was not recreated automatically. The follow-up was not sent to the main workspace.'
  );
}

function describeFollowUpRestoreFailure(
  error: unknown,
  sessionId: string,
): string {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  const replacement = (
    error as { replacementSessionId?: unknown } | null | undefined
  )?.replacementSessionId;
  const notSent = 'The follow-up was not sent to the main workspace.';
  switch (name) {
    case 'SessionArchivedError':
      return `Session ${sessionId} is archived. Unarchive it before sending a follow-up.`;
    case 'SessionConflictError':
      return `Session ${sessionId} exists in both active and archived storage. Resolve the conflict before sending a follow-up.`;
    case 'SessionArchivingError':
      return `Session ${sessionId} is being archived or unarchived. Retry the follow-up once that completes.`;
    case 'SessionNotFoundError':
      return `The destination session ${sessionId} is no longer available. It may have been deleted or archived; it was not recreated.`;
    case 'WorktreeSessionSupersededError':
      return formatWorktreeSupersededRefusal(
        sessionId,
        typeof replacement === 'string' ? replacement : undefined,
      );
    case 'WorktreeRestoreUnavailableError':
      return formatWorktreeRetainedRefusal(sessionId);
    case 'WorktreeMarkerMissingError':
      return `The worktree ownership marker for session ${sessionId} is missing. Reset the task to recreate the marker before sending a follow-up. ${notSent}`;
    case 'WorktreeResetInterruptedError':
      return `A previous worktree reset for session ${sessionId} was interrupted. Retry the reset against the superseded session to finish or roll it back. ${notSent}`;
    case 'RequestedSessionIdAdmissionError':
      return `${message} Retry once the other operation finishes.`;
    case 'InvalidWorktreeRootError':
      return `The workspace worktree.root setting is invalid (${message}). Fix it before sending a follow-up. ${notSent}`;
    // Upstream typed these integrity failures (#20692); match the stable
    // error name rather than the message text, which now embeds the session
    // id and a safe path.
    case 'WorktreeCheckoutMissingError':
      return `The destination worktree checkout is missing or inaccessible. It was not recreated; restore the checkout or open the destination session, then retry. ${notSent}`;
    case 'WorktreeMarkerInvalidError':
      return `The destination worktree ownership marker is invalid or belongs to another session. Inspect or reset the destination worktree before retrying. ${notSent}`;
    case 'WorktreeSidecarInvalidError':
      return `The destination worktree state is missing or invalid. Open the destination session or inspect its worktree sidecar, then retry. ${notSent}`;
    case 'WorktreeSidecarForeignWorkspaceError':
      return `The destination worktree belongs to another workspace. Open the destination session in that workspace, then retry. ${notSent}`;
    case 'WorktreeSidecarMissingError':
      return `The destination worktree workspace directory is missing or inaccessible. Restore the workspace or open the destination session, then retry. ${notSent}`;
    case 'WorktreeSidecarPathInvalidError':
      return `The destination worktree path is outside the allowed worktree roots. Fix the sidecar or worktree.root setting before retrying. ${notSent}`;
    default:
      break;
  }
  switch (message) {
    case 'Worktree checkout is missing or inaccessible':
      return `The destination worktree checkout is missing or inaccessible. It was not recreated; restore the checkout or open the destination session, then retry. ${notSent}`;
    case 'Worktree marker ownership is invalid':
      return `The destination worktree ownership marker is invalid or belongs to another session. Inspect or reset the destination worktree before retrying. ${notSent}`;
    case 'Worktree sidecar is missing or invalid':
      return `The destination worktree state is missing or invalid. Open the destination session or inspect its worktree sidecar, then retry. ${notSent}`;
    case 'Worktree sidecar changed during restore':
      return `The destination worktree state changed during restore. Retry the follow-up. ${notSent}`;
    case 'Worktree sidecar belongs to another workspace':
      return `The destination worktree belongs to another workspace. Open the destination session in that workspace, then retry. ${notSent}`;
    case 'Worktree sidecar workspace is missing or inaccessible':
      return `The destination worktree workspace directory is missing or inaccessible. Restore the workspace or open the destination session, then retry. ${notSent}`;
    case 'Worktree sidecar path failed containment':
      return `The destination worktree path is outside the allowed worktree roots. Fix the sidecar or worktree.root setting before retrying. ${notSent}`;
    case 'Worktree relocation was rejected':
    case 'Active session is outside its worktree':
      return `The destination session could not be relocated into its worktree. Open the destination session and retry. ${notSent}`;
    default:
      return `Could not restore the destination worktree session: ${message}. ${notSent}`;
  }
}

/**
 * Refuses unsafe cold worktree targets, then restores through the injected
 * normal restore pipeline. Returns only a session already restored in the
 * original workspace; failures leave any cleanup to the restore pipeline.
 */
export async function restoreColdWorktreeFollowUp(input: {
  sessionId: string;
  boundWorkspace: string;
  sidecars: readonly WorktreeSession[];
  isTrusted: boolean;
  restore: RestoreColdWorktreeSession | undefined;
}): Promise<BridgeSession> {
  if (
    new Set(input.sidecars.map((sidecar) => sidecar.worktreePath)).size !== 1
  ) {
    throw new Error(
      'The destination worktree state is ambiguous: its sidecar entries name different worktrees. Open the destination session to resolve it before retrying.',
    );
  }
  for (const sidecar of input.sidecars) {
    if (sidecar.supersededBy !== undefined) {
      throw new Error(
        formatWorktreeSupersededRefusal(input.sessionId, sidecar.supersededBy),
      );
    }
    if (sidecar.worktreeRemoved !== undefined) {
      throw new Error(formatWorktreeRetainedRefusal(input.sessionId));
    }
  }
  if (!input.isTrusted) {
    throw new Error(
      'The destination workspace is not trusted, so its worktree session cannot be restored for a follow-up. Trust the workspace, then retry or open the destination session.',
    );
  }
  if (!input.restore) {
    throw new Error(
      'Open the destination worktree session before sending a follow-up.',
    );
  }
  try {
    return await input.restore({
      sessionId: input.sessionId,
      workspaceCwd: input.boundWorkspace,
    });
  } catch (error) {
    throw new Error(describeFollowUpRestoreFailure(error, input.sessionId));
  }
}
