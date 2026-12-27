/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { ArtifactPanelTab } from '../ArtifactPanel';

/**
 * Drops cached workspace artifact rows that a refreshed listing no longer
 * contains, so a deleted or renamed file stops previewing stale bytes.
 *
 * Only a hydrated daemon listing for the connected session establishes
 * absence: a custom provider owns its own listing, and a session still
 * catching up may not have replayed the row yet. Tabs holding inline preview
 * content stay renderable from it. Returns `extras` unchanged when nothing is
 * stale, so the state update can bail out.
 */
export function retireStaleWorkspaceArtifacts(
  extras: DaemonSessionArtifact[],
  listing: {
    tabs: readonly ArtifactPanelTab[];
    artifacts: readonly DaemonSessionArtifact[];
    hydrated: boolean;
    hasProvider: boolean;
    connected: boolean;
    sessionId: string | undefined;
  },
): DaemonSessionArtifact[] {
  const { tabs, artifacts, hydrated, hasProvider, connected, sessionId } =
    listing;
  if (!hydrated || hasProvider || !connected || !sessionId) return extras;
  const listed = new Set(artifacts.map((artifact) => artifact.id));
  const stale = new Set<string>();
  for (const tab of tabs) {
    if (
      tab.kind === 'artifact' &&
      tab.sourceSessionId === sessionId &&
      tab.previewContent === undefined &&
      !listed.has(tab.artifactId)
    ) {
      stale.add(tab.artifactId);
    }
  }
  if (stale.size === 0) return extras;
  const next = extras.filter(
    (item) => item.storage !== 'workspace' || !stale.has(item.id),
  );
  return next.length === extras.length ? extras : next;
}
