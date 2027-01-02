/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The `create_sub_session` spawn contract, extracted from `config.ts` so the
 * daemon-only sub-session seam lives in its own module. Re-exported from
 * `config.ts` (and the package barrel) to keep every existing import path.
 */

export interface SubSessionRestrictions {
  depthLimited: boolean;
  standalone: boolean;
  recordingDisabled: boolean;
}

/** Request from the `create_sub_session` tool to spawn a fresh top-level
 * sub-session and run a prompt in it. */
export interface SubSessionSpawnRequest {
  prompt: string;
  /** Issued to exit_plan_mode by the daemon after explicit approval. */
  planApprovalId?: string;
  isolation?: 'worktree';
  /** Stack the new worktree on another session's committed HEAD in the same
   * workspace. Requires `isolation: 'worktree'`; excludes `baseRef`. */
  baseSessionId?: string;
  /** Stack the new worktree on an existing Git ref in the same workspace.
   * Requires `isolation: 'worktree'`; excludes `baseSessionId`. */
  baseRef?: string;
  /** Read-only stack metadata for the session list. Never orders execution.
   * Requires `isolation: 'worktree'`; `baseSessionId` is merged in. */
  dependsOnSessionIds?: string[];
  /** `'sent'` = resolve as soon as the prompt is dispatched; `'first-turn'` =
   * resolve after the sub-session's first turn finishes (result returned). */
  completion: 'sent' | 'first-turn';
  /** Tell the caller when the prompt's turn ends. Only with `'sent'`. */
  notifyOnCompletion?: true;
  /** Optional model service id for the sub-session. */
  model?: string;
  /** Optional reasoning effort for a new sub-session. */
  reasoningEffort?:
    | 'none'
    | 'default'
    | 'low'
    | 'medium'
    | 'high'
    | 'xhigh'
    | 'max';
  /** Optional display name for the sub-session in the session list. */
  name?: string;
  /** Registered workspace (absolute path or id) to run the sub-session in;
   * absent means the caller's workspace. */
  workspace?: string;
  workspaceGeneration?: string;
  /** Stable across retries of one Managed delegation. */
  idempotencyKey?: string;
  /** A linked daemon to run it on; `workspace` names a workspace there. */
  daemon?: string;
  /** The named workspace was selected under YOLO without one-time approval. */
  requiresYolo?: true;
  /** The authorization was automatic under AUTO and requires that mode still. */
  requiresAutoMode?: true;
  /** An existing session in `workspace` to send the prompt to. */
  sessionId?: string;
}

export interface SubSessionWorkspaceBinding {
  workspaceId: string;
  workspaceCwd: string;
  workspaceGeneration: string;
  /** Derived from launcher identity; used for approval, not launch authorization. */
  sameWorkspace: boolean;
  /** Managed Agent workspace ID when the destination is a Managed Workspace. */
  managedWorkspaceId?: string;
  /** Human-readable display name of the Managed Agent workspace when available. */
  managedWorkspaceDisplayName?: string;
  /** Effective non-escalating approval mode negotiated for a Managed target. */
  managedApprovalMode?: string;
}

export type SubSessionWorkspaceResolver = (
  workspace: string,
  daemon?: string,
  sessionId?: string,
) => Promise<SubSessionWorkspaceBinding>;

/** Result returned to the `create_sub_session` tool. `result` (the sub-session's
 * first-turn output) is present only for `completion: 'first-turn'`. */
export interface SubSessionSpawnResult {
  sessionId: string;
  taskId?: string;
  worktreePath?: string;
  /** Canonical workspace for the session link. */
  workspaceCwd?: string;
  result?: string;
  stopReason?: string;
  /** Whether the parent lineage was durably persisted to the sub-session's
   * transcript. `false` = live-only (the parent link disappears from the
   * persisted session list after a daemon restart). Absent when unknown. */
  parentSessionPersisted?: boolean;
  /** Managed Agent workspace ID when delegated to a same-instance Managed Workspace. */
  managedWorkspaceId?: string;
  /** Human-readable display name of the Managed Agent workspace when available. */
  managedWorkspaceDisplayName?: string;
  /** Managed Agent turn ID admitted for this delegation. */
  managedTurnId?: string;
}

/**
 * Injected capability that spawns a sub-session. Used by the `create_sub_session`
 * tool. Wired ONLY by the daemon/ACP session layer (`Session.ts` →
 * `this.client.extMethod`); absent in interactive TUI / headless (no bridge),
 * which is precisely the tool's daemon-only gate.
 */
export type SubSessionSpawner = (
  req: SubSessionSpawnRequest,
) => Promise<SubSessionSpawnResult>;
