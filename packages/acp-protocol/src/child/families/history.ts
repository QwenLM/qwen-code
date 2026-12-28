/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  SESSION_LOAD_UPDATES_METHOD,
} from '../methods.js';

/**
 * What the daemon asks of the child. The transcript and the turn index are
 * read from the saved session, which need not be live. Every other request is
 * about a live session, except that `loadUpdates` takes both.
 */
export interface HistoryRequests {
  /**
   * Refused with `-32002` when there is no such session. These errors have a
   * `data.errorKind` for the client: `invalid_transcript_cursor`,
   * `invalid_turn_anchor` and `invalid_transcript_limit` (all `-32602`);
   * `transcript_snapshot_unavailable` (`-32010`) when the file changed in a
   * way that the cursor or snapshot does not survive; `transcript_too_large`
   * (`-32011`) and `transcript_page_too_large` (`-32012`).
   */
  [SERVE_STATUS_EXT_METHODS.sessionTranscript]: {
    params: BridgeSessionTranscriptPageRequest & { cwd: string };
    result: SessionTranscriptPage;
  };
  /** The user's turns, for navigation. Fails like the transcript. */
  [SERVE_STATUS_EXT_METHODS.sessionTurnIndex]: {
    params: BridgeSessionTurnIndexPageRequest & { cwd: string };
    result: BridgeSessionTurnIndexPage;
  };
  /**
   * The parts of the history that can be deleted. A `data.errorKind` of
   * `session_message_deletion_unsupported` says that this session has none.
   */
  [SERVE_STATUS_EXT_METHODS.sessionMessageGroups]: {
    params: { sessionId: string };
    result: MessageGroupsSnapshot;
  };
  /**
   * Deletes the groups from the saved session and from what the model sees.
   * Refused with a `data.errorKind` of `session_busy`,
   * `invalid_message_groups`, `message_groups_conflict` when the history is no
   * longer that of `snapshot`, or `message_history_invalid`. With
   * `message_deletion_context_unavailable` the groups are gone from the saved
   * session, but the session has to be opened again; `data` then has the
   * fields of the result.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete]: {
    params: { sessionId: string } & DeleteMessageGroupsRequest;
    result: DeleteMessageGroupsResponse;
  };
  /** The turns that the session can go back to, oldest first. */
  [SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots]: {
    params: { sessionId: string };
    result: { snapshots: RewindSnapshotInfo[] };
  };
  /**
   * Takes the session back to before a turn. Refused with a `data.errorKind`
   * of `session_busy` or `invalid_rewind_target`.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionRewind]: {
    params: SessionRewindParams;
    result: SessionRewindResult;
  };
  /**
   * Saves a copy of the session under a new id and does not open it. Refused
   * with a `data.errorKind` of `session_busy`, `session_not_found` or
   * `branch_point_invalid`.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionBranch]: {
    params: SessionBranchParams;
    result: SessionBranchResult;
  };
  /** The whole history at once; empty when there is no such session. */
  [SESSION_LOAD_UPDATES_METHOD]: {
    params: { sessionId: string };
    result: SessionLoadUpdatesResult;
  };
}

export interface HistoryNotifications {
  /** From now on the session is not saved, or not completely. */
  [CHILD_NOTIFICATIONS.recordingDegraded]: { params: SessionRecordingDegraded };
}

/** At most one of `cursor`, `atRecordId`, `beforeRecordId` and `direction`. */
export type BridgeSessionTranscriptPageRequest = {
  sessionId: string;
  /** The `nextCursor` of the page before. */
  cursor?: string;
  /** Starts with this record. Needs `snapshot`. */
  atRecordId?: string;
  /**
   * From the turn index. Reads the history as it was then. Only with
   * `atRecordId` or `beforeRecordId`.
   */
  snapshot?: string;
  /** Ends before this record. */
  beforeRecordId?: string;
  /** Internal newest-page read used to refresh an attached session's UI. */
  direction?: 'backward';
  /** In records, 1 to 500. */
  limit?: number;
  /**
   * Flush the child recorder without reading or replaying transcript records.
   * Older children that do not recognize `flushOnly` ignore it and honor
   * `limit`/`direction`.
   */
  flushOnly?: boolean;
};

export interface SessionTranscriptPage {
  v: 1;
  sessionId: string;
  /** Oldest first, whichever way the pages go. */
  events: SessionTranscriptEvent[];
  /** The next page in the same direction. */
  nextCursor?: string;
  hasMore: boolean;
  /** When the session started and was last written to. */
  startTime?: string;
  lastUpdated?: string;
  /** The page is incomplete because reading it failed. */
  partial?: true;
  replayError?: string;
  /** With `atRecordId`: the record the page starts with. */
  targetRecordId?: string;
  /** With `atRecordId`: whether there is history before it. */
  hasOlder?: boolean;
}

export interface SessionTranscriptEvent {
  v: 1;
  type: 'session_update';
  data: SessionUpdate;
}

export type BridgeSessionTurnIndexPageRequest = {
  sessionId: string;
  /** From an earlier page. Without it the child takes a new one. */
  snapshot?: string;
  /** The first turn's ordinal; without it, the newest turns. */
  start?: number;
  /** In turns, 1 to 500. */
  limit?: number;
};

export interface BridgeSessionTurnIndexEntry {
  ordinal: number;
  /** Also the id of its record, for `atRecordId`. */
  turnId: string;
  kind: 'prompt' | 'realtime' | 'scheduled';
  /** The daemon's id of the prompt. */
  promptId?: string;
  /** The child's own id of the prompt. */
  historyPromptId?: string;
  timestamp?: string;
  /** The start of the prompt. */
  label: string;
  /** The start of the answer. */
  detail?: string;
}

export interface BridgeSessionTurnIndexPage {
  v: 1;
  sessionId: string;
  snapshot: string;
  totalTurns: number;
  /** The first ordinal in `turns`. */
  start: number;
  turns: BridgeSessionTurnIndexEntry[];
  startTime?: string;
  lastUpdated?: string;
}

export interface MessageGroupsSnapshot {
  snapshot: string;
  groups: Array<{
    id: string;
    promptId?: string;
    promptIds?: string[];
    recordIds: string[];
  }>;
}

export interface DeleteMessageGroupsRequest {
  snapshot: string;
  groupIds: string[];
}

export interface DeleteMessageGroupsResponse {
  deletedGroupIds: string[];
  deletedPromptIds: string[];
}

export interface RewindSnapshotInfo {
  /** The child's own id of the prompt, for `SessionRewindParams`. */
  promptId: string;
  /** The daemon's id of it. The daemon does not rewind to a turn without. */
  daemonPromptId?: string;
  turnIndex: number;
  timestamp: string;
  /** What has changed in the files since before the turn. */
  diffStats: { filesChanged: number; insertions: number; deletions: number };
}

export type SessionRewindParams = {
  sessionId: string;
  /** The first turn to go, as `RewindSnapshotInfo` names it. */
  promptId: string;
  /** Whether to take back what changed in the files too. */
  rewindFiles: boolean;
};

export interface SessionRewindResult {
  targetTurnIndex: number;
  filesChanged: string[];
  filesFailed: string[];
  /**
   * The session's artifacts after the rewind, as the session file keeps them.
   * Without it the daemon leaves its own list alone.
   */
  artifactSnapshot?: unknown;
  /** Why there is no `artifactSnapshot`. */
  artifactSnapshotUnavailable?: string;
}

export type SessionBranchParams = {
  sessionId: string;
  cwd: string;
  /** The child makes the title from it, or from the session's own. */
  name?: string;
  /**
   * Copies only up to here. The `checkpointUuid` that the result of a prompt
   * has under `META_KEYS.branchPoint`.
   */
  atRecordId?: string;
  /** The new session's id, a UUID. The child has to use it. */
  targetSessionId?: string;
};

export interface SessionBranchResult {
  newSessionId: string;
  title?: string;
  /** Wins over `title`. */
  displayName?: string;
}

export interface SessionLoadUpdatesResult {
  updates: SessionUpdate[];
  startTime?: string;
  lastUpdated?: string;
  /** The updates stop early because reading them failed. */
  partial?: true;
  replayError?: string;
}

export type SessionRecordingDegraded = {
  v: 1;
  sessionId: string;
  reason: 'write_failed';
};
