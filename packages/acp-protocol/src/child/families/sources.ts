/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CHILD_NOTIFICATIONS,
  SESSION_SOURCES_METHODS,
} from '../methods.js';

/**
 * What the daemon asks of the child, about the references that a live session
 * keeps: files, links and other sessions. Where the session itself came from
 * is in `lifecycle.ts`. No failure is an error, not even that of a request
 * with invalid params: the answer has a `sourceError` instead.
 */
export interface SourcesRequests {
  [SESSION_SOURCES_METHODS.list]: {
    params: { sessionId: string };
    result: SessionSourcesResult | SessionSourceFailure;
  };
  /** Adds the source, or changes the one that the session has at `locator`. */
  [SESSION_SOURCES_METHODS.upsert]: {
    params: { sessionId: string; input: SessionSourceInput };
    result: SessionSourceUpsertResult | SessionSourceFailure;
  };
  [SESSION_SOURCES_METHODS.remove]: {
    params: {
      sessionId: string;
      /** At most 200 characters. */
      sourceId: string;
    };
    result: SessionSourceRemoveResult | SessionSourceFailure;
  };
  /** Gives the sources of a session to a fork of it, which may be closed. */
  [SESSION_SOURCES_METHODS.copy]: {
    params: SessionSourcesCopyParams;
    result: SessionSourcesCopyResult | SessionSourceFailure;
  };
}

export interface SourcesNotifications {
  /** The sources of the session are others now. The daemon tells its clients. */
  [CHILD_NOTIFICATIONS.sourcesChanged]: {
    params: { sessionId: string; revision: number };
  };
}

export interface SessionSourceFailure {
  sourceError: {
    code:
      | 'invalid_source'
      | 'source_limit_reached'
      /** Any other failure as well. */
      | 'source_persistence_unavailable';
    message: string;
  };
}

export type SessionSourceLocator =
  | { type: 'workspace_file'; workspacePath: string }
  | { type: 'attachment'; attachmentId: string }
  | { type: 'url'; url: string }
  | { type: 'session'; scope: 'local'; workspaceCwd: string; sessionId: string }
  | {
      type: 'session';
      scope: 'remote';
      daemonLink: string;
      workspaceId: string;
      workspaceGeneration: string;
      sessionId: string;
    }
  | {
      type: 'session';
      scope: 'external';
      targetKey: string;
      sessionId: string;
    };

export interface SessionSourceInput {
  title: string;
  locator: SessionSourceLocator;
  description?: string;
  /** UTC receipt time for a delegation. Reuse the same value on retries. */
  acceptedAt?: string;
}

export interface SessionSource extends SessionSourceInput {
  id: string;
  kind: 'file' | 'link' | 'session';
  /** What `workspacePath` is relative to. */
  workspaceCwd?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionSourcesResult {
  /** Goes up with every change. */
  revision: number;
  /** The newest first. */
  sources: SessionSource[];
}

export interface SessionSourceUpsertResult {
  revision: number;
  source: SessionSource;
  change: 'created' | 'updated' | 'unchanged';
}

export interface SessionSourceRemoveResult {
  revision: number;
  /** False when the session has no such source. */
  removed: boolean;
}

export type SessionSourcesCopyParams = {
  sessionId: string;
  targetSessionId: string;
  /** The workspace of both sessions. */
  targetCwd: string;
  /** The attachments that the fork has too; sources on others stay behind. */
  attachmentIds: string[];
};

export interface SessionSourcesCopyResult {
  /** One for each source that was not copied. */
  warnings: string[];
}
