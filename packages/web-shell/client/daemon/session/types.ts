/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type {
  SwarmSnapshotQuery,
  SwarmSnapshotResponse,
  SwarmUpdatedSignal,
} from '../../components/swarm/swarm-types.js';
import type {
  CreateSessionRequest,
  DaemonBranchSessionRequest,
  DaemonWorktreeBranchResult,
  DaemonWorktreeHandoffResult,
  DaemonCapabilities,
  DaemonBackgroundTurn,
  DaemonEvent,
  DaemonApprovalMode,
  DaemonApprovalModeResult,
  DaemonAvailableCommand,
  DaemonForkSessionResult,
  DaemonInputAnnotation,
  DaemonSessionBtwResult,
  DaemonSessionGenerationEvent,
  DaemonSessionAttachmentReference,
  DaemonSessionAttachmentData,
  DaemonMidTurnMessageResult,
  DaemonMidTurnMessagesResult,
  DaemonRemoveMidTurnMessageResult,
  DaemonReorderMidTurnMessagesResult,
  DaemonSendMidTurnMessagesNowResult,
  DaemonPendingPromptsResult,
  DaemonRemovePendingPromptResult,
  DaemonSessionContextStatus,
  DaemonSessionSavedWorkflowDetail,
  DaemonWorkflowActionInput,
  DaemonSessionContextUsageStatus,
  DaemonSessionRecapResult,
  DaemonRewindResult,
  DaemonRewindSnapshotInfo,
  DaemonSession,
  DaemonSessionClient,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonSessionSupportedCommandsStatus,
  DaemonSessionCancelableTaskKind,
  DaemonSessionTaskRuntimeOptions,
  DaemonSessionTaskRuntimeStatus,
  DaemonSessionTasksStatus,
  DaemonSessionWorkflowTaskStatus,
  DaemonSessionWorkflowTasksStatus,
  DaemonSessionStatsStatus,
  DaemonSessionArtifact,
  DaemonSessionArtifactsEnvelope,
  DaemonSessionArtifactInput,
  DaemonSessionArtifactMutationResult,
  SessionSourceInput,
  SessionSourcesResult,
  SessionSourceUpsertResult,
  SessionSourceRemoveResult,
  DaemonSkillToggleMutation,
  DaemonShellCommandResult,
  DaemonTranscriptBlock,
  DaemonTranscriptStore,
  DaemonWorkspaceGitStatus,
  DaemonWorkspaceNewSessionPolicyPreview,
  DaemonWorkspaceProvidersStatus,
  DaemonStandaloneCreationRecovery,
  DaemonStandaloneWorkingDirectory,
  HeartbeatResult,
  GoalControlRequest,
  GoalSnapshotV2,
  GoalStateResponse,
  DaemonSessionGoalStageAckRequest,
  DaemonSessionGoalStagesResponse,
  DaemonSessionTeamQuery,
  DaemonSessionTeamResponse,
  PermissionResponse,
  PromptContentBlock,
  PromptResult,
  ReasoningSelection,
  ReasoningSelectionOptions,
  SessionMetadataResult,
  SetModelResult,
} from '@qwen-code/sdk/daemon';
import type { TranscriptTooLargeInfo } from './transcript-too-large.js';
import type { DaemonConnectionRetryStatus } from './retry-status.js';
import type { WorkflowStartError } from './workflow-start-error.js';

export type DaemonConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error';

export interface DaemonSessionOwnerSnapshot {
  isCurrent(): boolean;
}

export interface DaemonSessionOwnerGuard {
  capture(options?: { includeRecovery?: boolean }): DaemonSessionOwnerSnapshot;
}

export type DaemonProductSessionContext =
  | { kind: 'workspace'; cwd: string }
  | { kind: 'standalone' }
  | { kind: 'live' };

export interface DaemonStandaloneConnectionState {
  projectlessOutputDirectory?: string;
  workingDirectory?: DaemonStandaloneWorkingDirectory;
  creationRecovery?: DaemonStandaloneCreationRecovery;
  errorCode?: string;
}

export interface DaemonWorkflowMode {
  requested: boolean;
  available: boolean;
  effective: boolean;
  reason?: string;
}

export type DaemonWorkflowModeStatus =
  | 'unbound'
  | 'unknown'
  | 'syncing'
  | 'ready'
  | 'unsupported';

export type DaemonPendingTimelineChange =
  | {
      readonly kind: 'model';
      readonly sessionId: string;
      readonly token: number;
      readonly startedAt?: number;
      readonly previousModelId?: string;
      readonly previousModelLabel?: string;
      readonly modelId: string;
      readonly modelLabel?: string;
    }
  | {
      readonly kind: 'reasoning_effort';
      readonly sessionId: string;
      readonly token: number;
      readonly startedAt?: number;
      readonly previous?: string;
      readonly next: string;
    };

export interface DaemonConnectionState {
  status: DaemonConnectionStatus;
  followupScope?: string;
  /** Typed restore-integrity failure waiting for user intervention. */
  worktreeRestoreCode?: string;
  retainedWorktree?: { sessionId: string; workspaceCwd: string };
  runtimeStopped?: boolean;
  runtimeStopPersistenceUnconfirmed?: boolean;
  capacityRecovery?: {
    error: unknown;
    sessionId: string;
    sessionContext?: DaemonProductSessionContext;
    mode: 'load' | 'resume';
  };
  sessionId?: string;
  /**
   * Daemon-confirmed client identity bound to this session (the value sent as
   * `X-Qwen-Client-Id`). Consumers use it to recognize their OWN
   * originator-stamped legacy frames. Stable-id mid-turn queues are shared by
   * the session and do not use this id as an ownership boundary.
   */
  clientId?: string;
  /** Explicit product and restore context for the current or pending session. */
  sessionContext?: DaemonProductSessionContext;
  /** Product workspace cwd. Always absent for standalone and Live contexts. */
  workspaceCwd?: string;
  /** Standalone-only working-directory and outcome recovery state. */
  standaloneSession?: DaemonStandaloneConnectionState;
  /** Current Git branch, short detached-HEAD hash, or undefined outside Git. */
  gitBranch?: string;
  /**
   * Last enriched working-tree summary for the current workspace, pushed by
   * the daemon via `git_status_changed` (only set when the event's
   * workspaceCwd matches this connection's workspace).
   */
  gitStatus?: DaemonWorkspaceGitStatus;
  commands?: DaemonCommandInfo[];
  skills?: string[];
  models?: DaemonModelInfo[];
  currentModel?: string;
  reasoning?: DaemonReasoningControls;
  pendingTimelineChange?: DaemonPendingTimelineChange;
  workflowMode?: DaemonWorkflowMode;
  workflowModeStatus?: DaemonWorkflowModeStatus;
  workflowModePending?: boolean;
  currentMode?: string;
  planExecutionMode?: string;
  displayName?: string;
  titleSource?: 'manual' | 'auto';
  /** Latest main-conversation model usage event. */
  tokenUsage?: DaemonTokenUsage;
  /** Authoritative Goal v2 state for the current session. */
  goalState?: GoalSnapshotV2;
  /** True when `goalState` came from persisted disk state on a `-32601` engine. */
  goalReadOnly?: boolean;
  /** Latest SSE `swarm_updated` notification for the current session. */
  swarmUpdate?: SwarmUpdatedSignal;
  backgroundTurn?: DaemonBackgroundTurn;
  /** Live model-retry backoff state; `null` records an SSE clear that supersedes a snapshot. */
  retryStatus?: DaemonConnectionRetryStatus;
  /** Browser-owned send, including the gap before an authoritative user echo. */
  localPrompt?: {
    sessionId: string;
    startedAt: number;
    previousPromptBlockId?: string;
  };
  /** Stops a lagging live-state snapshot from reviving the finished execution. */
  finishedBackgroundTurnId?: string;
  /** Local monotonic time; orders background events against live-state requests. */
  backgroundTurnObservedAt?: number;
  contextSummaryCount?: number;
  /** Current context-window occupancy, used with contextWindow for percentages. */
  tokenCount?: number;
  contextWindow?: number;
  providers?: DaemonWorkspaceProvidersStatus;
  newSessionPolicy?: DaemonWorkspaceNewSessionPolicyPreview;
  supportedCommands?: DaemonSessionSupportedCommandsStatus;
  context?: DaemonSessionContextStatus;
  capabilities?: DaemonCapabilities;
  /** True while the current session transcript is being loaded. */
  loadingTranscript?: boolean;
  /** True while replaying buffered events after a reconnect. */
  catchingUp?: boolean;
  /**
   * True when the active session was freshly created by this client
   * (`attached === false`, empty replay snapshot, no active prompt or
   * background work). Cleared automatically on the first session activity,
   * reload, or reconnect.
   */
  freshEmptySession?: boolean;
  /**
   * Restored artifact snapshot embedded in the load response. Available before
   * the replay renders so a session-level artifact entry can appear early;
   * live updates still come from the gated artifact fetch.
   */
  restoredArtifacts?: DaemonSessionArtifact[];
  /**
   * Session the restoredArtifacts snapshot belongs to. The optimistic session
   * switch moves sessionId before the new restore lands, so consumers must
   * only use the snapshot when this matches the current sessionId — otherwise
   * the previous session's artifacts leak under the new one.
   */
  restoredArtifactsSessionId?: string;
  /**
   * Artifact count captured from the session-list summary at click time, so
   * the header artifact entry can show it before the load response lands.
   * A hint only: the load-embedded snapshot and the gated fetch supersede it,
   * and the provider clears it once authoritative data commits.
   */
  artifactCountHint?: number;
  /**
   * Session the artifactCountHint belongs to. Same keying contract as
   * restoredArtifactsSessionId: consumers must only use the hint when this
   * matches the current sessionId.
   */
  artifactCountHintSessionId?: string;
  /**
   * Session title captured from a list/search summary or handoff at switch
   * time, shown in the header while the load response is in flight (and until
   * status/catalog hydration settles on daemons that omit displayName from
   * `/load`). Keyed to `displayNameHintSessionId` so a switch cannot leak the
   * previous session's title.
   */
  displayNameHint?: string;
  /** Session the displayNameHint belongs to. */
  displayNameHintSessionId?: string;
  error?: string;
  /** Latest HTTP error status kept for diagnostics; use missingSession for UI. */
  errorStatus?: number;
  /** True only when the server confirmed the current session is missing. */
  missingSession?: boolean;
  /**
   * True while the connection is parked on the daemon's terminal 409
   * `session_archived` answer for the session it tried to load.
   */
  sessionArchived?: boolean;
  /**
   * True while the connection is parked after the daemon published a
   * client-initiated `session_closed` (reason `client_close`). That reason is
   * the daemon's default for programmatic closes, so today the archive,
   * delete and release routes all publish it; the frame does not carry the
   * distinction. The reconnect loop stops either way (a retry would
   * auto-create a session), and a released session reopens from the catalog
   * as a fresh pane. Other `session_closed` reasons keep the normal
   * reconnect behavior and never set this. One `client_close` frame is
   * carved out by cause, not reason: a `session_closed` whose `cause` is
   * `workspace_runtime_stop` is parked by the runtime-stop branch first, so
   * a stopped-workspace session reports `runtimeStopped` and never sets
   * this flag — the branch order, not the reason match, keeps it unset
   * (pinned in DaemonSessionProvider.test.tsx).
   */
  userClosedSession?: boolean;
  /**
   * Structured metadata for a terminal `413 transcript_too_large` answer, so
   * the view can render a localized recovery card instead of the raw daemon
   * string. Survives a reload of the same session so a failed reopen keeps its
   * card; retired by a fulfilled load, a session clear, or a different session.
   */
  transcriptTooLarge?: TranscriptTooLargeInfo;
}

export interface DaemonReasoningControls {
  enabled: boolean;
  effort: ReasoningSelection;
  efforts: Array<Exclude<ReasoningSelection, 'none' | 'default'>>;
  /** The model default when the daemon advertises one. */
  defaultEffort?: Exclude<ReasoningSelection, 'none' | 'default'>;
  enableValue?: 'default';
  canEnable?: false;
  /** Defaults to true. False means effort is mutable but thinking is required. */
  canDisable?: boolean;
}

export interface DaemonTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  thoughtTokens?: number;
  cachedReadTokens?: number;
}

export interface DaemonSessionProviderProps {
  /** Daemon base URL. Optional when nested inside DaemonWorkspaceProvider (inherited). */
  baseUrl?: string;
  /** Bearer token. Optional when nested inside DaemonWorkspaceProvider (inherited). */
  token?: string;
  /** Legacy workspace context. Do not combine with standalone or Live context. */
  workspaceCwd?: string;
  /** Explicit product context. Legacy callers may continue using workspaceCwd. */
  sessionContext?: DaemonProductSessionContext;
  sessionAdapter?: import('./session-adapter.js').SessionAdapter;
  /** Session id to load. Undefined keeps the page empty until a prompt creates one. */
  sessionId?: string;
  /**
   * Generation the session's workspace must still have. Every load and
   * reconnect sends it; the daemon refuses once the workspace was
   * registered again.
   */
  workspaceGeneration?: string;
  /** Stable client identity to reuse for session-scoped daemon requests. */
  clientId?: string;
  /**
   * Creator attribution forwarded on workspace session load/resume. The
   * daemon applies it only when the restored session has no persisted source,
   * so a host (e.g. the VS Code companion) reclaims its pre-attribution
   * sessions on first open without ever overwriting existing attribution.
   */
  sessionSourceType?: string;
  /** Extra create-session options, excluding workspaceCwd which is owned by the provider. */
  createSessionRequest?: Omit<CreateSessionRequest, 'workspaceCwd'>;
  /** Maximum queued SSE events requested from the daemon per subscription. */
  maxQueued?: number;
  /** Maximum normalized transcript blocks retained in memory. */
  maxBlocks?: number;
  /**
   * Maximum estimated bytes of transcript blocks retained in memory.
   * Trimming evicts oldest blocks until the estimate is back under this
   * budget; a block-count window alone is not a memory ceiling because
   * blocks can carry large raw tool payloads. Defaults to the transcript
   * store's built-in budget.
   */
  maxRetainedBytes?: number;
  /** Latest persisted records requested during an existing-session load. */
  historyPageSize?: number;
  /** Keep the full subagent transcript, or retain only bounded root summaries. */
  subagentTranscriptMode?: 'full' | 'summary';
  /** Hide this client's own user prompt echo when the daemon replays events. */
  suppressOwnUserEcho?: boolean;
  /** Attach raw daemon events to normalized transcript blocks for debugging. */
  includeRawEvent?: boolean;
  /**
   * Fetch the branch during initialization and session loading. Defaults to
   * true; disable when the UI owns Git status loading. Changing this option
   * reconnects the session.
   */
  prefetchGitBranch?: boolean;
  /**
   * Preload sessionless Skills. Defaults to true; disable when the UI loads
   * Skills on demand. Changing this option reconnects the session.
   */
  prefetchSkills?: boolean;
  /** Connect to the daemon automatically on mount. */
  autoConnect?: boolean;
  /** Reconnect automatically after recoverable daemon/session failures. */
  autoReconnect?: boolean;
  /**
   * Restart a live SSE event stream after each accepted prompt. A stream that
   * is already down is always rebuilt immediately on prompt admission,
   * regardless of this flag.
   */
  restartEventStreamOnPrompt?: boolean;
  /** Initial reconnect delay in milliseconds. */
  reconnectDelayMs?: number;
  /** Maximum reconnect delay in milliseconds after backoff. */
  maxReconnectDelayMs?: number;
  /** Interval in milliseconds for client heartbeat checks. */
  heartbeatIntervalMs?: number;
  /** Consecutive heartbeat failures before marking the session disconnected. */
  heartbeatFailureThreshold?: number;
  /** Optional user-facing fallback warnings for partial session load failures. */
  loadWarnings?: {
    /** Warning shown when model/provider status cannot be loaded. */
    models?: string;
    /** Warning shown when supported command metadata cannot be loaded. */
    commands?: string;
    /** Warning shown when session context metadata cannot be loaded. */
    context?: string;
  };
  /** React children rendered inside the daemon session contexts. */
  children: ReactNode;
}

export type DaemonPromptStatus = 'idle' | 'waiting' | 'streaming';

export type DaemonPromptSettlementOutcome =
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface DaemonPromptSettledEvent {
  sessionId: string;
  promptId: string;
  outcome: DaemonPromptSettlementOutcome;
  replay?: boolean;
  /** Terminal for a prompt that never became the session's active turn. */
  queued?: boolean;
  /**
   * The client that submitted the prompt, from the terminal frame's
   * envelope. Lets a submitter recognise its own turn when the admission
   * response never reached it.
   */
  originatorClientId?: string;
  /** Daemon terminal reason. Present for completed and cancelled turns. */
  stopReason?: string;
  error?: {
    message: string;
    code?: string;
  };
}

export type DaemonPromptSettledListener = (
  event: DaemonPromptSettledEvent,
) => void;

export type DaemonPromptSettlementSubscribe = (
  listener: DaemonPromptSettledListener,
) => () => void;

export type DaemonNoticeSeverity = 'info' | 'warning' | 'error';

export type DaemonNoticeCategory =
  | 'validation'
  | 'user_action'
  | 'connection'
  | 'protocol'
  | 'lifecycle'
  | 'system';

export type DaemonNoticeOperation =
  | 'send_prompt'
  | 'continue_session'
  | 'send_shell_command'
  | 'switch_model'
  | 'retry_now'
  | 'set_reasoning_effort'
  | 'set_workflow_mode'
  | 'set_approval_mode'
  | 'submit_permission'
  | 'cancel_prompt'
  | 'attach_session'
  | 'load_session'
  | 'resume_session'
  | 'create_session'
  | 'close_session'
  | 'rename_session'
  | 'bind_session_pr'
  | 'unbind_session_pr'
  | 'release_session'
  | 'list_sessions'
  | 'load_context'
  | 'load_context_usage'
  | 'load_tasks'
  | 'load_artifacts'
  | 'read_attachment'
  | 'remove_attachment'
  | 'cancel_task'
  | 'control_workflow'
  | 'run_saved_workflow'
  | 'read_saved_workflow'
  | 'load_goal'
  | 'control_goal'
  | 'clear_goal'
  | 'load_stats'
  | 'rewind_snapshots'
  | 'rewind_session'
  | 'refresh_commands'
  | 'recap_session'
  | 'generate_session_content'
  | 'btw_session'
  | 'branch_session'
  | 'create_worktree_branch'
  | 'handoff_worktree'
  | 'fork_session'
  | 'record_session'
  | 'stream'
  | 'normalize_event';

export interface DaemonSessionNotice {
  id: string;
  severity: DaemonNoticeSeverity;
  category: DaemonNoticeCategory;
  operation?: DaemonNoticeOperation;
  code: string;
  message: string;
  debugMessage?: string;
  recoverable?: boolean;
  workflowStartError?: WorkflowStartError;
  gitLock?: {
    stale: boolean;
    lockPath: string;
    ageMs?: number;
  };
  sourceRetry?: () => Promise<void>;
  createdAt: number;
}

type AddDaemonSessionNoticeInput = Omit<
  DaemonSessionNotice,
  'id' | 'createdAt'
> & {
  id?: string;
  createdAt?: number;
};

export type AddDaemonSessionNotice = (
  notice: AddDaemonSessionNoticeInput,
) => DaemonSessionNotice;

export interface DaemonModelInfo {
  channelKey?: string;
  id: string;
  baseModelId?: string;
  label: string;
  description?: string;
  authType?: string;
  contextWindow?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  baseUrl?: string;
  envKey?: string;
  preferenceKey?: string;
  registryRouteKey?: string;
  endpointHost?: string;
  isRuntime?: boolean;
  reasoningPreview?: DaemonReasoningControls;
}

export interface DaemonCommandInfo {
  name: string;
  description: string;
  argumentHint?: string;
  autoSubmit?: boolean;
  source?: string;
  displayCategory?: 'skill';
  altNames?: string[];
  raw: DaemonAvailableCommand;
}

export interface SendPromptOptions {
  /** Original text declared at the user submission boundary, before host preparation. */
  submittedPrompt?: string;
  /** Keep host-initiated commands out of the user's cross-device input history. */
  suppressInputHistory?: boolean;
  source?: 'mcp-app';
  optimisticUserMessage?: boolean;
  /** Keep the new session attached until its first submission is decided. */
  keepOnNavigation?: boolean;
  /**
   * Existing transcript user block the admitted prompt binds to. Needed when
   * `optimisticUserMessage: false` reuses the block a failed attempt already
   * appended, so admission still has a block to bind.
   */
  bindBlockId?: string;
  images?: DaemonPromptImage[];
  files?: DaemonPromptFile[];
  extraBlocks?: readonly PromptContentBlock[];
  inputAnnotations?: DaemonInputAnnotation[];
  /**
   * When true, the daemon strips orphaned user entries from the chat
   * history before re-sending, and skips recording a duplicate user
   * message in the JSONL transcript. Used by Ctrl+Y retry.
   */
  retry?: boolean;
  /** Fired after local validation, immediately before dispatch to the daemon. */
  onAdmissionStarted?: () => void;
  /** Caller-generated key used to deduplicate retried prompt admissions. */
  idempotencyKey?: string;
  /** Tracked prompt link id & edit flag attributed to this prompt send. */
  promptLinkId?: string;
  promptLinkEdited?: boolean;
  /** Client-only revalidation, awaited before every HTTP attempt including recovery. */
  beforeDispatch?: (clientId: string | undefined) => void | Promise<void>;
  /**
   * Fired once the daemon has ACCEPTED the prompt (admission), before the turn
   * runs to completion. Lets a caller act on "the prompt reached the session"
   * without waiting for the whole turn — e.g. the scheduled-tasks "run now",
   * which records the run at admission so a long/stalled turn or a closed tab
   * can't lose the record. Carries the daemon's id for the prompt, the key
   * its terminal `turn_complete` / `turn_error` settles under.
   */
  onAdmitted?: (admission: { promptId: string }) => void;
}

export interface SubmitPromptOptions
  extends Omit<SendPromptOptions, 'beforeDispatch' | 'source' | 'bindBlockId'> {
  sessionId?: string;
  signal?: AbortSignal;
}

export interface PendingPromptActionOptions {
  sessionId?: string;
}

export interface GetTasksActionOptions {
  silent?: boolean;
  /** Also list this session's launches that the daemon follows. */
  includeSubSessions?: boolean;
  /** Include the ones on linked daemons. */
  includeRemoteSubSessions?: boolean;
  /** Include bounded recent event buffers for monitor tasks. */
  includeMonitorEvents?: boolean;
}

export interface DaemonPromptImage {
  data: string;
  mimeType?: string;
  mediaType?: string;
  media_type?: string;
}

export interface DaemonPromptFile {
  name: string;
  data?: Blob;
  text?: string;
  mimeType?: string;
  mediaType?: string;
  media_type?: string;
}

export type DaemonTodoStatus = 'pending' | 'in_progress' | 'completed';
export type DaemonTodoPriority = 'low' | 'medium' | 'high';

export interface DaemonTodoItem {
  id: string;
  content: string;
  status: DaemonTodoStatus;
  priority?: DaemonTodoPriority;
  blockedBy?: string[];
}

export interface DaemonTodoList {
  blockId: string;
  toolCallId: string;
  title: string;
  status: string;
  planId?: string;
  sourceCallId?: string;
  items: DaemonTodoItem[];
  raw: Extract<DaemonTranscriptBlock, { kind: 'tool' }>;
}

export interface SubmitPromptResult {
  promptId: string;
  removedAfterAbort?: true;
}

export interface DaemonActivePromptState {
  active: boolean | undefined;
  workspaceCwd: string | undefined;
  sessionId: string | undefined;
}

export interface DaemonSessionActions {
  /**
   * Publish the daemon's authoritative "this session has a prompt in flight"
   * state for the identified session, or `undefined` when it cannot be known
   * (a daemon without `workspace_session_live_state`, or a workspace nothing
   * polls live state for).
   *
   * The event stream alone cannot tell a long silent tool call apart from a
   * finished turn, so without this the pane settles a still-running turn to
   * `idle` after a few seconds of silence and the loading indicator drops
   * mid-turn (#9487). While this reports `true`, silence-based settling is
   * suppressed. A fresh `false` settles a restored prompt, and losing a known
   * `true` settles an observed turn when its terminal event never arrives.
   */
  setDaemonActivePrompt(
    active: boolean | undefined,
    owner?: Pick<DaemonActivePromptState, 'workspaceCwd' | 'sessionId'>,
    backgroundTurn?: DaemonBackgroundTurn,
    requestStartedAt?: number,
  ): void;
  sendPrompt(text: string, options?: SendPromptOptions): Promise<PromptResult>;
  continueSession(options?: { confirmCancellation?: string }): Promise<void>;
  /**
   * Non-blocking prompt submission. POSTs to the daemon and returns
   * immediately with the `promptId`. The daemon queues the prompt in its
   * FIFO if a turn is already running. Use this during streaming to
   * enqueue prompts without waiting for the current turn to complete.
   */
  submitPrompt(
    text: string,
    options?: SubmitPromptOptions,
  ): Promise<SubmitPromptResult>;
  /**
   * Admission-only dispatch to a session created for a first prompt whose
   * submitter navigated away during creation. The client is not the
   * provider's current session: nothing is written to the transcript store,
   * prompt status, or connection. The turn runs on the daemon after the
   * client detaches; a later loadSession attaches fresh.
   */
  sendDetachedPrompt(
    session: DaemonSessionClient,
    text: string,
    options?: Pick<
      SendPromptOptions,
      | 'submittedPrompt'
      | 'suppressInputHistory'
      | 'images'
      | 'files'
      | 'extraBlocks'
      | 'inputAnnotations'
      | 'retry'
      | 'idempotencyKey'
      | 'promptLinkId'
      | 'promptLinkEdited'
      | 'onAdmissionStarted'
      | 'onAdmitted'
    > & {
      /** Extra guard for an operation during detached client recovery. */
      beforeDetachedDispatch?: SendPromptOptions['beforeDispatch'];
    },
  ): Promise<SubmitPromptResult>;
  cancel(): Promise<void>;
  retryNow(): Promise<{ skipped: boolean }>;
  setModel(modelId: string): Promise<SetModelResult>;
  refreshModels(
    beforeRefresh?: (target: {
      workspaceCwd: string;
      sessionId?: string;
    }) => void | Promise<void>,
    options?: { reloadProviders?: boolean; observeConfig?: boolean },
  ): Promise<void>;

  setWorkflowMode(requested: boolean): Promise<void>;
  setReasoningEffort(
    value: ReasoningSelection,
    opts?: ReasoningSelectionOptions,
  ): Promise<void>;
  setApprovalMode(
    mode: DaemonApprovalMode,
    opts?: { persist?: boolean; planMode?: boolean },
  ): Promise<DaemonApprovalModeResult>;
  respondToPermission(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean>;
  respondToGlobalPermission(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean>;
  submitPermission(
    requestId: string,
    optionId?: string,
    answers?: Record<string, string>,
  ): Promise<boolean>;
  heartbeat(): Promise<HeartbeatResult | undefined>;
  listSessions(options?: {
    pageSize?: number;
  }): Promise<DaemonSessionSummary[]>;
  loadSession(
    sessionId: string,
    options?: {
      workspaceCwd?: string;
      sessionContext?: DaemonProductSessionContext;
      /** Artifact count from the clicked session's list summary, shown in
       * the header entry before the load response lands. Omit when unknown. */
      artifactCountHint?: number;
      /** Display title from the clicked session's summary or handoff, shown
       * in the header before the load response lands. Omit when unknown. */
      displayNameHint?: string;
      /**
       * Hydrated client from a prior load. Ownership moves to this load;
       * the provider consumes its replay instead of loading again.
       */
      restoredSession?: DaemonSessionClient;
    },
  ): Promise<void>;
  prepareSessionLoad(
    sessionId: string,
    context: Exclude<DaemonProductSessionContext, { kind: 'standalone' }>,
  ): Promise<{ session: DaemonSessionClient; discard(): Promise<void> }>;
  /**
   * Restore a retained worktree into a hydrated client without binding it to
   * this provider. Pass the result to loadSession, or detach it if navigation
   * never takes ownership.
   */
  restoreWorktreeSession(
    sessionId: string,
    options: { workspaceCwd: string },
  ): Promise<DaemonSessionClient>;
  /** `memory` replay is reserved for the provider's live-journal repair. */
  reloadSession(
    signal: AbortSignal,
    options?: { replaySource?: 'configured' | 'memory' },
  ): Promise<void>;
  resumeSession(
    sessionId: string,
    options?: {
      workspaceCwd?: string;
      sessionContext?: DaemonProductSessionContext;
    },
  ): Promise<void>;
  /**
   * Create a daemon session and update local session state. Callers that need
   * transcript/event streaming must follow with `attachSession()`.
   *
   * `options.sessionContext` selects the exact product context. The legacy
   * `options.workspaceCwd` form targets a registered workspace runtime only.
   * Omit both to keep the provider's active context / legacy primary fallback.
   * Standalone creation is not automatically retried; Live creation is not
   * supported.
   *
   * `options.approvalMode` seeds the session's approval mode in the create
   * request itself, so the daemon applies it atomically at spawn instead of
   * requiring a follow-up `setApprovalMode` call.
   * `options.modelServiceId` is an atomic create override for standalone
   * and workspace sessions. Workspace create applies it in the same
   * `POST /session` request so the workspace default can persist and the
   * response can report `modelApplied`.
   *
   * `options.sourceType` records immutable creator attribution.
   *
   * `options.keepOnNavigation` is for first-prompt creation: when the user
   * navigates away while the detached create is in flight, return the created
   * client without binding the connection instead of detaching it and
   * throwing, so the caller can still dispatch the submitted prompt.
   * `options.navigationOutcome` reports whether the connection still owns the
   * created client.
   */
  createSession(options?: {
    workspaceCwd?: string;
    getCurrentWorkspaceCwd?: () => string | undefined;
    sessionContext?: DaemonProductSessionContext;
    modelServiceId?: string;
    startupConfig?: CreateSessionRequest['startupConfig'];
    persistReasoningPreference?: boolean;
    approvalMode?: DaemonApprovalMode;
    planMode?: boolean;
    sourceType?: string;
    displayName?: string;
    titleSource?: 'manual' | 'auto';
    worktree?: {
      slug?: string;
      baseRef?: string;
      branch?: string;
      lazy?: boolean;
    };
    branch?: { name: string };
    keepOnNavigation?: boolean;
    navigationOutcome?: SessionCreationNavigation;
    /**
     * Draft generation that started this creation, with a live reader. A
     * later create resets the shared navigation markers, so the bind
     * decision also compares generations: a new draft means the originating
     * submission was superseded even when the view looks session-less again.
     */
    sourceVersion?: number;
    getCurrentSourceVersion?: () => number;
  }): Promise<DaemonSession>;
  attachSession(): Promise<void>;
  clearSession(options?: {
    dropSessionContext?: boolean;
    /** Opening a new draft lets an already submitted first prompt finish. */
    preserveFirstPrompt?: boolean;
  }): Promise<void>;
  newSession(): Promise<void>;
  releaseSession(sessionId: string): Promise<void>;
  closeSession(): Promise<void>;
  refreshCommands(): Promise<void>;
  getContext(opts?: {
    /** Rethrow transient failures without recording a notice. */
    silent?: boolean;
  }): Promise<DaemonSessionContextStatus>;
  getContextUsage(opts?: {
    detail?: boolean;
    /** Reconcile composer counters after compression, without changing billing usage. */
    syncCounters?: boolean;
    /** Backfill the composer context window when the backend does not supply one eagerly. */
    syncContextWindow?: boolean;
    /** Rethrow transient failures raw instead of recording a notice; for
     * surfaces that re-collect automatically and report failures inline. */
    silent?: boolean;
  }): Promise<DaemonSessionContextUsageStatus>;
  renameSession(displayName: string): Promise<SessionMetadataResult>;
  /** Manually bind a GitHub PR to the current session (supplementary registration). */
  bindSessionPr(
    pr: Omit<
      DaemonSessionPrInfo,
      'issues' | 'activity' | 'dependsOnPrs' | 'dependsOnPrsUpdatedAt'
    >,
  ): Promise<SessionMetadataResult>;
  /** Explicitly remove a bound GitHub PR from the current session. */
  unbindSessionPr(target: {
    number: number;
    url?: string;
  }): Promise<SessionMetadataResult>;
  recapSession(options?: {
    trigger?: 'automatic';
  }): Promise<DaemonSessionRecapResult>;
  /**
   * Report a per-turn satisfied/not-satisfied mark to telemetry.
   * Best-effort: with no live session this is a no-op, and failures are
   * logged, never surfaced as notices — the local mark never depends on
   * the outcome.
   */
  rateAssistantTurn(promptId: string, rating: 'up' | 'down'): Promise<void>;
  generateSessionContent(
    prompt: string,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<DaemonSessionGenerationEvent>;
  getRewindSnapshots(opts?: {
    /** Rethrow failures raw instead of recording a notice; for best-effort
     * callers that fall back on their own. */
    silent?: boolean;
  }): Promise<{ snapshots: DaemonRewindSnapshotInfo[] }>;
  rewindSession(
    promptId: string,
    opts?: {
      rewindFiles?: boolean;
      /** Rethrow failures raw instead of recording a notice; for best-effort
       * callers that fall back on their own. */
      silent?: boolean;
    },
  ): Promise<DaemonRewindResult>;
  btwSessionStream(
    question: string,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<{ type: 'answer' | 'done'; answer: string }>;
  /** Legacy JSON action retained for existing daemon-react-sdk consumers. */
  btwSession(
    question: string,
    opts?: { signal?: AbortSignal },
  ): Promise<DaemonSessionBtwResult>;
  uploadAttachment(
    attachment: DaemonPromptImage | DaemonPromptFile,
    opts?: { signal?: AbortSignal; sessionId?: string },
  ): Promise<DaemonSessionAttachmentReference>;
  preparePastedImage?(
    image: DaemonPromptImage,
    options: {
      sessionId: string;
      signal: AbortSignal;
      onProgress: (fraction: number) => void;
    },
  ): Promise<
    | {
        session: DaemonSessionClient;
        reference: DaemonSessionAttachmentReference;
      }
    | undefined
  >;
  readAttachment(attachmentId: string): Promise<DaemonSessionAttachmentData>;
  /** List every attachment currently stored for the session, upload order. */
  listAttachments(): Promise<DaemonSessionAttachmentReference[]>;
  removeAttachment(
    attachmentId: string,
    opts?: { sessionId?: string },
  ): Promise<boolean>;
  /**
   * Queue a message typed while a turn is running. Calls without an id support
   * old daemons and are best-effort; calls with a stable `messageId` may reject
   * on an ambiguous transport failure so the caller can reconcile. `content`
   * carries attachment blocks — pre-flight the daemon's
   * `session_attachments` capability before attaching references.
   */
  enqueueMidTurnMessage(
    message: string,
    opts?: {
      signal?: AbortSignal;
      messageId?: string;
      content?: PromptContentBlock[];
      promptLinkId?: string;
      promptLinkEdited?: boolean;
      onAdmissionStarted?: () => void;
    },
  ): Promise<DaemonMidTurnMessageResult>;
  removeMidTurnMessage(
    messageId: string,
    opts?: PendingPromptActionOptions,
  ): Promise<DaemonRemoveMidTurnMessageResult>;
  /**
   * Ask the daemon to deliver the queued mid-turn messages now, cutting short
   * a model response that a foreground turn is streaming, unless it has
   * started a tool call.
   * Pre-flight the daemon's `session_mid_turn_send_now` capability: older
   * daemons lack the route.
   */
  sendMidTurnMessagesNow(
    opts?: PendingPromptActionOptions,
  ): Promise<DaemonSendMidTurnMessagesNowResult>;
  reorderMidTurnMessages(
    messageId: string,
    targetId: string,
    position: 'before' | 'after',
    opts?: PendingPromptActionOptions,
  ): Promise<DaemonReorderMidTurnMessagesResult>;
  /**
   * Best-effort reconciliation snapshot (queue + delivery-state rings) from the
   * daemon. Resolves `undefined` (never throws/raises a notice) when there
   * is no session or the query fails — callers preserve current state.
   * Pre-flight the
   * `session_mid_turn_message_query` capability before relying on it: older
   * daemons lack the route.
   */
  getMidTurnMessages(opts?: {
    signal?: AbortSignal;
  }): Promise<DaemonMidTurnMessagesResult | undefined>;
  getPendingPrompts(
    opts?: PendingPromptActionOptions,
  ): Promise<DaemonPendingPromptsResult>;
  removePendingPrompt(
    promptId: string,
    opts?: PendingPromptActionOptions,
  ): Promise<DaemonRemovePendingPromptResult>;
  sendShellCommand(command: string): Promise<DaemonShellCommandResult>;
  cancelShellCommand?(command?: string, executionId?: string): void;
  getTasks(opts?: GetTasksActionOptions): Promise<DaemonSessionTasksStatus>;
  getTaskRuntime(
    taskId: string,
    options?: DaemonSessionTaskRuntimeOptions,
  ): Promise<DaemonSessionTaskRuntimeStatus>;
  getWorkflowTasks(
    opts?: GetTasksActionOptions & {
      forceRefresh?: boolean;
      isCurrent?: () => boolean;
    },
  ): Promise<DaemonSessionWorkflowTasksStatus>;
  cancelTask(
    taskId: string,
    kind: DaemonSessionCancelableTaskKind,
    source?: 'cron' | 'wakeup',
    expectedSessionId?: string,
  ): Promise<{ cancelled: boolean }>;
  retryVideoDownload?(
    sessionId: string,
    taskId: string,
  ): Promise<{ retried: boolean }>;
  controlWorkflowTask(
    taskId: string,
    action: 'pause' | 'resume' | 'retry' | 'rerun' | 'delete-history',
    expectedSessionId?: string,
  ): Promise<{
    changed: boolean;
    status?: DaemonSessionWorkflowTaskStatus['status'];
    taskId?: string;
  }>;
  runSavedWorkflow(
    name: string,
    args?: unknown,
    budget?: DaemonWorkflowActionInput['budget'],
    expectedSessionId?: string,
  ): Promise<{
    started: boolean;
    status?: DaemonSessionWorkflowTaskStatus['status'];
    taskId?: string;
  }>;
  /**
   * Read one saved workflow definition (script + parsed meta). Resolves to
   * null when the name is unknown or Workflow controls are unavailable.
   */
  readSavedWorkflow(
    name: string,
  ): Promise<DaemonSessionSavedWorkflowDetail | null>;
  getGoal(): Promise<GoalStateResponse>;
  getGoalStages(): Promise<DaemonSessionGoalStagesResponse>;
  getTeam(query?: DaemonSessionTeamQuery): Promise<DaemonSessionTeamResponse>;
  getSwarm(query?: SwarmSnapshotQuery): Promise<SwarmSnapshotResponse>;
  activateSwarm?(request?: {
    title?: string;
    goal?: string;
    swarmId?: string;
  }): Promise<SwarmSnapshotResponse>;
  stopSwarm?(swarmId?: string): Promise<{ stopped: boolean }>;
  postSwarmMessage?(request: {
    swarmId?: string;
    text: string;
    requestId?: string;
  }): Promise<{
    seq: number;
    head: number;
    mentions: string[];
    all: boolean;
    deduplicated: boolean;
    warnings?: string[];
  }>;
  sendSwarmDirectMessage?(request: {
    swarmId?: string;
    memberName: string;
    text: string;
  }): Promise<{ memberName: string; workerSessionId: string }>;
  acknowledgeGoalStage(
    request?: DaemonSessionGoalStageAckRequest,
  ): Promise<DaemonSessionGoalStagesResponse | undefined>;
  controlGoal(request: GoalControlRequest): Promise<GoalStateResponse>;
  /**
   * Install a Goal snapshot obtained outside the session action layer — a
   * workspace-scoped control against the session this connection is attached
   * to — reconciled like any other snapshot. A no-op once the connection has
   * moved to another session.
   */
  applyGoalSnapshot(sessionId: string, snapshot: GoalSnapshotV2): void;
  clearGoal(): Promise<{ cleared: boolean; condition?: string }>;
  getStats(): Promise<DaemonSessionStatsStatus>;
  loadArtifacts(): Promise<DaemonSessionArtifactsEnvelope>;
  /**
   * Register an artifact this client knows about — a file a slash command
   * reported it wrote, for example. The store owns identity, so re-registering
   * the same workspace path updates the existing entry instead of duplicating.
   */
  addArtifact(
    artifact: DaemonSessionArtifactInput,
  ): Promise<DaemonSessionArtifactMutationResult>;
  listSources(options?: {
    includeSessions?: boolean;
  }): Promise<SessionSourcesResult>;
  upsertSource(source: SessionSourceInput): Promise<SessionSourceUpsertResult>;
  removeSource(sourceId: string): Promise<SessionSourceRemoveResult>;
  branchSession(options?: DaemonBranchSessionRequest): Promise<{
    sessionId: string;
    displayName: string;
    switchStarted: boolean;
    /** False when an initiated switch fails to load or is aborted. */
    switchCompleted?: Promise<boolean>;
    sourceWarnings?: string[];
  }>;
  /** "Create branch here" on the session's detached managed worktree. */
  createWorktreeBranch(name: string): Promise<DaemonWorktreeBranchResult>;
  /** "Hand off" between the managed worktree and the local checkout. */
  handoffWorktree(
    to: 'local' | 'worktree',
  ): Promise<DaemonWorktreeHandoffResult>;
  forkSession(directive: string): Promise<DaemonForkSessionResult>;
}

export interface DaemonSessionContextValue {
  store: DaemonTranscriptStore;
  connection: DaemonConnectionState;
  promptStatus: DaemonPromptStatus;
  actions: DaemonSessionActions;
}

export interface DaemonWorkspaceEventSignals {
  memoryVersion: number;
  agentsVersion: number;
  toolsVersion: number;
  settingsVersion: number;
  voiceSettingsVersion?: number;
  modelPreferencesVersion?: number;
  skillsVersion: number;
  lastSkillMutation?: DaemonSkillToggleMutation;
  skillMutationsByCwd?: Record<string, DaemonSkillToggleMutation[]>;
  mcpVersion: number;
  extensionsVersion: number;
  artifactsVersion: number;
  sourcesVersion?: number;
  /**
   * Per caller session: how many times a send it made that the daemon
   * reports back started or settled. Re-read its sub-session tasks on change.
   */
  subSessionTaskVersions?: Record<string, number>;
  lastExtensionChange?: {
    status?:
      | 'installed'
      | 'enabled'
      | 'disabled'
      | 'updated'
      | 'uninstalled'
      | 'failed';
    source?: string;
    name?: string;
    version?: string;
    error?: string;
    refreshed: number;
    failed: number;
  };
  initVersion: number;
  authVersion: number;
}

export interface ActivePrompt {
  controller: AbortController;
  promptId?: string;
  command?: string;
  executionId?: string;
  deferDetach?: (
    session: DaemonSessionClient,
    detach: () => Promise<void>,
  ) => boolean;
  replayedTurnEvents?: Map<string, DaemonEvent>;
  resolve?: (result: PromptResult) => void;
  reject?: (error: unknown) => void;
}

export interface SessionCreationNavigation {
  bound: boolean;
  retainAttachedSession?: () => boolean;
}

export type SettledPrompt =
  | { status: 'resolved'; result: PromptResult }
  | { status: 'rejected'; error: unknown };

export interface PendingSessionLoad {
  id: number;
  sessionId: string;
  mode: 'load' | 'resume' | 'attach';
  sessionContext?: DaemonProductSessionContext;
  timeout?: ReturnType<typeof setTimeout>;
  /** SDK timeout for load/resume; `0` disables its timer. */
  requestTimeoutMs?: number;
  resolve: () => void;
  reject: (error: unknown) => void;
  completion?: Promise<void>;
  signal?: AbortSignal;
  replaySource?: 'configured' | 'memory';
  /** Present until the provider takes ownership of this restored client. */
  restoredSession?: DaemonSessionClient;
  reconcilePromptActivity?: boolean;
}
