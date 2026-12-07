/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A launch this session made that the daemon follows: a person's send from
 * its page, or the model's `create_sub_session` in `first-turn` mode or in
 * `sent` mode when the daemon reports it back.
 * Kept in daemon memory, so a daemon restart forgets it.
 */
export interface DaemonSessionSubSessionTaskStatus {
  kind: 'session';
  /** The completion's task id. */
  id: string;
  /** The session the message went to. */
  sessionId: string;
  workspaceCwd: string;
  label: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  /** A person sent it from the session page, not the session's model. */
  byPerson: boolean;
  /**
   * The target is waiting on a permission or a question. Absent from daemons
   * that predate it.
   */
  waitingForInput?: boolean;
  /**
   * The linked daemon it runs on, by the operator's link name. `sessionId`
   * and `workspaceCwd` are on that daemon, not this one. Listed only when
   * requested with `includeRemoteSubSessions`.
   */
  daemonLink?: string;
  workspaceId?: string;
  workspaceGeneration?: string;
  /** Contact with the linked daemon was lost, so the final status is unknown. */
  lostContact?: boolean;
}
