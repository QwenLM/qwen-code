/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Fields accepted by `POST /session/:id/resume`. Resume restores the full
 * journal without history replay, so the load-only replay fields are not
 * part of this request — the daemon neither uses nor validates them there.
 */
export interface ResumeSessionRequest {
  /**
   * Workspace path the daemon must have registered. Omit to let the daemon use
   * its advertised primary workspace, mirroring `createOrAttachSession`.
   */
  workspaceCwd?: string;
  approvalMode?: string;
  /** Restore-time attribution for legacy/unattributed sessions. */
  sourceType?: string;
  /** Optional source-specific identifier. Requires `sourceType`. */
  sourceId?: string;
  /**
   * The generation the workspace's `GET /capabilities` entry listed. The
   * daemon refuses with `workspace_changed` once it no longer matches.
   */
  workspaceGeneration?: string;
  /**
   * Client-side deadline for this restore request. `0` disables the client
   * timer and relies on the daemon's own restore deadline.
   */
  timeoutMs?: number;
  /** Aborts the restore and, for load, replay attachment hydration. */
  signal?: AbortSignal;
}

/**
 * Fields accepted by `POST /session/:id/load`: the shared restore fields
 * plus the replay-shaping fields below, which only load consumes.
 */
export interface RestoreSessionRequest extends ResumeSessionRequest {
  /** Latest persisted records to include in the initial load replay. */
  historyPageSize?: number;
  /** Load-only live-turn replay projection. Omit for the complete journal. */
  liveReplayMode?: 'full' | 'summary';
  /** Load-only response projection for durable replay; defaults to full. */
  compactedReplayMode?: 'full' | 'summary';
}

export interface WorktreeRestoreProgress {
  stage:
    | 'preparing'
    | 'checkout'
    | 'scanning'
    | 'extracting'
    | 'links'
    | 'verifying'
    | 'loading';
  percent?: number;
}

/** Worktree restore does not check a workspace generation. */
export type RestoreWorktreeSessionRequest = Omit<
  RestoreSessionRequest,
  'workspaceGeneration'
> & {
  /** Best-effort progress when a workspace cwd is supplied. */
  onProgress?: (progress: WorktreeRestoreProgress) => void;
};
