/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
} from '../methods.js';

/** What the daemon asks of the child, about a live session. */
export interface ArtifactsRequests {
  /**
   * Writes to the transcript what the daemon keeps about the session's
   * artifacts. Loading the session gives it back, as a snapshot.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist]: {
    params: SessionArtifactsPersistParams;
    result: SessionArtifactsPersistResult;
  };
}

export interface ArtifactsNotifications {
  /**
   * A hook on a tool call named artifacts that the updates of the call do not
   * have, as for a call that an MCP app made.
   */
  [CHILD_NOTIFICATIONS.artifactEvent]: { params: SessionArtifactEvent };
}

export type SessionArtifactsPersistParams = {
  sessionId: string;
} & (
  | { kind: 'event'; payload: SessionArtifactEventRecordPayload }
  | { kind: 'snapshot'; payload: SessionArtifactSnapshotRecordPayload }
);

export interface SessionArtifactsPersistResult {
  sessionId: string;
  /** Anything else is an error instead. */
  persisted: true;
  kind: 'event' | 'snapshot';
}

/** What changed. At most 800 changes. */
export interface SessionArtifactEventRecordPayload {
  /** The version of the format, which is the one in the transcript. */
  v: 2;
  sessionId: string;
  sequence: number;
  recordedAt: string;
  changes: SessionArtifactPersistedChange[];
  /** How many artifacts the session has after this event. */
  artifactCount?: number;
}

/** All there is, in place of the events before it. At most 500 artifacts. */
export interface SessionArtifactSnapshotRecordPayload {
  v: 2;
  sessionId: string;
  sequence: number;
  recordedAt: string;
  artifacts: PersistedSessionArtifact[];
  tombstonedIds?: string[];
  stickyEphemeralIds?: string[];
  markerArtifacts?: PersistedSessionArtifact[];
}

export interface SessionArtifactPersistedChange {
  action: 'created' | 'updated' | 'removed';
  artifactId: string;
  // The producer of a live registration can differ from the card's owner.
  workspaceContentRegisteredBy?: PersistedSessionArtifactSource | 'import';
  artifact?: PersistedSessionArtifact;
  reason?: 'explicit' | 'eviction' | 'unpin_to_ephemeral';
}

export type PersistedSessionArtifactSource = 'tool' | 'hook' | 'client';

export interface PersistedSessionArtifact {
  id: string;
  kind: ToolArtifactKind;
  storage: ToolArtifactStorage;
  source: PersistedSessionArtifactSource;
  status: 'available' | 'missing' | 'changed';
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  retention: 'ephemeral' | 'restorable' | 'pinned';
  clientRetained: boolean;
  createdAt: string;
  updatedAt: string;
  persistedAt?: string;
  expiresAt?: string;
  contentRef?: SessionArtifactContentRef;
  turnId?: string;
  revision?: number;
  turnAttributions?: SessionArtifactTurnAttribution[];
  toolCallId?: string;
  toolName?: string;
  hookEventName?: string;
  clientId?: string;
}

export interface SessionArtifactContentRef {
  kind: 'managed_copy';
  contentId: string;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
}

export interface SessionArtifactTurnAttribution {
  turnId: string;
  action: 'created' | 'updated' | 'referenced' | 'removed';
  revision: number;
  updatedAt: string;
  toolCallId?: string;
  toolName?: string;
  source?: PersistedSessionArtifactSource;
  hookEventName?: string;
}

export interface SessionArtifactEvent {
  v: 1;
  sessionId: string;
  source: 'hook';
  hookEventName: 'PostToolUse' | 'PostToolUseFailure';
  toolName?: string;
  toolCallId?: string;
  /** The daemon's id of the turn. */
  daemonPromptId?: string;
  /** The child's own id of the turn, for want of the daemon's. */
  promptId?: string;
  artifacts: ToolArtifact[];
}

export type ToolArtifactKind =
  | 'file'
  | 'link'
  | 'html'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'notebook'
  | 'document'
  | 'other';

export type ToolArtifactStorage =
  | 'workspace'
  | 'external_url'
  | 'managed'
  | 'published';

export interface ToolArtifact {
  kind?: ToolArtifactKind;
  storage?: ToolArtifactStorage;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  /** Only refresh an artifact the session already has; never create one. */
  updateOnly?: boolean;
}
