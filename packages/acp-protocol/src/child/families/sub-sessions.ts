/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SERVE_CONTROL_EXT_METHODS } from '../methods.js';

/**
 * What the child asks of the daemon. Each request names the session that makes
 * it, and the daemon refuses one that the child does not have.
 */
export interface SubSessionsRequestsToDaemon {
  /**
   * Opens a session, or takes the one that `sessionId` names, and sends it a
   * prompt.
   */
  [SERVE_CONTROL_EXT_METHODS.createSubSession]: {
    params: CreateSubSessionParams;
    result: CreateSubSessionResult;
  };
  /** Which workspace a selector means, to ask for approval before using it. */
  [SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace]: {
    params: ResolveSubSessionWorkspaceParams;
    result: SubSessionWorkspaceBinding;
  };
  /** How the prompts are doing that the session sent to other sessions. */
  [SERVE_CONTROL_EXT_METHODS.querySubSessions]: {
    params: QuerySubSessionsParams;
    result: SubSessionQueryResult;
  };
  /** Ends a query that waits. An unknown `requestId` is no error. */
  [SERVE_CONTROL_EXT_METHODS.cancelSubSessionQuery]: {
    params: { callerSessionId: string; requestId: string };
    result: Record<string, never>;
  };
  /** Reads the history of a session of another workspace. */
  [SERVE_CONTROL_EXT_METHODS.sessionReference]: {
    params: SessionReferenceParams;
    result: SessionReferenceResult;
  };
  /**
   * Registers this session's watch of a pull request, or ends it. The daemon
   * refuses it unless the prompt is the one that runs.
   */
  [SERVE_CONTROL_EXT_METHODS.updateAutofixWatch]: {
    params: UpdateAutofixWatchParams;
    result: UpdateAutofixWatchResult;
  };
}

export type CreateSubSessionParams = {
  /**
   * The calling session's id. REQUIRED, and authenticated against the
   * connection's owned sessions before it reaches the host — it keys the
   * per-caller concurrency bucket and the depth-1 nesting gate, so a caller
   * that could omit it would face neither.
   */
  callerSessionId: string;
  /** Prompt to run in the sub-session. */
  prompt: string;
  /** When the request resolves: `'sent'` = as soon as the prompt is dispatched;
   * `'first-turn'` = after the sub-session's first turn completes (result
   * returned). Extensible — more criteria may be added later. */
  completion: 'sent' | 'first-turn';
  /**
   * Tell the caller when the prompt's turn ends, in a turn of its own. Only
   * with `'sent'`, and never set for scheduled-task runs. A launch that names
   * a `workspace` or a `sessionId` always does this.
   */
  notifyOnCompletion?: true;
  /**
   * From the approval of a plan. The daemon then takes everything else from
   * the approval, and requires the approved plan as the `prompt`.
   */
  planApprovalId?: string;
  isolation?: 'worktree';
  /** Stack the new worktree on another session's committed HEAD in the same
   * workspace. Requires `isolation: 'worktree'`; excludes `baseRef`. */
  baseSessionId?: string;
  /** Stack the new worktree on an existing Git ref in the same workspace.
   * Requires `isolation: 'worktree'`; excludes `baseSessionId`. */
  baseRef?: string;
  /** Read-only stack metadata for the session list; never orders execution.
   * Requires `isolation: 'worktree'`; `baseSessionId` is merged in. */
  dependsOnSessionIds?: string[];
  /** Optional model service id for the sub-session (falls back to default). */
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
  /** Optional named group for a scheduled-task run session. */
  groupId?: string;
  /**
   * Optional approval mode applied at spawn. Canonical `session/set_mode`
   * ids only; aliases such as `auto_edit` are rejected at the bridge.
   * Unattended scheduled-task fires pass an explicit mode so the child
   * does not inherit an ask-everything default nobody can answer.
   */
  approvalMode?: 'plan' | 'default' | 'auto-edit' | 'auto' | 'yolo';
  /** Optional display name for the sub-session in the session list. */
  name?: string;
  /**
   * Registered workspace (absolute path or id) to run the sub-session in.
   * Absent means the caller's workspace. Never set for scheduled-task runs.
   */
  workspace?: string;
  /** The one that the `workspace` resolved to. Required with it. */
  workspaceGeneration?: string;
  /** Stable across retries of one Managed delegation. */
  idempotencyKey?: string;
  /** A linked daemon to run it on; `workspace` names a workspace there. */
  daemon?: string;
  /** Revalidate YOLO because the calling tool skipped one-time approval. */
  requiresYolo?: true;
  /** Revalidate AUTO because the authorization was automatic, not human. */
  requiresAutoMode?: true;
  /**
   * An existing session in `workspace` to send the prompt to.
   * Never set for scheduled-task runs.
   */
  sessionId?: string;
  /** Optional immutable creator attribution for the fresh session. */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. */
  sourceId?: string;
};

export interface CreateSubSessionResult {
  sessionId: string;
  worktreePath?: string;
  /** Canonical workspace for the session link. */
  workspaceCwd?: string;
  /** What the first turn answered. Only for `'first-turn'`. */
  result?: string;
  stopReason?: string;
  /** Whether the parent lineage was durably written to the sub-session's
   * transcript. `false` = live-only (gone from the persisted list after a
   * daemon restart). Absent when the spawn carried no parent. */
  parentSessionPersisted?: boolean;
  /** The task id a `sent` completion will carry, when it is not `sessionId`:
   * one session can report several completions to the same caller. */
  taskId?: string;
  /** Managed Agent workspace ID when delegated to a same-instance Managed Workspace. */
  managedWorkspaceId?: string;
  /** Human-readable display name of the Managed Agent workspace when available. */
  managedWorkspaceDisplayName?: string;
  /** Managed Agent turn ID admitted for this delegation. */
  managedTurnId?: string;
}

export type ResolveSubSessionWorkspaceParams = {
  /** Existing Managed session whose approval mode will apply. */
  sessionId?: string;
  callerSessionId: string;
  workspace: string;
  daemon?: string;
};

export interface SubSessionWorkspaceBinding {
  workspaceId: string;
  workspaceCwd: string;
  /** Changes when the daemon starts the workspace's runtime anew. */
  workspaceGeneration: string;
  /** Whether it is the caller's own. */
  sameWorkspace: boolean;
  /** Managed Agent workspace ID when the destination is a Managed Workspace. */
  managedWorkspaceId?: string;
  /** Human-readable display name of the Managed Agent workspace when available. */
  managedWorkspaceDisplayName?: string;
  /** Effective non-escalating approval mode negotiated for a Managed target. */
  managedApprovalMode?: string;
}

/** Either all of `taskIds`, `mode` and `timeoutMs`, or none for a list. */
export type QuerySubSessionsParams = {
  callerSessionId: string;
  /** New for each query. The child cancels the query by it. */
  requestId: string;
  taskIds?: string[];
  mode?: 'all' | 'any';
  /** How long to wait for the tasks to end. 0 does not wait. */
  timeoutMs?: number;
};

export type SubSessionQueryResult = {
  tasks: SubSessionQueryTask[];
  /** Whether the time was up before the tasks ended. */
  timedOut: boolean;
};

/** Outcomes are only there when the query named the task and it has ended. */
export type SubSessionQueryTask = { taskId: string } & (
  | { status: 'unavailable'; unavailableReason: 'unknown' | 'ambiguous' }
  | (OutgoingSubSessionTaskState & Partial<SubSessionTaskOutcome>)
);

export type SubSessionTaskOutcome =
  | { result: string; delivery: SubSessionDeliverySummary }
  | {
      resultUnavailable: true;
      unavailableReason: SubSessionUnavailableReason;
      delivery: SubSessionDeliverySummary;
    };

export type OutgoingSubSessionStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type OutgoingSubSessionTrackingStatus = 'no-progress' | 'lost-contact';

export interface OutgoingSubSessionTaskState {
  sessionId: string;
  workspaceCwd: string;
  label: string;
  status: OutgoingSubSessionStatus;
  startTime: number;
  endTime?: number;
  /** The target is waiting on a permission or a question. */
  waitingForInput: boolean;
  /**
   * Observation health while `status` is running: `'no-progress'` means the
   * drain saw no turn activity for its budget but is still following the
   * active execution; `'lost-contact'` means the event stream dropped and
   * the drain is retrying within its bound. Absent while tracking is healthy
   * and from daemons that predate it.
   */
  trackingStatus?: OutgoingSubSessionTrackingStatus;
  /** The linked daemon it runs on; `sessionId` and `workspaceCwd` are there. */
  daemonLink?: string;
  workspaceId?: string;
  workspaceGeneration?: string;
  /** Managed Agent workspace ID when delegated to a same-instance Managed Workspace. */
  managedWorkspaceId?: string;
  /** Human-readable display name of the Managed Agent workspace when available. */
  managedWorkspaceDisplayName?: string;
  /** Managed Agent turn ID admitted for this delegation. */
  managedTurnId?: string;
  /** Contact with the target was lost, so the final status is unknown. */
  lostContact?: boolean;
}

export type SubSessionUnavailableReason =
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'lost_contact'
  | 'not_recorded'
  | 'evicted'
  | 'store_corrupt'
  | 'store_unreadable';

export interface SubSessionDeliveryPr {
  number: number;
  url: string;
  state?: 'open' | 'merged' | 'closed';
}

export interface SubSessionDeliverySummary {
  resultAvailable: boolean;
  pr?: SubSessionDeliveryPr;
  branch?: string;
  head?: string;
}

export type SessionReferenceParams = {
  callerSessionId: string;
  /** The prompt that is running. */
  promptId: string;
  /** The session to read, never the caller. */
  sessionId: string;
  /**
   * Without it the daemon only says whether the session can be read. The
   * child then asks for the pages with the one it was given.
   */
  workspaceGeneration?: string;
  /** The `nextCursor` of the page before. */
  cursor?: string;
};

/**
 * Without a `workspaceGeneration` in the request, the one to use. With it, a
 * page. Nothing at all when the session cannot be read or the prompt is over.
 */
export type SessionReferenceResult = {
  workspaceGeneration?: string;
} & Partial<SessionReferencePage>;

export type SessionReferencePage = {
  text: string;
  /** Whether it was cut to fit and may start in the middle of a message. */
  truncated: boolean;
  /** For the text before it, if there is any. */
  nextCursor?: string;
};

export type UpdateAutofixWatchParams = {
  callerSessionId: string;
  /** The prompt that is running. */
  promptId: string;
  action: 'register' | 'disable';
  /** At most 2048 characters. */
  prUrl: string;
  /** The id of the watch: 12 hexadecimal digits. */
  task: string;
  /** Whether the watch may act without asking first. */
  autonomous: boolean;
  /** Only with `disable`: also when the watch belongs to another session. */
  takeOver?: boolean;
};

export interface UpdateAutofixWatchResult {
  ok: true;
  task: string;
}
