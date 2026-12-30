/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import type { ArtifactPanelTab } from './ArtifactPanel';
import { sourceVersion } from './artifact-source-context';
import type {
  WebShellSessionArtifact,
  WebShellLinkedSourceArtifact,
} from './session-artifact-contract';

export interface ArtifactTabLinkedSourceInput {
  artifactId: string;
  sourceSessionId?: string;
  linkedSource?: WebShellLinkedSourceArtifact;
}

export function resolveArtifactTabLinkedSource(
  tab: ArtifactTabLinkedSourceInput,
  currentSessionId: string | undefined,
  linkedSourcesByArtifactId:
    | ReadonlyMap<string, WebShellLinkedSourceArtifact | undefined>
    | undefined,
): WebShellLinkedSourceArtifact | undefined {
  if (
    (!tab.sourceSessionId || tab.sourceSessionId === currentSessionId) &&
    linkedSourcesByArtifactId?.has(tab.artifactId)
  ) {
    return linkedSourcesByArtifactId.get(tab.artifactId);
  }
  return tab.linkedSource;
}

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

export function usePaneArtifactsChange(
  sessionId: string | undefined,
  artifacts: readonly WebShellSessionArtifact[],
  byTurn: ReadonlyMap<string, readonly WebShellSessionArtifact[]>,
  onChange?: (id: string, rows: readonly WebShellSessionArtifact[]) => void,
) {
  useEffect(() => {
    if (!sessionId || !onChange) return;
    const links = buildLinkedSourcesByArtifactId(artifacts, byTurn);
    onChange(
      sessionId,
      artifacts.map((row) => {
        const linkedSource = links.get(row.id);
        return linkedSource ? { ...row, linkedSource } : row;
      }),
    );
  }, [artifacts, byTurn, onChange, sessionId]);
  useEffect(() => {
    if (sessionId && onChange) return () => onChange(sessionId, []);
  }, [onChange, sessionId]);
}

export function updatePaneArtifactSnapshots(
  current: Map<string, readonly WebShellSessionArtifact[]>,
  sessionId: string,
  rows: readonly WebShellSessionArtifact[],
) {
  const previous = current.get(sessionId) ?? [];
  // Events reparse metadata, so compare the projected source version by value.
  if (
    previous.length === rows.length &&
    previous.every((artifact, index) => {
      const row = rows[index];
      return (
        row?.id === artifact.id &&
        row.status === artifact.status &&
        row.updatedAt === artifact.updatedAt &&
        row.sizeBytes === artifact.sizeBytes &&
        row.title === artifact.title &&
        row.workspacePath === artifact.workspacePath &&
        sourceVersion(row.linkedSource) === sourceVersion(artifact.linkedSource)
      );
    })
  ) {
    return current;
  }
  const next = new Map(current);
  if (rows.length) next.set(sessionId, rows);
  else next.delete(sessionId);
  return next;
}

export function syncPaneArtifactTabs(
  tabs: ArtifactPanelTab[],
  panes: ReadonlyMap<string, readonly WebShellSessionArtifact[]>,
) {
  let changed = false;
  const next = tabs.map((tab) => {
    if (tab.kind !== 'artifact' || !tab.sourceSessionId) return tab;
    const row = panes
      .get(tab.sourceSessionId)
      ?.find((item) => item.id === tab.artifactId);
    if (!row || row.linkedSource === tab.linkedSource) return tab;
    changed = true;
    return { ...tab, linkedSource: row.linkedSource };
  });
  return changed ? next : tabs;
}
