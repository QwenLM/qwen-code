/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeStderrLine } from '../internal/stderrLine.js';

export class SessionArtifactValidationError extends Error {
  readonly code = 'VALIDATION_FAILED';

  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'SessionArtifactValidationError';
  }
}

interface ArtifactPolicyCandidate {
  storage?: string;
  workspacePath?: string;
}

export function isArtifactAllowed(
  artifact: ArtifactPolicyCandidate,
  allowWorkspaceArtifacts: boolean,
): boolean {
  return (
    allowWorkspaceArtifacts ||
    (!artifact.workspacePath && artifact.storage !== 'workspace')
  );
}

export function assertArtifactAllowed(
  artifact: ArtifactPolicyCandidate,
  allowWorkspaceArtifacts: boolean,
): void {
  if (isArtifactAllowed(artifact, allowWorkspaceArtifacts)) return;
  const field =
    typeof artifact.workspacePath === 'string' && artifact.workspacePath.trim()
      ? 'workspacePath'
      : 'storage';
  throw new SessionArtifactValidationError(
    'Workspace artifacts are unavailable in private sessions',
    field,
  );
}

export function canPersistSnapshots(allowWorkspaceArtifacts: boolean): boolean {
  // A private store only sees part of the child's artifacts; writing its
  // filtered view back would replace the child's record and drop the rest.
  return allowWorkspaceArtifacts;
}

export function filterVisibleArtifacts<T extends ArtifactPolicyCandidate>(
  artifacts: T[],
  allowWorkspaceArtifacts: boolean,
): { artifacts: T[]; hiddenCount: number } {
  if (allowWorkspaceArtifacts) return { artifacts, hiddenCount: 0 };
  const visible = artifacts.filter((artifact) =>
    isArtifactAllowed(artifact, allowWorkspaceArtifacts),
  );
  return { artifacts: visible, hiddenCount: artifacts.length - visible.length };
}

export function logPrivateHidden(sessionId: string, count: number): void {
  if (count <= 0) return;
  writeStderrLine(
    `[artifacts] session=${sessionId} action=private_workspace_hidden count=${count}`,
  );
}
