/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The private `_meta` keys the daemon and its ACP child exchange on standard
 * ACP messages, grouped by the message that carries them. Constants that were
 * exported before keep their names; `META_KEYS` holds the others.
 *
 * Plain field names inside `_meta` (`source`, `toolName`, ...) are not listed.
 * Neither are keys the daemon forwards between a client and the child without
 * naming them.
 */

// --- `initialize` request -------------------------------------------------

/** Proves to the child that its parent is the process that spawned it. */
export const PRIVATE_PARENT_CAPABILITY_META_KEY =
  'qwen-code/private-parent-capability';
/** Advertises that the daemon bridge ingests route-health notifications. */
export const MODEL_ROUTE_HEALTH_META_KEY = 'qwen.daemon.modelRouteHealth';
// A child that supports one of these four answers with the same key. Without
// the answer the daemon treats it as unsupported.
export const SESSION_RETIREMENT_RECEIPT_META_KEY =
  'qwen.dev/sessionRetirementReceipt';
export const ACTIVE_WORK_HEARTBEAT_META_KEY = 'qwen.daemon.activeWorkHeartbeat';
export const CHANNEL_STARTUP_PROFILE_META_KEY =
  'qwen.daemon.channelStartupProfile';
export const CHANNEL_LIVENESS_META_KEY = 'qwen.daemon.channelLiveness';
/**
 * Advertises that the daemon can schedule durable tasks on the child's behalf.
 * A child that delegates durable cron scheduling to `qwen serve` echoes `1` in
 * its `initialize` response `_meta`; legacy children omit it and keep running
 * their own per-session scheduler.
 */
export const DAEMON_SCHEDULED_TASKS_META_KEY = 'qwen.daemon.scheduledTasks';

// --- `initialize` request, `clientCapabilities._meta` ---------------------
// See also `META_KEYS`.

export const QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY =
  'qwen.structuredQuestions';
export const DESKTOP_PROJECT_CAPABILITY = 'qwen.desktopProject';
/**
 * The client capability (`clientCapabilities._meta`) naming the Mod row
 * sites a client draws. The child then runs each session's Mods on the
 * `desktop` surface and answers `sessionModRow` for those sites.
 */
export const MOD_ROWS_CLIENT_CAPABILITY = 'qwen.modRows';
/**
 * Capability advertised in `initialize.clientCapabilities._meta` by a
 * same-host `qwen serve` daemon to let its child `qwen --acp` process stage
 * oversized text writes and bulk load-replay envelopes through a private
 * daemon-owned `0o700` directory instead of serializing >256 KiB inline over
 * the single-threaded ACP stdio NDJSON pipe.
 */
export const SAME_HOST_STAGING_CAPABILITY_META_KEY = 'qwenSameHostStaging';
/**
 * Advertises that the daemon bridge acknowledges deferred recovered-shell
 * report markers after a successful session restore.
 */
export const RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY =
  'qwen.recoveredShellReportsAck';

// --- `initialize` response ------------------------------------------------

/**
 * ACP initialize-response metadata proving that the child consumed the
 * private activation marker and installed the required executor callback.
 */
export const EXTERNAL_TOOL_GUARD_READY_META_KEY =
  'qwen-code/external-tool-guard-ready';

// --- `session/new`, `session/load` and `session/resume` requests ----------

export const SESSION_SOURCE_META_KEY = 'qwen.session.source';
/** The child answers with the engine that runs the session. */
export const SESSION_EXECUTION_ENGINE_META_KEY = 'qwen.session.executionEngine';
/** The child answers with the directory it applied. */
export const SESSION_INITIAL_CWD_META_KEY = 'qwen.session.initialCwd';

// --- `session/new` request ------------------------------------------------

export const REQUESTED_SESSION_ID_META_KEY = 'qwen-code/sessionId';
export const SESSION_INITIALIZATION_DEADLINE_META_KEY =
  'qwen.daemon.sessionInitializationDeadlineMs';
export const SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY =
  'qwen.session.startupSubscriptionModel';
export const WORKTREE_MCP_DEFER_META_KEY = 'qwen.session.deferMcpDiscovery';
/** Also on the new, load and resume responses, as the policy in effect. */
export const SESSION_AUTOMATIC_MEMORY_META_KEY = 'automaticMemory';

// --- `session/load` and `session/resume` requests -------------------------

export const LOAD_REPLAY_MODE_META_KEY = 'qwen.session.loadReplayMode';
export const LOAD_REPLAY_PAGE_SIZE_META_KEY = 'qwen.session.loadReplayPageSize';
export const LOAD_REPLAY_HIDE_INHERITED_META_KEY =
  'qwen.session.loadReplayHideInherited';
/** The child answers with the outcome under the same key. */
export const SESSION_PROMPT_RECONCILIATION_META_KEY =
  'qwen.session.promptReconciliation';
/**
 * Request `_meta` key on the child-bound `session/load` / `session/resume`
 * telling the child NOT to emit the restore hint and NOT to skip finalizing
 * the trailing ask_user_question during replay. The daemon sets it when it
 * already knows it will decline the re-hang (no attached client, fork
 * restore) — keeping the replay skip and the re-hang decision in lockstep.
 */
export const DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY =
  'qwen.daemon.suppressRestoreAskUserQuestion';
export const DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY =
  'qwen.daemon.suppressWorktreeContextRestore';
export const DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY =
  'qwen.daemon.deferAutomaticWorkUntilCwdRestore';

// --- `session/new`, `session/load` and `session/resume` responses ---------

export const SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY =
  'qwen.automaticMemoryOptOut';
export const LOAD_REPLAY_META_KEY = 'qwen.session.loadReplay';
/** Takes the place of `LOAD_REPLAY_META_KEY` when the envelope is staged. */
export const STAGED_LOAD_REPLAY_META_KEY = 'qwenLoadReplayStaged';
/** A hint on the response; on `session/prompt` it starts the restored ask. */
export const DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY =
  'qwen.daemon.restoreAskUserQuestion';

// --- `session/prompt` request ---------------------------------------------
// See also `META_KEYS`.

export const INVOCATION_CONTEXT_META_KEY = 'qwen-code/invocation';
export const TURN_SKILL_LEASE_META_KEY = 'qwen.daemon.turnSkillLease';
export const TURN_TIMING_REQUEST_META_KEY = 'qwen.includeTurnTiming';
export const DAEMON_MODEL_PROMPT_META_KEY = 'qwen.daemon.modelPrompt';
export const DAEMON_TURN_MODEL_OVERRIDE_META_KEY =
  'qwen.daemon.turnModelOverride';
export const DAEMON_EXPECTED_APPROVAL_MODE_META_KEY =
  'qwen.daemon.expectedApprovalMode';
export const DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY =
  'qwen.daemon.approvalModeBeforeStart';
export const DAEMON_CHANNEL_DELIVERY_META_KEY = 'qwen.daemon.channelDelivery';
export const DAEMON_SUBMITTED_PROMPT_META_KEY = 'qwen.daemon.submittedPrompt';
export const DAEMON_USER_PROMPT_META_KEY = 'qwen.daemon.userPrompt';
export const DAEMON_PROMPT_SOURCE_META_KEY = 'qwen.daemon.promptSource';
export const DAEMON_PROMPT_DISPLAY_TEXT_META_KEY =
  'qwen.daemon.promptDisplayText';
// Bare (unprefixed) key by contract: the SDK wire type
// (`sdk-typescript/src/daemon/ui/types.ts`) and already-written transcripts
// pin the value, so it must stay `inputAnnotations`.
export const DAEMON_INPUT_ANNOTATIONS_META_KEY = 'inputAnnotations';
// Wire twins of channel-base's keys of the same names; the packages have no
// dependency path between them, so a cross-package test
// (`channel-prompt-wire-key.test.ts`) pins the values.
export const CHANNEL_ATTENDANCE_META_KEY = 'qwen.channel.attendance';
export const CHANNEL_PROMPT_META_KEY = 'qwen.channel.prompt';
export const CHANNEL_OUTPUT_MODE_META_KEY = 'qwen.channel.outputMode';
/** The child repeats it on the approvals and updates of the workflow. */
export const CHANNEL_WORKFLOW_ORIGIN_META_KEY = 'qwen.channel.workflowOrigin';
export const DAEMON_ATTACHMENT_REFERENCES_META_KEY =
  'qwen.daemon.attachmentReferences';
// On the content blocks of a prompt or of a queued mid-turn message.
export const DAEMON_ATTACHMENT_CONTEXT_META_KEY =
  'qwen.daemon.attachmentContext';
export const DAEMON_ATTACHMENT_PATH_META_KEY = 'qwen.daemon.attachmentPath';

// --- `session/prompt` response --------------------------------------------
// See also `META_KEYS`.

export const TURN_TIMING_META_KEY = 'qwen.turnTiming';

// --- `session/cancel` -----------------------------------------------------

export const PROMPT_CANCEL_REASON_META_KEY = 'qwen.cancelReason';

// --- `session/set_model` request ------------------------------------------

export const SESSION_MODEL_PERSIST_DEFAULT_META_KEY =
  'qwen.session.modelPersistDefault';
export const SESSION_MODEL_SWITCH_ROUTE_META_KEY = 'qwenModelSwitchRoute';

// --- `session/set_config_option` ------------------------------------------

export const PERSIST_REASONING_SELECTION_META_KEY =
  'qwenCode/persistReasoningSelection';
export const SEED_REASONING_DEFAULT_META_KEY = 'qwenCode/seedReasoningDefault';
export const PERSIST_MODEL_REASONING_PREFERENCE_META_KEY =
  'qwenCode/persistModelReasoningPreference';
/** On the response, and on the `config_option_update` the child sends. */
export const REASONING_SELECTION_PERSISTED_META_KEY =
  'qwenCode/reasoningSelectionPersisted';
export const REASONING_SELECTION_PERSISTED_SCOPE_META_KEY =
  'qwenCode/reasoningSelectionPersistedScope';
export const REASONING_SELECTION_PERSISTED_KEY_META_KEY =
  'qwenCode/reasoningSelectionPersistedKey';

// --- `session/update` -----------------------------------------------------
// See also `META_KEYS`.

export const QWEN_AGENT_MESSAGE_META_KEY = 'qwenAgentMessage';

// --- `session/request_permission` response --------------------------------

/**
 * Response `_meta` key on `session/request_permission` cancellations telling
 * the child WHY the bridge resolved a cancel (`timeout` / `agent_cancelled`
 * / `session_closed`). The ACP wire frame itself only carries
 * `{outcome:'cancelled'}`; the child uses this to avoid persisting a
 * fabricated "canceled by the user" tool result when an unattended restore
 * prompt's permission wait timed out or the session closed.
 */
export const DAEMON_PERMISSION_CANCEL_REASON_META_KEY =
  'qwen.daemon.permissionCancelReason';
export const DESKTOP_PROJECT_RESULT_META_KEY = 'qwen.desktopProjectResult';

// --- `fs/write_text_file` request -----------------------------------------

export const STAGED_WRITE_META_KEY = 'qwenStagedWrite';

// --- Trace context, on the new, load, resume and prompt requests ----------

export const DAEMON_TRACEPARENT_META_KEY = 'qwen.telemetry.traceparent';
export const DAEMON_TRACESTATE_META_KEY = 'qwen.telemetry.tracestate';

export const META_KEYS = {
  // `initialize` request, `clientCapabilities._meta`
  goalProposals: 'qwen.goalProposals',
  /** Also on a `session/prompt` request that allows such questions. */
  asyncQuestions: 'qwen.asyncUserQuestions',
  videoArtifacts: 'qwen.videoArtifacts',
  mcpAppHost: 'qwen.mcpAppHost',

  // `session/prompt` request
  retry: 'qwen.daemon.retry',
  /**
   * Trusted continuation marker. `sendPrompt` strips it from every caller and
   * re-arms it only for the trusted `continueSession` dispatch (the
   * `isContinue` flag), so an external `POST /session/:id/prompt` can never
   * smuggle it in to trigger a continuation that skips `continueLastTurn()`'s
   * accept/reject pre-check. Mirrors how `retry` is stripped and re-armed.
   */
  continueLastTurn: 'qwen.daemon.continueLastTurn',
  confirmCancellation: 'qwen.daemon.confirmCancellation',
  followupSuggestionCount: 'qwen.daemon.followupSuggestionCount',
  goalProposalApproval: 'qwen.goalProposalApproval',

  // `session/prompt` response
  branchPoint: 'qwen.branchPoint',
  promptBlocked: 'qwen.promptBlocked',
  promptCancelled: 'qwen.promptCancelled',

  // `session/set_model` response
  modelSwitch: 'qwenModelSwitch',

  // A session's `configOptions`, on the reasoning option
  reasoning: 'qwenCode/reasoning',

  // `session/update`
  discreteMessage: 'qwenDiscreteMessage',
  transcript: 'qwenTranscript',
  recordId: 'qwen.session.recordId',

  // `session/request_permission` request, in its top-level _meta.
  childPermissionRequestId: 'qwen.childPermissionRequestId',

  // `session/request_permission` request, on the tool call
  interactionKind: 'qwenInteractionKind',
  questions: 'qwenQuestions',
  /** Also on the tool call's `session/update`. */
  backgroundApproval: 'backgroundWorkflowApproval',
} as const;
