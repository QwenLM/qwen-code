/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  WebShellSessionArtifact,
  WebShellLinkedSourceArtifact,
} from './session-artifact-contract';

export function buildLinkedSourcesByArtifactId(
  artifacts: readonly WebShellSessionArtifact[],
  artifactsByTurn: ReadonlyMap<string, readonly WebShellSessionArtifact[]>,
): ReadonlyMap<string, WebShellLinkedSourceArtifact | undefined> {
  const next = new Map<string, WebShellLinkedSourceArtifact | undefined>(
    artifacts.map((artifact) => [artifact.id, undefined]),
  );
  for (const turnArtifacts of artifactsByTurn.values()) {
    for (const artifact of turnArtifacts) {
      if (artifact.linkedSource || !next.has(artifact.id)) {
        next.set(artifact.id, artifact.linkedSource);
      }
    }
  }
  return next;
}
