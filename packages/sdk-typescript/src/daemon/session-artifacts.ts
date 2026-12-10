/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionArtifactSource,
  KnownDaemonSessionArtifactKind,
  KnownDaemonSessionArtifactRetention,
  KnownDaemonSessionArtifactStorage,
} from './types.js';

export type KnownDaemonSessionArtifactTurnAction =
  | 'created'
  | 'updated'
  | 'referenced'
  | 'removed';

export type DaemonSessionArtifactTurnAction =
  | KnownDaemonSessionArtifactTurnAction
  | (string & {});

export interface DaemonSessionArtifactTurnAttribution {
  turnId: string;
  action: DaemonSessionArtifactTurnAction;
  revision: number;
  updatedAt: string;
  toolCallId?: string;
  toolName?: string;
  source?: DaemonSessionArtifactSource;
  hookEventName?: string;
}

export interface DaemonSessionArtifactListFilter {
  turnId?: string;
  turnIds?: readonly string[];
}

export interface DaemonSessionArtifactInput {
  kind?: KnownDaemonSessionArtifactKind;
  storage?: Exclude<KnownDaemonSessionArtifactStorage, 'published'>;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  retention?: KnownDaemonSessionArtifactRetention;
  clientRetained?: boolean;
  turnId?: string;
}

export function buildSessionArtifactsPath(
  sessionId: string,
  filter?: DaemonSessionArtifactListFilter,
): string {
  const query = new URLSearchParams();
  if (filter?.turnId) {
    query.set('turnId', filter.turnId);
  }
  if (filter?.turnIds && filter.turnIds.length > 0) {
    query.set('turnIds', filter.turnIds.join(','));
  }
  const qs = query.toString();
  return `/session/${encodeURIComponent(sessionId)}/artifacts${qs ? `?${qs}` : ''}`;
}
