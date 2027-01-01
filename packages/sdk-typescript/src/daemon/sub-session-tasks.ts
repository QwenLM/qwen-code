/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A launch this session made that the daemon follows: a person's send from
 * its page, or the model's `create_sub_session` in `first-turn` mode or in
 * `sent` mode when the daemon reports it back.
 * Persisted by the daemon across restarts; a launch still running when the
 * daemon stopped comes back as `interrupted`, not `failed`.
 */
export interface DaemonSessionSubSessionTaskStatus {
  kind: 'session';
  /** The completion's task id. */
  id: string;
  /** The session the message went to. */
  sessionId: string;
  workspaceCwd: string;
  label: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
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
   * Observation health of a running launch when its drain is degraded:
   * `'no-progress'` means no turn activity within the drain budget while the
   * execution may still be running; `'lost-contact'` means the event stream
   * dropped and the drain is retrying within its bound. Absent from daemons
   * that predate it and while tracking is healthy.
   */
  trackingStatus?: 'no-progress' | 'lost-contact';
  /**
   * The linked daemon it runs on, by the operator's link name. `sessionId`
   * and `workspaceCwd` are on that daemon, not this one. Listed only when
   * requested with `includeRemoteSubSessions`.
   */
  daemonLink?: string;
  workspaceId?: string;
  workspaceGeneration?: string;
  managedWorkspaceId?: string;
  managedWorkspaceDisplayName?: string;
  managedTurnId?: string;
  /**
   * Contact with the target was lost (linked daemon, local event stream, or a
   * first-turn observation timeout/incomplete stream/subscription failure), so
   * the final status is unknown.
   */
  lostContact?: boolean;
}
