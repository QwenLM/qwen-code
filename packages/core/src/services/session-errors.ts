/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export class SessionStorageEntryError extends Error {
  override readonly name = 'SessionStorageEntryError';

  constructor(
    readonly sessionId: string,
    readonly reason:
      | 'non_regular'
      | 'foreign_project'
      | 'unknown_project'
      | 'ambiguous_project',
  ) {
    super(
      reason === 'non_regular'
        ? `Session storage entry for "${sessionId}" is not a regular file.`
        : reason === 'foreign_project'
          ? `Session "${sessionId}" belongs to a different workspace.`
          : `Session "${sessionId}" does not have unambiguous workspace ownership.`,
    );
  }
}

export type SessionMoveRefusal =
  | 'not_found'
  | 'unreadable_session'
  | 'archived'
  | 'worktree'
  | 'worktree_conflict'
  | 'worktree_occupied'
  | 'converted_legacy'
  | 'managed'
  | 'channel'
  | 'artifact_snapshot'
  | 'attachments'
  | 'scheduled_task'
  | 'cross_device'
  | 'subagent_conflict'
  | 'target_exists';

export class SessionMoveError extends Error {
  override readonly name = 'SessionMoveError';

  constructor(
    readonly sessionId: string,
    readonly reason: SessionMoveRefusal,
  ) {
    super(`Session "${sessionId}" cannot be moved: ${reason}.`);
  }
}

export class SessionTranscriptDurabilityError extends Error {
  override readonly name = 'SessionTranscriptDurabilityError';

  constructor(options: { cause: unknown }) {
    super('Session transcript deletion durability could not be confirmed.', {
      cause: options.cause,
    });
  }
}

export class SessionArtifactLibraryError extends Error {
  override readonly name = 'SessionArtifactLibraryError';

  constructor(
    readonly sessionId: string,
    readonly code:
      | 'session_transcript_corrupt'
      | 'artifact_mutation_requires_managed_authority',
    message: string,
  ) {
    super(message);
  }
}

export class SessionIdCaseConflictError extends Error {
  override readonly name = 'SessionIdCaseConflictError';

  // `candidateSessionId` is set only when one exact spelling was found
  // persisted in both active and archived states, so callers can re-check
  // the persisted spelling instead of the request-case id. `reason`
  // separates a genuinely conflicted pair from a single transcript whose
  // head is unreadable yet still occupies the id.
  constructor(
    readonly sessionId: string,
    readonly candidateSessionId?: string,
    readonly reason:
      | 'case_conflict'
      | 'unreadable_transcript' = 'case_conflict',
  ) {
    super(
      reason === 'unreadable_transcript'
        ? `Session "${candidateSessionId ?? sessionId}" is persisted but its transcript head is unreadable.`
        : candidateSessionId === undefined
          ? `Multiple persisted sessions match "${sessionId}" by case.`
          : `Session "${candidateSessionId}" is persisted in both active and archived states.`,
    );
  }
}
