/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  WORKFLOW_ANCESTOR_TRUST_METHOD,
} from '../methods.js';
import type { STATUS_SCHEMA_VERSION } from './context-status.js';

/** What the daemon asks of the child, about a live session unless it says so. */
export interface TasksRequests {
  /** The background tasks and scheduled prompts that the session has. */
  [SERVE_STATUS_EXT_METHODS.sessionTasks]: {
    params: SessionTasksParams;
    result: SessionTasksResponseWithAnchor;
  };
  /** What a shell task is doing: its processes and the end of its output. */
  [SERVE_STATUS_EXT_METHODS.sessionTaskRuntime]: {
    params: SessionTaskRuntimeParams;
    result: ServeSessionTaskRuntimeStatus;
  };
  [SERVE_CONTROL_EXT_METHODS.sessionTaskCancel]: {
    params: SessionTaskCancelParams;
    result: SessionTaskCancelResult;
  };
  /**
   * When a session is loaded, its updates tell of the shells that ended with
   * an earlier child. The daemon says here that its client has seen that, if it
   * offered `RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY`. What the child did
   * not add to the history it otherwise tells again at the next load.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered]: {
    params: {
      sessionId: string;
      /** All of them when it is absent. */
      taskIds?: readonly string[];
    };
    result: {
      /** How many of them the child has noted now. */
      flushed: number;
    };
  };
  /** Fetches a finished video again whose download failed. */
  [SERVE_CONTROL_EXT_METHODS.retryVideoDownload]: {
    params: { sessionId: string; taskId: string };
    result: {
      /** False when there is no such task or it cannot be retried. */
      retried: boolean;
    };
  };
  [SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow]: {
    params: { sessionId: string; name: string };
    result: ServeSessionSavedWorkflowStatus;
  };
  /**
   * Refused with a `data.errorKind` of `workflow_invalid_params`, of
   * `workflow_args_unavailable` when the history lacks the `args` to start the
   * run again with, or of `workflow_run_live_elsewhere`.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction]: {
    params: SessionWorkflowTaskActionParams;
    result: SessionWorkflowTaskActionResult;
  };
  /** Turns Session Workflow on or off for every session, open or to come. */
  [SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow]: {
    params: { enabled: boolean };
    result: {
      enabled: boolean;
      /** How many live sessions this changed. */
      sessionsUpdated: number;
    };
  };
}

/** What the child asks of the daemon. */
export interface TasksRequestsToDaemon {
  /**
   * Creates a durable task that prompts this session. The daemon refuses it
   * unless the prompt is the one that runs, and in a session that was itself
   * created by a task or for another session. A `data.errorKind` and
   * `data.hint` say what is wrong with the task.
   */
  [SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask]: {
    params: CurrentSessionScheduledTaskCreateParams;
    result: CurrentSessionScheduledTaskCreateResult;
  };
  /**
   * Creates an unbound durable scheduled task in the caller session's
   * workspace, managed and triggered by `qwen serve`.
   */
  [SERVE_CONTROL_EXT_METHODS.createScheduledTask]: {
    params: ScheduledTaskCreateParams;
    result: ScheduledTaskCreateResult;
  };
  /** Lists durable scheduled tasks in the caller session's workspace. */
  [SERVE_CONTROL_EXT_METHODS.listScheduledTasks]: {
    params: ScheduledTaskListParams;
    result: ScheduledTaskListResult;
  };
  /** Deletes a durable scheduled task by id in the caller session's workspace. */
  [SERVE_CONTROL_EXT_METHODS.deleteScheduledTask]: {
    params: ScheduledTaskDeleteParams;
    result: ScheduledTaskDeleteResult;
  };
  /** Which directories above the session's may provide saved workflows. */
  [WORKFLOW_ANCESTOR_TRUST_METHOD]: {
    params: WorkflowAncestorTrustRequest;
    result: WorkflowAncestorTrustResponse;
  };
}

export type SessionTasksParams = {
  sessionId: string;
  /** Off by default, and without effect where workflows are not allowed. */
  includeWorkflows?: boolean;
  /**
   * With `false` the daemon reads the history of past runs itself. The child
   * then leaves out the runs that are on disk and says where they are.
   */
  includeWorkflowHistory?: boolean;
  /** Adds the last lines that each monitor saw. Off by default. */
  includeMonitorEvents?: boolean;
};

export type SessionTaskRuntimeParams = {
  sessionId: string;
  taskId: string;
  /** How much of the output to read, in bytes. The child has a limit. */
  tailBytes?: number;
};

export type SessionTaskCancelParams = {
  sessionId: string;
  taskId: string;
  taskKind: 'agent' | 'shell' | 'monitor' | 'workflow' | 'cron';
  /** Only for `cron`, whose jobs and wakeups can have the same id. */
  source?: ServeSessionScheduledTaskStatus['source'];
};

export interface SessionTaskCancelResult {
  cancelled: boolean;
  /** Why not. */
  reason?:
    | 'not_found'
    | 'not_running'
    /** The kind of task is turned off in this session. */
    | 'disabled'
    /** A durable job, which belongs to the workspace. */
    | 'not_session_scoped'
    /** The id fits two jobs and there was no `source`. */
    | 'ambiguous';
  /** The task's status afterwards; a scheduled one has none. */
  status?: ServeSessionTaskStatus['status'];
}

export type SessionWorkflowTaskActionParams = {
  sessionId: string;
  /**
   * The id of the run. For `run-saved` it is the name of the workflow, and for
   * `run-script` a key by which the child refuses to start it twice at a time.
   */
  taskId: string;
  action:
    | 'pause'
    | 'resume'
    | 'retry'
    | 'rerun'
    | 'delete-history'
    | 'run-saved'
    | 'run-saved-with-budget'
    | 'run-script';
} & ServeWorkflowActionInput;

export interface SessionWorkflowTaskActionResult {
  /** False when the run is unknown or not in a state for the action. */
  changed: boolean;
  status?: ServeSessionWorkflowTaskStatus['status'];
  /** The id of the run that `rerun`, `run-saved` or `run-script` started. */
  taskId?: string;
}

/** Parsed `export const meta` contract of a saved workflow script. */
export interface ServeSavedWorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: Array<{ title: string; detail?: string; model?: string }>;
}

/** One saved workflow definition, resolved and read for display. */
export interface ServeSessionSavedWorkflowDetail {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  name: string;
  source: 'project' | 'user' | 'extension';
  /** Absolute path of the `.js` file the definition was read from. */
  scriptPath: string;
  /** Full script source, `export const meta` included. */
  script: string;
  /** Parsed meta block, or null when the script declares none or it is malformed. */
  meta: ServeSavedWorkflowMeta | null;
  /** Unvalidated literal meta.inputs for the launch form, never executed. */
  inputs?: unknown;
  preview?: {
    error?: 'syntax' | 'determinism' | 'agent' | 'parallel' | 'pipeline';
    fanOut?: boolean;
    agentCallSites: number;
    argsMaxDepth: number;
    warningAgents: number;
    warningTokens: number;
    defaultModels?: string[];
  };
  /** Why `meta` is null although a meta block is present. */
  metaError?: string;
}

/**
 * Envelope for one saved-workflow read. `workflow` is null when the name is
 * unknown, the file cannot be read, or Workflow controls are unavailable for
 * the session (untrusted workspace) — the same fail-closed shape on every
 * transport, so clients never need a 404 branch.
 */
export interface ServeSessionSavedWorkflowStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  name: string;
  workflow: ServeSessionSavedWorkflowDetail | null;
}

export type ServeSessionTaskLifecycleStatus =
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ServeSessionProcessTaskLifecycleStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ServeSessionAgentTaskStatus {
  kind: 'agent';
  id: string;
  label: string;
  description: string;
  status: ServeSessionTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  subagentType?: string;
  isBackgrounded: boolean;
  isIdle?: boolean;
  error?: string;
  resumeBlockedReason?: string;
  stats?: { totalTokens: number; toolUses: number; durationMs: number };
  recentActivities?: Array<{ name: string; description: string; at: number }>;
  prompt?: string;
  /** Tool call in the parent session that launched this agent. */
  toolUseId?: string;
  /**
   * `id` of the agent task that spawned this one; absent for agents
   * launched by the top-level session. Mirrors `AgentTask.parentAgentId`
   * (a `null` there serializes as absent here). Lets clients render the
   * roster as a tree.
   */
  parentAgentId?: string;
  /**
   * Display name (`subagentType`) of the spawning agent, captured at
   * registration time so it survives the parent's eviction. Display-only.
   */
  parentName?: string;
  /** Launch depth (0-based; 0 = spawned by the top-level session). */
  depth?: number;
}

export interface ServeSessionShellTaskStatus {
  kind: 'shell';
  isBackgrounded?: boolean;
  id: string;
  label: string;
  description: string;
  status: ServeSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  command: string;
  cwd: string;
  pid?: number;
  exitCode?: number;
  signal?: string | number;
  error?: string;
  toolUseId?: string;
}

export interface ServeSessionMonitorRecentEvent {
  at: number;
  line: string;
}

export interface ServeSessionMonitorTaskStatus {
  kind: 'monitor';
  id: string;
  label: string;
  description: string;
  status: ServeSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  command: string;
  cwd?: string;
  pid?: number;
  eventCount: number;
  lastEventTime: number;
  maxEvents?: number;
  idleTimeoutMs?: number;
  droppedLines: number;
  recentEvents?: ServeSessionMonitorRecentEvent[];
  exitCode?: number;
  error?: string;
  ownerAgentId?: string;
  toolUseId?: string;
  /** Set when the task is an MCP event subscription, not a shell command. */
  source?: { type: 'mcp_events'; server: string; event: string };
}

export interface ServeWorkflowPhaseVisit {
  id: string;
  index: number;
  title: string;
  startedAt: number;
  endedAt?: number;
}

/** A phase the script declares in `meta.phases`, reached or not. */
export interface ServeWorkflowPlannedPhase {
  title: string;
  detail?: string;
}

export type ServeWorkflowDispatchStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'cached';

export interface ServeWorkflowDispatchStatusEntry {
  stepId?: string;
  workflowCallId?: string;
  id: string;
  phaseVisitId: string | null;
  label: string;
  prompt: string;
  subagentId?: string;
  status: ServeWorkflowDispatchStatus;
  dependsOn: string[];
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

export interface ServeWorkflowApprovalStatusEntry {
  approvalId: string;
  subagentId: string;
  name: string;
  description: string;
  at: number;
}

interface ServeWorkflowEventBase {
  id: string;
  at: number;
}

export type ServeWorkflowEvent =
  | (ServeWorkflowEventBase & {
      type: 'phase-started';
      phaseVisitId: string;
      title: string;
    })
  | (ServeWorkflowEventBase & {
      type: 'phase-completed';
      phaseVisitId: string;
    })
  | (ServeWorkflowEventBase & {
      type:
        | 'dispatch-queued'
        | 'dispatch-started'
        | 'dispatch-completed'
        | 'dispatch-cancelled'
        | 'dispatch-cached';
      dispatchId: string;
    })
  | (ServeWorkflowEventBase & {
      type: 'dispatch-failed';
      dispatchId: string;
      error: string;
    })
  | (ServeWorkflowEventBase & { type: 'log'; message: string })
  | (ServeWorkflowEventBase & {
      type: 'approval-requested' | 'approval-settled';
      name: string;
      dispatchId?: string;
    })
  | (ServeWorkflowEventBase & {
      type: 'workflow-completed' | 'workflow-cancelled';
    })
  | (ServeWorkflowEventBase & {
      type: 'workflow-failed';
      error: string;
    });

/**
 * A workflow run's large-run flag: the first threshold it crossed. Mirrors
 * core's `WorkflowSizeWarning`.
 */
export interface ServeWorkflowSizeWarning {
  axis: 'agents' | 'tokens';
  /** Dispatches issued by the run, excluding journal replays. */
  scheduledAgents: number;
  totalTokens: number;
  projectedTokens: number;
  agentCap: number;
  tokenCap: number;
  /** Whether the agent threshold came from the size guideline setting. */
  capFromGuideline: boolean;
  at: number;
}

export interface ServeWorkflowCallTrace {
  id: string;
  stepId?: string;
  workflowName?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: number;
  endedAt?: number;
  error?: string;
}

/**
 * Start input for the `run-saved` and `run-script` workflow actions: what to
 * run beyond the definition itself. The control actions (`pause`, `resume`,
 * `retry`, `rerun`, `delete-history`) ignore it — a retry or rerun replays the
 * original run's own `args` and `sourceRef`, which is what makes it the same
 * run rather than a new one.
 */
export interface ServeWorkflowActionInput {
  budget?: {
    maxAgents?: number;
    concurrency?: number;
    maxOutputTokens?: number;
    defaultModel?: string;
  };
  /** Bound to the script's `args` global; any JSON value. */
  args?: unknown;
  /**
   * The caller's own definition id and revision, recorded on the run, its
   * journal and its snapshot so a host can tie a run back to what it built.
   */
  sourceRef?: { id: string; revision: string };
  /** `run-script` only: the script source to run. */
  script?: string;
}

export interface ServeSessionWorkflowTaskStatus {
  sourceRef?: { id: string; revision: string };
  workflowCalls?: ServeWorkflowCallTrace[];
  workflowCallsTruncated?: boolean;
  kind: 'workflow';
  id: string;
  /** Tool call in the parent session that launched this workflow. */
  toolUseId?: string;
  /** Chat that owns the workflow dispatch transcripts. */
  parentSessionId?: string;
  /** Saved workflow definition name, when this run came from one. */
  workflowName?: string;
  /**
   * Restored from the project snapshot store. `pause` and `resume` do not
   * apply; `delete-history` does, and so do `retry` and `rerun` when
   * `workflowToolFeatures.retryHistorical` is reported.
   */
  isHistorical?: boolean;
  /**
   * The run was launched with `args` too large for its snapshot to keep. It
   * is one reason for {@link argsUnavailable}, reported separately so a
   * client can say which.
   */
  argsOmitted?: true;
  /**
   * The run cannot be retried or rerun from history because its history does
   * not have the `args` to start it with: they were too large to keep
   * (`argsOmitted`), or the snapshot predates keeping them at all and so
   * cannot say whether the run had any. Offer neither action when this is
   * set -- the daemon answers both with `workflow_args_unavailable`.
   */
  argsUnavailable?: true;
  sourceRunId?: string;
  startMode?: 'retry' | 'rerun';
  label: string;
  description: string;
  status: ServeSessionTaskLifecycleStatus | 'pausing';
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  isBackgrounded: boolean;
  currentPhase: string | null;
  phaseVisits: ServeWorkflowPhaseVisit[];
  /**
   * The phases the script declares in `meta.phases`, in order. Present from
   * the start of the run, so a client can show phases the script has not
   * reached yet; absent when the script declares none, and on daemons that
   * predate the field.
   */
  plannedPhases?: ServeWorkflowPlannedPhase[];
  dispatches: ServeWorkflowDispatchStatusEntry[];
  agentsDispatched: number;
  agentsCompleted: number;
  /**
   * Journaled agent() calls a resume ran live again, because the previous run
   * failed them or was interrupted with them in flight. Absent on snapshots
   * created before respawns were counted; treat as 0.
   */
  agentsRespawned?: number;
  /**
   * Present once the run crossed a large-run threshold; absent while it stays
   * within bounds and on snapshots created before the flag existed.
   */
  sizeWarning?: ServeWorkflowSizeWarning;
  tokensSpent: number;
  tokenBudgetTotal: number | null;
  recentLogs: string[];
  /** Ordered runtime facts; absent for snapshots created before event tracing. */
  events?: ServeWorkflowEvent[];
  pendingApprovalCount: number;
  pendingApprovals?: ServeWorkflowApprovalStatusEntry[];
  error?: string;
}

export interface ServeSessionScheduledTaskStatus {
  id: string;
  /** 'cron' for session-scoped cron_create jobs, 'wakeup' for self-paced loop_wakeup. */
  source: 'cron' | 'wakeup';
  cronExpr: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  expiresAt: number | null;
  lastFiredAt: number | null;
  nextRunAt: number | null;
  gate?: string;
  /** False when the owning session's scheduler has been disabled. */
  enabled?: boolean;
}

export type ServeSessionTaskStatus =
  | ServeSessionAgentTaskStatus
  | ServeSessionShellTaskStatus
  | ServeSessionMonitorTaskStatus
  | ServeSessionWorkflowTaskStatus;

export interface ServeSessionTasksStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  now: number;
  videoTasks?: VideoTaskSnapshot[];
  /** Background workflow run ids still reserving before registration. */
  startingWorkflowRunIds?: string[];
  tasks: ServeSessionTaskStatus[];
  /** Active in-memory session-scoped cron jobs and pending loop wakeups. */
  scheduledTasks?: ServeSessionScheduledTaskStatus[];
}

export interface ServeSessionShellChildProcess {
  pid: number;
  command: string;
  state?: string;
}

/**
 * Point-in-time detail for one running or retained shell task.
 *
 * The tasks list carries lifecycle facts only; this surface carries the
 * things that need a filesystem read or an OS probe and are therefore fetched
 * on demand by an open detail panel.
 */
export interface ServeSessionShellTaskRuntime {
  /**
   * Resident set size of the shell's process tree, in bytes. Absent when the
   * pid is unknown, the process already exited, or the platform probe failed.
   * Shared pages are counted once per process, so this is an upper bound for
   * "how much this task holds".
   */
  memoryBytes?: number;
  /** Normalized active state code (`R`, `S`, `D`, `T`, `Z`) for the process tree. */
  processState?: string;
  /** Cumulative process-tree CPU time in milliseconds. */
  cpuTimeMs?: number;
  /** Bounded summary of descendant processes under the shell pid. */
  childProcesses?: ServeSessionShellChildProcess[];
  /** Total descendant process count (may exceed `childProcesses.length`). */
  childProcessCount?: number;
  /**
   * Epoch ms when the process health sample was collected; reused on 2s cache
   * hits so clients can distinguish fresh CPU readings from cached ones.
   */
  processSampledAt?: number;
  /** Statically detected stdout redirection target hint from the command string. */
  outputRedirectedTarget?: string;
  /** Size of the captured stdout/stderr file, in bytes. */
  outputBytes?: number;
  /** Epoch ms of the output file's last write. */
  outputModifiedAt?: number;
  /** Age of the captured output at sample time, in milliseconds. */
  outputAgeMs?: number;
  /**
   * Tail of the captured stdout/stderr, sanitized for display. Absent when
   * the file is missing or empty.
   */
  outputTail?: string;
  /** True when `outputTail` starts mid-file (the head was dropped). */
  outputTailTruncated?: boolean;
  /**
   * Read failure message. Fields from a part that did succeed may still be
   * present (the stat and the tail read fail independently).
   */
  outputError?: string;
}

export interface ServeSessionTaskRuntimeStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  taskId: string;
  /** Null when the task is unknown/evicted or is not a shell task. */
  runtime: ServeSessionShellTaskRuntime | null;
  /**
   * Reconstructed shell task metadata when the task was evicted from the
   * in-memory registry but its terminal sidecar remains on disk.
   */
  task?: ServeSessionShellTaskStatus;
}

/** Whether the directory of the runs belongs to the workspace or to the session's own. */
export type WorkflowHistoryStorageAnchor = 'workspace' | 'effective';

export type SessionTasksResponseWithAnchor = ServeSessionTasksStatus & {
  /** Where the runs are that the child left out. */
  workflowHistoryAnchor?: WorkflowHistoryStorageAnchor;
  /** Runs deleted a moment ago, which the daemon may still find there. */
  deletedWorkflowRunIds?: string[];
};

export type VideoOutputRole = 'video' | 'lastFrame';

export interface VideoTaskSnapshot {
  taskId: string;
  toolCallId: string;
  sessionId: string;
  operation: string;
  createdAt: number;
  phase:
    | 'submitting'
    | 'submission_unknown'
    | 'queued'
    | 'running'
    | 'downloading'
    | 'download_failed'
    | 'publishing'
    | 'partial'
    | 'completed'
    | 'failed'
    | 'unavailable'
    | 'paused';
  error?: string;
  active: boolean;
  canRetry: boolean;
  outputs: Array<{
    role: VideoOutputRole;
    state:
      | 'pending'
      | 'saved'
      | 'registered'
      | 'download_failed'
      | 'unavailable';
    workspacePath?: string;
  }>;
}

export const MAX_SCHEDULED_TASK_CRON_CHARS = 200;
export const MAX_SCHEDULED_TASK_PROMPT_CHARS = 100_000;

export type CurrentSessionScheduledTaskCreateParams = {
  callerSessionId: string;
  /** The prompt that is running. */
  promptId: string;
  /** At most `MAX_SCHEDULED_TASK_CRON_CHARS` long. */
  cron: string;
  /** At most `MAX_SCHEDULED_TASK_PROMPT_CHARS` long. */
  prompt: string;
  recurring: boolean;
  /** Shell command run at each fire outside the model (a scheduled-task gate). */
  gate?: string;
};

export interface CurrentSessionScheduledTaskCreateResult {
  id: string;
  cron: string;
  /** The gate stored with the task, or null for none: echoed so the child can
   * tell a daemon that dropped a requested gate. */
  gate?: string | null;
}

export type ScheduledTaskCreateParams = {
  callerSessionId: string;
  /** The prompt that is running. */
  promptId: string;
  /** At most `MAX_SCHEDULED_TASK_CRON_CHARS` long. */
  cron: string;
  /** At most `MAX_SCHEDULED_TASK_PROMPT_CHARS` long. */
  prompt: string;
  recurring: boolean;
};

export interface ScheduledTaskCreateResult {
  id: string;
  cron: string;
  recurring: boolean;
}

export type ScheduledTaskListParams = {
  callerSessionId: string;
};

export interface ScheduledTaskListItem {
  id: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  enabled: boolean;
  name?: string;
  sessionId?: string;
  gate?: string;
}

export interface ScheduledTaskListResult {
  tasks: ScheduledTaskListItem[];
}

export type ScheduledTaskDeleteParams = {
  callerSessionId: string;
  id: string;
};

export interface ScheduledTaskDeleteResult {
  deleted: boolean;
}

export const WORKFLOW_ANCESTOR_TRUST_MAX_ANCESTORS = 256;
export const WORKFLOW_ANCESTOR_TRUST_MAX_PATH_CHARS = 32_768;
export const WORKFLOW_ANCESTOR_TRUST_MAX_PATH_BYTES = 1024 * 1024;

export interface WorkflowAncestorTrustRequest {
  readonly v: 1;
  readonly sessionId: string;
  readonly canonicalTargetDir: string;
  readonly ancestorDirs: readonly string[];
}

export interface WorkflowAncestorTrustResponse {
  readonly v: 1;
  readonly trusted: readonly boolean[];
}
