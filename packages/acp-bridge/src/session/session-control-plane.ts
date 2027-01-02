/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  buildModelSwitchedEventData,
  publishReasoningEffortUpdateFromResponse,
  rememberAdvertisedSessionState,
  resolveAdvertisedReasoningEffort,
  withEffortInitialSelection,
  type AdvertisedSessionState,
} from './session-timeline-events.js';
import { privateThreads } from './private-restricted-thread.js';
import { createApprovalModeGuardTracker } from './approval-mode-guard.js';
import { hydrateRestoredTitle } from './session-title-hydration.js';
import {
  applyOptimisticInitialTitle,
  shouldUpgradePendingInitialTitle,
  type PendingInitialTitle,
} from './session-initial-title.js';
import { materializeShellCwd } from './session-shell-materialization.js';
import {
  clearLiveSessionPromptTime,
  prefetchRestorePromptTime,
  preloadRestoredSessionTimeline,
  resolveInitialSessionRecencyAt,
  resolvePlainSessionStartCommit,
} from './live-session-timeline.js';
import {
  createLiveSummaryVersionTracker,
  type LiveSummaryVersionTracker,
} from './live-summary-tracking.js';
import {
  applySessionStartupConfig,
  assertStartupPlanModeApplied,
  confirmStartupAutomaticMemory,
  extractAutomaticMemoryMeta,
  modelIdFromConfigOptionResponse,
  parseStartupOptions,
  stripInternalAutomaticMemoryMeta,
  type SessionStartupConfig,
} from './session-startup-config.js';
import { readConfirmedSessionContextStatus } from './session-model-status.js';
import {
  applySessionPrUnbind,
  validateSessionDisplayName,
  validateSessionMetadataPrUpdate,
} from './session-metadata.js';
import { createTranscriptPageReader } from '../replay/local-transcript-read.js';
import { createSessionChapterTitleHandler } from './session-chapter-title.js';
import {
  createSameHostStagingManager,
  discardStagedLoadReplayState,
  resolveStagedLoadReplayState,
} from '../utils/same-host-staging.js';
import { resolveSessionTasksStatus } from './workflow-history.js';
import {
  SessionRetirementError,
  SessionRetirementLedger,
  isRetirementId,
  type SessionRetirementIdentity,
  type SessionRetirementReceipt,
} from './session-retirement.js';
import {
  runGenerateSessionRecap,
  runSuggestSessionTitle,
  type SessionTitleSuggestionDeps,
} from './session-title-suggestion.js';
import { randomUUID } from 'node:crypto';
import * as desktopProject from '../desktop-project-permission.js';
import { forwardPrompt } from '../channel/channel-connection.js';
import {
  capacityCloseStillAllowed,
  channelSubscribersAreEvictable,
  forgetChannelWorkerClient,
  recordChannelWorkerClient,
  type ChannelWorkerRole,
} from './channel-worker-eviction.js';
import { requestChild } from '../channel/request-child.js';
import {
  isHumanPrompt,
  reportUserMessageAccepted,
} from './session-user-message.js';
import * as modelSwitch from './model-switch-guard.js';
import * as path from 'node:path';
import {
  type CancelNotification,
  type ClientSideConnection,
  type ContentBlock,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  RequestError,
  type SessionUpdate,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModelRequest,
  type SetSessionModelResponse,
} from '@agentclientprotocol/sdk';
import type {
  ApprovalMode,
  InvocationContextV1,
  RebuiltSessionArtifactSnapshot,
  SessionPromptReconciliationResult,
  ShellOutputEvent,
} from '@qwen-code/qwen-code-core';
import { TrustGateError } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  TURN_RESULT_CODE_TEXT_TRUNCATED,
  TURN_RESULT_TEXT_MAX_CHARS,
  normalizeTurnResultError,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { GeneratedUiStateError } from '@qwen-code/qwen-code-core/services/generated-ui-state.js';
import {
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  normalizeSnapshotPayload,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import {
  SESSION_PR_LIST_LIMIT,
  canonicalDependencyBindingUrl,
  canonicalSessionPrUrl,
  toSessionPrInfo,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  reconcileSessionPrList,
  recordSessionPrWrite,
  resolveMetadataPrSource,
  seedSessionPrList,
} from './session-pr-merge.js';
import {
  SessionSourceError,
  validateSessionSourceInput,
} from '@qwen-code/qwen-code-core/services/session-sources.js';
import { SESSION_TRANSCRIPT_MAX_LIMIT } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  DAEMON_TRACEPARENT_META_KEY,
  DAEMON_TRACESTATE_META_KEY,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import {
  TURN_TIMING_META_KEY,
  TURN_TIMING_REQUEST_META_KEY,
  parseTurnTimingMeta,
} from '@qwen-code/qwen-code-core/telemetry/turn-timing.js';
import {
  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
} from '@qwen-code/qwen-code-core/utils/conversations-runtime-marker.js';
import {
  INVOCATION_CONTEXT_META_KEY,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
} from '@qwen-code/qwen-code-core/utils/invocation-context.js';
import type { AcpChannel, AcpChannelExitInfo } from '../channel/channel.js';
import { channelFactoryForwardsChildEnv } from '../channel/child-env-forwarding.js';
import type { HarnessChannel } from '../channel/channel-lifecycle.js';
import {
  DEFAULT_RING_SIZE,
  EVENT_SCHEMA_VERSION,
  normalizeMaxRingBytes,
  type BridgeEvent,
  type EventBus,
  type LiveReplayMode,
} from '../eventBus.js';
import { MID_TURN_MESSAGES_REORDERED_EVENT } from '../daemonEventTypes.js';
import { clearSessionRetryStatus } from '../utils/retry-status.js';
import {
  JOURNAL_GROWTH_HARD_CAP_BYTES,
  normalizeCompactedReplayMaxBytes,
  normalizeJournalGrowthPoolBytes,
  normalizeMaxJournalBytes,
  normalizeMaxJournalEvents,
  type JournalGrowthSessionLimit,
} from '../replay/compactionEngine.js';
import { buildSessionEventBus } from './session-event-bus.js';
import { entryBus, transferRacedEvents } from './raced-restore-events.js';
import {
  ackDeferredShells,
  ackLoadedShells,
  ackShellsOnSubscribe as armShellAck,
  includeRecoveredShellNotices,
} from './recovered-shell-ack.js';
import {
  attachPromptTerminalReconciliation,
  createPromptSettledCloseController,
  promptReconciliationRequestMeta,
  resolveMaxDetachedRetainedSessions,
  takePromptReconciliationResult,
} from './session-detached-retention.js';
import { createSessionAttachFastPath } from './session-attach-fast-path.js';
import {
  createResetPendingMethods,
  ResetPendingBarrier,
} from './reset-pending-barrier.js';
import { createJournalGrowthPolicy } from '../replay/journalGrowthPolicy.js';
import { summarizeReplay } from '../replay/replay-summary.js';
import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  SessionRestoreTimeoutError,
  createIdleWorkspaceExtensionsStatus,
  createIdleWorkspaceHooksStatus,
  createIdleWorkspaceMcpStatus,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  SKIP_RETRY_DELAY_EXT_METHOD,
  STATUS_SCHEMA_VERSION,
  workflowBudgetError,
  type ServeSessionContextStatus,
  type ServeWorkspaceMcpResourcesStatus,
  type ServeWorkspaceMcpStatus,
  type ServeWorkspaceMcpToolsStatus,
} from '../status.js';
import {
  GENERATED_UI_STATE_GET_METHOD,
  GENERATED_UI_STATE_SET_METHOD,
  MCP_APP_METHODS,
  PERMISSIONS_SET_RULES_METHOD,
  SESSION_LOAD_UPDATES_METHOD,
  SESSION_SOURCES_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import {
  META_KEYS,
  QWEN_AGENT_MESSAGE_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import type { SessionForkAgentResult } from '@qwen-code/acp-protocol/child/families/agents.js';
import type {
  DeleteMessageGroupsResponse,
  SessionBranchParams,
  SessionRewindResult,
} from '@qwen-code/acp-protocol/child/families/history.js';
import type {
  DaemonToChildRequests,
  ParamsOf,
  ResultOf,
} from '@qwen-code/acp-protocol/child/contract.js';
import type { WorkspaceChangeParams } from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import type { WorkspaceMcpManageResult } from '@qwen-code/acp-protocol/child/families/mcp.js';
import type {
  UserLanguageParams,
  UserLanguageResult,
} from '@qwen-code/acp-protocol/child/families/mode-model.js';
import type { SkillsRefreshParams } from '@qwen-code/acp-protocol/child/families/skills.js';
import type * as ui from '@qwen-code/acp-protocol/child/families/ui.js';
import type {
  SessionTurnStatusResult,
  TurnResultRecordPayload,
} from '@qwen-code/acp-protocol/child/families/turn-control.js';
import {
  createSessionStatusReadCoordinator,
  isWorkspaceContextInvalidatingMethod,
} from './session-status-read-cache.js';
import {
  countActiveSessionSlots,
  createFreshSessionAdmissionReserver,
  createSessionIdleControls,
  hasInFlightPromptActivity,
  hasLocalIdleEvictionBlocker,
  parseMaxSessions,
  resolveIdleSessionTimingOptions,
} from './idle-session-eviction.js';
import {
  BranchWhilePromptActiveError,
  CdWhilePromptActiveError,
  SessionNotFoundError,
  RestoreInProgressError,
  InvalidSessionScopeError,
  PromptQueueFullError,
  WorkspaceMismatchError,
  InvalidClientIdError,
  SessionShellClientRequiredError,
  SessionShellDisabledError,
  // Mediator's `vote()` validates `optionId in allowedOptionIds`,
  // but the bridge ALSO throws `InvalidPermissionOptionError`
  // pre-mediator when a wire client tries to inject the cancel
  // sentinel via a `selected` outcome — without this guard, a
  // wire-supplied `optionId === CANCEL_VOTE_SENTINEL` would
  // short-circuit all policy dispatch.
  InvalidPermissionOptionError,
  InvalidSessionMetadataError,
  isNotCurrentlyGeneratingCancelError,
  SessionBusyError,
  InvalidRewindTargetError,
  PromptDeadlineExceededError,
  BridgeChannelQuarantinedError,
  McpAuthenticationInProgressError,
  SessionCwdChangedError,
  SessionResetPendingError,
  SessionLimitExceededError,
  WorkspaceDrainingError,
  WorkspaceRuntimeStopError,
  StandaloneSessionSpawnError,
  RequestedSessionIdRejectedError,
  ManagedSessionBranchUnsupportedError,
  WorkspaceChangePartiallyAppliedError,
  type BridgeChannelUnavailableReason,
} from '../bridgeErrors.js';
import {
  resolveSessionRestoreTimeoutMs,
  restoreRetryAfterSeconds,
} from './session-restore-timeout.js';
import {
  canonicalizeWorkspace,
  translateAndCheckAbsoluteWorkspacePath,
} from '../utils/workspacePaths.js';
import {
  DAEMON_OWNED_STANDALONE_CREATION_KEY,
  isReservedStandaloneSessionSourceType,
  isScheduledTaskRunSource,
  parseSessionSource,
  SESSION_SOURCE_META_KEY,
  STANDALONE_SESSION_SOURCE_TYPE,
} from './session-source.js';
import { publishReasoningSelectionPersisted } from './reasoning-selection-event.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  SHELL_COMMAND_TIMEOUT_MS,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_MAX_SESSION_HOLDS,
  ACTIVE_WORK_STALE_INTERVALS,
  type ActiveWorkHeartbeatCapabilityV1,
  type ActiveWorkHoldCategory,
  type ActiveWorkSnapshotV1,
  CHANNEL_ATTENDANCE_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  DAEMON_CHANNEL_DELIVERY_META_KEY,
  DAEMON_ATTACHMENT_REFERENCES_META_KEY,
  DAEMON_EXPECTED_APPROVAL_MODE_META_KEY,
  DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY,
  DAEMON_INPUT_ANNOTATIONS_META_KEY,
  TURN_SKILL_LEASE_META_KEY,
  TURN_SKILL_LEASE_METHOD,
  DAEMON_MODEL_PROMPT_META_KEY,
  DAEMON_TURN_MODEL_OVERRIDE_META_KEY,
  DAEMON_PROMPT_DISPLAY_TEXT_META_KEY,
  IMAGE_ONLY_PROMPT_TEXT,
  DAEMON_SUBMITTED_PROMPT_META_KEY,
  DAEMON_USER_PROMPT_META_KEY,
  DAEMON_PROMPT_SOURCE_META_KEY,
  SUBMITTED_PROMPT_META_KEY,
  DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY,
  DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY,
  DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY,
  DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY,
  SESSION_INITIAL_CWD_META_KEY,
  LOAD_REPLAY_BULK_MODE,
  LOAD_REPLAY_HIDE_INHERITED_META_KEY,
  LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_META_KEY,
  LOAD_REPLAY_MODE_META_KEY,
  LOAD_REPLAY_PAGE_SIZE_META_KEY,
  LOAD_REPLAY_VERSION,
  MID_TURN_SEND_NOW_METHOD,
  MID_TURN_RECONCILIATION_RING_SIZE,
  PROMPT_CANCEL_METHOD,
  PROMPT_CANCEL_REASON_META_KEY,
  USER_CANCEL_ABORT_REASON,
  REQUESTED_SESSION_ID_META_KEY,
  SESSION_INITIALIZATION_DEADLINE_META_KEY,
  SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND,
  SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
  activeWorkCloseRetryDelayMs,
  getPromptCancelAbortReason,
  isValidTrustedModelPrompt,
  parseBackgroundNotificationTurn,
  sessionCloseDrainBudgetMs,
  type ShellCommandResult,
  type BackgroundNotificationTurn,
  type BridgeSession,
  type BridgeSpawnRequest,
  type BridgeRestoreSessionRequest,
  type BridgeSessionState,
  type BridgeRestoredSession,
  type BridgeSessionSummary,
  type SessionRetryStatus,
  type BridgeRuntimeStopRequest,
  type BridgeRuntimeStopResult,
  type BridgeRuntimeStopSnapshot,
  type SessionPrInfo,
  type BridgeTurnStatus,
  type BridgeSessionCatalogVersion,
  type BridgePendingInteraction,
  type BridgeClientRequestContext,
  type CloseSessionOpts,
  type AcpSessionBridge,
  type MidTurnQueueEntry,
  type PendingPromptEntry,
  type BridgeChannelQuarantineSnapshot,
  type BridgeDaemonStatusSnapshot,
  type BridgeConversationDirectoryExpectation,
  type ChangeSessionCwdRequest,
  type ChangeSessionCwdResult,
  type BridgeAutoMemoryTopic,
  type BridgeWorkspaceMemoryDreamResult,
  type BridgeWorkspaceMemoryForgetRequest,
  type BridgeWorkspaceMemoryForgetResult,
  type BridgeWorkspaceMemoryForgetMatch,
  type BridgeWorkspaceMemoryRememberRequest,
  type BridgeWorkspaceMemoryRememberResult,
  type BridgeSessionTranscriptPage,
  type BridgeSessionTranscriptPageRequest,
  type BridgeSessionTurnIndexPage,
  type BridgeSessionTurnIndexPageRequest,
  type BridgeGenerationStreamEvent,
  type BridgeWorkspaceGenerationStreamEvent,
  type BridgePromptContentBlock,
  type BridgePromptRequest,
} from '../bridgeTypes.js';
import type {
  ChannelWorkExclusions,
  createChannelHarness,
} from '../channel/channel-harness.js';
import {
  describeShardCandidateFor,
  resolveMaxSessionsPerChild,
  resolveShardMemoryHighWaterBytes,
  selectIdleChannelCandidate,
  createDeferred,
  withChannelPathSpan,
} from '../channel/channel-sharding.js';
import {
  createShardBroadcastContext,
  planWedgedShardRetry,
  reconcileCompletedMcpAuthentications,
  fanOutExtMethodToSiblingShards,
  fanOutWorkspaceCommandToShards,
  isShardFanoutMethod,
} from '../channel/channel-broadcast.js';
import {
  createChannelResourceTracker,
  getFreshChildRssBytes,
} from '../channel/channel-resource-snapshot.js';
import { createRuntimeMcpShardSynchronizer } from './runtime-mcp-shards.js';
import {
  channelUnavailableReject,
  raceChannelUnavailable,
} from '../channel/channel-transport.js';
import { raceLongLived } from '../utils/race-long-lived.js';
import { withTimeout } from '../utils/with-timeout.js';
import {
  buildChannelQuarantineTelemetry,
  canClearWorkspaceChangeQuarantine,
  collectQuarantinedChannelSnapshots,
  type ChannelQuarantine,
} from '../channel/channel-quarantine.js';
import {
  isSessionAttachmentReference,
  SessionAttachmentReferenceError,
  SessionAttachmentStore,
  withAttachmentDegradationMarker,
} from './sessionAttachments.js';
import type {
  BridgeExecutionEngine,
  BridgeExecutionSelection,
  BridgeOptions,
  BridgeSessionLifecycleEvent,
  BridgeTelemetry,
  LiveScreenContextCaptureHandler,
  LiveSpeakToUserHandler,
  LiveTaskToolRequestHandler,
  PromptLedgerSink,
} from '../bridgeOptions.js';
import { SESSION_EXECUTION_ENGINE_META_KEY } from '../bridgeOptions.js';
import type {
  PromptLedgerRecord,
  PromptLedgerTerminalRecord,
} from '../replay/prompt-ledger.js';
import { MCP_RESTART_SERVER_DEADLINE_MS } from '../utils/mcpTimeouts.js';
import { defaultSpawnChannelFactory } from '../channel/spawnChannel.js';
import { writeStderrLine } from '../internal/stderrLine.js';
import {
  BridgeClient,
  clearGoalTurn,
  hasAvailableWorkflowApprovalClient,
  KNOWN_APPROVAL_MODES,
  type BridgeClientDeferredArtifactBatch,
} from '../bridgeClient.js';
import { GenerationStreamQueue } from './generation-stream.js';
import {
  PromptDispatchWaiter,
  canSkipSuppressedSpawnRpc as skipRpc,
} from './prompt-dispatch-waiter.js';
import {
  CANCEL_VOTE_SENTINEL,
  createNoOpPermissionAuditPublisher,
  MultiClientPermissionMediator,
  type PermissionAuditPublisher,
} from '../permission/permissionMediator.js';
import { PermissionForbiddenError } from '../bridgeErrors.js';
import {
  SessionArtifactStore,
  isArtifactRestoreFailureWarning,
  makeClientArtifactInput,
  publicArtifactsEqual,
  type DaemonSessionArtifact,
  type SessionArtifactChange,
  type SessionArtifactMutationResult,
  type SessionArtifactPersistence,
} from './sessionArtifacts.js';
import { prepareOutputTurn } from './output-discovery-turn.js';

const NOOP_BRIDGE_TELEMETRY: BridgeTelemetry = {
  captureContext: () => undefined,
  runWithContext(_captured, fn) {
    return fn();
  },
  withSpan(_operation, _attributes, fn) {
    return fn();
  },
  event() {},
  injectPromptContext(request) {
    const meta = (request as { _meta?: unknown })._meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      return request;
    }
    const record = meta as Record<string, unknown>;
    if (
      !(DAEMON_TRACEPARENT_META_KEY in record) &&
      !(DAEMON_TRACESTATE_META_KEY in record)
    ) {
      return request;
    }
    const nextMeta = { ...record };
    delete nextMeta[DAEMON_TRACEPARENT_META_KEY];
    delete nextMeta[DAEMON_TRACESTATE_META_KEY];
    return { ...request, _meta: nextMeta };
  },
};

const KNOWN_SESSION_UPDATE_TYPES = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'available_commands_update',
  'current_mode_update',
  'config_option_update',
  'session_info_update',
  'usage_update',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sessionSourceRequestMeta(
  sourceType: string | undefined,
  sourceId: string | undefined,
  daemonOwnedStandaloneCreation = false,
): Record<string, unknown> {
  return sourceType
    ? {
        [SESSION_SOURCE_META_KEY]: {
          sourceType,
          ...(sourceId !== undefined ? { sourceId } : {}),
          ...(daemonOwnedStandaloneCreation
            ? { [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true }
            : {}),
        },
      }
    : {};
}

function sameConversationDirectoryExpectation(
  left: BridgeConversationDirectoryExpectation,
  right: BridgeConversationDirectoryExpectation,
): boolean {
  return (
    left.canonicalSessionId === right.canonicalSessionId &&
    left.root.canonicalPath === right.root.canonicalPath &&
    left.root.device === right.root.device &&
    left.root.inode === right.root.inode &&
    left.child.name === right.child.name &&
    left.child.canonicalPath === right.child.canonicalPath &&
    left.child.device === right.child.device &&
    left.child.inode === right.child.inode
  );
}

function standaloneWorkingDirectoryMissingError(): RequestError {
  return new RequestError(
    -32004,
    'The standalone working directory is missing.',
    { errorKind: 'working_directory_missing' },
  );
}

/**
 * Only the daemon's authenticated channel-worker path can populate the
 * user-facing display projection. Every other source echoes its prompt content
 * verbatim. Single source of truth for the echo, pending-entry text, and child
 * metadata so their `''`/undefined semantics cannot drift apart.
 */
function getChannelPromptDisplayText(
  entry: Pick<SessionEntry, 'sourceType'>,
  displayText: string | undefined,
): string | undefined {
  return entry.sourceType === 'channel' && typeof displayText === 'string'
    ? displayText
    : undefined;
}

function isDefinitiveAcpRequestError(error: unknown): boolean {
  if (error instanceof RequestError) return true;
  if (!isRecord(error)) return false;
  return (
    typeof error['code'] === 'number' &&
    Number.isInteger(error['code']) &&
    typeof error['message'] === 'string'
  );
}

function getCanonicalModelId(response: unknown, fallback: string): string {
  if (!isRecord(response) || !isRecord(response['_meta'])) return fallback;
  const modelSwitch = response['_meta'][META_KEYS.modelSwitch];
  if (!isRecord(modelSwitch)) return fallback;
  const modelId = modelSwitch['modelId'];
  return typeof modelId === 'string' ? modelId : fallback;
}

function isBulkReplayUpdate(value: unknown): value is SessionUpdate {
  if (!isRecord(value)) return false;
  const updateType = value['sessionUpdate'];
  return (
    typeof updateType === 'string' && KNOWN_SESSION_UPDATE_TYPES.has(updateType)
  );
}

function describeLoadReplayValue(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

function extractLoadReplayResponse(state: BridgeSessionState): {
  state: BridgeSessionState;
  updates: SessionUpdate[];
  anchorRecordId?: string;
  partial?: true;
  replayError?: string;
  hasMore?: boolean;
} {
  const meta = isRecord(state._meta) ? state._meta : undefined;
  const replay = meta?.[LOAD_REPLAY_META_KEY];
  if (replay === undefined) return { state, updates: [] };
  if (!isRecord(replay) || replay['v'] !== LOAD_REPLAY_VERSION) {
    const version = isRecord(replay) ? replay['v'] : undefined;
    throw new Error(
      `Invalid qwen.session.loadReplay payload ` +
        `(type=${describeLoadReplayValue(replay)}, version=${JSON.stringify(version)})`,
    );
  }
  const rawUpdates = replay['updates'];
  if (!Array.isArray(rawUpdates)) {
    throw new Error(
      `Invalid qwen.session.loadReplay updates ` +
        `(version=${LOAD_REPLAY_VERSION}, count=not-array)`,
    );
  }
  if (rawUpdates.length > LOAD_REPLAY_MAX_UPDATES) {
    throw new Error(
      `qwen.session.loadReplay updates exceed limit ` +
        `(${rawUpdates.length} > ${LOAD_REPLAY_MAX_UPDATES})`,
    );
  }
  const partial = replay['partial'];
  if (partial !== undefined && partial !== true) {
    throw new Error(
      `Invalid qwen.session.loadReplay partial ` +
        `(version=${LOAD_REPLAY_VERSION}, partial=${JSON.stringify(partial)})`,
    );
  }
  const replayError = replay['replayError'];
  if (replayError !== undefined && typeof replayError !== 'string') {
    throw new Error(
      `Invalid qwen.session.loadReplay replayError ` +
        `(version=${LOAD_REPLAY_VERSION}, replayError=${describeLoadReplayValue(replayError)})`,
    );
  }
  const hasMore = replay['hasMore'];
  if (hasMore !== undefined && typeof hasMore !== 'boolean') {
    throw new Error(
      `Invalid qwen.session.loadReplay hasMore ` +
        `(version=${LOAD_REPLAY_VERSION}, hasMore=${describeLoadReplayValue(hasMore)})`,
    );
  }
  const anchorRecordId = replay['anchorRecordId'];
  if (anchorRecordId !== undefined && typeof anchorRecordId !== 'string') {
    throw new Error(
      `Invalid qwen.session.loadReplay anchorRecordId ` +
        `(version=${LOAD_REPLAY_VERSION}, anchorRecordId=${describeLoadReplayValue(anchorRecordId)})`,
    );
  }
  const invalidUpdateIndex = rawUpdates.findIndex(
    (update) => !isBulkReplayUpdate(update),
  );
  if (invalidUpdateIndex !== -1) {
    const invalidUpdate = rawUpdates[invalidUpdateIndex];
    const discriminator = isRecord(invalidUpdate)
      ? invalidUpdate['sessionUpdate']
      : undefined;
    throw new Error(
      `Invalid qwen.session.loadReplay update at index ${invalidUpdateIndex} ` +
        `(version=${LOAD_REPLAY_VERSION}, count=${rawUpdates.length}, ` +
        `sessionUpdate=${JSON.stringify(discriminator)})`,
    );
  }

  const nextMeta = { ...(meta ?? {}) };
  delete nextMeta[LOAD_REPLAY_META_KEY];
  const cleanState: BridgeSessionState = { ...state };
  if (Object.keys(nextMeta).length > 0) {
    cleanState._meta = nextMeta;
  } else {
    delete cleanState._meta;
  }
  return {
    state: cleanState,
    updates: rawUpdates,
    ...(typeof anchorRecordId === 'string' ? { anchorRecordId } : {}),
    ...(partial === true ? { partial: true as const } : {}),
    ...(typeof replayError === 'string' ? { replayError } : {}),
    ...(hasMore === true ? { hasMore: true } : {}),
  };
}

function takeRestoreAskUserQuestionHint(state: BridgeSessionState): {
  hint: boolean;
  state: BridgeSessionState;
} {
  const meta = isRecord(state._meta) ? state._meta : undefined;
  const hint = meta?.[DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY] === true;
  if (!hint || !meta) return { hint: false, state };
  const nextMeta = { ...meta };
  delete nextMeta[DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY];
  const next: BridgeSessionState = { ...state };
  if (Object.keys(nextMeta).length > 0) {
    next._meta = nextMeta;
  } else {
    delete next._meta;
  }
  return { hint: true, state: next };
}

/**
 * Stage 1 HTTP->ACP bridge factory + supporting helpers.
 *
 * Architecture:
 *   - **1 bridge = 1 workspace runtime**: every bridge instance is bound to a
 *     single canonical workspace path at construction
 *     (`BridgeOptions.boundWorkspace`). All `spawnOrAttach` calls must
 *     target that workspace; cross-workspace requests throw
 *     `WorkspaceMismatchError`. A multi-workspace daemon owns one bridge per
 *     registered runtime and selects the bridge before dispatch.
 *   - At most one `qwen --acp` child per bridge. Secondary daemon routing
 *     admits only trusted runtime-backed work and starts the child on demand;
 *     the primary may be preheated for legacy compatibility. Multiple sessions
 *     multiplex onto the child via
 *     `connection.newSession()`. Sessions share its process /
 *     OAuth state / `FileReadCache` / hierarchy-memory parse.
 *   - HTTP request bodies are forwarded as ACP NDJSON over the child's stdin.
 *   - Child stdout NDJSON notifications publish onto each session's
 *     `EventBus`; HTTP SSE subscribers (`GET /session/:id/events`) drain
 *     it. Cross-client fan-out + `Last-Event-ID` reconnect supported.
 *   - Multi-client requests against the same session serialize through this
 *     bridge (FIFO; honors ACP's "one active prompt per session" invariant).
 *     Different sessions on the same channel can prompt concurrently —
 *     the ACP layer demultiplexes by sessionId.
 *
 * Stage 2 replaces the spawn step with an in-process call into core's
 * ACP-equivalent API. The `AcpSessionBridge` interface stays the same so HTTP
 * route handlers don't need to change.
 */

interface ChannelInfo {
  readonly harness: HarnessChannel;
  readonly id: string;
  readonly channel: AcpChannel;
  readonly connection: ClientSideConnection;
  /** Shared BridgeClient — its methods route ACP params by sessionId. */
  client: BridgeClient;
  // One bridge owns one workspace runtime, so bridge-scoped `boundWorkspace` is
  // the source of truth and every channel in this bridge inherits it.
  // Per-channel storage would suggest variance the bridge doesn't allow;
  // keeping it out makes the runtime boundary visible at the type level.
  /**
   * Live session ids multiplexed on this channel. Updated when
   * `doSpawn` registers a new session and when `killSession` /
   * `channel.exited` removes one. When the set drops to empty under
   * `killSession`, the workspace idle policy is scheduled via
   * `startIdleTimer`; `killChannelWithLog` / `reapPendingEmptyChannel`
   * are the actual `isDying = true` set-sites on that path, and
   * `channel.kill()` is awaited there. `channelInfo` itself is left
   * pointing at the dying channel until `channel.exited` fires (see
   * BkUyD invariant on `HarnessChannel.isDying`).
   */
  sessionIds: Set<string>;
  /**
   * Restore calls currently executing on this channel but not yet registered
   * in `sessionIds`. Used to avoid killing the shared channel when one pending
   * restore fails while another is still healthy.
   */
  pendingRestoreIds: Set<string>;
  /**
   * `newSession` calls currently executing on this channel but not yet
   * registered in `sessionIds`. This is channel-scoped so one workspace/thread
   * spawn cannot keep another empty failed channel alive.
   */
  sessionSpawnsInFlight: number;
  /** Background MCP discovery started by the workspace initialize control. */
  workspaceMcpDiscoveryInFlight: boolean;
  workspaceMcpDiscoveryTimer?: NodeJS.Timeout;
  workspaceMcpDiscoveryRequested: boolean;
  workspaceMcpAuthenticationServerNames: Set<string>;
  workspaceMcpAuthenticationTimers: Map<string, NodeJS.Timeout>;
  workspaceMcpAuthenticationReleases: Map<string, () => void>;
  /**
   * Session ids whose restore hit its public deadline and whose underlying
   * ACP request has not settled yet. Non-empty means "this channel is still
   * carrying hidden work we cannot cancel", which is a reason to reap once
   * visible work drains — closing the transport is the only lever that breaks
   * a permanently hung request. It clears on real settlement, so a channel
   * whose late restore resolved cleanly returns to the configured idle
   * policy instead of being condemned by a timeout it already recovered from.
   */
  unsettledAbandonedRestores: Set<string>;
  /**
   * Abandoned restore ids that outlived their settlement grace. Fresh session
   * work is refused while this is non-empty so the channel can drain and be
   * recycled; existing sessions keep working on a single-factory Bridge, while
   * a paired Bridge drains and retires the channel.
   */
  overdueAbandonedRestores: Set<string>;
  /** Grace timers armed at restore abandonment, keyed by session id. */
  restoreSettlementTimers: Map<string, NodeJS.Timeout>;
  /** Timed-out newSession requests whose underlying ACP call is still live. */
  unsettledAbandonedNewSessions: Set<symbol>;
  /** Abandoned newSession requests that outlived one further init budget. */
  overdueAbandonedNewSessions: Set<symbol>;
  /** Grace timers armed at newSession abandonment. */
  newSessionSettlementTimers: Map<symbol, NodeJS.Timeout>;
  /** A late-created session could not be closed deterministically. */
  newSessionCleanupFailed: boolean;
  /**
   * No fresh session work may enter. Existing sessions stay usable on a
   * single-factory Bridge; a paired Bridge drains and retires the channel.
   */
  isQuarantined: boolean;
  /** Paired Bridges only: the quarantine episode this channel is in. */
  quarantine?: ChannelQuarantine;
  /** Revisions of workspace changes this channel did not acknowledge. */
  workspaceChangesMissing?: Set<number>;
  /**
   * Revision of a missing change that tightened permissions. A session whose
   * restore or creation lands on this channel afterwards is fenced too.
   */
  workspaceChangeFence?: number;
  approvalModeReload: { generation: number; inFlight: number };
  /**
   * The user-language change last sent to this channel, settled either way,
   * so a session request on a new Managed channel waits for it rather than
   * sending it again.
   */
  userLanguageDelivery?: Promise<void>;
}

interface SessionEntry extends AdvertisedSessionState {
  mcpAppCalls?: Map<string, { clientId: string; cancel: () => void }>;
  sessionId: string;
  workspaceCwd: string;
  effectiveCwd: string;
  createdAt: string;
  displayName?: string;
  /** Precedence guard: a late auto title must not overwrite a manual rename. */
  displayNameSource?: 'auto' | 'manual';
  pendingInitialTitle?: PendingInitialTitle;
  /** Id of the session that spawned this one (via `create_sub_session`).
   * Immutable — written once at creation, never on attach. Absent for a
   * top-level session. */
  parentSessionId?: string;
  /** Immutable creator attribution, persisted in the transcript when present. */
  sourceType?: string;
  sourceId?: string;
  managedConversationBinding?: {
    expectation: BridgeConversationDirectoryExpectation;
    released: boolean;
  };
  /** Worktree isolation metadata, when created with worktree param. */
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
    baseBranch?: string;
    dependsOnSessionIds?: readonly string[];
  };
  /** Branch metadata, when created with branch param. */
  branch?: { name: string; baseBranch: string; baseCommit?: string };
  /** Start commit captured at creation for a plain session (no branch/worktree). */
  baseCommit?: string;
  /** GitHub PRs bound via updateSessionMetadata, in binding order. */
  prs?: SessionPrInfo[];
  channel: AcpChannel;
  connection: ClientSideConnection;
  /** Per-session event bus drives `GET /session/:id/events`. */
  events: EventBus;
  /** Per-session structured artifact registry. */
  artifacts: SessionArtifactStore;
  artifactWorkspaceCwd: string;
  artifactWorkspaceReady: boolean;
  prepareArtifactWorkspace?: () => Promise<void>;
  artifactWorkspacePreparation?: Promise<void>;
  deferredArtifactBatches: BridgeClientDeferredArtifactBatch[];
  deferredArtifactInputCount: number;
  pendingArtifactRestore?: {
    snapshot?: RebuiltSessionArtifactSnapshot;
    replayUpdates: SessionUpdate[];
    warnings: string[];
  };
  /** Session-owned temporary attachment referenced by prompts and SSE events. */
  attachments: SessionAttachmentStore;
  /** Sticky in-memory health state for the session's transcript recorder. */
  recordingDegraded: boolean;
  /** Live model-retry backoff state; absent outside an active retry wait. */
  retryStatus?: SessionRetryStatus;
  /** Set synchronously while agent-owned state and its writer lease close. */
  closing: boolean;
  deleteCloseUnconfirmed?: boolean;
  terminationPending?: boolean;
  /** Tail of cwd changes that direct shell commands must not overtake. */
  cwdChangeQueue: Promise<void>;
  /** Odd during a physical cd; advances again on settlement. */
  cwdChangeEpoch: number;
  /**
   * Tail of the per-session prompt queue. Each new prompt chains off the
   * resolved (or rejected) state of this promise so prompts run one at a
   * time in arrival order. Always resolves — failures are swallowed at the
   * tail so a prior failure doesn't block subsequent prompts; the original
   * caller still observes the rejection on its own returned promise.
   */
  promptQueue: Promise<void>;
  /**
   * Settled state of the last admitted rewind. A rewind waits its turn on
   * `promptQueue` and cannot be taken back once admitted, so a listing of
   * rewindable history answered ahead of it would describe turns the
   * bridge has already agreed to drop; such listings wait for this. Always
   * resolves — a failed rewind must not block later listings.
   */
  rewindTail: Promise<void>;
  /** Accepted prompts that have not settled yet (queued + active). */
  pendingPromptCount: number;
  hasAdmittedPrompt: boolean;
  /** Invalidates continuation pre-checks when cancellation starts. */
  cancelGeneration: number;
  deferredRestoreAskUserQuestionPrompts?: Map<string, string>;
  pendingAgentNotificationCount: number;
  /**
   * Requests other than turns that the child is still answering for this
   * Session: content generation, side questions, recaps, fork launches,
   * workflow actions and goal control. A quarantine drain waits for them.
   */
  sideRequestCount: number;
  checkoutSideRequestCount: number;
  branchSourceCapacityHoldCount: number;
  /**
   * Optional prompt terminal ledger sink (injected via BridgeOptions).
   * Best-effort synchronous appends; absence keeps pre-existing behavior.
   */
  promptLedger?: PromptLedgerSink;
  /**
   * Last hold set the owning child reported for this Session, or `null` while
   * the channel has negotiated reporting but has not yet been heard from.
   *
   * `null` (unknown) reads as *retained*, never as idle — but it is also the
   * state that makes the daemon go ask, rather than a state it sits in
   * forever. A channel that never negotiated leaves this `null` too; the
   * `HarnessChannel.activeWork` presence check is what separates the two.
   */
  childHolds: Map<string, ActiveWorkHoldCategory> | null;
  /** `Date.now()` of the snapshot behind `childHolds`; null while unknown. */
  childHoldsAt: number | null;
  /**
   * A close-if-unheld request is on the wire. Only one may be outstanding: on
   * timeout the daemon cannot tell whether the child already closed, so it
   * neither retries nor assumes — it clears this flag and lets the next
   * snapshot settle the question.
   */
  activeWorkCloseInFlight: boolean;
  /**
   * Consecutive conditional-close probes that produced no answer. A run
   * counter, not a lifetime total. Cleared whenever the daemon learns the
   * world moved on — the child answering a probe either way, a snapshot
   * reporting held work, or a snapshot omitting the Session because the child
   * has let go of it — so a Session that recovers visibly is probed again on
   * the next snapshot with no memory of the earlier failures. One that
   * recovers silently produces none of those and is probed again when the
   * rung expires instead; see `activeWorkCloseRetryAt`.
   */
  activeWorkCloseFailures: number;
  /**
   * Epoch ms before which `entryIsAutoCloseCandidate` suppresses a probe.
   * Derived from `activeWorkCloseFailures` via `activeWorkCloseRetryDelayMs`;
   * `null` while probing stays immediate. Gated at the candidacy check rather
   * than inside the probe so the reaper's own log line stops firing too —
   * a suppressed probe that still announced itself would read as progress.
   */
  activeWorkCloseRetryAt: number | null;
  /**
   * Detailed list of prompts accepted into the FIFO queue. Each entry
   * carries its `promptId`, summary, and an `abortController` so the
   * `removePendingPrompt` API can cancel specific items. The currently
   * running prompt has `state: 'running'`; waiting prompts have
   * `state: 'queued'`. Entries are removed in the `result.finally()`
   * tail of `sendPrompt`.
   */
  pendingPromptList: PendingPromptEntry[];
  /** Recent formal terminals bridge-published before transcript visibility. */
  terminalTurnStatuses: Map<string, BridgeTurnStatus>;
  /**
   * promptIds whose overlay terminal was enriched with the child's persisted
   * `turn_result` by `getSessionTurnStatus`. Those entries fully answer a
   * status poll, so they can be served without re-scanning the child
   * transcript.
   */
  enrichedTerminalPromptIds: Set<string>;
  /**
   * Monotonic counter incremented when a successful rewind truncates this
   * session's history. `getSessionTurnStatus` captures it before scanning
   * the child transcript and discards the scanned outcome when the
   * generation moved, so a result rolled back by a concurrent rewind is
   * never cached or served.
   */
  rewindGeneration: number;
  /**
   * Mid-turn user messages pushed by the browser (`POST
   * /session/:id/mid-turn-message`) while a turn is running. The ACP child
   * drains these between tool batches via the `craft/drainMidTurnQueue`
   * ext-method so the model sees them before the turn ends. The queue is
   * accepted into only while the session is busy (`pendingPromptCount > 0`)
   * and reconciled when the session next goes idle — see the settle handler in
   * `sendPrompt`. Every accepted entry is daemon-owned and promoted into the
   * normal prompt FIFO if it remains undrained at idle.
   */
  midTurnMessageQueue: MidTurnQueueEntry[];
  wakeUserInputWait?: () => void;
  /** Drains that took messages and have not answered the child yet. */
  midTurnDrainsAnswering?: number;
  /** A send-now request held until those drains have answered. */
  sendNowAfterDrains?: () => void;
  /**
   * Bounded ids either handed to the ACP child or explicitly deleted.
   */
  settledMidTurnMessageIds: string[];
  /** Bounded ids promoted into the normal prompt FIFO. */
  promotedMidTurnMessageIds: string[];
  /**
   * Per-session model/configuration FIFO. Prevents model changes and
   * model-dependent configuration changes from racing into the agent and
   * leaving it in non-deterministic state. Always resolves — failures are
   * swallowed at the tail like `promptQueue`.
   */
  modelChangeQueue: Promise<void>;
  /**
   * True while the bridge is driving a model roundtrip
   * (`setSessionModel` / `applyModelServiceId`) for this session. The
   * `current_model_update` extNotification demux in `BridgeClient` reads this
   * to SUPPRESS promotion of the agent's notification during a bridge-driven
   * change — the bridge publishes the authoritative `model_switched` itself,
   * so promoting the notification too would double-publish. In-session
   * `/model` (no bridge roundtrip) sees this false and IS promoted.
   */
  modelRoundtripInFlight?: boolean;
  /** A2: true while the bridge drives an approval-mode roundtrip. */
  approvalModeRoundtripInFlight?: boolean;
  /** §2.3: cached model id, updated by every `publishModelSwitched` call. */
  currentModelId?: string;
  /** §2.3: cached approval mode, updated by every `publishApprovalModeChanged` call. */
  currentApprovalMode?: string;
  planExecutionMode?: string;
  /** §2.3: monotonic counter bumped on every `model_switched` publish. */
  modelPublishGeneration: number;
  /** §2.3: monotonic counter bumped on every `approval_mode_changed` publish. */
  approvalModePublishGeneration: number;
  /** §2.2: true while a model reconciliation read is in flight. */
  modelReconciliationInFlight?: boolean;
  /** §2.2: true while an approval-mode reconciliation read is in flight. */
  approvalModeReconciliationInFlight?: boolean;
  /**
   * Per-session approval-mode FIFO. Mirrors `modelChangeQueue`:
   * serializes concurrent `setSessionApprovalMode` calls so two
   * `POST /session/:id/approval-mode` can't race their ACP roundtrip
   * + persist and publish an `approval_mode_changed` event whose
   * `next` mode disagrees with the mode the ACP child actually settled
   * on. Always resolves — failures swallowed at the tail like
   * `modelChangeQueue`.
   */
  approvalModeQueue: Promise<void>;
  /**
   * Cached "transport closed" promise. The first `sendPrompt` on a
   * session lazy-builds this from `channel.exited.then(throw)`; every
   * subsequent prompt's race uses the SAME promise so the listener
   * count on `channel.exited` stays at one regardless of how many
   * prompts run on the session over its lifetime.
   */
  transportClosedReject?: Promise<never>;
  /**
   * Permission requestIds belonging to this session, kept so cancelSession
   * + shutdown can resolve them as `cancelled` per ACP requirement
   * (cancelled prompt MUST resolve outstanding requestPermission with
   * outcome.cancelled).
   */
  pendingPermissionIds: Set<string>;
  /** Stores pending permissions/questions for the pollable runtime summary. */
  pendingInteractions: Map<string, BridgePendingInteraction>;
  /**
   * Daemon-issued client ids currently known for this live session. HTTP
   * clients may echo one through `X-Qwen-Client-Id`; the bridge only treats
   * it as trusted originator metadata if it appears in this set.
   */
  clientIds: Map<string, number>;
  channelWorker?: ChannelWorkerRole;
  suspendedWorkflowApprovalRefs?: Map<string, Set<symbol>>;
  /**
   * Admitted id for the prompt currently running on this session. ACP enforces
   * one active prompt per session, and this bridge FIFO-serializes prompts, so
   * turn-scoped events can safely inherit this id.
   */
  activePromptId?: string;
  /**
   * Originator for the prompt currently running on this session. ACP enforces
   * one active prompt per session, and this bridge FIFO-serializes prompts, so
   * inline session updates / permission requests can safely inherit this id.
   */
  activePromptOriginatorClientId?: string;
  /** True while a prompt is executing on the FIFO, regardless of whether
   *  an originator clientId is known. Used by the session reaper to avoid
   *  killing sessions mid-prompt. */
  promptActive: boolean;
  /**
   * True while a child-driven Goal turn is running. Maintained by the
   * `_qwencode/start_turn` / `_qwencode/end_turn` (source `goal`)
   * notifications in `BridgeClient`; OR-ed into `hasActivePrompt`
   * summaries because Goal turns never flip `promptActive`.
   */
  goalTurnActive?: boolean;
  goalTurnId?: string;
  retiringGoalTurnId?: string;
  backgroundTurn?: BackgroundNotificationTurn;
  hasRunningBackgroundTasks?: boolean;
  backgroundAdmissionEpoch?: number;
  backgroundStartsSuspended?: boolean;
  /**
   * Revision of a missing change that tightened permissions: the session's
   * turns are cancelled and its permission requests refused.
   */
  workspaceChangeFence?: number;
  activePromptTerminal?: {
    promptId: string;
    promise: Promise<void>;
    resolve: () => void;
  };
  /** Terminal error from the prior turn, cleared when the next turn starts. */
  turnError?: {
    message: string;
    code?: string;
    errorKind?: string;
  };
  /**
   * The journaled `turn_error` event behind `turnError`, when the failed
   * turn published one. A bounded refresh replays it onto persisted
   * history so the terminal survives a page refresh; any newer turn
   * terminal — or newer turn content about to be folded by a queued
   * terminal boundary — clears it so a stale error is never re-appended
   * after newer content. Not part of the session summary.
   */
  turnErrorEvent?: BridgeEvent;
  retryAllowed: boolean;
  /** Prompt id whose `prompt_cancelled` event has already been broadcast. */
  cancelBroadcastPromptId?: string;
  activeDesktopProjectPrompt?: true;
  /** Whether an id-less idle cancellation has already been broadcast. */
  cancelBroadcastWithoutPrompt?: boolean;
  /**
   * Count of times `spawnOrAttach` has returned `attached: true` for
   * this entry — i.e. a second-or-subsequent client claimed this
   * session under `sessionScope: 'single'`. Used by the disconnect-
   * reaper in `server.ts`: if the spawn-owner client disconnected
   * during the spawn handshake but another client has already
   * attached, the reaper must NOT tear the session down. The
   * increment + the killSession-skip-check both happen in the
   * synchronous portion of their respective async functions, so the
   * counter is observed atomically across the awaiting boundary.
   */
  attachCount: number;
  /**
   * Per-clientId attach reference ledger. Every `attachCount`
   * contribution that materialized into a registered clientId is
   * recorded here; `detachClient` may only decrement `attachCount`
   * by releasing a ref from this ledger. Owner-style registrations
   * (spawn owner, restore initiator) never contribute to
   * `attachCount` and are deliberately absent, so a detach with an
   * owner clientId — or a duplicate/unknown/anonymous detach —
   * cannot steal another attacher's count.
   */
  attachRefs: Map<string, number>;
  /**
   * BkwQP: tombstone for the spawn-owner-disconnect path. When the
   * spawn owner's HTTP response can't be written and they call
   * `killSession({ requireZeroAttaches: true })` but the bail
   * triggers (because some other client already bumped
   * `attachCount`), set this flag — it remembers the spawn owner
   * wanted the session reaped. A later `detachClient()` that brings
   * `attachCount` back to 0 then completes the deferred reap. Stays
   * `false` for sessions the spawn owner never tried to kill, so
   * `detachClient` of a transient attach doesn't reap a still-valid
   * session.
   */
  spawnOwnerWantedKill: boolean;
  /**
   * ACP state captured at `session/load` / `session/resume` time so
   * late attachers (existing-byId early-return + coalesced restore
   * waiters) get the same payload the original restore caller did.
   * `undefined` for sessions created via `doSpawn` — those have never
   * had an ACP load/resume response, so attaches return `state: {}`.
   */
  restoreState?: BridgeSessionState;
  generatedUi?: BridgeSession['generatedUi'];
  generatedUiReceiptKnown?: true;
  generatedUiRefreshGeneration?: number;
  automaticMemory?: 'on' | 'off';
  automaticMemoryOptOut?: boolean;
  /** Response-mode `session/load` can return a partial replay prefix. */
  restoreReplayPartial?: true;
  resumeFromZero?: boolean;
  restoreReplayError?: string;
  restoreHistoryHasMore?: true;
  restoreHistoryAnchorRecordId?: string;
  /**
   * Most recent heartbeat across any client on this session (Date.now()
   * epoch ms). Set on every `recordHeartbeat` call regardless of whether
   * the caller identified themselves; consumed by diagnostics and
   * revocation policy. Undefined until the first heartbeat lands.
   */
  sessionLastSeenAt?: number;
  lastSubscriberLeftAt?: number;
  lastClientAttachedAt?: number;
  /**
   * Per-`clientId` last heartbeat (Date.now() epoch ms). Only populated
   * when the heartbeat carried a trusted `X-Qwen-Client-Id`. Entries are
   * dropped together with the parent session — revocation policy will
   * own per-client eviction.
   */
  clientLastSeenAt: Map<string, number>;
  /**
   * Strictly monotonic activity watermark (Date.now() epoch ms), advanced
   * once when a prompt that reached `running` publishes its first formal
   * terminal. Projected as `BridgeSessionSummary.updatedAt` so clients can
   * refresh session recency from the memory-only live-state route instead of
   * rescanning the persisted catalog after each turn.
   *
   * Bridge-local and deliberately not a persistence acknowledgement: the
   * recorder writes turn results through a serialized async queue, so a
   * terminal only proves the daemon observed the running attempt settle.
   * Undefined until the first running turn settles in this bridge.
   */
  lastTurnEndedAtMs?: number;
  lastUserPromptAt?: string;
  recencyAt?: string;
  /**
   * DAEMON-005: timestamp (Date.now()) when the last prompt settled with no
   * active subscriber attached, or `null` when no deferred close is pending.
   * Used by `entryIsAutoCloseCandidate` to hold the session open during the
   * `sessionPromptSettledCloseGraceMs` window so poll-based clients can
   * reconnect without triggering a session-rebuild epoch_reset resync.
   */
  promptSettledAt: number | null;
  /** Timer handle for the deferred `maybeCloseIdleSession` scheduled by
   * `schedulePromptSettledClose`. `undefined` when grace is 0 or no close
   * is pending. Cancelled by `clearPromptSettledClose` when a subscriber
   * reconnects or the session is explicitly closed / killed. */
  promptSettledCloseTimer: ReturnType<typeof setTimeout> | undefined;
  /** Last-detach grace; a successful reattach cancels and restarts this claim. */
  detachedRetention?: true;
}

function isServeDebugLoggingEnabled(): boolean {
  const value = process.env['QWEN_SERVE_DEBUG'];
  if (!value) return false;
  return !['0', 'false', 'off', 'no'].includes(value.trim().toLowerCase());
}

function writeServeDebugLine(message: string): void {
  if (!isServeDebugLoggingEnabled()) return;
  writeStderrLine(`qwen serve debug: ${message}`);
}

/**
 * Upper bound on how many prompt content blocks the bridge echoes per
 * prompt. A programmatically-generated prompt with thousands of small
 * blocks would otherwise trigger thousands of synchronous `publish()`
 * fan-outs (each up to the per-bus subscriber cap) and flood the
 * replay ring, evicting real history for every SSE subscriber. 256 is
 * far above any human-authored prompt's block count.
 */
const MAX_ECHO_CONTENT_BLOCKS = 256;

function extractPermissionResponseMetadata(
  response: unknown,
): Readonly<Record<string, unknown>> | undefined {
  if (response === null || typeof response !== 'object') return undefined;
  const metadata: Record<string, unknown> = {};
  const answers = (response as { readonly answers?: unknown }).answers;
  if (
    answers !== null &&
    typeof answers === 'object' &&
    !Array.isArray(answers)
  ) {
    const entries = Object.entries(answers as Record<string, unknown>);
    if (entries.every(([, v]) => typeof v === 'string')) {
      metadata['answers'] = answers;
    }
  }
  const expectedPlanExecutionMode = (
    response as { readonly expectedPlanExecutionMode?: unknown }
  ).expectedPlanExecutionMode;
  if (typeof expectedPlanExecutionMode === 'string') {
    metadata['expectedPlanExecutionMode'] = expectedPlanExecutionMode;
  }
  const planExecutionMode = (
    response as { readonly planExecutionMode?: unknown }
  ).planExecutionMode;
  if (planExecutionMode !== undefined) {
    metadata['planExecutionMode'] =
      typeof planExecutionMode === 'string'
        ? planExecutionMode.trim()
        : planExecutionMode;
  }
  const subSessionModel = (response as { readonly subSessionModel?: unknown })
    .subSessionModel;
  if (subSessionModel !== undefined) {
    metadata['subSessionModel'] =
      typeof subSessionModel === 'string'
        ? subSessionModel.trim()
        : subSessionModel;
  }
  const subSessionReasoningEffort = (
    response as { readonly subSessionReasoningEffort?: unknown }
  ).subSessionReasoningEffort;
  if (subSessionReasoningEffort !== undefined) {
    metadata['subSessionReasoningEffort'] =
      typeof subSessionReasoningEffort === 'string'
        ? subSessionReasoningEffort.trim()
        : subSessionReasoningEffort;
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function parseWorkspaceMemoryRememberResult(
  response: unknown,
): BridgeWorkspaceMemoryRememberResult {
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    throw new Error('Malformed workspace memory remember response');
  }
  const record = response as Record<string, unknown>;
  const summary = record['summary'];
  const filesTouched = record['filesTouched'];
  const touchedScopes = record['touchedScopes'];
  if (
    (summary !== undefined && typeof summary !== 'string') ||
    !Array.isArray(filesTouched) ||
    !filesTouched.every((file) => typeof file === 'string') ||
    !Array.isArray(touchedScopes) ||
    !touchedScopes.every((scope) => scope === 'user' || scope === 'project')
  ) {
    throw new Error('Malformed workspace memory remember response');
  }
  return {
    ...(summary === undefined ? {} : { summary }),
    filesTouched: filesTouched as string[],
    touchedScopes: touchedScopes as Array<'user' | 'project'>,
  };
}

function isBridgeAutoMemoryTopic(
  value: unknown,
): value is BridgeAutoMemoryTopic {
  return (
    value === 'user' ||
    value === 'feedback' ||
    value === 'project' ||
    value === 'reference'
  );
}

function touchedScopesFromTopics(
  topics: BridgeAutoMemoryTopic[],
): Array<'user' | 'project'> {
  const scopes = new Set<'user' | 'project'>();
  for (const topic of topics) {
    scopes.add(topic === 'user' || topic === 'feedback' ? 'user' : 'project');
  }
  return (['user', 'project'] as const).filter((scope) => scopes.has(scope));
}

function isBridgeMemoryScope(value: unknown): value is 'user' | 'project' {
  return value === 'user' || value === 'project';
}

function parseWorkspaceMemoryForgetMatch(
  value: unknown,
): BridgeWorkspaceMemoryForgetMatch | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    !isBridgeAutoMemoryTopic(record['topic']) ||
    typeof record['summary'] !== 'string' ||
    typeof record['filePath'] !== 'string'
  ) {
    return null;
  }
  return {
    topic: record['topic'],
    summary: record['summary'],
    filePath: record['filePath'],
  };
}

function parseWorkspaceMemoryForgetResult(
  response: unknown,
): BridgeWorkspaceMemoryForgetResult {
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    throw new Error('Malformed workspace memory forget response');
  }
  const record = response as Record<string, unknown>;
  const summary = record['summary'];
  const removedEntries = record['removedEntries'];
  const touchedTopics = record['touchedTopics'];
  const touchedScopes = record['touchedScopes'];
  const parsedRemovedEntries = Array.isArray(removedEntries)
    ? removedEntries.map(parseWorkspaceMemoryForgetMatch)
    : [];
  if (
    (summary !== undefined && typeof summary !== 'string') ||
    !Array.isArray(removedEntries) ||
    parsedRemovedEntries.some((entry) => entry === null) ||
    !Array.isArray(touchedTopics) ||
    !touchedTopics.every(isBridgeAutoMemoryTopic) ||
    (touchedScopes !== undefined &&
      (!Array.isArray(touchedScopes) ||
        !touchedScopes.every(isBridgeMemoryScope)))
  ) {
    throw new Error('Malformed workspace memory forget response');
  }
  const parsedTouchedTopics = touchedTopics as BridgeAutoMemoryTopic[];
  return {
    ...(summary === undefined ? {} : { summary }),
    removedEntries: parsedRemovedEntries as BridgeWorkspaceMemoryForgetMatch[],
    touchedTopics: parsedTouchedTopics,
    touchedScopes:
      touchedScopes === undefined
        ? touchedScopesFromTopics(parsedTouchedTopics)
        : (touchedScopes as Array<'user' | 'project'>),
  };
}

function parseWorkspaceMemoryDreamResult(
  response: unknown,
): BridgeWorkspaceMemoryDreamResult {
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    throw new Error('Malformed workspace memory dream response');
  }
  const record = response as Record<string, unknown>;
  const summary = record['summary'];
  const touchedTopics = record['touchedTopics'];
  const dedupedEntries = record['dedupedEntries'];
  if (
    (summary !== undefined && typeof summary !== 'string') ||
    !Array.isArray(touchedTopics) ||
    !touchedTopics.every(isBridgeAutoMemoryTopic) ||
    typeof dedupedEntries !== 'number' ||
    !Number.isFinite(dedupedEntries)
  ) {
    throw new Error('Malformed workspace memory dream response');
  }
  return {
    ...(summary === undefined ? {} : { summary }),
    touchedTopics: touchedTopics as BridgeAutoMemoryTopic[],
    dedupedEntries,
  };
}

function pickUserInputEchoMeta(meta: unknown): Record<string, unknown> {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const inputAnnotations = (meta as Record<string, unknown>)[
    DAEMON_INPUT_ANNOTATIONS_META_KEY
  ];
  return Array.isArray(inputAnnotations)
    ? { [DAEMON_INPUT_ANNOTATIONS_META_KEY]: inputAnnotations }
    : {};
}

/**
 * Echo a user prompt to the session bus so multi-client SSE subscribers
 * see the input alongside the agent response. Iterates content blocks
 * and emits one `user_message_chunk` per block, mirroring the shape the
 * agent itself emits in the cron path (`Session.ts` cron handler) and
 * the history-replay path (`HistoryReplayer`). The regular interactive
 * `Session#executePrompt` was the historical outlier — it forwarded
 * the prompt straight to the LLM without going through the session bus.
 *
 * Originator dedup: SDK consumers using `normalizeDaemonEvent` with
 * `suppressOwnUserEcho: true` skip the echo for the originator (the
 * envelope-level `originatorClientId` matches their own clientId).
 *
 * Anonymous-prompt caveat: a stable `X-Qwen-Client-Id` is a PRECONDITION
 * for that dedup. A prompt with no clientId (curl smoke / pre-registration
 * script) produces an envelope without `originatorClientId`, so
 * `suppressOwnUserEcho` has nothing to match and the originating connection
 * sees its own input echoed back. This is an accepted edge for
 * headless/anonymous callers; interactive multi-client UIs always carry a
 * clientId and are unaffected.
 *
 * Source marker: `_meta.source: 'bridge-echo'` lets downstream tooling
 * distinguish bridge-synthesized echoes from agent-emitted content if
 * needed (e.g., for replay-deduplication when the agent later catches
 * up and emits the same chunk through `HistoryReplayer`).
 */
function echoPromptToSessionBus(
  entry: SessionEntry,
  req: BridgePromptRequest,
  promptId: string,
  originatorClientId: string | undefined,
  displayText: string | undefined,
): void {
  // `PromptRequest.prompt` is a non-optional `ContentBlock[]` per the
  // ACP type contract — read it directly so a future SDK bump that
  // makes it optional surfaces as a TypeScript error rather than being
  // silently swallowed by an `unknown` cast.
  // `PromptRequest.prompt` is typed as a non-optional `ContentBlock[]`, so
  // TS guarantees the shape. The runtime `Array.isArray` guard (D6) is pure
  // defense-in-depth for a malformed HTTP body that slips past the type
  // contract — cheaper than a thrown `TypeError` mid-echo.
  const prompt = req.prompt;
  if (!Array.isArray(prompt) || prompt.length === 0) return;
  let displayTextPublished = false;
  const serverTimestamp = Date.now();
  const echoPrompt = prompt.slice(0, MAX_ECHO_CONTENT_BLOCKS);
  if (
    displayText &&
    !echoPrompt.some((part) => isRecord(part) && part['type'] === 'text')
  ) {
    const textPart = prompt
      .slice(MAX_ECHO_CONTENT_BLOCKS)
      .find((part) => isRecord(part) && part['type'] === 'text');
    if (textPart) echoPrompt[echoPrompt.length - 1] = textPart;
  }
  const blockCount = echoPrompt.length;
  for (let i = 0; i < blockCount; i += 1) {
    const part = echoPrompt[i];
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    let displayPart = part;
    if (displayText !== undefined && part.type === 'text') {
      if (displayTextPublished) continue;
      displayTextPublished = true;
      if (!displayText) continue;
      displayPart = { ...part, text: displayText };
    }
    // Non-text blocks are published verbatim. Channel text uses the display
    // projection so hidden model context never reaches transcript consumers.
    try {
      entry.events.publish({
        type: 'session_update',
        promptId,
        data: {
          sessionId: req.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: displayPart,
            // `_meta` lives inside the `update` object rather than at
            // envelope level. `_meta` is a standard JSON-RPC/MCP extension
            // field permitted alongside spec fields, the SDK normalizer
            // reads it from `update._meta`/`data._meta`, and every other
            // agent-emitted session_update carries `_meta` the same way.
            _meta: {
              ...pickUserInputEchoMeta(req._meta),
              serverTimestamp,
              source: 'bridge-echo',
            },
          },
        },
        ...(originatorClientId ? { originatorClientId } : {}),
      });
    } catch {
      // bus may be closed (session being torn down); ignore — the
      // prompt forward still proceeds.
    }
  }
}

/**
 * Publish a `prompt_cancelled` event to the session bus so peer SSE
 * subscribers observe the cancel as a first-class event instead of
 * inferring it from the absence of further `agent_message_chunk`
 * frames.
 *
 * Semantic: this signals **cancel REQUESTED**, not **cancel
 * confirmed** — it's published before the ACP `cancel` notification is
 * forwarded/awaited (so peers learn promptly even if the agent is slow
 * to wind down or the channel is dead). If a consumer needs hard
 * confirmation it should observe the subsequent terminal
 * `tool_call_update` / `agent_message_chunk` quiescence.
 *
 * `originatorClientId` identifies the cancelling client. Used by both
 * the explicit `cancelSession` route and the `sendPrompt` abort path
 * (originator SSE disconnect) so neither cancel route is a silent gap.
 */
function broadcastPromptCancelled(
  entry: SessionEntry,
  sessionId: string,
  promptId: string | undefined,
  originatorClientId: string | undefined,
  reason?: 'forward_failed' | 'user',
): void {
  try {
    entry.events.publish({
      type: 'prompt_cancelled',
      ...(promptId ? { promptId } : {}),
      data: { sessionId, ...(reason ? { reason } : {}) },
      ...(originatorClientId ? { originatorClientId } : {}),
    });
  } catch {
    /* bus closed */
  }
}

/**
 * Dedup wrapper around {@link broadcastPromptCancelled}. Broadcasts at
 * most once per active prompt by recording its id, so the
 * `cancelSession` route and the `sendPrompt` abort path can't both emit a
 * `prompt_cancelled` for a single turn (POST /cancel then socket close).
 */
function broadcastPromptCancelledOnce(
  entry: SessionEntry,
  sessionId: string,
  promptId: string | undefined,
  originatorClientId: string | undefined,
  reason?: 'forward_failed' | 'user',
): void {
  if (
    (promptId !== undefined && entry.cancelBroadcastPromptId === promptId) ||
    (promptId === undefined && entry.cancelBroadcastWithoutPrompt === true)
  ) {
    writeStderrLine(
      `broadcastPromptCancelledOnce: suppressed duplicate cancel for session ${sessionId} prompt=${promptId ?? 'none'}`,
    );
    return;
  }
  if (promptId === undefined) {
    entry.cancelBroadcastWithoutPrompt = true;
  } else {
    entry.cancelBroadcastPromptId = promptId;
  }
  broadcastPromptCancelled(
    entry,
    sessionId,
    promptId,
    originatorClientId,
    reason,
  );
}

function broadcastTurnComplete(
  entry: SessionEntry,
  sessionId: string,
  promptResult: { stopReason?: string; [k: string]: unknown },
  promptId: string | undefined,
  originatorClientId: string | undefined,
  mutateTurnState: boolean,
): void {
  try {
    const meta =
      promptResult['_meta'] && typeof promptResult['_meta'] === 'object'
        ? (promptResult['_meta'] as Record<string, unknown>)
        : undefined;
    const rawBranchPoint =
      meta?.[META_KEYS.branchPoint] &&
      typeof meta[META_KEYS.branchPoint] === 'object'
        ? (meta[META_KEYS.branchPoint] as Record<string, unknown>)
        : undefined;
    const branchPoint =
      promptResult.stopReason === 'end_turn' &&
      typeof rawBranchPoint?.['assistantRecordUuid'] === 'string' &&
      CHAT_RECORD_UUID_RE.test(rawBranchPoint['assistantRecordUuid']) &&
      typeof rawBranchPoint['checkpointUuid'] === 'string' &&
      CHAT_RECORD_UUID_RE.test(rawBranchPoint['checkpointUuid'])
        ? {
            assistantRecordUuid: rawBranchPoint['assistantRecordUuid'],
            checkpointUuid: rawBranchPoint['checkpointUuid'],
          }
        : undefined;
    const rawPromptCancelled =
      meta?.[META_KEYS.promptCancelled] &&
      typeof meta[META_KEYS.promptCancelled] === 'object'
        ? (meta[META_KEYS.promptCancelled] as Record<string, unknown>)
        : undefined;
    const promptCancelled =
      promptResult.stopReason === 'cancelled' &&
      typeof rawPromptCancelled?.['cancelledAt'] === 'number' &&
      Number.isFinite(rawPromptCancelled['cancelledAt']) &&
      typeof rawPromptCancelled['elapsedMs'] === 'number' &&
      Number.isFinite(rawPromptCancelled['elapsedMs']) &&
      rawPromptCancelled['elapsedMs'] >= 0
        ? {
            cancelledAt: rawPromptCancelled['cancelledAt'],
            elapsedMs: rawPromptCancelled['elapsedMs'],
            ...(rawPromptCancelled['reason'] === 'user'
              ? { reason: 'user' }
              : {}),
          }
        : undefined;
    const published = entry.events.publish({
      type: 'turn_complete',
      ...(promptId ? { promptId } : {}),
      data: {
        sessionId,
        stopReason: promptResult.stopReason ?? 'end_turn',
        ...(promptId ? { promptId } : {}),
        ...(branchPoint ? { branchPoint } : {}),
        ...(promptCancelled ? { promptCancelled } : {}),
        ...(meta?.[META_KEYS.promptBlocked] === true
          ? { promptBlocked: true }
          : {}),
        ...(mutateTurnState ? {} : { queuedOnly: true }),
      },
      ...(originatorClientId ? { originatorClientId } : {}),
    });
    // A newer turn terminal supersedes any pending refresh-append error —
    // but only for a prompt that actually ran. A queued prompt's terminal
    // (deadline expiry, queued removal) publishes the event alone without
    // mutating turn state, so it must not erase the refresh-replay record
    // of the active turn's failure either.
    if (mutateTurnState && published !== undefined)
      entry.turnErrorEvent = undefined;
  } catch {
    /* bus may be closed during session teardown */
  }
}

/**
 * Extract a human-readable message from an unknown error value.
 * Handles Error instances, JSON-RPC error objects (`{ code, message,
 * data: { details } }`, `{ data: { message } }`, or string `data`), and plain
 * objects with a `message` property.
 * JSON-RPC internal errors carry the generic `"Internal error"` as
 * `message`; the actual detail often lives in `data.details` or
 * provider-specific `data.message`. When the agent throws an error whose
 * message is itself a JSON string (e.g. a provider error body surfaced as
 * stream content), the ACP SDK ships `JSON.parse(message)` as `data`, which
 * nests the provider text at `data.error.message` — read that shape too.
 */
export function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const data = (err as Error & { data?: unknown }).data;
    const detail = extractJsonRpcErrorDetail(data);
    return detail ?? err.message;
  }
  if (typeof err === 'object' && err !== null) {
    const obj = err as Record<string, unknown>;
    const detail = extractJsonRpcErrorDetail(obj['data']);
    if (detail) return detail;
    const msg = obj['message'];
    if (typeof msg === 'string') return msg;
  }
  return String(err);
}

function extractJsonRpcErrorDetail(data: unknown): string | undefined {
  if (typeof data === 'string' && data.length > 0) return data;
  if (typeof data === 'object' && data !== null) {
    const details = (data as Record<string, unknown>)['details'];
    if (typeof details === 'string' && details.length > 0) return details;
    const message = (data as Record<string, unknown>)['message'];
    if (typeof message === 'string' && message.length > 0) return message;
    return extractNestedErrorDetail((data as Record<string, unknown>)['error']);
  }
  return undefined;
}

function extractNestedErrorDetail(error: unknown): string | undefined {
  if (typeof error === 'string' && error.length > 0) return error;
  if (typeof error === 'object' && error !== null) {
    const message = (error as Record<string, unknown>)['message'];
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return undefined;
}

function getJsonRpcErrorDataField(err: unknown, field: string): unknown {
  if (typeof err !== 'object' || err === null) return undefined;
  const data = (err as { data?: unknown }).data;
  if (typeof data !== 'object' || data === null) return undefined;
  return (data as Record<string, unknown>)[field];
}

function extractJsonRpcErrorField(
  err: unknown,
  field: string,
): string | undefined {
  const value = getJsonRpcErrorDataField(err, field);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function extractJsonRpcErrorNumber(
  err: unknown,
  field: string,
): number | undefined {
  const value = getJsonRpcErrorDataField(err, field);
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function extractErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err))
    return undefined;
  const raw = (err as Record<string, unknown>)['code'];
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number') return String(raw);
  return undefined;
}

/**
 * Event types that may be published after a turn terminal without adding
 * turn content (prompt-queue bookkeeping, config changes, and other
 * idle-reachable session bookkeeping). The bounded refresh-append guard
 * skips these when deciding whether the in-memory `turn_error` is still
 * the newest meaningful terminal; any other event type blocks the append.
 * `pending_prompt_started` is deliberately absent: it is published before
 * admission clears `turnErrorEvent`, so blocking the append in that window
 * keeps a stale error from trailing a turn that is already starting.
 *
 * Audit the full `broadcastWorkspaceEvent` vocabulary (and any other
 * idle-reachable session-bus publish) before adding a new event type to
 * the bus: every idle non-turn event belongs here, or an otherwise-idle
 * activity — a model switch, an extension refresh, an MCP server change,
 * a user-shell command — defeats the append and the loop terminal
 * disappears from the refreshed transcript. `session_update` events are
 * turn content except the idle bookkeeping subtypes skipped via
 * `isIdleBookkeepingSessionUpdate`: the user-shell output stream (its
 * history goes to the model conversation, not the persisted transcript
 * the refresh pages) and latest-wins state metadata
 * (`available_commands_update`, `current_mode_update`, and
 * `session_info_update`), plus Hook lifecycle diagnostics.
 */
const REFRESH_APPEND_BOOKKEEPING_EVENT_TYPES = new Set([
  MID_TURN_MESSAGES_REORDERED_EVENT,
  'pending_prompt_added',
  'pending_prompt_completed',
  'prompt_cancelled',
  'model_switched',
  'model_switch_failed',
  'approval_mode_changed',
  'language_changed',
  'session_metadata_updated',
  'session_cwd_changed',
  'artifact_changed',
  'sub_session_task_changed',
  'source_changed',
  'settings_changed',
  'extensions_changed',
  'mcp_server_changed',
  'mcp_server_added',
  'mcp_server_removed',
  'user_shell_command',
  'user_shell_result',
  'mod_log',
  // Workspace-level fan-out (workspace service, git watcher, memory /
  // agent CRUD, device-flow registry) reaches every session bus via
  // `publishWorkspaceEvent` while idle. The `auth_device_flow_*` members
  // mirror the closed `DeviceFlowEventEmission` union — audit that union
  // when it grows.
  'tool_toggled',
  'workspace_initialized',
  'mcp_server_restarted',
  'mcp_server_restart_refused',
  'settings_reloaded',
  'trust_change_requested',
  'memory_changed',
  'agent_changed',
  'git_status_changed',
  'git_branch_changed',
  'github_setup_completed',
  'auth_device_flow_started',
  'auth_device_flow_throttled',
  'auth_device_flow_authorized',
  'auth_device_flow_failed',
  'auth_device_flow_cancelled',
]);

/**
 * `session_update` frames published while idle that carry no turn content
 * for the persisted transcript, so they must not defeat the refresh-append
 * of a pending terminal error the way a real turn's `session_update` does:
 * the user-shell output stream (injected into the model conversation
 * history instead of the transcript the refresh pages) and the
 * latest-wins state snapshots (`available_commands_update` from a
 * skills/settings refresh, the legacy dual-emit `current_mode_update`, and
 * title metadata in `session_info_update`), plus Hook lifecycle diagnostics.
 */
function isIdleBookkeepingSessionUpdate(event: BridgeEvent): boolean {
  if (event.type !== 'session_update') return false;
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const update = (data as Record<string, unknown>)['update'];
  if (!update || typeof update !== 'object' || Array.isArray(update))
    return false;
  const updateRecord = update as Record<string, unknown>;
  const subtype = updateRecord['sessionUpdate'];
  if (
    subtype === 'available_commands_update' ||
    subtype === 'current_mode_update' ||
    subtype === 'config_option_update' ||
    subtype === 'session_info_update'
  ) {
    return true;
  }
  const meta = updateRecord['_meta'];
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  const metaRecord = meta as Record<string, unknown>;
  if (
    metaRecord['source'] === 'user-shell' ||
    metaRecord['hookLifecycle'] !== undefined
  ) {
    return true;
  }
  // A /send receipt records a message without starting a new turn here.
  // Ordinary agent mentions still count as turn content.
  if (subtype !== 'user_message_chunk') return false;
  const agentMessage = metaRecord[QWEN_AGENT_MESSAGE_META_KEY];
  if (!agentMessage || typeof agentMessage !== 'object') return false;
  const { kind, sentTo } = agentMessage as Record<string, unknown>;
  if (kind !== 'agent_mention' || !sentTo || typeof sentTo !== 'object') {
    return false;
  }
  const target = sentTo as Record<string, unknown>;
  return (
    typeof target['sessionId'] === 'string' &&
    typeof target['workspaceCwd'] === 'string'
  );
}

/**
 * Turn-content test behind the refresh-append guard: everything that is
 * neither idle bookkeeping nor the synthetic journal-truncation marker
 * (which `liveJournalSnapshot` unshifts without ever ingesting it as
 * content) counts as newer turn content.
 */
function isRefreshAppendTurnContent(event: BridgeEvent): boolean {
  if (event.type === 'history_truncated') return false;
  if (REFRESH_APPEND_BOOKKEEPING_EVENT_TYPES.has(event.type)) return false;
  return !isIdleBookkeepingSessionUpdate(event);
}

export function classifyTurnErrorKind(
  message: string,
): 'model_stream_interrupted' | undefined {
  return message.trim().toLowerCase() === 'terminated'
    ? 'model_stream_interrupted'
    : undefined;
}

function broadcastTurnError(
  entry: SessionEntry,
  sessionId: string,
  err: unknown,
  promptId: string | undefined,
  originatorClientId: string | undefined,
  mutateTurnState: boolean,
): void {
  const message = extractErrorMessage(err);
  const structuredErrorKind = extractJsonRpcErrorField(err, 'errorKind');
  const subscriptionQuota = getJsonRpcErrorDataField(err, 'subscriptionQuota');
  const errorKind = structuredErrorKind ?? classifyTurnErrorKind(message);
  const code =
    structuredErrorKind !== undefined
      ? (extractJsonRpcErrorField(err, 'code') ?? extractErrorCode(err))
      : extractErrorCode(err);
  const loopType = extractJsonRpcErrorField(err, 'loopType');
  const loopReason = extractJsonRpcErrorField(err, 'loopReason');
  const toolCallCount = extractJsonRpcErrorNumber(err, 'toolCallCount');
  const toolCallLimit = extractJsonRpcErrorNumber(err, 'toolCallLimit');
  if (errorKind) {
    writeServeDebugLine(
      `turn_error classified session=${JSON.stringify(sessionId)} ` +
        `message=${JSON.stringify(message)} ` +
        `errorKind=${JSON.stringify(errorKind)}` +
        (code ? ` code=${JSON.stringify(code)}` : '') +
        (promptId ? ` promptId=${JSON.stringify(promptId)}` : ''),
    );
  }
  // Session-scoped turn state (`turnError` is surfaced by the summary,
  // `retryAllowed` is consumed by the retry-admission check) must only
  // reflect the ACTIVE turn's failure. A queued prompt's terminal (deadline
  // expiry, teardown flush) publishes the event alone — otherwise a queued
  // failure would advertise a `turnError` for a turn that never ran and
  // arm a retry the active prompt didn't earn.
  if (mutateTurnState) {
    entry.retryAllowed = true;
    entry.turnError = {
      message,
      ...(code ? { code } : {}),
      ...(errorKind ? { errorKind } : {}),
    };
  }
  try {
    const published = entry.events.publish({
      type: 'turn_error',
      ...(promptId ? { promptId } : {}),
      data: {
        sessionId,
        message,
        ...(subscriptionQuota !== undefined ? { subscriptionQuota } : {}),
        ...(code ? { code } : {}),
        ...(errorKind ? { errorKind } : {}),
        ...(loopType ? { loopType } : {}),
        ...(loopReason ? { loopReason } : {}),
        ...(toolCallCount !== undefined ? { toolCallCount } : {}),
        ...(toolCallLimit !== undefined ? { toolCallLimit } : {}),
        ...(promptId ? { promptId } : {}),
        ...(mutateTurnState ? {} : { queuedOnly: true }),
      },
      ...(originatorClientId ? { originatorClientId } : {}),
    });
    if (mutateTurnState) {
      // Undefined when the bus dropped the publish (closed mid-teardown);
      // the refresh-append guard then simply has nothing to replay. A
      // queued prompt's terminal (mutateTurnState=false) publishes the
      // event alone and leaves the active turn's refresh-replay record
      // untouched — the prompt never ran, so its terminal is not a newer
      // turn boundary for the replay (but see `publishPromptTerminal`: a
      // queued boundary that folds newer turn content supersedes it).
      entry.turnErrorEvent = published;
    }
  } catch {
    /* bus may be closed during session teardown */
  }
}

/**
 * The formal terminal outcome of an accepted prompt. Every prompt that was
 * admitted (202) must observe exactly one of these, published as either a
 * `turn_complete` (complete / cancelled) or `turn_error` event keyed by
 * `promptId`.
 */
type PromptTerminal =
  | { kind: 'complete'; result: { stopReason?: string; [k: string]: unknown } }
  | { kind: 'cancelled' }
  | { kind: 'error'; err: unknown };

const TERMINAL_TURN_STATUS_OVERLAY_LIMIT = 64;

function truncateTurnText(text: string): {
  text: string;
  truncated: boolean;
} {
  if (text.length <= TURN_RESULT_TEXT_MAX_CHARS) {
    return { text, truncated: false };
  }
  const end =
    (text.codePointAt(TURN_RESULT_TEXT_MAX_CHARS - 1) ?? 0) > 0xffff
      ? TURN_RESULT_TEXT_MAX_CHARS - 1
      : TURN_RESULT_TEXT_MAX_CHARS;
  return { text: text.slice(0, end), truncated: true };
}

function rememberTerminalTurnStatus(
  entry: SessionEntry,
  pending: PendingPromptEntry,
  terminal: PromptTerminal,
): void {
  const promptText = truncateTurnText(pending.text);
  const shared = {
    sessionId: entry.sessionId,
    promptId: pending.promptId,
    promptText: promptText.text,
    ...(promptText.truncated ? { promptTextTruncated: true } : {}),
    queuedAt: pending.queuedAt,
    ...(pending.startedAt !== undefined
      ? { startedAt: pending.startedAt }
      : {}),
    endedAt: Date.now(),
    ...(pending.originatorClientId !== undefined
      ? { originatorClientId: pending.originatorClientId }
      : {}),
  };
  const status: BridgeTurnStatus =
    terminal.kind === 'complete'
      ? {
          ...shared,
          state:
            terminal.result.stopReason === 'cancelled'
              ? 'cancelled'
              : 'completed',
          ...(terminal.result.stopReason !== undefined
            ? { stopReason: terminal.result.stopReason }
            : {}),
        }
      : terminal.kind === 'cancelled'
        ? { ...shared, state: 'cancelled', stopReason: 'cancelled' }
        : {
            ...shared,
            state: 'error',
            error: normalizeTurnResultError(terminal.err),
          };
  entry.terminalTurnStatuses.set(pending.promptId, status);
  // A fresh bridge-published terminal replaces any enriched answer for the
  // same promptId.
  entry.enrichedTerminalPromptIds.delete(pending.promptId);
  while (entry.terminalTurnStatuses.size > TERMINAL_TURN_STATUS_OVERLAY_LIMIT) {
    const oldest = entry.terminalTurnStatuses.keys().next().value;
    if (oldest === undefined) break;
    entry.terminalTurnStatuses.delete(oldest);
    entry.enrichedTerminalPromptIds.delete(oldest);
  }
}

/**
 * Write a `getSessionTurnStatus` answer back into the overlay so later polls
 * for the same settled promptId are served from memory instead of forcing a
 * full child transcript scan each time. Shares the overlay's bounded
 * eviction.
 */
function rememberEnrichedTerminalTurnStatus(
  entry: SessionEntry,
  promptId: string,
  status: BridgeTurnStatus,
): void {
  entry.terminalTurnStatuses.set(promptId, status);
  entry.enrichedTerminalPromptIds.add(promptId);
  while (entry.terminalTurnStatuses.size > TERMINAL_TURN_STATUS_OVERLAY_LIMIT) {
    const oldest = entry.terminalTurnStatuses.keys().next().value;
    if (oldest === undefined) break;
    entry.terminalTurnStatuses.delete(oldest);
    entry.enrichedTerminalPromptIds.delete(oldest);
  }
}

/**
 * Advance a session's activity watermark past both wall time and its own
 * previous value. The extra millisecond is a logical tie-breaker that keeps
 * `updatedAt` strictly increasing when several terminals land inside one
 * wall-clock millisecond or the clock moves backward; it is not a duration.
 * A forward clock jump therefore stays until wall time catches up — correcting
 * it downward would break the monotonicity clients order rows by.
 *
 * The first advance floors at `createdAt`: rows without a watermark are keyed
 * by `createdAt`, and the live-only session cursor carries no emitted-identity
 * list, so a first watermark behind `createdAt` (wall-clock rollback between
 * creation and the first terminal) would move an already-emitted row's key
 * backward mid-pass and let the strictly-older filter return it twice.
 */
function advanceTurnActivity(entry: SessionEntry): void {
  const createdAtMs = Date.parse(entry.createdAt);
  const previous =
    entry.lastTurnEndedAtMs ??
    (Number.isFinite(createdAtMs) ? createdAtMs : undefined);
  entry.lastTurnEndedAtMs =
    previous === undefined ? Date.now() : Math.max(Date.now(), previous + 1);
}

// Re-presenting a persisted question is not activity until a user responds.
const unansweredRestorePrompts = new WeakSet<PendingPromptEntry>();

/**
 * Best-effort ledger append: a failure must never block prompt execution
 * or teardown, so it is logged and swallowed. Synchronous by design — the
 * daemon-shutdown flush path requires the record to land before process
 * exit.
 */
function appendPromptLedgerBestEffort(
  entry: SessionEntry,
  record: PromptLedgerRecord,
): void {
  const ledger = entry.promptLedger;
  if (!ledger) return;
  try {
    ledger.appendSync(entry.sessionId, record);
  } catch (error) {
    writeStderrLine(
      `qwen serve: prompt ledger append failed for session=${entry.sessionId} promptId=${record.promptId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Project a PromptTerminal into the persisted ledger record. Mirrors the
 * in-memory `rememberTerminalTurnStatus` mapping so the ledger and the SSE
 * terminal agree, including the `stopReason: 'cancelled'` special case that
 * the complete path reports as a cancellation.
 */
function promptLedgerTerminalRecord(
  pendingEntry: PendingPromptEntry,
  terminal: PromptTerminal,
  awaitingUserInput?: boolean,
): PromptLedgerTerminalRecord {
  const at = Date.now();
  if (terminal.kind === 'complete') {
    if (terminal.result.stopReason === 'cancelled') {
      return {
        v: 1,
        promptId: pendingEntry.promptId,
        terminal: 'cancelled',
        at,
      };
    }
    return {
      v: 1,
      promptId: pendingEntry.promptId,
      terminal: 'completed',
      ...(terminal.result.stopReason !== undefined
        ? { stopReason: terminal.result.stopReason }
        : {}),
      at,
    };
  }
  if (terminal.kind === 'cancelled') {
    return { v: 1, promptId: pendingEntry.promptId, terminal: 'cancelled', at };
  }
  const normalized = normalizeTurnResultError(terminal.err);
  return {
    v: 1,
    promptId: pendingEntry.promptId,
    terminal: 'error',
    ...(normalized.code !== undefined ? { code: normalized.code } : {}),
    ...(awaitingUserInput ? { awaitingUserInput: true } : {}),
    at,
  };
}

/**
 * Publish the formal terminal event for an accepted prompt exactly once.
 * All terminal paths (agent settle, queued removal, deadline, session
 * close/kill/crash flush) funnel through here; the per-prompt
 * `terminalPublished` latch suppresses later attempts so consumers keyed
 * on `promptId` see one and only one `turn_complete`/`turn_error`.
 * `originatorClientId` is always taken from the pending entry so callers
 * can't disagree with the admission-time attribution.
 */
function publishPromptTerminal(
  entry: SessionEntry,
  pendingEntry: PendingPromptEntry,
  terminal: PromptTerminal,
  awaitingUserInput?: boolean,
): void {
  if (pendingEntry.terminalPublished) {
    // Dedup here is the designed steady state, not an anomaly: deadline
    // expiry, queued removal, and teardown flush each race the prompt's
    // natural settle, so the loser lands here on every such turn.
    writeServeDebugLine(
      `publishPromptTerminal: suppressed duplicate ${terminal.kind} terminal ` +
        `for prompt ${pendingEntry.promptId} (session ${entry.sessionId})`,
    );
    return;
  }
  pendingEntry.terminalPublished = true;
  const mutateTurnState = pendingEntry.state === 'running';
  if (mutateTurnState) clearSessionRetryStatus(entry);
  appendPromptLedgerBestEffort(
    entry,
    promptLedgerTerminalRecord(pendingEntry, terminal, awaitingUserInput),
  );
  rememberTerminalTurnStatus(entry, pendingEntry, terminal);
  const originatorClientId = pendingEntry.originatorClientId;
  // Only a running prompt's terminal belongs to the active turn. The
  // `state === 'running'` gate (not `activePromptId`) is deliberate: on
  // the normal settle path `settleActivePromptState` runs in
  // `promptPromise.finally` BEFORE the terminal is published, so
  // `activePromptId` is already cleared when a genuine active terminal
  // lands here. Queued terminals publish their event alone and must
  // neither set nor clear session-scoped turn state.
  if (mutateTurnState) {
    // Written before the terminal is published so a client that observed the
    // terminal and then starts a live-state request cannot read a stale
    // watermark. A queued-only terminal is not conversation activity and
    // leaves the watermark alone.
    if (!unansweredRestorePrompts.has(pendingEntry)) {
      advanceTurnActivity(entry);
    }
  }
  if (!mutateTurnState && entry.turnErrorEvent) {
    // A queued terminal is still a turn boundary on the bus: ingesting it
    // folds and resets the live journal, erasing the guard's only evidence
    // of newer turn content journaled since the pending error terminal.
    // That content supersedes the stale error, so drop the refresh-replay
    // record before the fold — otherwise the append would re-place the
    // stale error AFTER the newer content.
    const journal = entry.events.liveJournalSnapshot() ?? [];
    if (journal.some(isRefreshAppendTurnContent)) {
      entry.turnErrorEvent = undefined;
    }
  }
  if (terminal.kind === 'complete') {
    broadcastTurnComplete(
      entry,
      entry.sessionId,
      terminal.result,
      pendingEntry.promptId,
      originatorClientId,
      mutateTurnState,
    );
  } else if (terminal.kind === 'cancelled') {
    broadcastTurnComplete(
      entry,
      entry.sessionId,
      { stopReason: 'cancelled' },
      pendingEntry.promptId,
      originatorClientId,
      mutateTurnState,
    );
  } else {
    broadcastTurnError(
      entry,
      entry.sessionId,
      terminal.err,
      pendingEntry.promptId,
      originatorClientId,
      mutateTurnState,
    );
  }
  if (entry.activePromptTerminal?.promptId === pendingEntry.promptId) {
    entry.activePromptTerminal.resolve();
  }
}

/**
 * Publish an error terminal for every prompt still pending on a session
 * that is being torn down (close/kill/channel crash/daemon shutdown), then
 * abort each prompt so residual FIFO nodes skip at their pre-dispatch
 * check instead of being promoted to running. Must run before
 * `entry.events.close()` — the bus swallows publishes afterwards. Any
 * later settle of the same prompts re-enters `publishPromptTerminal` and
 * is deduped by the latch. For a running prompt the abort fires the
 * existing `onAbort` listener while the bus is still open, so a trailing
 * `prompt_cancelled` after the terminal frame is expected — consumers
 * settling on the terminal by `promptId` are unaffected.
 */
function flushPromptTerminals(
  entry: SessionEntry,
  code: string,
  message: string,
  awaitingUserInput?: boolean,
): void {
  for (const pending of [...entry.pendingPromptList]) {
    publishPromptTerminal(
      entry,
      pending,
      { kind: 'error', err: { code, message } },
      awaitingUserInput,
    );
    try {
      pending.abortController.abort(
        new DOMException('Prompt aborted', 'AbortError'),
      );
    } catch {
      /* listeners must not break teardown */
    }
  }
}

/**
 * Extract the full text content from prompt content blocks for the pending
 * prompt queue. Takes the first `text` block and falls back to an image
 * placeholder for image-only prompts.
 */
function extractPromptText(
  prompt: readonly BridgePromptContentBlock[],
): string {
  if (!Array.isArray(prompt)) return '';
  let hasImage = false;
  for (const block of prompt) {
    const record = block as unknown as Record<string, unknown>;
    if (record['type'] === 'image') {
      hasImage = true;
    }
    if (
      record['type'] === 'text' &&
      typeof record['text'] === 'string' &&
      record['text'].length > 0
    ) {
      return record['text'];
    }
  }
  return hasImage ? IMAGE_ONLY_PROMPT_TEXT : '';
}

function liveTurnStatus(
  sessionId: string,
  pending: PendingPromptEntry,
): BridgeTurnStatus {
  const promptText = truncateTurnText(pending.text);
  return {
    sessionId,
    state: pending.state === 'running' ? 'running' : 'queued',
    promptId: pending.promptId,
    promptText: promptText.text,
    ...(promptText.truncated ? { promptTextTruncated: true } : {}),
    queuedAt: pending.queuedAt,
    ...(pending.startedAt !== undefined
      ? { startedAt: pending.startedAt }
      : {}),
    ...(pending.originatorClientId !== undefined
      ? { originatorClientId: pending.originatorClientId }
      : {}),
  };
}

function findLiveTurnStatus(
  entry: SessionEntry,
  promptId?: string,
): BridgeTurnStatus | undefined {
  const live = entry.pendingPromptList.filter(
    (pending) =>
      !pending.terminalPublished &&
      (!pending.removed || pending.state === 'running'),
  );
  if (promptId !== undefined) {
    const match = live.find((pending) => pending.promptId === promptId);
    return match ? liveTurnStatus(entry.sessionId, match) : undefined;
  }
  const running = live.find((pending) => pending.state === 'running');
  if (running) return liveTurnStatus(entry.sessionId, running);
  const queued = live.find((pending) => pending.state === 'queued');
  return queued ? liveTurnStatus(entry.sessionId, queued) : undefined;
}

function settledTurnStatus(
  sessionId: string,
  record: TurnResultRecordPayload,
): BridgeTurnStatus {
  return {
    sessionId,
    state: record.state,
    promptId: record.promptId,
    ...(record.stopReason !== undefined
      ? { stopReason: record.stopReason }
      : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    endedAt: record.endedAt,
    ...(record.promptText !== undefined
      ? { promptText: record.promptText }
      : {}),
    ...(record.promptTextTruncated !== undefined
      ? { promptTextTruncated: record.promptTextTruncated }
      : {}),
    ...(record.resultText !== undefined
      ? { resultText: record.resultText }
      : {}),
    ...(record.resultTruncated !== undefined
      ? { resultTruncated: record.resultTruncated }
      : {}),
    ...(record.resultTruncated === true
      ? { resultCode: record.resultCode ?? TURN_RESULT_CODE_TEXT_TRUNCATED }
      : {}),
    ...(record.originatorClientId !== undefined
      ? { originatorClientId: record.originatorClientId }
      : {}),
  };
}

function enrichTerminalTurnStatus(
  terminal: BridgeTurnStatus,
  persisted: BridgeTurnStatus,
): BridgeTurnStatus {
  return {
    ...terminal,
    // The bridge's display projection is trusted; the child-recorded text
    // only backfills when the terminal has none, so hidden channel context
    // the child derived from raw blocks never replaces it.
    ...(terminal.promptText === undefined && persisted.promptText !== undefined
      ? { promptText: persisted.promptText }
      : {}),
    ...(terminal.promptTextTruncated === undefined &&
    persisted.promptTextTruncated !== undefined
      ? { promptTextTruncated: persisted.promptTextTruncated }
      : {}),
    ...(persisted.resultText !== undefined
      ? { resultText: persisted.resultText }
      : {}),
    ...(persisted.resultTruncated !== undefined
      ? { resultTruncated: persisted.resultTruncated }
      : {}),
    ...(persisted.resultCode !== undefined
      ? { resultCode: persisted.resultCode }
      : {}),
    ...(terminal.originatorClientId === undefined &&
    persisted.originatorClientId !== undefined
      ? { originatorClientId: persisted.originatorClientId }
      : {}),
  };
}

/**
 * Merge an overlay terminal with the child's persisted record for the same
 * prompt. A bridge-synthesized error terminal (prompt deadline, teardown
 * flush) is superseded on the poll surface once the child has settled and
 * persisted a non-error outcome: the deadline releases the caller without
 * killing the agent, so the persisted outcome is what actually happened.
 * The trusted prompt display projection always stays the terminal's. Every
 * other combination keeps the overlay outcome and enriches it with
 * persisted text.
 */
function mergeTerminalWithPersisted(
  terminal: BridgeTurnStatus,
  persisted: BridgeTurnStatus,
): BridgeTurnStatus {
  if (terminal.state === 'error' && persisted.state !== 'error') {
    return {
      ...persisted,
      ...(terminal.promptText !== undefined
        ? { promptText: terminal.promptText }
        : {}),
      ...(terminal.promptTextTruncated !== undefined
        ? { promptTextTruncated: terminal.promptTextTruncated }
        : {}),
    };
  }
  return enrichTerminalTurnStatus(terminal, persisted);
}

function latestTerminalTurnStatus(
  entry: SessionEntry,
): BridgeTurnStatus | undefined {
  let latest: BridgeTurnStatus | undefined;
  for (const status of entry.terminalTurnStatuses.values()) {
    if ((status.endedAt ?? 0) >= (latest?.endedAt ?? 0)) latest = status;
  }
  return latest;
}

/**
 * Extract attachment content blocks from a prompt for storage in the
 * pending-prompt queue. References use the session attachment store; legacy
 * audio blocks remain inline. This lets refreshed clients restore the payload.
 */
function extractMediaBlocks(
  prompt: readonly BridgePromptContentBlock[],
): BridgePromptContentBlock[] | undefined {
  if (!Array.isArray(prompt)) return undefined;
  const media: BridgePromptContentBlock[] = [];
  for (const block of prompt) {
    if (!block || typeof block !== 'object') continue;
    if (
      block.type === 'image' ||
      block.type === 'audio' ||
      (block.type === 'resource' && 'attachmentId' in block)
    ) {
      media.push(block);
    }
  }
  return media.length > 0 ? media : undefined;
}

const DEFAULT_INIT_TIMEOUT_MS = 10_000;
const DEFAULT_QUARANTINE_DRAIN_TIMEOUT_MS = 300_000;
// A quarantined child is reported as not confirmed gone only after the process
// registry had time to finish its own termination: its 10s exit deadline plus
// its state polling. A short initialize budget must not turn a slow but normal
// release into a call for an operator.
const QUARANTINE_EXIT_CHECK_FLOOR_MS = 15_000;
const PERSIST_TIMEOUT_MS = 5_000;
// Bounded retries for the sub-session `parentSessionId` transcript write on the
// spawn critical path — a transport/timeout hiccup gets a couple more tries
// before the child is reported as live-only (`parentSessionPersisted:false`).
const MAX_PARENT_PERSIST_ATTEMPTS = 3;
const MCP_RESTART_TIMEOUT_MS = 300_000;
const WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS = 300_000;
const MCP_OAUTH_TIMEOUT_MS = 600_000;
/**
 * Backstop timeout for `qwen/control/session/recap`. The underlying
 * side-query is single-attempt with `maxOutputTokens: 300`, so a
 * healthy call finishes in 1–5 seconds; we cap at 60s to absorb model-
 * provider hiccups without inheriting the 10s `initTimeoutMs` default
 * (which would false-fire on any GPT-style slow start). The race is a
 * safety net against a wedged ACP channel — there is no HTTP-side
 * disconnect cancellation in v1 (see server.ts route comment).
 */
const SESSION_RECAP_TIMEOUT_MS = 60_000;
// The child answers a row ask within 60 seconds; this backstop is for a
// wedged channel.
const SESSION_MOD_ROW_TIMEOUT_MS = 75_000;
const SESSION_GENERATION_TIMEOUT_MS = 65_000;
const SESSION_BTW_STREAM_TIMEOUT_MS = 310_000;
const GENERATION_STREAM_QUEUE_CAPACITY = 128;
const SESSION_BTW_TIMEOUT_MS = 60_000;
const SESSION_TRANSCRIPT_TIMEOUT_MS = 60_000;
const MAX_EMPTY_TRANSCRIPT_PAGES = 20;
const MAX_SHELL_OUTPUT_FOR_HISTORY = 10_000;
// Per-session cap on undrained mid-turn messages: a busy turn with no drain
// point (a long tool-free generation) must not let a client pin unbounded
// messages in the in-memory queue. Past the cap, `enqueueMidTurnMessage`
// rejects without taking ownership.
// Intentionally a fixed const for now; if this ever needs tuning, promote it to
// a `BridgeOptions` knob the same way `maxPendingPromptsPerSession` (the
// analogous bound `/prompt` enforces, default 5) is wired.
const MAX_MID_TURN_QUEUE_DEPTH = 20;
const MAX_QUEUED_INLINE_ATTACHMENT_BYTES = 100 * 1024 * 1024;

function inlineAttachmentBlockBytes(
  blocks: readonly BridgePromptContentBlock[],
): number {
  let total = 0;
  for (const block of blocks) {
    if (block.type === 'image' && 'data' in block) {
      total += Buffer.byteLength(block.data);
      continue;
    }
    if (block.type !== 'resource' || !('resource' in block)) continue;
    const resource = block.resource;
    if ('blob' in resource) total += Buffer.byteLength(resource.blob);
    else if ('text' in resource) total += Buffer.byteLength(resource.text);
  }
  return total;
}

const DEFAULT_MAX_SESSIONS = 128;
// Keep in sync with CLI serve/server.ts and SDK DaemonClient.ts.
const DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION = 5;
const CHAT_RECORD_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * Soft upper bound on `BridgeOptions.eventRingSize` to catch operator
 * typos before they OOM the daemon. At ~500 B per `BridgeEvent` an
 * 1 000 000-frame ring already pins ~500 MB per session — well past
 * any realistic workload. Not a security boundary (the flag is
 * operator-controlled), just typo defense.
 */
const MAX_EVENT_RING_SIZE = 1_000_000;
// Human permissions wait indefinitely by default and still resolve through
// voter cancellation, session cancellation, and shutdown. Operators can set
// `BridgeOptions.permissionResponseTimeoutMs` when they need a wall-clock cap.
const DEFAULT_PERMISSION_TIMEOUT_MS = 0;
// Bd1z5: per-session cap on pending permissions in flight. A chatty
// agent making rapid `requestPermission` calls would otherwise grow
// `pendingPermissions` unboundedly — each entry is a UUID + closure
// + bus event. 64 mirrors `DEFAULT_MAX_SUBSCRIBERS` (one pending
// per subscriber feels like a reasonable headroom). Excess requests
// resolve as cancelled and emit a stderr warning so operators see
// the limit being hit. Configurable via
// `BridgeOptions.maxPendingPermissionsPerSession`.
const DEFAULT_MAX_PENDING_PER_SESSION = 64;

/** Goal and workflow actions that start work rather than stop or record it. */
const GOAL_ACTIONS_STARTING_WORK: ReadonlySet<string> = new Set([
  'create',
  'replace',
  'edit',
  'resume',
]);
const WORKFLOW_ACTIONS_STARTING_WORK: ReadonlySet<string> = new Set([
  'resume',
  'retry',
  'rerun',
  'run-saved',
  'preview-run',
  'save-run',
  'run-saved-with-budget',
  'save-copy',
  'run-script',
]);

const RETIREMENT_ADMISSION_WAIT_MS = 10_000;
const RETIREMENT_NATIVE_RECEIPT_WAIT_MS = 120_000;

export function createSessionControlPlane(
  opts: BridgeOptions,
  createHarness: typeof createChannelHarness,
): AcpSessionBridge {
  if (opts.executionEngines && opts.channelFactory) {
    throw new TypeError(
      'executionEngines and channelFactory are mutually exclusive',
    );
  }
  const executionEngines = opts.executionEngines
    ? Object.freeze({
        legacy: opts.executionEngines.legacy,
        managed: opts.executionEngines.managed,
        select: opts.executionEngines.select.bind(opts.executionEngines),
      })
    : undefined;
  let liveScreenContextCaptureHandler:
    | LiveScreenContextCaptureHandler
    | undefined;
  let liveTaskToolRequestHandler: LiveTaskToolRequestHandler | undefined;
  let liveSpeakToUserHandler: LiveSpeakToUserHandler | undefined;
  const retirementLedger =
    opts.artifactSnapshotRuntimeBaseDir && process.platform !== 'win32'
      ? new SessionRetirementLedger(
          opts.artifactSnapshotRuntimeBaseDir,
          opts.boundWorkspace,
        )
      : undefined;
  const retiringSessions = new Map<string, 'retiring' | 'result_unknown'>();

  function getSessionRetirement(sessionId: string, operationId?: string) {
    const receipt = retirementLedger?.read(sessionId);
    if (
      !receipt ||
      (operationId !== undefined && receipt.operationId !== operationId)
    )
      return undefined;
    if (retirementLedger?.canRetryFenceSync(receipt)) {
      return { ...receipt, awaitingFenceSync: true as const };
    }
    if (
      receipt.state === 'retiring' &&
      retiringSessions.get(sessionId) !== 'retiring'
    ) {
      return { ...receipt, state: 'result_unknown' as const };
    }
    return receipt;
  }

  const maxSessionsPerChild = executionEngines
    ? Infinity
    : resolveMaxSessionsPerChild(opts.maxSessionsPerChild);
  const shardMemoryHighWaterBytes = resolveShardMemoryHighWaterBytes(
    opts.shardMemoryHighWaterBytes,
  );
  const shardingEnabled =
    !executionEngines && Number.isFinite(maxSessionsPerChild);
  const defaultSessionScope = opts.sessionScope ?? 'single';
  const hostFs = !opts.privateTranscript;
  const readLocalTranscriptPage = hostFs
    ? opts.readLocalTranscriptPage
    : undefined;
  const readLocalWorkflowHistory = hostFs
    ? opts.readLocalWorkflowHistory
    : undefined;
  // Omitting the adapter would fall back to BridgeClient's inline host proxy.
  const denyHostFile = async (): Promise<never> => {
    throw new Error('Host filesystem is unavailable to private children');
  };
  const stagingEnabled = hostFs && opts.stageLargeSameHostWrites === true;
  const staging = createSameHostStagingManager(stagingEnabled);
  // `undefined` → default 128 (see `ServeOptions.maxSessions` for sizing).
  // `0` → explicitly unlimited (operator opt-out).
  // `Infinity` → unlimited (programmatic opt-out — accepted as a
  //              long-standing alias since the cap check is `>= max`).
  // `NaN` / negative / fractional → throw. A typo / parse error in CLI/config
  //                    silently disabling the daemon's only resource
  //                    guard is fail-OPEN behavior — we'd rather fail
  //                    boot than serve unbounded.
  const maxSessions = parseMaxSessions(opts.maxSessions, DEFAULT_MAX_SESSIONS);
  /**
   * Why a channel refuses fresh sessions, if it does. A strict quarantine
   * (paired channels, or a single-factory channel once termination or its
   * drain deadline has started) outlives its flags — an overdue settlement can
   * still clear, and the flags go with the channel once it exits — so it falls
   * back to the reason the episode began with.
   */
  const channelUnavailableReason = (
    ci: ChannelInfo,
  ): BridgeChannelUnavailableReason | undefined => {
    if (ci.quarantine?.exitUnverified) return 'channel_exit_unverified';
    if (ci.isQuarantined) return 'restore_cleanup_failed';
    if (ci.overdueAbandonedRestores.size > 0) {
      return 'restore_settlement_overdue';
    }
    if (ci.newSessionCleanupFailed) return 'new_session_cleanup_failed';
    if (ci.overdueAbandonedNewSessions.size > 0) {
      return 'new_session_settlement_overdue';
    }
    if (ci.workspaceChangesMissing?.size) {
      return 'workspace_change_unacknowledged';
    }
    return ci.quarantine?.strict ? ci.quarantine.reason : undefined;
  };
  // Two independent conditions close a channel to NEW session work while
  // leaving its existing sessions usable: cleanup after a timed-out restore
  // failed (we no longer know the child's state), or an abandoned restore
  // blew past its settlement grace period (the child is holding work we
  // cannot cancel or account for). Both want existing work to drain so the
  // channel can be recycled, so they share one 503 shape and differ by
  // `reason`. Scanned rather than tracked in a single variable, so a second
  // condemned channel can never silently displace the first. Each condition
  // starts a quarantine with a drain deadline; see `syncChannelQuarantine`.
  const freshSessionBlocker = (
    engine: BridgeExecutionEngine | undefined,
  ):
    | { channel: ChannelInfo; reason: BridgeChannelUnavailableReason }
    | undefined => {
    for (const ci of [...channelInfos(), ...releasingQuarantines]) {
      if (executionEngines && ci.harness.executionEngine !== engine) continue;
      // A quarantine outlives the channel's termination: until its process tree
      // is confirmed gone, the child may still hold work for its sessions, so
      // no fresh session may start beside it.
      if (ci.harness.isDying && !ci.quarantine) continue;
      const reason = channelUnavailableReason(ci);
      if (reason !== undefined) return { channel: ci, reason };
    }
    return undefined;
  };
  const quarantineRetryAfterSeconds = (
    reason: BridgeChannelUnavailableReason,
  ): number =>
    reason.startsWith('new_session_')
      ? abandonedNewSessionRetryAfterSeconds
      : abandonedRestoreRetryAfterSeconds;
  const assertFreshSessionsAvailable = (
    engine: BridgeExecutionEngine | undefined,
  ): void => {
    assertRuntimeNotStopping();
    if (shardingEnabled && engine === undefined) return;
    const blocker = freshSessionBlocker(engine);
    if (blocker) {
      throw new BridgeChannelQuarantinedError(
        blocker.reason,
        quarantineRetryAfterSeconds(blocker.reason),
      );
    }
  };
  /**
   * A strict quarantine (paired channels, or a single-factory channel once
   * termination or its drain deadline has started) admits no new prompt. Turns
   * already running may settle; anything new waits until the session is
   * restored on a fresh channel.
   */
  const assertChannelAdmitsPrompts = (entry: SessionEntry): void => {
    const owner = channelInfoForEntry(entry);
    const reason = owner?.quarantine?.strict && channelUnavailableReason(owner);
    if (reason) {
      throw new BridgeChannelQuarantinedError(
        reason,
        quarantineRetryAfterSeconds(reason),
        'prompts',
      );
    }
  };
  const assertFreshSessionAdmissionOpen = (): void => {
    if (shuttingDown) throw new Error('AcpSessionBridge is shutting down');
    if (executionEngines) assertRuntimeNotStopping();
    else assertFreshSessionsAvailable(undefined);
  };
  const createLazyFreshSessionAdmission = createFreshSessionAdmissionReserver({
    assertOpen: assertFreshSessionAdmissionOpen,
    reserve: (context) => opts.freshSessionAdmission?.(context),
    onReleaseError: (message) => opts.onDiagnosticLine?.(message, 'warn'),
  });
  // In-memory session-catalog clock for the workspace live-state protocol.
  // The generation changes only with this bridge instance; the revision
  // advances on daemon-observed catalog membership and static-metadata
  // changes. Getters return fresh value snapshots so a later mark never
  // mutates a previously handed-out version.
  const sessionCatalogGeneration = randomUUID();
  let sessionCatalogRevision = 0;
  const getSessionCatalogVersion = (): BridgeSessionCatalogVersion => ({
    generation: sessionCatalogGeneration,
    revision: sessionCatalogRevision,
  });
  const markSessionCatalogChanged = (): void => {
    sessionCatalogRevision += 1;
  };
  const liveSummary: LiveSummaryVersionTracker<SessionEntry> =
    createLiveSummaryVersionTracker<SessionEntry>({
      generation: sessionCatalogGeneration,
      boundWorkspace: opts.boundWorkspace,
      canonicalizeWorkspace,
      getEntries: (): Iterable<SessionEntry> => byId.values(),
      getActiveWorkIntervalMs: (e) =>
        channelInfoForEntry(e)?.harness.activeWork?.intervalMs,
      staleIntervals: ACTIVE_WORK_STALE_INTERVALS,
    });
  const emitSessionLifecycle = (event: BridgeSessionLifecycleEvent): void => {
    // Membership marks advance through this single choke point — every
    // bridge map insertion, deletion, and clear emits here after the
    // mutation. Marking before the host callback keeps a throwing
    // `sessionLifecycle` listener from suppressing the revision change.
    markSessionCatalogChanged();
    try {
      opts.sessionLifecycle?.(event);
    } catch (err) {
      const message = `qwen serve: session lifecycle callback failed: ${
        err instanceof Error ? err.message : String(err)
      }`;
      opts.onDiagnosticLine?.(message, 'warn');
      writeStderrLine(message);
    }
  };
  if (defaultSessionScope !== 'single' && defaultSessionScope !== 'thread') {
    throw new TypeError(
      `Invalid sessionScope: ${JSON.stringify(defaultSessionScope)}. ` +
        `Expected 'single' or 'thread'.`,
    );
  }
  // `eventRingSize` follows the same fail-CLOSED posture as
  // `maxSessions`: silently disabling SSE backpressure on a config
  // typo is worse than failing to start. Unlike `maxSessions` there
  // is NO unlimited sentinel — an unbounded ring would grow forever.
  // Soft upper bound MAX_EVENT_RING_SIZE catches operator typos
  // (`--event-ring-size 80000000` instead of `8000000`); at 1M
  // frames × ~500 B/frame the per-session ceiling is already
  // ~500 MB, well past any legitimate use.
  const eventRingSize = opts.eventRingSize ?? DEFAULT_RING_SIZE;
  // `Number.isInteger` already rejects NaN / Infinity / non-finite
  // — no separate `Number.isFinite` guard needed.
  if (
    !Number.isInteger(eventRingSize) ||
    eventRingSize < 1 ||
    eventRingSize > MAX_EVENT_RING_SIZE
  ) {
    throw new TypeError(
      `Invalid eventRingSize: ${opts.eventRingSize}. ` +
        `Must be a positive integer in [1, ${MAX_EVENT_RING_SIZE}].`,
    );
  }
  const eventRingMaxBytes = normalizeMaxRingBytes(opts.eventRingMaxBytes);
  const compactedReplayMaxBytes = normalizeCompactedReplayMaxBytes(
    opts.compactedReplayMaxBytes,
  );
  const maxJournalEvents = normalizeMaxJournalEvents(opts.maxJournalEvents);
  const maxJournalBytes = normalizeMaxJournalBytes(opts.maxJournalBytes);
  // Adaptive live-journal growth is opt-in via the pool: `runQwenServe`
  // derives one from the daemon memory budget (and skips it when the
  // operator pinned the journal flags). No pool → fixed-cap eviction,
  // exactly the pre-growth behavior.
  const journalGrowthPoolBytes = normalizeJournalGrowthPoolBytes(
    opts.journalGrowthPoolBytes,
  );
  const journalGrowthPolicy =
    journalGrowthPoolBytes !== undefined
      ? createJournalGrowthPolicy({
          baselineEvents: maxJournalEvents,
          baselineBytes: maxJournalBytes,
          poolBytes: journalGrowthPoolBytes,
          hardCapBytes: JOURNAL_GROWTH_HARD_CAP_BYTES,
        })
      : undefined;
  // Daemon-wired shared-pool accounting (see BridgeOptions): the
  // aggregator reports every sharing session's current cap, this
  // bridge's included. Absent on standalone bridges.
  const journalGrowthSessionLimits = opts.journalGrowthSessionLimits;
  const channelFactory = opts.channelFactory ?? defaultSpawnChannelFactory;
  async function selectExecutionEngine(
    context: BridgeExecutionSelection,
  ): Promise<BridgeExecutionEngine> {
    const engine = await withTimeout(
      Promise.resolve().then(() =>
        executionEngines!.select(Object.freeze(context)),
      ),
      initTimeoutMs,
      'execution engine selection',
    );
    if (engine !== 'legacy' && engine !== 'managed') {
      throw new Error('Invalid execution engine selection');
    }
    assertFreshSessionsAvailable(engine);
    return engine;
  }

  function assertEngineReceipt(
    response: unknown,
    engine: BridgeExecutionEngine | undefined,
  ): void {
    if (engine === undefined) return;
    const metadata = isRecord(response) ? response['_meta'] : undefined;
    if (
      !isRecord(metadata) ||
      metadata[SESSION_EXECUTION_ENGINE_META_KEY] !== engine
    ) {
      throw new Error(
        `ACP session execution engine receipt does not match ${engine}`,
      );
    }
  }
  // Close over a per-handle env-override snapshot. Calls to
  // `channelFactory` at spawn time receive this as the 2nd arg, so
  // the default factory can merge into the child env without
  // consulting any global state that another concurrent
  // `runQwenServe()` handle might have mutated. Frozen to make
  // accidental mutation throw rather than silently corrupt later
  // spawns.
  const childEnvOverrides: Readonly<Record<string, string | undefined>> =
    opts.childEnvOverrides
      ? Object.freeze({ ...opts.childEnvOverrides })
      : Object.freeze({});
  // The mandatory-lease attestation is conjunctive: the frozen overrides must
  // offer the exact Conversations marker AND the configured factory must be
  // attested to forward overrides into the spawned child's environment. A
  // marker-shaped override map paired with a factory that ignores its second
  // argument does not attest, because the child would run unleased while the
  // daemon believes the transcripts are fenced.
  const mandatoryLeaseAttested =
    childEnvOverrides[PRIVATE_CONVERSATIONS_RUNTIME_ENV] ===
      PRIVATE_CONVERSATIONS_RUNTIME_ENABLE &&
    (executionEngines
      ? channelFactoryForwardsChildEnv(executionEngines.legacy) &&
        channelFactoryForwardsChildEnv(executionEngines.managed)
      : channelFactoryForwardsChildEnv(channelFactory));
  const initTimeoutMs = opts.initializeTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
  if (!Number.isInteger(initTimeoutMs) || initTimeoutMs <= 0) {
    throw new TypeError(
      `Invalid initializeTimeoutMs: ${initTimeoutMs}. Must be a positive integer.`,
    );
  }
  if (initTimeoutMs > 2_147_483_647) {
    throw new TypeError(
      `Invalid initializeTimeoutMs: ${initTimeoutMs}. Must not exceed the supported timer range.`,
    );
  }
  const newSessionSettlementGraceMs = initTimeoutMs;
  const abandonedNewSessionRetryAfterSeconds =
    restoreRetryAfterSeconds(initTimeoutMs);
  const quarantineDrainTimeoutMs =
    opts.quarantineDrainTimeoutMs ?? DEFAULT_QUARANTINE_DRAIN_TIMEOUT_MS;
  if (
    !Number.isInteger(quarantineDrainTimeoutMs) ||
    quarantineDrainTimeoutMs <= 0 ||
    quarantineDrainTimeoutMs > 2_147_483_647
  ) {
    throw new TypeError(
      `Invalid quarantineDrainTimeoutMs: ${quarantineDrainTimeoutMs}. Must be a positive integer within the supported timer range.`,
    );
  }
  let localRuntimeEpoch = 0;
  const runtimeEpochSource = opts.runtimeEpochSource ?? {
    current: () => localRuntimeEpoch,
    allocate: () => ++localRuntimeEpoch,
  };
  const initialRuntimeEpoch = runtimeEpochSource.current();
  if (!Number.isSafeInteger(initialRuntimeEpoch) || initialRuntimeEpoch < 0) {
    throw new TypeError(
      `Invalid initial runtime epoch: ${initialRuntimeEpoch}.`,
    );
  }
  const sessionRestoreTimeoutMs = resolveSessionRestoreTimeoutMs(opts);
  // Retry hint for an id fenced behind an abandoned restore. The underlying
  // ACP request already exceeded the full budget, so the next useful retry is
  // at least a budget away; the cap keeps the advertised hint sane when an
  // operator configures a very long restore deadline.
  // How long after the public deadline an abandoned restore may keep holding
  // its slot and fence before the channel stops taking fresh work. One further
  // budget: the request already had that long and missed it once.
  const restoreSettlementGraceMs = sessionRestoreTimeoutMs;
  const abandonedRestoreRetryAfterSeconds = restoreRetryAfterSeconds(
    sessionRestoreTimeoutMs,
  );
  // Bd1yh + Bd1z5: per-permission deadline + per-session pending cap.
  // Permission caps keep the legacy sentinel behavior; prompt caps are
  // stricter because they are an admission-control surface.
  const permissionTimeoutRaw =
    opts.permissionResponseTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
  const permissionTimeoutMs =
    permissionTimeoutRaw > 0 && Number.isFinite(permissionTimeoutRaw)
      ? // Clamp to 2^31-1: Node treats setTimeout delays larger than
        // this as 1ms (TimeoutOverflowWarning), which would make a
        // huge "effectively never" timeout cancel prompts almost
        // immediately — the opposite of intent. Mirrors the sibling
        // `resolvePositiveFiniteMs` / `resolvedChannelIdleTimeoutMs`.
        Math.min(permissionTimeoutRaw, 2_147_483_647)
      : 0; // 0 = disabled
  const maxPendingRaw =
    opts.maxPendingPermissionsPerSession ?? DEFAULT_MAX_PENDING_PER_SESSION;
  const maxPendingPerSession =
    maxPendingRaw > 0 && Number.isFinite(maxPendingRaw)
      ? maxPendingRaw
      : Infinity;
  const maxPendingPromptsRaw =
    opts.maxPendingPromptsPerSession ?? DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION;
  let maxPendingPromptsPerSession: number;
  if (
    maxPendingPromptsRaw === 0 ||
    maxPendingPromptsRaw === Number.POSITIVE_INFINITY
  ) {
    maxPendingPromptsPerSession = Infinity;
  } else if (
    !Number.isInteger(maxPendingPromptsRaw) ||
    maxPendingPromptsRaw < 0
  ) {
    throw new TypeError(
      `Invalid maxPendingPromptsPerSession: ${maxPendingPromptsRaw}. ` +
        `Must be a non-negative integer (0 / Infinity = unlimited).`,
    );
  } else {
    maxPendingPromptsPerSession = maxPendingPromptsRaw;
  }
  // The bound path is the canonical form `spawnOrAttach` compares
  // incoming `workspaceCwd` against. The caller MUST pass an already-
  // canonical value (via `canonicalizeWorkspace`). `runQwenServe`
  // does this at boot and threads the same value into both
  // `createHttpAcpBridge` and `createServeApp`; direct embeds / tests
  // must call `canonicalizeWorkspace` first. No redundant
  // `realpathSync.native` here — on case-insensitive / symlinked
  // filesystems two independent calls could disagree if the FS mutates
  // between them. The `path.isAbsolute` guard is a structural input
  // check, not a syscall.
  if (!path.isAbsolute(opts.boundWorkspace)) {
    throw new TypeError(
      `Invalid boundWorkspace: "${opts.boundWorkspace}". Must be an ` +
        `absolute path.`,
    );
  }
  const boundWorkspace = opts.boundWorkspace;
  const persistApprovalMode = opts.persistApprovalMode;
  const telemetry = opts.telemetry ?? NOOP_BRIDGE_TELEMETRY;
  const statusCache = createSessionStatusReadCoordinator<
    SessionEntry,
    ChannelInfo
  >({
    getEntry: (sessionId) => byId.get(sessionId),
    allEntries: () => byId.values(),
    getChannelInfo: (entry) => channelInfoForEntry(entry),
    getTransportClosedReject: (entry) => getTransportClosedReject(entry),
    resolveTrustedClientId: (entry, clientId) =>
      resolveTrustedClientId(entry, clientId),
    standaloneWorkingDirectoryMissingError,
    defaultTimeoutMs: initTimeoutMs,
    isChannelCondemned: channelIsCondemned,
    isShuttingDown: () => shuttingDown || !!runtimeStop,
    isTrustedOwner: opts.isWorkflowModeWriteAllowed,
    hasDaemonOwnedWork: (entry) =>
      entryHasLocalWork(entry) || hasInFlightPromptActivity(entry),
    isStandaloneSourceType: isReservedStandaloneSessionSourceType,
    onDiagnostic: (line) =>
      opts.onDiagnosticLine?.(`qwen serve: ${line}`, 'warn'),
    onControlRpcOutcome: opts.onControlRpcOutcome,
  });

  // Per-workspace bridge model: the bridge hosts AT MOST one
  // ATTACH-AVAILABLE channel per engine and one default attach-target entry.
  // Multi-session multiplexing happens through `channelInfo.sessionIds`;
  // the `defaultEntry` slot is the FIRST session created (the one a
  // same-workspace attach under `single` scope reuses). Thread-scope
  // sessions add to `byId` but don't displace `defaultEntry`.
  let defaultEntry: SessionEntry | undefined;
  const sessionChannels = new WeakMap<HarnessChannel, ChannelInfo>();
  const getChannelInfo = (channel: HarnessChannel): ChannelInfo =>
    sessionChannels.get(channel)!;
  const currentChannelInfo = (): ChannelInfo | undefined => {
    const channel = harness.current;
    return channel ? getChannelInfo(channel) : undefined;
  };
  function* channelInfos(): IterableIterator<ChannelInfo> {
    for (const channel of harness.values()) yield getChannelInfo(channel);
  }
  const liveChannelInfos = () =>
    [...channelInfos()].filter(
      (info) => info.harness.handshakeComplete && !info.harness.isDying,
    );
  let workspaceMcpStatusCache: ServeWorkspaceMcpStatus | undefined;
  const workspaceMcpToolsCache = new Map<
    string,
    ServeWorkspaceMcpToolsStatus
  >();
  const workspaceMcpResourcesCache = new Map<
    string,
    ServeWorkspaceMcpResourcesStatus
  >();

  const {
    sessionReapIntervalMs,
    sessionIdleTimeoutMs,
    sessionPromptSettledCloseGraceMs,
  } = resolveIdleSessionTimingOptions(opts);

  // Tracks the most recent "activity" event for idle-detection by
  // external schedulers. Updated on prompt start/end and session
  // spawn/restore. `null` until the first activity after boot.
  let lastActivityTimestamp: number | null = null;
  let activePromptCounter = 0;
  function touchActivity(entry: SessionEntry): void {
    lastActivityTimestamp = Date.now();
    const channel = channelInfoForEntry(entry)?.harness;
    if (channel && !channel.isDying) {
      channel.lastUsedAt = lastActivityTimestamp;
    }
  }

  /**
   * Daemon-owned facts only: prompts this daemon accepted (queued *or*
   * dispatched), side requests and notifications in flight to the child.
   * These never depend on the child reporting anything, which is why they
   * stay authoritative for a channel that never negotiated.
   */
  function entryHasLocalWork(entry: SessionEntry): boolean {
    return (
      (entry.mcpAppCalls?.size ?? 0) > 0 ||
      entry.pendingPromptCount > 0 ||
      entry.pendingAgentNotificationCount > 0 ||
      entry.sideRequestCount > 0 ||
      !!entry.backgroundTurn
    );
  }

  /**
   * Whether the child's cached hold set is recent enough to be evidence of
   * anything. Anything older than the grading window is not a report that the
   * Session is idle, it is the absence of a report.
   */
  function childHoldsAreFresh(
    entry: SessionEntry,
    capability: Pick<ActiveWorkHeartbeatCapabilityV1, 'intervalMs'>,
  ): boolean {
    if (entry.childHoldsAt === null) return false;
    return (
      Date.now() - entry.childHoldsAt <=
      capability.intervalMs * ACTIVE_WORK_STALE_INTERVALS
    );
  }

  /**
   * Whether the child has told us, recently enough to count, that it is
   * holding work for this Session. Positive knowledge only — a channel that
   * never negotiated and one that has gone quiet both answer `false` here,
   * because neither is a report *of work*.
   */
  function childReportsHeldWork(entry: SessionEntry): boolean {
    const owner = channelInfoForEntry(entry);
    if (!owner?.harness.activeWork) return false;
    if (!childHoldsAreFresh(entry, owner.harness.activeWork)) return false;
    return entry.childHolds !== null && entry.childHolds.size > 0;
  }

  /**
   * Whether the child's side of this Session's state is currently unknown:
   * the channel negotiated reporting, but no snapshot recent enough to grade
   * has arrived. Never-reported and gone-quiet are the same state on purpose —
   * a snapshot from ten minutes ago says nothing about whether a background
   * agent started since.
   *
   * A channel that never negotiated is not "unknown", it is out of scope:
   * treating it as unknown would make every legacy Session unreapable.
   */
  function childWorkIsUnknown(entry: SessionEntry): boolean {
    const owner = channelInfoForEntry(entry);
    if (!owner?.harness.activeWork) return false;
    return !childHoldsAreFresh(entry, owner.harness.activeWork);
  }

  /**
   * Whether this Session counts as busy for the health surface.
   *
   * Fails closed on ignorance: unknown reads the same as busy, because a
   * controller must not be able to mistake "nobody told me" for "nothing is
   * running". The reporting grade published alongside is what lets a caller
   * tell those two apart when it needs to.
   */
  function entryHasActiveWork(entry: SessionEntry): boolean {
    return (
      entryHasLocalWork(entry) ||
      childReportsHeldWork(entry) ||
      childWorkIsUnknown(entry)
    );
  }

  function entryActiveWorkState(
    entry: SessionEntry,
  ): NonNullable<BridgeSessionSummary['activeWorkState']> {
    if (entryHasLocalWork(entry) || childReportsHeldWork(entry)) {
      return 'active';
    }
    const capability = channelInfoForEntry(entry)?.harness.activeWork;
    if (!capability) return 'unsupported';
    if (
      childWorkIsUnknown(entry) ||
      ACTIVE_WORK_HOLD_CATEGORIES.some(
        (category) => !capability.categories.includes(category),
      )
    ) {
      return 'unknown';
    }
    return 'idle';
  }

  /**
   * The guards every conditional teardown shares. Automatic cleanup may close
   * through a condemned owner after separately proving the entry settled;
   * direct callers must retain because that owner cannot provide a trustworthy
   * authorization.
   *
   * Note what is deliberately *not* here: `childWorkIsUnknown`. Unknown is not
   * a reason to skip, it is a reason to ask — the candidate goes on to
   * `confirmChildUnheld`, and the child answers authoritatively under its own
   * close gate whether or not its snapshots are arriving. Skipping on unknown
   * instead would retain such a Session forever, with no path that ever
   * resolves it; asking costs one bounded round trip and still retains on any
   * non-answer. Daemon-owned work blocks every conditional attempt outright;
   * a fresh report of held child work additionally blocks automatic cleanup,
   * while a direct caller re-confirms it under the child's close gate.
   *
   * `activeWorkCloseInFlight` is in here because a conditional close is a
   * multi-step, awaited sequence: while one is outstanding this Session is
   * already a teardown candidate under consideration, and a second path
   * evaluating it concurrently would either duplicate the round trip or race
   * its own guards against the first one's outcome.
   */
  function entryCanStartConditionalClose(
    entry: SessionEntry,
    allowCondemnedOwnerClose: boolean,
  ): boolean {
    if (byId.get(entry.sessionId) !== entry) return false;
    if (isClosingOrAuthorizingClose(entry)) return false;
    if (entryHasLocalWork(entry)) return false;
    // A restore in flight looks exactly like an abandoned Session and is the
    // opposite of one. `session/load` registers the entry before it awaits
    // `artifacts.restore()` and `seedSessionUpdates()`, and its first client
    // is registered only after those resolve — so for that whole window there
    // are no clients, no subscribers, and nothing held, and the child answers
    // the conditional close truthfully. Excluded here rather than at the
    // snapshot trigger so every automatic path is covered: the reaper's TTL
    // can elapse inside a slow restore too.
    const owner = channelInfoForEntry(entry);
    if (owner?.pendingRestoreIds.has(entry.sessionId)) return false;
    if (owner && channelIsCondemned(owner) && !allowCondemnedOwnerClose) {
      return false;
    }
    // A child that negotiated active-work but cannot report every category
    // the daemon currently relies on must not authorize ordinary teardown.
    // This differs from a legacy child that never negotiated at all: legacy
    // cleanup keeps its historical behavior, while an incomplete negotiated
    // answer is explicitly known not to cover the full retention predicate.
    const capability = owner?.harness.activeWork;
    if (
      capability &&
      childCloseNeedsRoundTrip(owner) &&
      ACTIVE_WORK_HOLD_CATEGORIES.some(
        (category) => !capability.categories.includes(category),
      )
    ) {
      return false;
    }
    return true;
  }

  /**
   * The additional policy guards shared by automatic teardown paths.
   */
  function entryIsAutoCloseCandidate(
    entry: SessionEntry,
    opts?: { allowChannelSubscribers?: boolean; ignoreCloseGrace?: boolean },
  ): boolean {
    if (!entryCanStartConditionalClose(entry, true)) return false;
    // A channel worker keeps one SSE pump per cached route open. That pump is
    // not a user watching the session; letting it pin the entry keeps the
    // workspace at maxSessions after the channel has stopped using it. The
    // reaper may look past it; the remaining guards below and the child's
    // conditional-close probe still authorize teardown.
    if (
      entry.events.subscriberCount > 0 &&
      !(
        opts?.allowChannelSubscribers === true && entry.sourceType === 'channel'
      )
    ) {
      return false;
    }
    const owner = channelInfoForEntry(entry);
    // A probe the child could not answer is retried on the next snapshot, but
    // not on every snapshot forever: a Session the child can never settle
    // would otherwise be re-probed at the report cadence for the lifetime of
    // the daemon, each probe spending a full drain budget and each one holding
    // this Session closed to admission while it runs. The delay is derived
    // from a run of consecutive failures and cleared whenever the daemon
    // learns the Session moved on — an answer, a hold report, or the child
    // dropping it from a snapshot — so a wedge that resolves visibly costs one
    // deferral rather than being stranded. One that resolves silently is
    // re-probed when the delay expires, bounded by the ladder's ceiling.
    //
    // A channel that needs no round trip is exempt: there is no probe to back
    // off from, and deferring would leave the escape hatch unreachable while
    // the retained Session keeps the channel non-empty, so a channel already
    // given up on could never drain.
    if (
      childCloseNeedsRoundTrip(owner) &&
      entry.activeWorkCloseRetryAt !== null &&
      Date.now() < entry.activeWorkCloseRetryAt
    ) {
      return false;
    }
    // DAEMON-005: hold the session open during the prompt-settled grace
    // window so a poll-based client can reconnect without forcing a
    // session-rebuild epoch_reset resync.
    if (promptSettledClose.isWithinGrace(entry, opts?.ignoreCloseGrace)) {
      return false;
    }
    return !childReportsHeldWork(entry);
  }

  const wedgedShardRetriedRequests = new WeakSet<BridgeSpawnRequest>();
  const activeSessionSlots = (): number =>
    countActiveSessionSlots({
      byId,
      inFlightSpawns,
      registeredInFlightSpawns,
      inFlightRestores,
      abandonedNewSessionSettlements,
    });

  /**
   * Whether this Session is off-limits to new work.
   *
   * Two states, one meaning. `closing` is teardown already under way;
   * `activeWorkCloseInFlight` is teardown authorized and being confirmed. Both
   * must refuse admission, or a prompt accepted during the confirmation round
   * trip is lost when the teardown it raced completes.
   */
  function isClosingOrAuthorizingClose(entry: SessionEntry): boolean {
    return entry.closing || entry.activeWorkCloseInFlight;
  }

  const promptSettledClose = createPromptSettledCloseController<SessionEntry>({
    graceMs: sessionPromptSettledCloseGraceMs,
    maxSessions,
    maxDetachedRetainedSessions: resolveMaxDetachedRetainedSessions(
      opts.maxDetachedRetainedSessions,
      { maxSessions, configuredMaxSessions: opts.maxSessions },
    ),
    getEntries: () => byId.values(),
    getActiveSlots: activeSessionSlots,
    isResetPending: (sessionId) => resetPendingBarrier.isPending(sessionId),
    isShuttingDown: () => shuttingDown,
    isClosingOrAuthorizingClose,
    isOwnerCondemned: (entry) => {
      const owner = channelInfoForEntry(entry);
      return owner !== undefined && channelIsCondemned(owner);
    },
    isAutoCloseCandidate: (entry) =>
      entryIsAutoCloseCandidate(entry, { ignoreCloseGrace: true }),
    maybeCloseIdle: maybeCloseIdleSession,
    closeForTrigger: (entry, trigger) =>
      closeIfChildUnheld(entry, {
        trigger,
        closeReason: trigger,
        allowCondemnedOwnerClose: true,
      }),
    onExpire: (entry) => {
      void maybeCloseIdleSession(entry, 'prompt_settled');
    },
  });
  const {
    schedule: schedulePromptSettledClose,
    clear: clearPromptSettledClose,
    cancelTimer: cancelPromptSettledTimer,
    rearm: rearmPromptSettledClose,
  } = promptSettledClose;
  const attachFastPath = createSessionAttachFastPath({
    statusCache,
    hasLocalTranscriptReader: readLocalTranscriptPage !== undefined,
    runtimeBaseDir: opts.artifactSnapshotRuntimeBaseDir,
    generatedUiRefreshCacheTtlMs: opts.generatedUiRefreshCacheTtlMs,
    isEntryLive: (entry: SessionEntry) => byId.get(entry.sessionId) === entry,
  });

  /**
   * Single decision point for "this Session is detached and has nothing left
   * to do — let it go".
   *
   * Every automatic cleanup path funnels through here (last-client detach,
   * prompt settle, notification settle, a child reporting itself idle) so the
   * automatic policy lives in exactly one place. Explicit close, kill, and
   * shutdown do NOT come through here: a plain explicit close keeps its force
   * semantics, and an explicit `closeIfUnheld` close reaches the shared
   * retention guard directly.
   */
  async function maybeCloseIdleSession(
    entry: SessionEntry,
    reason: string,
    opts?: { ignoreCloseGrace?: boolean },
  ): Promise<void> {
    // Note the asymmetry, preserved from the call sites this replaces: the
    // kill path keys off `attachCount`, the close path off `clientIds`. A
    // spawn owner that asked for a kill gets one once nothing is attached,
    // even if some client id is still registered. This is a deferred explicit
    // kill, so incomplete child reporting must not turn it into ordinary
    // cleanup or leave it pending forever.
    //
    // `activeWorkCloseInFlight` must stay excluded (the auto-close candidacy
    // gate used to cover it): the reaper can be mid-probe on this same entry,
    // holding the child's close gate for up to `ACTIVE_WORK_CLOSE_TIMEOUT_MS`.
    // A kill fired in that window reaches `beginClose()` as 'Session close is
    // already in progress', and `killSession` escalates any close error to a
    // channel kill — taking down every sibling session with it. The in-flight
    // probe resolves this entry one way or the other; if it retains, the
    // tombstone completes on the next settle event.
    if (
      byId.get(entry.sessionId) === entry &&
      !isClosingOrAuthorizingClose(entry) &&
      entry.spawnOwnerWantedKill &&
      entry.attachCount === 0
    ) {
      writeStderrLine(
        `qwen serve: completing deferred kill of session ${JSON.stringify(entry.sessionId)} (${reason})`,
      );
      await bridgeApi.killSession(entry.sessionId).catch(() => {
        /* best-effort; channel.exited will eventually reap anyway */
      });
      return;
    }
    if (!entryIsAutoCloseCandidate(entry, opts)) return;
    if (entry.clientIds.size > 0) return;
    await closeIfChildUnheld(entry, {
      trigger: reason,
      closeReason: 'last_client_detached',
      allowCondemnedOwnerClose: true,
    });
  }

  /**
   * Confirm with the child, then tear down locally — holding the in-flight flag
   * across both steps.
   *
   * The span matters. `closeSessionImpl` sets `entry.closing` synchronously, so
   * once teardown starts the ordinary close gate covers the rest; but the
   * conditional-close round trip in front of it is an await of up to
   * `ACTIVE_WORK_CLOSE_TIMEOUT_MS`. Leaving that span unmarked is what would
   * let a client attach, prompt, or rewind into a Session that has already been
   * authorized for destruction. Every admission path therefore checks this flag
   * alongside `closing`, which is what restores the atomicity a single
   * synchronous guard-then-teardown sequence used to give for free.
   */
  async function closeIfChildUnheld(
    entry: SessionEntry,
    opts: {
      trigger: string;
      closeReason: string;
      allowCondemnedOwnerClose: boolean;
      recheckCapacitySubscribers?: boolean;
      context?: BridgeClientRequestContext;
      closeOpts?: CloseSessionOpts;
    },
  ): Promise<void> {
    if (runtimeStop) return;
    if (!entryCanStartConditionalClose(entry, opts.allowCondemnedOwnerClose)) {
      return;
    }
    entry.activeWorkCloseInFlight = true;
    const graceStampAtStart = entry.promptSettledAt;
    let probeRefused = false;
    try {
      // A granted child close destroys the child Session, so the capacity
      // subscriber policy must block the probe before it starts rather than
      // aborting local teardown after the child is already gone.
      if (
        opts.recheckCapacitySubscribers === true &&
        !capacityCloseStillAllowed(entry)
      ) {
        return;
      }
      if (!(await confirmChildUnheld(entry, opts.allowCondemnedOwnerClose))) {
        probeRefused = true;
        return;
      }
      // Re-check identity, not just liveness. `closeSessionImpl` re-resolves
      // the target by raw id, and the id can be re-registered to a *different*
      // entry during the round trip — an explicit kill removes this one (kill
      // deliberately ignores the in-flight flag, keeping its force semantics)
      // and a `session/load` for the same persisted id registers a fresh one.
      // Without this, the stale continuation tears down the newly restored
      // Session under its just-attached client.
      if (byId.get(entry.sessionId) !== entry) return;
      // On a condemned channel we skipped the bounded hold probe above; the
      // agent close that follows must not be unbounded in its place, or we
      // trade one wait on a wedged child for a worse one. Bounding it routes a
      // hang into the unknown-outcome recovery, which kills the channel — and
      // that teardown is exactly what the drain is waiting for.
      const condemnedOwner = channelInfoForEntry(entry);
      const agentCloseTimeoutMs =
        condemnedOwner !== undefined && channelIsCondemned(condemnedOwner)
          ? ACTIVE_WORK_CLOSE_TIMEOUT_MS
          : undefined;
      await closeSessionImpl(entry.sessionId, opts.context, {
        ...opts.closeOpts,
        closeIfUnheld: false,
        reason: opts.closeReason,
        ...(agentCloseTimeoutMs !== undefined ? { agentCloseTimeoutMs } : {}),
      }).catch((err) => {
        writeStderrLine(
          `qwen serve: deferred close (${opts.trigger}) failed for ` +
            `${JSON.stringify(entry.sessionId)}: ${extractErrorMessage(err)}`,
        );
      });
    } finally {
      entry.activeWorkCloseInFlight = false;
      // A refused probe can outlive the grace deadline (the expiry no-ops
      // against the in-flight flag yet consumes the stamp) or swallow a
      // reconnect's timer cancel (the disconnect cannot re-arm while the flag
      // is set). Never re-evaluate or re-arm after a granted probe whose
      // teardown was refused (`closeSessionImpl` already enforces no retry),
      // and never re-arm while a subscriber is still watching.
      if (probeRefused && byId.get(entry.sessionId) === entry) {
        if (graceStampAtStart !== null && entry.promptSettledAt === null) {
          void maybeCloseIdleSession(entry, 'prompt_settled_after_probe');
        } else if (entry.events.subscriberCount === 0) {
          rearmPromptSettledClose(entry);
        }
      }
    }
  }

  /**
   * Ask the owning child to close this Session only if it holds nothing, and
   * report whether the daemon may now finish its own teardown.
   *
   * The cached hold set says what was true when the last snapshot was built,
   * which is not the same as what is true now — new work can start in the gap.
   * So the authorization to destroy comes from the child, under its close
   * gate, not from the cache. The cache's job is only to decide *when* it is
   * worth asking.
   *
   * The child's gate makes the check atomic **on the child side**: with it held
   * the Session admits no prompt and starts no automatic turn, so a hold cannot
   * appear between the child's read and its teardown. It says nothing about the
   * daemon side — the round trip below is an await, and covering that span is
   * `closeIfChildUnheld`'s job, not this function's.
   *
   * Returns false on every uncertainty: a channel that never negotiated is
   * handled by the pre-existing path, a refusal means work appeared, and a
   * timeout means we cannot tell whether the child closed. None of those are
   * retried here — the next snapshot resolves it, and a Session that is truly
   * gone will be reported with no holds in that snapshot.
   */
  async function confirmChildUnheld(
    entry: SessionEntry,
    allowCondemnedOwnerClose: boolean,
  ): Promise<boolean> {
    const info = channelInfoForEntry(entry);
    if (!info?.harness.activeWork) return true;
    if (info.harness.isDying) return false;
    // Automatic cleanup may reach a channel the session lifecycle has already
    // condemned after proving the entry settled. Its teardown is the only
    // thing that can release a non-cancellable request we have given up on, so
    // that internal path may authorize locally. A direct conditional close has
    // no such proof and must retain instead of trusting an unavailable owner.
    if (channelIsCondemned(info)) {
      return allowCondemnedOwnerClose;
    }
    try {
      const response = await withTimeout(
        requestChild(entry.connection, SERVE_CONTROL_EXT_METHODS.sessionClose, {
          sessionId: entry.sessionId,
          [ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM]: true,
          drainTimeoutMs: sessionCloseDrainBudgetMs(
            ACTIVE_WORK_CLOSE_TIMEOUT_MS,
          ),
        }),
        ACTIVE_WORK_CLOSE_TIMEOUT_MS,
        SERVE_CONTROL_EXT_METHODS.sessionClose,
      );
      // The child answered, so the run of unanswered probes is over — granted
      // or refused. Hoisted above the `closed` branch because a granted close
      // still needs local teardown, and it must not carry a stale count into
      // the next probe. A granted close has already destroyed the child
      // Session, so local teardown must proceed even if a subscriber appears.
      entry.activeWorkCloseFailures = 0;
      entry.activeWorkCloseRetryAt = null;
      if (response.closed === true) {
        // The child is done with it; only local teardown remains.
        return true;
      }
      // Refused: adopt a bounded hold set so the cache reflects the reason we
      // are backing off rather than the stale set that sent us here.
      const holds: unknown = response.holds;
      if (
        Array.isArray(holds) &&
        holds.length <= ACTIVE_WORK_MAX_SESSION_HOLDS
      ) {
        const adopted = new Map<string, ActiveWorkHoldCategory>();
        for (const hold of holds) {
          if (typeof hold !== 'object' || hold === null) continue;
          const record = hold as Record<string, unknown>;
          const id = record['id'];
          const category = record['category'];
          if (
            typeof id === 'string' &&
            typeof category === 'string' &&
            ACTIVE_WORK_HOLD_CATEGORIES.includes(
              category as ActiveWorkHoldCategory,
            )
          ) {
            adopted.set(id, category as ActiveWorkHoldCategory);
          }
        }
        entry.childHolds = adopted;
        entry.childHoldsAt = Date.now();
      }
      return false;
    } catch (err) {
      entry.activeWorkCloseFailures++;
      const delayMs = activeWorkCloseRetryDelayMs(
        entry.activeWorkCloseFailures,
      );
      entry.activeWorkCloseRetryAt =
        delayMs === null ? null : Date.now() + delayMs;
      writeStderrLine(
        `qwen serve: close-if-unheld for session ${JSON.stringify(entry.sessionId)} ` +
          `did not resolve (${extractErrorMessage(err)}); ` +
          (delayMs === null
            ? `leaving it in place for the next snapshot to settle`
            : `leaving it in place and deferring the next probe by ${delayMs}ms ` +
              `after ${entry.activeWorkCloseFailures} consecutive failures`),
      );
      return false;
    }
  }

  /** Applies a validated channel-wide snapshot to every Session it names. */
  function applyActiveWorkSnapshot(
    info: ChannelInfo,
    snapshot: ActiveWorkSnapshotV1,
  ): void {
    if (!info.harness.activeWork || info.harness.isDying) return;
    // Reordering guard only. A gap is not an error: each snapshot is complete,
    // so the newest one that arrives is the whole truth regardless of what was
    // lost before it.
    if (snapshot.seq <= info.harness.activeWork.seq) return;
    info.harness.activeWork.seq = snapshot.seq;
    const now = Date.now();
    const reportedHolds = new Map<
      string,
      Map<string, ActiveWorkHoldCategory>
    >();
    for (const session of snapshot.sessions) {
      const holds = new Map<string, ActiveWorkHoldCategory>();
      for (const hold of session.holds) holds.set(hold.id, hold.category);
      reportedHolds.set(session.sessionId, holds);
    }
    info.harness.activeWork.snapshot = {
      receivedAt: now,
      sessions: reportedHolds,
    };
    const reported = new Map(
      snapshot.sessions.map((session) => [session.sessionId, session]),
    );
    // Iterate what the channel owns rather than what the snapshot named: a
    // Session the child did not mention holds nothing on the child side.
    // Because reports are complete, silence about a Session this channel owns
    // is a statement about that Session, not a gap in the report — so absence
    // and reported-with-no-holds are the same fact and take the same path.
    // That is also how the daemon recovers from a close whose response never
    // made it back: the next snapshot omits the Session, the daemon asks the
    // child once more, and the child answers `closed` for a Session it no
    // longer has.
    //
    // Crucially, absence does NOT authorize local teardown by itself. It only
    // makes the Session a candidate, and every candidate still has to clear
    // the shared guards — a live SSE subscriber or a registered client keeps it
    // exactly as it keeps any other idle Session.
    for (const sessionId of Array.from(info.sessionIds)) {
      const entry = byId.get(sessionId);
      if (!entry || entry.channel !== info.channel) continue;
      const report = reported.get(sessionId);
      if (report?.finishedBackgroundTurnId) {
        info.client.finishBackgroundTurn(
          sessionId,
          report.finishedBackgroundTurnId,
          'end_turn',
        );
      }
      const holds = new Map(
        report?.holds.map((hold) => [hold.id, hold.category]),
      );
      const previouslyHeld = entry.childHolds
        ? entry.childHolds.size > 0
        : undefined;
      const running = report
        ? report.hasRunningBackgroundTasks
        : entry.hasRunningBackgroundTasks === undefined
          ? undefined
          : false;
      if (entry.hasRunningBackgroundTasks !== running) {
        entry.hasRunningBackgroundTasks = running;
        markSessionCatalogChanged();
      }
      entry.childHolds = holds;
      entry.childHoldsAt = now;
      // Only a change in whether the Session holds anything counts as
      // activity. Cadence reports must not keep `lastActivityAt` warm, or a
      // long-running agent would defeat every idle-based reclaim downstream.
      if (previouslyHeld !== undefined && previouslyHeld !== holds.size > 0) {
        touchActivity(entry);
      }
      if (holds.size === 0) {
        // Absence is the one recovery signal that cannot be misread: the child
        // has let go of the Session entirely, so a probe can only answer
        // `closed`, and it answers an unknown id from `closeStoredSession`'s
        // early return without ever entering the drain. A backoff earned
        // against a Session the child was still holding no longer applies, and
        // keeping it would suppress exactly the reconciliation described above
        // and strand a ghost entry the child has already destroyed.
        //
        // Deliberately not extended to `child_idle`: named with no holds is the
        // wedge the backoff exists for, and clearing there pins the run at a
        // single failure forever.
        if (!reported.has(sessionId)) {
          entry.activeWorkCloseFailures = 0;
          entry.activeWorkCloseRetryAt = null;
        }
        // Steady idle reports must not evict the fallback snapshot. Only a
        // hold release, or the first report establishing the baseline, changes
        // context; stats move independently, so they always refresh.
        statusCache.invalidate(entry.events, 'stats');
        if (previouslyHeld !== false) {
          statusCache.invalidate(entry.events, 'context');
        }
        void maybeCloseIdleSession(
          entry,
          reported.has(sessionId) ? 'child_idle' : 'child_dropped',
        );
      } else {
        // Reporting held work is an answer, so a run of unanswered close
        // probes is over: once this Session goes idle again the daemon may
        // probe it on the next snapshot instead of waiting out a backoff that
        // was earned against a different state of the world.
        entry.activeWorkCloseFailures = 0;
        entry.activeWorkCloseRetryAt = null;
      }
    }
    // Background tasks and held work finish only in these reports.
    drainQuarantinedChannel(info);
  }

  /**
   * Idempotently clear a session's active-prompt bookkeeping, but only if
   * `promptId` still owns it. The ownership gate matters: after a deadline
   * releases the FIFO, the wedged agent's old `promptPromise` may settle
   * late — while the NEXT prompt is already active — and must not steal
   * that prompt's `activePromptId`/`promptActive` state. Called from the
   * prompt settle path, the echo-failure path, and the deadline path;
   * without the `promptActive` reset here a wedged agent would pin
   * `promptActive` true forever and the session reaper would skip the
   * session indefinitely.
   */
  function settleActivePromptState(entry: SessionEntry, promptId: string) {
    if (entry.activePromptId !== promptId) return;
    entry.wakeUserInputWait?.();
    entry.events.setEventDetailMode('full');
    delete entry.activePromptId;
    delete entry.activePromptOriginatorClientId;
    delete entry.activeDesktopProjectPrompt;
    if (entry.promptActive) {
      entry.promptActive = false;
      activePromptCounter--;
      entry.sessionLastSeenAt = Date.now();
      touchActivity(entry);
    }
  }

  function hasNoSessionWork(
    ci: ChannelInfo,
    opts?: ChannelWorkExclusions,
  ): boolean {
    const inFlightSpawnCount =
      ci.sessionSpawnsInFlight -
      (opts?.ignoreCurrentSessionSpawn === true ? 1 : 0);
    const ignoredRestoreIds = new Set(ci.unsettledAbandonedRestores);
    if (opts?.ignoreRestoreId !== undefined) {
      ignoredRestoreIds.add(opts.ignoreRestoreId);
    }
    const pendingRestoreCount = [...ci.pendingRestoreIds].filter(
      (sessionId) => !ignoredRestoreIds.has(sessionId),
    ).length;
    const outerRestoreCount = [...inFlightRestores.entries()].filter(
      ([sessionId, restore]) =>
        !ignoredRestoreIds.has(sessionId) &&
        (!restore.lifecycle.channel || restore.lifecycle.channel === ci),
    ).length;
    return (
      ci.sessionIds.size === 0 &&
      unboundSessionSpawns === 0 &&
      pendingRestoreCount === 0 &&
      inFlightSpawnCount === 0 &&
      outerRestoreCount <= 0
    );
  }

  function beginWorkspaceMcpDiscovery(ci: ChannelInfo): void {
    workspaceMcpStatusCache = undefined;
    workspaceMcpToolsCache.clear();
    workspaceMcpResourcesCache.clear();
    ci.workspaceMcpDiscoveryInFlight = true;
    if (ci.workspaceMcpDiscoveryTimer) {
      clearTimeout(ci.workspaceMcpDiscoveryTimer);
    }
    ci.workspaceMcpDiscoveryTimer = setTimeout(() => {
      ci.workspaceMcpDiscoveryTimer = undefined;
      if (ci.harness.isDying) return;
      void harness.retireChannelAfterSessionsDrain(
        ci.harness,
        'workspace MCP discovery timeout',
      );
    }, MCP_RESTART_TIMEOUT_MS);
    ci.workspaceMcpDiscoveryTimer.unref();
  }

  function finishWorkspaceMcpDiscovery(ci: ChannelInfo): void {
    ci.harness.lastUsedAt = Date.now();
    ci.workspaceMcpDiscoveryInFlight = false;
    if (ci.workspaceMcpDiscoveryTimer) {
      clearTimeout(ci.workspaceMcpDiscoveryTimer);
      ci.workspaceMcpDiscoveryTimer = undefined;
    }
  }

  function invalidateWorkspaceMcpDetailCache(serverName: string): void {
    workspaceMcpToolsCache.delete(serverName);
    workspaceMcpResourcesCache.delete(serverName);
  }

  /**
   * Whether this channel should be torn down once its visible work drains,
   * rather than handed back to the idle-channel policy. Derived, not sticky:
   * a channel is condemned only while a reason still holds.
   */
  function channelShouldReapWhenIdle(ci: ChannelInfo): boolean {
    return (
      ci.harness.emptyReapPending ||
      ci.harness.retireWhenSessionsDrain ||
      ci.unsettledAbandonedRestores.size > 0 ||
      ci.unsettledAbandonedNewSessions.size > 0 ||
      ci.isQuarantined ||
      ci.newSessionCleanupFailed ||
      // A strict quarantine retires the channel even after its cause clears;
      // a non-strict single-factory episode clears once every cause settles.
      ci.quarantine !== undefined
    );
  }

  function channelIsCondemned(ci: ChannelInfo): boolean {
    return (
      ci.isQuarantined ||
      ci.overdueAbandonedRestores.size > 0 ||
      ci.newSessionCleanupFailed ||
      ci.overdueAbandonedNewSessions.size > 0 ||
      // A strict quarantine stays condemned after an overdue cause clears;
      // a non-strict single-factory episode clears once every cause settles.
      ci.quarantine !== undefined
    );
  }

  // Quarantines whose root process exited while the registry has not released
  // its process tree yet. They keep fresh session admission closed.
  const releasingQuarantines = new Set<ChannelInfo>();

  function clearChannelQuarantine(ci: ChannelInfo, message: string): void {
    const episode = ci.quarantine;
    if (!episode) return;
    if (episode.drainTimer) clearTimeout(episode.drainTimer);
    if (episode.exitTimer) clearTimeout(episode.exitTimer);
    ci.quarantine = undefined;
    writeStderrLine(message);
    telemetry.event(
      'channel.quarantine.cleared',
      buildChannelQuarantineTelemetry(ci, episode),
    );
  }

  function syncChannelQuarantine(ci: ChannelInfo): void {
    if (!harness.has(ci.harness)) return;
    const reason = channelUnavailableReason(ci);
    if (!ci.quarantine) {
      if (reason === undefined || ci.harness.isDying) return;
      startChannelQuarantine(ci, reason);
    } else if (reason === undefined) {
      if (!ci.quarantine.strict && !ci.harness.isDying) {
        clearChannelQuarantine(
          ci,
          `qwen serve: cleared quarantine of ACP channel ${ci.id} after ${Date.now() - ci.quarantine.startedAt}ms; overdue work settled`,
        );
      }
      return;
    }
    drainQuarantinedChannel(ci);
  }

  function startChannelQuarantine(
    ci: ChannelInfo,
    reason: BridgeChannelUnavailableReason,
  ): void {
    const strict = executionEngines !== undefined;
    const episode: ChannelQuarantine = {
      startedAt: Date.now(),
      reason,
      exitUnverified: false,
      strict,
    };
    episode.drainTimer = setTimeout(
      () => onChannelQuarantineDeadline(ci, episode),
      quarantineDrainTimeoutMs,
    );
    episode.drainTimer.unref();
    ci.quarantine = episode;
    const refusalScope = strict
      ? 'refusing new sessions and turns, terminating it'
      : 'refusing new sessions, terminating it';
    const clearClause = strict
      ? 'unless it drains first'
      : 'unless it settles or drains first';
    writeStderrLine(
      `qwen serve: quarantining ${ci.harness.executionEngine ?? 'legacy'} ACP channel ${ci.id} (${reason}); ` +
        `${refusalScope} in ${quarantineDrainTimeoutMs}ms ${clearClause}`,
    );
    telemetry.event('channel.quarantine.started', {
      ...buildChannelQuarantineTelemetry(ci, episode),
      'qwen-code.daemon.acp_channel.quarantine_drain_timeout_ms':
        quarantineDrainTimeoutMs,
    });
  }

  /**
   * The root process exiting ends the channel, but the quarantine ends only
   * once the registry has released the process tree: until then descendants
   * may still hold the sessions' work, so the engine stays closed.
   */
  function finishQuarantineAtExit(ci: ChannelInfo): void {
    const episode = ci.quarantine;
    if (!episode) return;
    const released = ci.channel.registryReleased;
    if (!released) {
      endChannelQuarantine(ci);
      return;
    }
    releasingQuarantines.add(ci);
    armQuarantineExitCheck(ci, episode);
    void released.then(() => endChannelQuarantine(ci));
  }

  function endChannelQuarantine(ci: ChannelInfo): void {
    const episode = ci.quarantine;
    if (!episode) return;
    ci.quarantine = undefined;
    releasingQuarantines.delete(ci);
    if (episode.drainTimer) clearTimeout(episode.drainTimer);
    if (episode.exitTimer) clearTimeout(episode.exitTimer);
    if (shuttingDown && !episode.exitUnverified) return;
    writeStderrLine(
      `qwen serve: quarantine of ACP channel ${ci.id} ended after ${Date.now() - episode.startedAt}ms; its process is gone`,
    );
    telemetry.event('channel.quarantine.ended', {
      ...buildChannelQuarantineTelemetry(ci, episode),
      'qwen-code.daemon.acp_channel.quarantine_exit_unverified':
        episode.exitUnverified,
    });
  }

  /**
   * The deadline starts cleanup; it proves nothing about the process. Running
   * turns are asked to cancel and the channel is terminated with the ordinary
   * escalation, but sessions, ids and admission stay allocated until the exit
   * handler runs.
   */
  function onChannelQuarantineDeadline(
    ci: ChannelInfo,
    episode: ChannelQuarantine,
  ): void {
    if (ci.quarantine !== episode || shuttingDown) return;
    episode.drainTimer = undefined;
    episode.strict = true;
    const unsettled = Array.from(ci.sessionIds).flatMap((sessionId) => {
      const entry = byId.get(sessionId);
      return entry?.channel === ci.channel && !entryIsSettled(entry)
        ? [entry]
        : [];
    });
    writeStderrLine(
      `qwen serve: quarantined ACP channel ${ci.id} reached its ${quarantineDrainTimeoutMs}ms drain deadline; ` +
        `cancelling ${unsettled.length} unsettled session(s) and terminating it`,
    );
    telemetry.event('channel.quarantine.deadline', {
      ...buildChannelQuarantineTelemetry(ci, episode),
      'qwen-code.daemon.acp_channel.unsettled_session_count': unsettled.length,
    });
    for (const entry of unsettled) {
      void bridgeApi
        .cancelSession(entry.sessionId, {
          sessionId: entry.sessionId,
          _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'interrupted' },
        })
        .catch(() => undefined);
    }
    // Terminating the channel starts its exit check (see
    // `onChannelTerminationStart`).
    void harness.killChannelWithLog(ci.harness, 'quarantine drain deadline');
  }

  /**
   * A child still not confirmed gone one budget after its termination began
   * (never less than the registry's own termination window) is reported as
   * needing an operator; its engine stays closed meanwhile. Armed when a kill
   * or reap starts terminating the channel (the deadline, a drained channel's
   * reap, a failed close's recovery), when its transport fails, or when its
   * root exits before the registry releases the tree.
   */
  function armQuarantineExitCheck(
    ci: ChannelInfo,
    episode: ChannelQuarantine,
  ): void {
    if (ci.quarantine !== episode) return;
    episode.strict = true;
    if (episode.drainTimer) {
      clearTimeout(episode.drainTimer);
      episode.drainTimer = undefined;
    }
    if (episode.exitTimer || episode.exitUnverified || shuttingDown) return;
    const exitCheckMs = Math.max(initTimeoutMs, QUARANTINE_EXIT_CHECK_FLOOR_MS);
    episode.exitTimer = setTimeout(() => {
      episode.exitTimer = undefined;
      if (ci.quarantine !== episode || shuttingDown) return;
      episode.exitUnverified = true;
      const engine = ci.harness.executionEngine ?? 'legacy';
      writeStderrLine(
        `qwen serve: quarantined ${engine} ACP channel ${ci.id} is not confirmed gone ${exitCheckMs}ms after termination; ` +
          `operator action required — new ${engine} sessions stay refused until it is`,
      );
      telemetry.event(
        'channel.quarantine.exit_unverified',
        buildChannelQuarantineTelemetry(ci, episode),
      );
    }, exitCheckMs);
    episode.exitTimer.unref();
  }

  /**
   * Whether a quarantined channel may run a background notification turn. A
   * report of background work is admitted whether that work began before the
   * quarantine or was started by a turn admitted during it: the work already
   * exists, and refusing its report never retires the channel sooner, because
   * the child keeps the report queued and keeps reporting it as held work. The
   * drain deadline, not a refusal, bounds how long admitted turns keep the
   * channel busy. A message from another session is new input and is refused,
   * and so is every turn once the channel's termination has begun. A session
   * fenced by a tightening change is refused before this is asked.
   */
  function quarantineAdmitsBackgroundTurn(
    ci: ChannelInfo,
    turn: BackgroundNotificationTurn,
  ): boolean {
    return turn.kind !== 'peer' && !ci.harness.isDying;
  }

  /**
   * Whether a Session on a quarantined channel has nothing left that its
   * channel's termination would interrupt: no queued or running prompt, no
   * automatic turn, no notification or side request in flight, no background
   * task and no work the child reports holding.
   */
  function entryIsSettled(entry: SessionEntry): boolean {
    return (
      !entryHasLocalWork(entry) &&
      !entry.promptActive &&
      !entry.goalTurnActive &&
      entry.hasRunningBackgroundTasks !== true &&
      !childReportsHeldWork(entry)
    );
  }

  /**
   * Close the settled Sessions of a quarantined channel. Each close is
   * authorized locally and bounded, as on any condemned channel; closing the
   * last one lets the ordinary reap retire the channel before its deadline.
   */
  function drainQuarantinedChannel(ci: ChannelInfo): void {
    if (!ci.quarantine?.strict || ci.harness.isDying) return;
    for (const sessionId of Array.from(ci.sessionIds)) {
      const entry = byId.get(sessionId);
      if (
        !entry ||
        entry.channel !== ci.channel ||
        isClosingOrAuthorizingClose(entry) ||
        resetPendingBarrier.isPending(sessionId) ||
        ci.pendingRestoreIds.has(sessionId) ||
        !entryIsSettled(entry)
      ) {
        continue;
      }
      void closeIfChildUnheld(entry, {
        trigger: 'channel_quarantine',
        closeReason: 'channel_quarantined',
        allowCondemnedOwnerClose: true,
      });
    }
    void harness.reapPendingEmptyChannel(ci.harness);
  }

  function drainQuarantinedChannelFor(entry: SessionEntry): void {
    const owner = channelInfoForEntry(entry);
    if (owner) drainQuarantinedChannel(owner);
  }

  function assertSessionAdmitsSideRequest(entry: SessionEntry): void {
    if (isClosingOrAuthorizingClose(entry)) {
      throw new SessionNotFoundError(
        entry.sessionId,
        'The session is closing; retry after close completes',
        'session_closing',
      );
    }
    assertChannelAdmitsPrompts(entry);
  }

  /**
   * Admit a request for a Session that is not a turn but still starts work in
   * the child, the way a prompt is admitted, and count it until it answers so
   * idle cleanup and quarantine drains do not close the Session under it.
   */
  function beginSideRequest(entry: SessionEntry, checkout = true): () => void {
    assertSessionAdmitsSideRequest(entry);
    entry.sideRequestCount += 1;
    if (checkout) entry.checkoutSideRequestCount += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      entry.sideRequestCount = Math.max(0, entry.sideRequestCount - 1);
      if (checkout) entry.checkoutSideRequestCount -= 1;
      statusCache.invalidateContextAndStats(entry.events);
      drainQuarantinedChannelFor(entry);
      void maybeCloseIdleSession(entry, 'side_request_settled');
    };
  }

  /**
   * Whether a conditional close on this channel has to ask the child at all.
   *
   * The mirror of the automatic-cleanup form of `confirmChildUnheld`'s two
   * authorize-locally short-circuits: a channel that never negotiated
   * active-work, and a condemned channel whose entry was already proved
   * settled, are both closed locally with no round trip. Guards that back off a
   * *probe* must consult this rather than re-derive the pair by hand, or they
   * keep deferring an entry whose teardown needs nobody's permission — and for
   * a condemned channel that teardown is the only thing that can release a
   * request nobody is going to answer, while the retained Session is what keeps
   * the channel non-empty and its drain from ever completing.
   *
   * `confirmChildUnheld`'s third non-round-trip exit, `isDying`, deliberately
   * does not belong here: it retains the Session rather than authorizing its
   * close, and it sits ahead of the condemned check, so folding it in would
   * flip a dying-and-condemned channel from retain to authorize.
   */
  function childCloseNeedsRoundTrip(owner: ChannelInfo | undefined): boolean {
    return (
      owner !== undefined &&
      owner.harness.activeWork !== undefined &&
      !channelIsCondemned(owner)
    );
  }

  /**
   * One further budget after abandonment, a still-unsettled restore closes the
   * channel to NEW session work and starts a bounded quarantine drain (see
   * `syncChannelQuarantine`): existing single-factory siblings keep running
   * until the channel settles, drains naturally, or hits
   * `quarantineDrainTimeoutMs` and is terminated.
   */
  function armRestoreSettlementGrace(
    ci: ChannelInfo,
    sessionId: string,
    action: 'load' | 'resume',
  ): void {
    if (ci.restoreSettlementTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      ci.restoreSettlementTimers.delete(sessionId);
      if (!ci.unsettledAbandonedRestores.has(sessionId)) return;
      if (ci.harness.isDying || !harness.has(ci.harness)) return;
      ci.overdueAbandonedRestores.add(sessionId);
      writeStderrLine(
        `qwen serve: abandoned session/${action} for ${JSON.stringify(sessionId)} has not settled ` +
          `${restoreSettlementGraceMs}ms after its deadline; refusing fresh sessions on channel ${ci.id} until it settles or drains`,
      );
      telemetry.event('session.restore.settlement_overdue', {
        'qwen-code.daemon.session_restore.action': action,
        'qwen-code.daemon.session_restore.timeout_ms': sessionRestoreTimeoutMs,
        'qwen-code.daemon.session_restore.settlement_grace_ms':
          restoreSettlementGraceMs,
        'qwen-code.daemon.acp_channel.id': ci.id,
        'session.id': sessionId,
      });
      syncChannelQuarantine(ci);
      void harness.reapPendingEmptyChannel(ci.harness, {
        ignoreRestoreId: sessionId,
      });
    }, restoreSettlementGraceMs);
    timer.unref();
    ci.restoreSettlementTimers.set(sessionId, timer);
  }

  function armNewSessionSettlementGrace(
    ci: ChannelInfo,
    token: symbol,
    requestedSessionId: string | undefined,
  ): void {
    if (ci.newSessionSettlementTimers.has(token)) return;
    const timer = setTimeout(() => {
      ci.newSessionSettlementTimers.delete(token);
      if (!ci.unsettledAbandonedNewSessions.has(token)) return;
      if (ci.harness.isDying || !harness.has(ci.harness)) return;
      ci.overdueAbandonedNewSessions.add(token);
      writeStderrLine(
        `qwen serve: abandoned newSession${requestedSessionId ? ` for ${JSON.stringify(requestedSessionId)}` : ''} has not settled ` +
          `${newSessionSettlementGraceMs}ms after its deadline; refusing fresh sessions on channel ${ci.id} until it settles or drains`,
      );
      telemetry.event('session.new.settlement_overdue', {
        'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
        'qwen-code.daemon.session_new.settlement_grace_ms':
          newSessionSettlementGraceMs,
        'qwen-code.daemon.acp_channel.id': ci.id,
        ...(requestedSessionId ? { 'session.id': requestedSessionId } : {}),
      });
      syncChannelQuarantine(ci);
      void harness.reapPendingEmptyChannel(ci.harness);
    }, newSessionSettlementGraceMs);
    timer.unref();
    ci.newSessionSettlementTimers.set(token, timer);
  }

  async function withEnsuredWorkspaceControl<T>(
    fn: (ci: ChannelInfo) => Promise<T>,
  ): Promise<T> {
    harness.reserveRuntimeOperation();
    try {
      const ci = getChannelInfo(await harness.ensure());
      return await harness.withWorkspaceControl(ci.harness, () => fn(ci));
    } finally {
      await harness.releaseRuntimeOperationReservation('workspace control');
    }
  }

  function withWorkspaceStatusRead<T>(
    ci: ChannelInfo,
    fn: () => Promise<T>,
  ): Promise<T> {
    return harness.withWorkspaceControl(ci.harness, fn, false);
  }

  interface WorkspaceChange {
    kind: Exclude<WorkspaceChangeParams['kind'], 'directories' | 'mcpManage'>;
    tightening: boolean;
    /** Only the workspace-control engine persists it. */
    persistedByControl: boolean;
    payload: Record<string, unknown>;
  }

  // Workspace commands that change what live sessions may do. A paired Bridge
  // also sends each of them to every live channel of another engine.
  function sessionAffectingChange(
    method: string,
    params: Record<string, unknown> | undefined,
  ): WorkspaceChange | undefined {
    switch (method) {
      case PERMISSIONS_SET_RULES_METHOD:
        return {
          kind: 'permissions',
          tightening: true,
          persistedByControl: true,
          payload: { scope: params?.['scope'] },
        };
      case SERVE_CONTROL_EXT_METHODS.workspaceReload:
        if (
          params?.['generatedUiOnly'] === true ||
          params?.['modelPreferencesOnly'] === true
        ) {
          return undefined;
        }
        return {
          kind: 'settings',
          tightening: true,
          persistedByControl: false,
          payload: {},
        };
      case SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow:
        return {
          kind: 'sessionWorkflow',
          tightening: params?.['enabled'] === true,
          persistedByControl: false,
          payload: { enabled: params?.['enabled'] },
        };
      case SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload:
        return {
          kind: 'modelProviders',
          tightening: params?.['subscriptionSignedOut'] === true,
          persistedByControl: false,
          payload:
            params?.['subscriptionSignedOut'] === true
              ? { subscriptionSignedOut: true }
              : {},
        };
      case SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh:
        return {
          kind: 'skills',
          tightening: false,
          persistedByControl: false,
          payload: {
            reason: params?.['reason'] ?? 'all',
            ...(params?.['includeUserSettings'] !== undefined
              ? { includeUserSettings: params['includeUserSettings'] }
              : {}),
          },
        };
      default:
        return undefined;
    }
  }

  let workspaceChangeRevision = 0;
  const approvalModeGuards = createApprovalModeGuardTracker<SessionEntry>({
    hasLiveEntry: (id) => byId.has(id),
    getLiveEntry: (id) => byId.get(id),
    assertLiveEntry: (id, e) => assertLivePromptEntry(id, e).approvalModeReload,
    assertBridgeActive: () => {
      if (shuttingDown) throw new WorkspaceDrainingError(boundWorkspace ?? '');
      assertRuntimeNotStopping();
    },
    readContext: (e) =>
      requestSessionStatus(
        e.sessionId,
        SERVE_STATUS_EXT_METHODS.sessionContext,
        {},
      ),
    applyMode: (e, p) => publishApprovalModeChanged(e, p, undefined),
    invalidateContext: (e) => statusCache.invalidate(e.events, 'context'),
  });

  const trackApprovalModeReload = <T>(ci: ChannelInfo, request: Promise<T>) =>
    approvalModeGuards.trackReload(ci.approvalModeReload, request);

  /** Sends a change to every live channel of another engine; returns the ones that did not acknowledge it. */
  async function propagateWorkspaceChange(
    change: WorkspaceChange,
    timeoutMs: number,
  ): Promise<{
    revision: number;
    unacknowledged: string[];
    skillsRefreshFailed: boolean;
  }> {
    // Legacy is workspace control. A Legacy channel that replaced a timed-out
    // one while the command ran has read the current settings itself.
    const targets = liveChannelInfos().filter(
      (ci) => ci.harness.executionEngine !== 'legacy',
    );
    if (targets.length === 0) {
      return {
        revision: workspaceChangeRevision,
        unacknowledged: [],
        skillsRefreshFailed: false,
      };
    }
    const revision = ++workspaceChangeRevision;
    const params = {
      v: 1,
      revision,
      kind: change.kind,
      tightening: change.tightening,
      cwd: boundWorkspace,
      ...change.payload,
    } as WorkspaceChangeParams;
    const acknowledges = (response: unknown): boolean =>
      isRecord(response) &&
      response['v'] === 1 &&
      response['revision'] === revision &&
      response['acknowledged'] === true;
    const unacknowledged: string[] = [];
    let skillsRefreshFailed = false;
    await Promise.all(
      targets.map(async (ci) =>
        statusCache.withChannelContextMutation(ci, async () => {
          // Sent outside workspace control, like a Managed resource read: a slow
          // answer quarantines the channel rather than retiring it, so a late
          // acknowledgement can still end that quarantine.
          const request = requestChild(
            ci.connection,
            SERVE_CONTROL_EXT_METHODS.workspaceChange,
            params,
          );
          try {
            const pending = raceLongLived(request, getChannelClosedReject(ci));
            const response = await withTimeout(
              change.kind === 'settings'
                ? trackApprovalModeReload(ci, pending)
                : pending,
              timeoutMs,
              SERVE_CONTROL_EXT_METHODS.workspaceChange,
            );
            if (acknowledges(response)) {
              if (
                change.kind === 'skills' &&
                change.payload['includeUserSettings'] === true &&
                (Number(response.sessionsFailed ?? 0) > 0 ||
                  Number(response.configsFailed ?? 0) > 0)
              ) {
                skillsRefreshFailed = true;
              }
              return;
            }
          } catch (error) {
            // An exited channel's sessions are gone, and a fresh session starts
            // a new channel that reads current settings.
            if (error instanceof BridgeChannelClosedError) return;
            if (error instanceof BridgeTimeoutError) {
              void request.then(
                (response) => {
                  if (acknowledges(response)) {
                    acknowledgeMissingWorkspaceChange(ci, revision);
                  }
                },
                () => undefined,
              );
            }
          }
          unacknowledged.push(ci.id);
          refuseUnacknowledgedChannel(ci, revision, change.tightening);
        }),
      ),
    );
    return { revision, unacknowledged, skillsRefreshFailed };
  }

  /**
   * Quarantines the channel (#12737 Q2/Q3): it takes no fresh sessions, its
   * sessions take no new work, settled ones are closed, and it retires by the
   * drain deadline unless a late acknowledgement ends the quarantine first. A
   * change that tightens permissions also cancels running turns now, refuses
   * permission requests and background turns, and cancels Goal turns the child
   * reports later, including on sessions that register on the channel later.
   */
  function refuseUnacknowledgedChannel(
    ci: ChannelInfo,
    revision: number,
    tightening: boolean,
  ): void {
    (ci.workspaceChangesMissing ??= new Set()).add(revision);
    writeStderrLine(
      `qwen serve: ACP channel ${ci.id} did not acknowledge workspace change ${revision}` +
        (tightening ? '; cancelling its running turns' : ''),
    );
    if (tightening) {
      ci.workspaceChangeFence = revision;
      for (const sessionId of Array.from(ci.sessionIds)) {
        const entry = byId.get(sessionId);
        if (!entry || entry.channel !== ci.channel) continue;
        entry.workspaceChangeFence = revision;
        if (
          entry.promptActive ||
          entry.backgroundTurn ||
          entry.goalTurnActive
        ) {
          void bridgeApi
            .cancelSession(sessionId, {
              sessionId,
              _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'interrupted' },
            })
            .catch(() => undefined);
        }
      }
    }
    syncChannelQuarantine(ci);
  }

  /**
   * A late, exact acknowledgement of every change a channel missed lifts its
   * permission fence, because the engine now holds those changes, and ends its
   * quarantine before the drain deadline, as #12737 Q3 allows. It never ends
   * an episode that began for another cause or that another cause has joined,
   * nor one whose channel is already terminating (the deadline starts that);
   * the fence lifts even then. Sessions already closed stay closed.
   */
  function acknowledgeMissingWorkspaceChange(
    ci: ChannelInfo,
    revision: number,
  ): void {
    const missing = ci.workspaceChangesMissing;
    if (!missing?.delete(revision) || missing.size > 0) return;
    ci.workspaceChangesMissing = undefined;
    const fenced = ci.workspaceChangeFence !== undefined;
    ci.workspaceChangeFence = undefined;
    for (const sessionId of ci.sessionIds) {
      const entry = byId.get(sessionId);
      if (entry?.channel === ci.channel) delete entry.workspaceChangeFence;
    }
    statusCache.invalidateChannelContext(ci);
    const episode = ci.quarantine;
    if (
      !canClearWorkspaceChangeQuarantine(
        ci,
        channelUnavailableReason(ci),
        executionEngines !== undefined,
      )
    ) {
      if (episode && fenced) {
        writeStderrLine(
          `qwen serve: ACP channel ${ci.id} acknowledged the workspace changes it missed; ` +
            `its permission fence is lifted, and its quarantine continues`,
        );
      }
      return;
    }
    clearChannelQuarantine(
      ci,
      `qwen serve: ACP channel ${ci.id} acknowledged the workspace changes it missed; ` +
        `its quarantine ended after ${Date.now() - episode!.startedAt}ms`,
    );
  }

  const byId: Map<string, SessionEntry> = liveSummary.createNotifyingMap();
  const { sessionReaper, capacityEviction } = createSessionIdleControls({
    maxSessions,
    sharedSessionReaper: opts.sharedSessionReaper,
    sessionReapIntervalMs,
    sessionIdleTimeoutMs,
    isStopped: () => shuttingDown || Boolean(runtimeStop),
    getEntries: () => byId,
    getUsedSlots: activeSessionSlots,
    isAutoCloseCandidate: (entry, channelSubscribers) =>
      entryIsAutoCloseCandidate(entry, {
        allowChannelSubscribers: channelSubscribersAreEvictable(
          entry,
          channelSubscribers,
        ),
      }),
    hasLocalBlocker: (entry, ignoreParkedDeferredRestore) =>
      hasLocalIdleEvictionBlocker(entry, retiringSessions, {
        ignoreParkedDeferredRestore,
      }),
    closeForReason: (entry, reason, options) =>
      closeIfChildUnheld(entry, {
        trigger: reason,
        closeReason: reason,
        allowCondemnedOwnerClose: true,
        ...(options?.recheckCapacitySubscribers
          ? { recheckCapacitySubscribers: true }
          : {}),
      }),
    reclaimDetachedForCapacity: promptSettledClose.reclaimForCapacity,
    writeLog: writeStderrLine,
  });

  const forwardRunningPromptCancel = async (
    entry: SessionEntry,
    pending: PendingPromptEntry,
    notification: CancelNotification,
  ): Promise<void> => {
    const reason =
      getPromptCancelAbortReason(notification._meta) ===
      USER_CANCEL_ABORT_REASON
        ? 'user'
        : 'interrupted';
    if (
      pending.cancelForwardInitial &&
      !(pending.cancelForwardReason === 'interrupted' && reason === 'user')
    ) {
      return pending.cancelForwardInitial;
    }
    const previousDrain = pending.cancelForwardDrain;
    const initial = (async () => {
      try {
        const extension = requestChild(
          entry.connection,
          PROMPT_CANCEL_METHOD,
          notification,
        ).then((result) => ({ kind: 'result' as const, result }));
        const outcome = await raceLongLived(
          [
            extension,
            ...(pending.cancelForwardDeadline
              ? [
                  pending.cancelForwardDeadline.then(() => ({
                    kind: 'deadline' as const,
                  })),
                ]
              : []),
          ],
          getTransportClosedReject(entry),
        );
        if (outcome.kind === 'deadline') return;
        const { result } = outcome;
        if (typeof result.cancelled !== 'boolean') {
          throw new Error(
            `${PROMPT_CANCEL_METHOD} returned an invalid acknowledgement`,
          );
        }
      } catch (error) {
        if (
          (typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === -32601) ||
          isNotCurrentlyGeneratingCancelError(error)
        ) {
          await raceLongLived(
            [
              entry.connection.cancel(notification),
              ...(pending.cancelForwardDeadline
                ? [pending.cancelForwardDeadline]
                : []),
            ],
            getTransportClosedReject(entry),
          );
          return;
        }
        throw error;
      }
    })().catch((error) => {
      if (pending.cancelForwardInitial === initial) {
        delete pending.cancelForwardInitial;
      }
      throw error;
    });
    pending.cancelForwardInitial = initial;
    pending.cancelForwardReason = reason;
    // The same-revision extension resolves only after cancellation is handled
    // (or the target prompt has already settled). ACP-compatible custom agents
    // that do not implement it receive one standard session/cancel notification.
    // The FIFO tail awaits this promise so no extension request remains in flight
    // when prompt ownership advances, except when the prompt deadline invokes the
    // documented DAEMON-003 overlap policy.
    pending.cancelForwardDrain = previousDrain
      ? Promise.allSettled([previousDrain, initial]).then(() => {})
      : initial;
    void initial.catch(() => {});
    return initial;
  };
  const generationRequests = new Map<
    string,
    {
      sessionId: string;
      connection: ClientSideConnection;
      queue: GenerationStreamQueue<BridgeGenerationStreamEvent>;
      settled: boolean;
    }
  >();
  const workspaceGenerationRequests = new Map<
    string,
    {
      connection?: ClientSideConnection;
      queue: GenerationStreamQueue<BridgeWorkspaceGenerationStreamEvent>;
      settled: boolean;
    }
  >();
  const inFlightExtensionRefreshes = new Map<
    string,
    {
      connection: ClientSideConnection;
      promise: Promise<void>;
      wait: Promise<void>;
      rejectUnavailable: () => void;
      refreshBootstrap: boolean;
    }
  >();
  const clearInFlightExtensionRefreshes = (
    connection: ClientSideConnection,
  ) => {
    for (const [sessionId, refresh] of inFlightExtensionRefreshes) {
      if (refresh.connection === connection) {
        refresh.rejectUnavailable();
        inFlightExtensionRefreshes.delete(sessionId);
      }
    }
  };
  const toSessionSummary = (entry: SessionEntry): BridgeSessionSummary => {
    let isWaitingForPermission = false;
    let isWaitingForUserQuestion = false;
    for (const interaction of entry.pendingInteractions.values()) {
      if (interaction.kind === 'user_question') {
        isWaitingForUserQuestion = true;
      } else {
        isWaitingForPermission = true;
      }
    }
    // While a restore is in flight the store is repopulated across awaits,
    // so any count read here is partial (or zero). Treat it as unknown:
    // emit only the marker, never a partial count the list merge would
    // overlay onto the sidecar-enriched one.
    const artifactCountPending =
      channelInfoForEntry(entry)?.pendingRestoreIds.has(entry.sessionId) ===
      true;
    const artifactCount = artifactCountPending ? 0 : entry.artifacts.count();
    return {
      sessionId: entry.sessionId,
      workspaceCwd: entry.workspaceCwd,
      createdAt: entry.createdAt,
      ...(entry.lastUserPromptAt !== undefined
        ? { lastUserPromptAt: entry.lastUserPromptAt }
        : {}),
      ...(entry.recencyAt !== undefined ? { recencyAt: entry.recencyAt } : {}),
      ...(entry.lastTurnEndedAtMs !== undefined
        ? { updatedAt: new Date(entry.lastTurnEndedAtMs).toISOString() }
        : {}),
      displayName: entry.displayName,
      ...(entry.displayNameSource !== undefined
        ? { titleSource: entry.displayNameSource }
        : {}),
      ...(entry.parentSessionId
        ? { parentSessionId: entry.parentSessionId }
        : {}),
      ...(entry.sourceType ? { sourceType: entry.sourceType } : {}),
      ...(entry.sourceId !== undefined ? { sourceId: entry.sourceId } : {}),
      clientCount: entry.clientIds.size,
      hasActivePrompt: hasInFlightPromptActivity(entry),
      pendingPromptCount: entry.pendingPromptCount,
      ...(entry.checkoutSideRequestCount > 0
        ? { hasActiveSideRequest: true }
        : {}),
      activeWorkState: entryActiveWorkState(entry),
      hasRunningBackgroundTasks: entry.hasRunningBackgroundTasks,
      ...(entry.backgroundTurn ? { backgroundTurn: entry.backgroundTurn } : {}),
      isWaitingForPermission,
      isWaitingForUserQuestion,
      pendingInteractionCount: entry.pendingInteractions.size,
      hasTurnError: entry.turnError !== undefined,
      ...(entry.turnError !== undefined ? { turnError: entry.turnError } : {}),
      ...(entry.retryStatus !== undefined
        ? { retryStatus: entry.retryStatus }
        : {}),
      pendingInteractions: [...entry.pendingInteractions.values()],
      ...(entry.worktree ? { worktree: entry.worktree } : {}),
      ...(entry.worktree?.dependsOnSessionIds
        ? { dependsOnSessionIds: entry.worktree.dependsOnSessionIds }
        : {}),
      ...(entry.branch ? { branch: entry.branch } : {}),
      ...(entry.baseCommit ? { baseCommit: entry.baseCommit } : {}),
      ...(entry.prs && entry.prs.length > 0 ? { prs: entry.prs } : {}),
      // session/load registers the entry before it awaits
      // artifacts.restore(), and rewind restores into a live entry; both
      // windows mark the session pending. Carry the ambiguity explicitly
      // so the list merge keeps the sidecar-enriched count instead of
      // reading the omission as zero — while live-state, occupancy and
      // live-only consumers still see the session (the accessor's
      // contract is "all live sessions", not "all settled sessions").
      ...(artifactCountPending
        ? { artifactCountPending: true }
        : artifactCount > 0
          ? { artifactCount }
          : {}),
    };
  };
  // Pending + resolved permission state lives in
  // `MultiClientPermissionMediator` (constructed below). The bridge
  // keeps `entry.pendingPermissionIds: Set<string>` on each
  // SessionEntry as a fast cap-check index; the mediator is the
  // single source of truth for the actual pending registry and the
  // duplicate-vote LRU.

  // Validate the optional consensus quorum override defensively at
  // construction. The settings layer is the primary enforcement
  // point, but the bridge also rejects malformed values here so a
  // buggy host wiring path can't NaN-poison the mediator.
  const permissionConsensusQuorum = opts.permissionConsensusQuorum;
  if (
    permissionConsensusQuorum !== undefined &&
    (!Number.isInteger(permissionConsensusQuorum) ||
      permissionConsensusQuorum < 1)
  ) {
    throw new Error(
      `BridgeOptions.permissionConsensusQuorum must be a positive integer; ` +
        `got ${String(permissionConsensusQuorum)}`,
    );
  }

  // Build the mediator before the BridgeClient so the agent's
  // `requestPermission` callback can hand the record straight in.
  // Audit publisher fallback: when the host doesn't supply one
  // (cli/serve/run-qwen-serve.ts wraps a real `PermissionAuditRing`
  // backed publisher in production), we use the canonical no-op
  // fallback so the mediator can still run for embedded callers /
  // tests without an audit consumer.
  const permissionAudit: PermissionAuditPublisher =
    opts.permissionAudit ?? createNoOpPermissionAuditPublisher();
  const permissionMediator = new MultiClientPermissionMediator(
    opts.permissionPolicy ?? 'first-responder',
    {
      emit: (sessionId, event) => {
        const sessionEntry = byId.get(sessionId);
        sessionEntry?.events.publish(event);
      },
      audit: permissionAudit,
      ...(permissionConsensusQuorum !== undefined
        ? { consensusQuorum: permissionConsensusQuorum }
        : {}),
      now: () => Date.now(),
      votersForSession: (sessionId) => {
        const sessionEntry = byId.get(sessionId);
        if (!sessionEntry) return new Set<string>();
        return new Set(sessionEntry.clientIds.keys());
      },
      onPromptAwaitingUserInput: (sessionId, promptId, pending) => {
        const s = byId.get(sessionId);
        if (!s || s.activePromptId !== promptId) return;
        s.promptLedger?.appendEntrySync?.(sessionId, {
          v: 1,
          kind: 'awaiting_user_input',
          promptId,
          pending,
          at: Date.now(),
        });
      },
    },
  );
  // Set by `shutdown()` so any in-flight `spawnOrAttach` that was
  // dispatched on an existing connection AFTER the shutdown snapshot
  // taken in `shutdown()` fails fast instead of creating a child the
  // shutdown path has no more visibility into. Without this, the
  // server.listen → bridge.shutdown ordering in `runQwenServe` leaves
  // a window between (a) shutdown snapshotting `byId` for kills and
  // (b) `server.close` rejecting new connections, during which a
  // late-arriving `POST /session` slips a fresh child past cleanup.
  let shuttingDown = false;
  let runtimeStopToken = randomUUID();
  let lastRuntimeStop: BridgeRuntimeStopResult | undefined;
  let runtimeStop:
    | {
        channels: readonly ChannelInfo[];
        promise: Promise<BridgeRuntimeStopResult>;
        completion: Promise<BridgeRuntimeStopResult>;
      }
    | undefined;

  function assertRuntimeNotStopping(): void {
    if (runtimeStop) throw new WorkspaceDrainingError(boundWorkspace ?? '');
  }

  let shutdownPromise: Promise<void> | undefined;

  // Tee writeServeDebugLine through the optional onDiagnosticLine callback.
  // The module-level writeServeDebugLine is left intact for other entry points;
  // inside createHttpAcpBridge we use this wrapper exclusively.
  const teeServeDebugLine = (message: string): void => {
    writeServeDebugLine(message);
    if (opts.onDiagnosticLine && isServeDebugLoggingEnabled()) {
      opts.onDiagnosticLine(`qwen serve debug: ${message}`, 'info');
    }
  };

  // Coalesces concurrent `spawnOrAttach` calls under single-scope and
  // tracks in-progress thread-scope spawns for shutdown to await.
  // Single-scope uses the workspaceKey as the dedup key (at most one
  // entry; concurrent callers pass the `defaultEntry` check together
  // and coalesce here). Thread-scope uses `workspaceKey#uuid` so
  // simultaneous calls don't collide while still being awaitable from
  // `shutdown()`.
  const inFlightSpawns = new Map<string, Promise<BridgeSession>>();
  const promptDispatchWaiter = new PromptDispatchWaiter();
  const registeredInFlightSpawns = new Set<string>();
  let unboundSessionSpawns = 0;
  const abandonedNewSessionSettlements = new Set<Promise<void>>();
  // Reserves ids before caller-supplied spawns and exact-id late cleanup
  // reach their first await. Restore admission checks the same map, closing
  // the opposite race from `inFlightRestores`: whichever operation reserves
  // the id first owns its registration window.
  const inFlightSessionIdReservations = new Map<
    string,
    { token: symbol; settlementPromise: Promise<void> }
  >();
  const abandonedSessionIdReservations = new Set<symbol>();

  interface InFlightRestore {
    action: 'load' | 'resume';
    historyReplay: 'stream' | 'response';
    historyPageSize?: number;
    liveReplayMode: 'full' | 'summary';
    hideInheritedHistory: boolean;
    publicPromise: Promise<BridgeRestoredSession>;
    settlementPromise: Promise<void>;
    lifecycle: { phase: 'active' | 'abandoned'; channel?: ChannelInfo };
    /**
     * Synchronous reservation slot for callers that coalesce onto this
     * restore. Coalescers do `count++` BEFORE awaiting `promise` so the
     * spawn-owner's disconnect-reaper (`killSession({ requireZeroAttaches:
     * true })`) sees a non-zero `attachCount` on the freshly registered
     * entry and skips the kill. The IIFE folds this counter into
     * `entry.attachCount` when it calls `createSessionEntry`. BQ9tV
     * race-guard equivalent for coalesced restore waiters.
     */
    coalesceState: { count: number };
  }

  // Coalesces concurrent explicit restore calls for the same session id.
  // `session/load` replays history through SSE and `session/resume` restores
  // context; running either twice for the same id at the same time can
  // duplicate history frames or race two entries into `byId`.
  const inFlightRestores = new Map<string, InFlightRestore>();

  // Sessions whose worktree ownership is being transferred to a replacement
  // session (worktree reset). While an id is present, every writer that could
  // reach the superseded session's checkout or cwd refuses admission
  // synchronously. Keyed by id (not the SessionEntry) so the barrier survives
  // entry replacement and dies only with the process. The reset route clears
  // it on every outcome up to the marker flip; past the flip the release
  // belongs to a completed severance, so a post-commit failure leaves the
  // entry fenced for the retry that finishes the transfer.
  const resetPendingBarrier = new ResetPendingBarrier();

  /**
   * Barrier check for the writers other than `sendPrompt`: a rewind restores
   * files under the session cwd, a fork agent runs tools there, a shell
   * command executes in `effectiveCwd`, a branch or message deletion mutates
   * persisted history, a cwd change moves the session inside the checkout, a
   * workflow action runs through the session's tool registry in that cwd, and
   * a goal control starts a turn that never passes `sendPrompt`. Each is
   * admitted precisely in the idle state the transfer requires, so each fails
   * closed on the same id-keyed barrier.
   */
  function assertSessionResetNotPending(sessionId: string): void {
    assertRuntimeNotStopping();
    if (resetPendingBarrier.isPending(sessionId)) {
      throw new SessionResetPendingError(sessionId);
    }
  }

  // `session/load` emits history replay as session_update notifications before
  // the ACP request returns. Keep a temporary bus so those replay frames land in
  // the ring, then promote the same bus into the registered SessionEntry.
  const pendingRestoreEvents = new Map<string, EventBus>();

  // Current journal byte caps of this bridge's live sessions, including
  // in-flight restores whose buses are not registered in byId yet, each
  // with this bridge's baseline cap. Shared with sibling bridges through
  // the daemon-wide aggregator so ONE pool covers every workspace;
  // without it the advisor accounts this bridge's sessions only.
  const journalSessionLimits = (): JournalGrowthSessionLimit[] => {
    const limits = [...byId.values()].map((entry) => ({
      limitBytes: entry.events.journalLimitBytes() ?? maxJournalBytes,
      baselineBytes: maxJournalBytes,
    }));
    for (const [restoreId, bus] of pendingRestoreEvents) {
      if (!byId.has(restoreId)) {
        limits.push({
          limitBytes: bus.journalLimitBytes() ?? maxJournalBytes,
          baselineBytes: maxJournalBytes,
        });
      }
    }
    return limits;
  };
  const unregisterJournalGrowthSessionLimits =
    journalGrowthPolicy !== undefined &&
    opts.registerJournalGrowthSessionLimits !== undefined
      ? opts.registerJournalGrowthSessionLimits(journalSessionLimits)
      : undefined;

  const createClientId = (): string => `client_${randomUUID()}`;

  const registerClient = (
    entry: SessionEntry,
    requestedClientId?: string,
  ): string => {
    entry.lastClientAttachedAt = Date.now();
    promptSettledClose.clearDetachedOnAttach(entry);
    if (requestedClientId && entry.clientIds.has(requestedClientId)) {
      entry.clientIds.set(
        requestedClientId,
        (entry.clientIds.get(requestedClientId) ?? 0) + 1,
      );
      return requestedClientId;
    }
    const clientId = createClientId();
    entry.clientIds.set(clientId, 1);
    recordChannelWorkerClient(entry, requestedClientId, clientId);
    return clientId;
  };

  const cancelUnavailableWorkflowApprovals = (
    entry: SessionEntry,
    clientId: string,
  ): void => {
    if (!hasAvailableWorkflowApprovalClient(entry, clientId)) {
      permissionMediator.cancelDesignatedWorkflowApprovalsForClient(
        entry.sessionId,
        clientId,
      );
      permissionMediator.cancelDesktopProjectApprovalsForClient?.(
        entry.sessionId,
        clientId,
      );
    }
  };

  const unregisterClient = (entry: SessionEntry, clientId?: string): void => {
    if (clientId === undefined) return;
    const count = entry.clientIds.get(clientId);
    if (count === undefined) return;
    if (count <= 1) {
      entry.clientIds.delete(clientId);
      forgetChannelWorkerClient(entry, clientId);
      entry.suspendedWorkflowApprovalRefs?.delete(clientId);
      cancelUnavailableWorkflowApprovals(entry, clientId);
      entry.attachments.cancelClientUploads(clientId);
      for (const call of entry.mcpAppCalls?.values() ?? []) {
        if (call.clientId === clientId) call.cancel();
      }
      // Drop the last-seen entry alongside the registration ref.
      // Otherwise a long-lived daemon servicing a churn of disconnect/
      // reconnect clients (each picking a fresh `clientId`) would
      // accumulate stale heartbeat timestamps for clients that no
      // longer exist — the very leak revocation policy is meant to
      // plug.
      entry.clientLastSeenAt.delete(clientId);
    } else {
      entry.clientIds.set(clientId, count - 1);
      cancelUnavailableWorkflowApprovals(entry, clientId);
    }
  };

  // Record one attach-ref for `clientId` in the entry's ledger. Call
  // only at sites where the registered clientId corresponds to an
  // `attachCount` contribution (a direct `++` or a pre-folded coalesce
  // reservation) — never for owner-style registrations.
  const recordAttachRef = (entry: SessionEntry, clientId: string): void => {
    entry.attachRefs.set(clientId, (entry.attachRefs.get(clientId) ?? 0) + 1);
  };

  // Release one attach-ref for `clientId`. Returns true only when a
  // ledger ref was actually released; callers must gate every
  // `attachCount` decrement on that result so duplicate, unknown or
  // owner-clientId detaches cannot steal another attacher's count.
  const releaseAttachRef = (entry: SessionEntry, clientId: string): boolean => {
    const refs = entry.attachRefs.get(clientId);
    if (refs === undefined || refs <= 0) return false;
    if (refs === 1) {
      entry.attachRefs.delete(clientId);
    } else {
      entry.attachRefs.set(clientId, refs - 1);
    }
    return true;
  };

  const rollbackAttachRegistration = async (
    entry: SessionEntry,
    clientId: string,
    attachCountDelta = 1,
  ): Promise<void> => {
    // The initiator's own contribution is only rolled back if it was
    // actually recorded in the attach ledger; the remaining
    // `attachCountDelta - 1` covers coalesce reservations that never
    // registered a clientId (their promise rejects), so they carry no
    // ledger entry to release.
    const released = releaseAttachRef(entry, clientId) ? 1 : 0;
    entry.attachCount = Math.max(
      0,
      entry.attachCount - (released + (attachCountDelta - 1)),
    );
    unregisterClient(entry, clientId);
    await maybeCloseIdleSession(entry, 'attach_rollback');
  };

  const resolveTrustedClientId = (
    entry: SessionEntry,
    clientId?: string,
  ): string | undefined => {
    if (clientId === undefined) return undefined;
    if (!entry.clientIds.has(clientId)) {
      throw new InvalidClientIdError(entry.sessionId, clientId);
    }
    return clientId;
  };

  function constructChannelInfo(
    channel: AcpChannel,
    acpChannelId: string,
    engine?: BridgeExecutionEngine,
  ): HarnessChannel {
    const sessionIds = new Set<string>();
    const infoRef: { current?: ChannelInfo } = {};
    const client = new BridgeClient(
      // BfFut: ACP today carries a sessionId on every per-session
      // notification / request, so the no-sessionId branch is
      // technically unreachable. But the channel is multi-session
      // (Stage 1.5 multiplex), so if ACP ever grows a no-sessionId
      // call we'd silently drop it on a multi-session channel
      // instead of throwing. Surface that ambiguity loudly.
      (sessionId) => {
        if (sessionId) {
          const entry = byId.get(sessionId);
          return entry?.channel === channel ? entry : undefined;
        }
        if (sessionIds.size > 1) {
          throw new Error(
            'BridgeClient: ACP call without sessionId on a ' +
              'multi-session channel cannot be routed — workspace=' +
              boundWorkspace,
          );
        }
        return undefined;
      },
      (sessionId) =>
        sessionId && infoRef.current?.pendingRestoreIds.has(sessionId)
          ? pendingRestoreEvents.get(sessionId)
          : undefined,
      permissionMediator,
      permissionTimeoutMs,
      maxPendingPerSession,
      // Forward the optional `BridgeFileSystem` injection so
      // production `qwen serve` can wire the `WorkspaceFileSystem`
      // adapter into BridgeClient's fs proxy methods. Tests + Mode A
      // consumers + channels / IDE companion omit it; BridgeClient
      // falls back to its inline fs proxy.
      hostFs
        ? opts.fileSystem
        : { readText: denyHostFile, writeText: denyHostFile },
      // §2.3: centralised model_switched publish — keeps cache + generation
      // update atomic. BridgeClient calls this instead of inlining publish.
      (entry, modelId, originator, subscriptionSignedOut) =>
        publishModelSwitched(
          entry as SessionEntry,
          modelId,
          originator,
          subscriptionSignedOut,
        ),
      // A2: centralised approval_mode_changed publish on in-session mode
      // promotion. `previous` is read from the bridge state cache.
      (entry, modeId, originator, planExecutionMode) => {
        const se = entry as SessionEntry;
        publishApprovalModeChanged(
          se,
          {
            previous: se.currentApprovalMode ?? 'default',
            next: modeId,
            persisted: false,
            planExecutionMode,
          },
          originator,
        );
      },
      // Reverse tool channel (issue #5626, Phase 2): forward the optional
      // client-hosted-MCP sender lookup so `BridgeClient.extMethod` can
      // answer `qwen/control/client_mcp/message` from the child by reaching
      // the per-WS-connection `ClientMcpRegistrar`. Omitted callers (tests,
      // Mode A) never host a client MCP server, so the method stays
      // unreachable.
      opts.clientMcpSender,
      (sessionId) => sessionIds.has(sessionId),
      // Daemon token-burn accounting: forward per-round token usage observed
      // at the session/update fan-in to the daemon host's metrics ring via
      // the telemetry seam. Optional-chained so non-daemon callers (tests,
      // Mode A) that wire no `tokenUsage` metric are a silent no-op.
      (inputTokens, outputTokens, durationMs, apiErrors, apiRetries) =>
        telemetry.metrics?.tokenUsage?.(
          inputTokens,
          outputTokens,
          durationMs,
          apiErrors,
          apiRetries,
        ),
      // `create_sub_session` tool: forward the request/response hook so a child
      // tool can ask the daemon to spawn a sub-session and (for 'first-turn')
      // return its result. Omitted → the method reports daemon-only.
      opts.onCreateSubSession,
      (sessionId, event) => {
        const request = generationRequests.get(event.requestId);
        if (
          !request ||
          request.sessionId !== sessionId ||
          request.connection !== infoRef.current?.connection
        )
          return;
        if (request.queue.push(event)) return;
        request.settled = true;
        generationRequests.delete(event.requestId);
        request.queue.fail(new Error('Generation stream consumer too slow'));
        void requestChild(
          request.connection,
          SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
          { sessionId, requestId: event.requestId },
        ).catch(() => undefined);
      },
      (event) => {
        const request = workspaceGenerationRequests.get(event.requestId);
        if (
          !request?.connection ||
          request.connection !== infoRef.current?.connection
        )
          return;
        if (request.queue.push(event)) return;
        request.settled = true;
        workspaceGenerationRequests.delete(event.requestId);
        request.queue.fail(new Error('Generation stream consumer too slow'));
        void requestChild(
          request.connection,
          SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel,
          { requestId: event.requestId },
        ).catch(() => undefined);
      },
      opts.onChannelDelivery,
      (unregisteredId) =>
        (infoRef.current?.sessionSpawnsInFlight ?? 0) > 0 &&
        (unregisteredId === undefined || !byId.has(unregisteredId)),
      () => liveScreenContextCaptureHandler,
      () => liveTaskToolRequestHandler,
      () => liveSpeakToUserHandler,
      opts.externalToolGuard,
      (snapshot) => {
        const currentInfo = infoRef.current;
        if (!currentInfo) return;
        applyActiveWorkSnapshot(currentInfo, snapshot);
      },
      // Child-side automatic title updates change persisted catalog
      // metadata the bridge never sees; forward the catalog-clock mark.
      markSessionCatalogChanged,
      // A Goal turn drains the mid-turn queue but owns no prompt slot, so
      // nothing else would settle what its last drain missed.
      (sessionId) => {
        const entry = byId.get(sessionId);
        if (entry?.channel !== channel) return;
        entry.hasAdmittedPrompt = true;
        statusCache.invalidateContextAndStats(entry.events);
        settleMidTurnQueueAfterAutomaticTurn(sessionId);
        drainQuarantinedChannelFor(entry);
      },
      opts.onCreateCurrentSessionScheduledTask,
      async (sessionId, turn, afterPromptId) => {
        const entry = byId.get(sessionId);
        if (
          !entry ||
          entry.channel !== channel ||
          entry.closing ||
          resetPendingBarrier.isPending(sessionId) ||
          entry.backgroundStartsSuspended ||
          entry.goalTurnActive
        )
          return false;
        if (entry.backgroundTurn)
          return entry.backgroundTurn.turnId === turn.turnId;
        const epoch = entry.backgroundAdmissionEpoch;
        const preceding = entry.activePromptTerminal;
        if (entry.promptActive && preceding?.promptId !== afterPromptId)
          return false;
        if (preceding && preceding.promptId === afterPromptId)
          await preceding.promise;
        if (
          byId.get(sessionId) !== entry ||
          entry.closing ||
          resetPendingBarrier.isPending(sessionId) ||
          entry.backgroundAdmissionEpoch !== epoch ||
          entry.backgroundTurn ||
          entry.goalTurnActive ||
          entry.pendingPromptList.some((p) => !p.terminalPublished) ||
          // An unacknowledged change that tightened permissions admits no
          // model turn at all until it is acknowledged (#12737 Q2).
          entry.workspaceChangeFence !== undefined ||
          (infoRef.current?.quarantine?.strict === true &&
            !quarantineAdmitsBackgroundTurn(infoRef.current, turn))
        )
          return false;
        entry.backgroundTurn = turn;
        entry.hasAdmittedPrompt = true;
        statusCache.onPromptStart(entry.events);
        entry.artifacts.resolveTurnOrder(turn.turnId);
        delete entry.cancelBroadcastWithoutPrompt;
        // turnError/turnErrorEvent stay: only a new user prompt
        // supersedes the previous turn's failure — an admitted
        // background turn must not erase it from getSessionSummary().
        clearPromptSettledClose(entry);
        entry.sessionLastSeenAt = Date.now();
        touchActivity(entry);
        return true;
      },
      // The child starts Goal turns without asking; a fenced Session's are
      // cancelled as soon as they are reported.
      (sessionId) => {
        const entry = byId.get(sessionId);
        if (entry?.channel !== channel) return;
        entry.hasAdmittedPrompt = true;
        statusCache.onPromptStart(entry.events);
        if (entry.workspaceChangeFence === undefined) return;
        void bridgeApi
          .cancelSession(sessionId, {
            sessionId,
            _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'interrupted' },
          })
          .catch(() => undefined);
      },
      opts.onWorkflowAncestorTrust,
      async (reportedEntry, timestamp) => {
        const entry = byId.get(reportedEntry.sessionId);
        if (entry === reportedEntry) entry.lastUserPromptAt = timestamp;
        if (!hostFs) return;
        await new SessionService(reportedEntry.workspaceCwd, {
          runtimeBaseDir: opts.artifactSnapshotRuntimeBaseDir,
        }).setLastUserPromptAt(reportedEntry.sessionId, timestamp);
      },
      opts.onResolveSubSessionWorkspace,
      () => staging.getDir(),
      (reportedEntry, timestamp) => {
        const entry = byId.get(reportedEntry.sessionId);
        if (entry !== reportedEntry) return;
        if (
          Date.parse(timestamp) > Date.parse(entry.recencyAt ?? '') ||
          entry.recencyAt === undefined
        ) {
          entry.recencyAt = timestamp;
        }
      },
      opts.onQuerySubSessions,
      (event) => {
        telemetry?.metrics?.modelRouteHealth?.(event);
      },
      opts.onUpdateAutofixWatch,
      opts.onSessionReference,
      opts.previewDesktopProject,
      (sessionId, scope, settingsKey, originatorClientId) => {
        const entry = byId.get(sessionId);
        const owner = entry ? channelInfoForEntry(entry) : undefined;
        void refreshSiblingShardModelPreferences(owner).then(() => {
          publishReasoningSelectionPersisted(
            byId.get(sessionId),
            scope,
            settingsKey,
            originatorClientId,
            broadcastWorkspaceEvent,
          );
        });
      },
      opts.resolveSessionAccess,
      promptDispatchWaiter.bindChannel((s) => byId.get(s)?.channel === channel),
    );
    const connection = harness.createConnection(client, channel);
    // Add to `aliveChannels` + register the `channel.exited` handler
    // BEFORE the `initialize` handshake: the agent child exists from
    // the moment `channelFactory(boundWorkspace)` returns, so a
    // `killAllSync()` during the handshake window (up to
    // `initTimeoutMs`, default 10s) must find it to avoid orphaning
    // on `process.exit(1)`. Init-failure / child-crash / late-shutdown
    // all converge on the same cleanup path via the handler below.
    // `channelInfo` (the attach target) is assigned only AFTER
    // initialize succeeds so callers don't attach to a still-
    // handshaking channel.
    const physical: HarnessChannel = {
      id: acpChannelId,
      executionEngine: engine,
      runtimeEpoch: 0,
      lastUsedAt: Date.now(),
      channel,
      connection,
      workspaceControlInFlight: 0,
      retireWhenSessionsDrain: false,
      emptyReapPending: false,
      transportFailed: false,
      transportFailureInitiatedTeardown: false,
      isDying: false,
      handshakeComplete: false,
    };
    const info: ChannelInfo = {
      harness: physical,
      id: acpChannelId,
      channel,
      connection,
      client,
      sessionIds,
      pendingRestoreIds: liveSummary.createNotifyingSet<string>(),
      sessionSpawnsInFlight: 0,
      workspaceMcpDiscoveryInFlight: false,
      workspaceMcpDiscoveryRequested: false,
      workspaceMcpAuthenticationServerNames: new Set(),
      workspaceMcpAuthenticationTimers: new Map(),
      workspaceMcpAuthenticationReleases: new Map(),
      unsettledAbandonedRestores: new Set(),
      overdueAbandonedRestores: new Set(),
      restoreSettlementTimers: new Map(),
      unsettledAbandonedNewSessions: new Set(),
      overdueAbandonedNewSessions: new Set(),
      newSessionSettlementTimers: new Map(),
      newSessionCleanupFailed: false,
      approvalModeReload: { generation: 0, inFlight: 0 },
      isQuarantined: false,
    };
    infoRef.current = info;
    sessionChannels.set(physical, info);
    return physical;
  }

  function beforeChannelExit(info: ChannelInfo): void {
    liveSummary.markChanged();
    if (info.workspaceMcpDiscoveryTimer) {
      clearTimeout(info.workspaceMcpDiscoveryTimer);
      info.workspaceMcpDiscoveryTimer = undefined;
    }
    for (const timer of info.workspaceMcpAuthenticationTimers.values()) {
      clearTimeout(timer);
    }
    info.workspaceMcpAuthenticationTimers.clear();
    info.workspaceMcpAuthenticationServerNames.clear();
    for (const release of info.workspaceMcpAuthenticationReleases.values()) {
      release();
    }
    info.workspaceMcpAuthenticationReleases.clear();
    for (const timer of info.restoreSettlementTimers.values()) {
      clearTimeout(timer);
    }
    info.restoreSettlementTimers.clear();
    for (const timer of info.newSessionSettlementTimers.values()) {
      clearTimeout(timer);
    }
    info.newSessionSettlementTimers.clear();
    finishQuarantineAtExit(info);
  }

  function handleChannelExit(
    info: ChannelInfo,
    exitInfo: AcpChannelExitInfo | undefined,
  ): void {
    info.client.abortSubSessionQueries();
    const sessions = Array.from(info.sessionIds);
    info.sessionIds.clear();
    // Operator breadcrumb for UNEXPECTED channel exits. Without
    // this an agent crash (OOM / segfault) is invisible from the
    // daemon log: each affected SSE subscriber sees a
    // `session_died` frame and disconnects, the daemon's
    // child-stderr forwarder emits whatever the child wrote before
    // dying (often nothing on a SIGKILL / segfault), and operators
    // can't tell from `qwen serve`'s own output that the agent
    // process is gone.
    //
    // Suppressed during `shuttingDown` because the operator
    // already saw "received SIGINT, draining..." from
    // `runQwenServe`'s signal handler. The standalone
    // killSession case (last session leaves, channel torn down
    // but daemon stays up) still logs — there's no upstream
    // context line in that flow, and the message confirms the
    // cleanup actually ran.
    const channelExitExpected =
      shuttingDown ||
      (info.harness.isDying && !info.harness.transportFailureInitiatedTeardown);
    if (info.harness.handshakeComplete) {
      telemetry.metrics?.channelLifecycle('exit', channelExitExpected);
    }
    if (!shuttingDown) {
      telemetry.event('channel.exited', {
        'qwen-code.daemon.channel.exit_code': exitInfo?.exitCode ?? -1,
        'qwen-code.daemon.channel.session_count': sessions.length,
        'qwen-code.daemon.channel.transport_failed':
          info.harness.transportFailed,
        'qwen-code.daemon.channel.transport_failure_initiated_teardown':
          info.harness.transportFailureInitiatedTeardown,
        ...(info.harness.transportFailureCode
          ? {
              'qwen-code.daemon.channel.transport_error_code':
                info.harness.transportFailureCode,
            }
          : {}),
        ...(info.harness.transportFailureDetail
          ? {
              'qwen-code.daemon.channel.transport_error_detail':
                info.harness.transportFailureDetail,
            }
          : {}),
        ...(exitInfo?.signalCode
          ? { 'qwen-code.daemon.channel.signal': exitInfo.signalCode }
          : {}),
      });
      writeStderrLine(
        `qwen serve: channel exited (code=${exitInfo?.exitCode ?? 'none'}, signal=${exitInfo?.signalCode ?? 'none'}, transport=${info.harness.transportFailed ? (info.harness.transportFailureCode ?? 'failed') : 'ok'}${info.harness.transportFailureDetail ? `, transport_detail=${info.harness.transportFailureDetail}` : ''}, ${sessions.length} session(s) torn down)`,
      );
    }
    const stoppedByRuntimeStop = runtimeStop?.channels.includes(info) === true;
    for (const sid of sessions) {
      const sessEntry = byId.get(sid);
      if (!sessEntry) continue;
      const hadPendingPermission = sessEntry.pendingPermissionIds.size > 0;
      cancelPendingForSession(sid);
      flushPromptTerminals(
        sessEntry,
        'channel_closed',
        'agent channel exited before the prompt completed',
        hadPendingPermission,
      );
      try {
        sessEntry.events.publish({
          type: stoppedByRuntimeStop ? 'session_closed' : 'session_died',
          data: {
            sessionId: sid,
            reason: stoppedByRuntimeStop ? 'client_close' : 'channel_closed',
            ...(stoppedByRuntimeStop
              ? {
                  cause: 'workspace_runtime_stop',
                  persistenceUnconfirmed: true,
                }
              : {}),
            // BX9_P: thread exitCode/signalCode through.
            exitCode: exitInfo?.exitCode ?? null,
            signalCode: exitInfo?.signalCode ?? null,
          },
        });
      } catch {
        /* bus already closed */
      }
      if (sessEntry.promptActive) {
        sessEntry.wakeUserInputWait?.();
        sessEntry.promptActive = false;
        activePromptCounter--;
        touchActivity(sessEntry);
      }
      byId.delete(sid);
      approvalModeGuards.recordTermination(sid);
      sessionReaper.start();
      void sessEntry.attachments.close().catch((error) => {
        writeStderrLine(
          `qwen serve: failed to close attachments for closed channel session ${JSON.stringify(sid)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      telemetry.metrics?.sessionLifecycle('die');
      emitSessionLifecycle({
        type: 'removed',
        sessionId: sid,
        workspaceCwd: sessEntry.workspaceCwd,
        reason: 'channel_closed',
      });
      // Tombstone the id so any late `extNotification` from the
      // dying child can't leak into the early-event buffer for a
      // future load/resume of the same persisted session id.
      info.client.markSessionClosed(sid);
      if (defaultEntry === sessEntry) defaultEntry = undefined;
      sessEntry.events.close();
    }
  }

  function handleChannelTransportUnavailable(info: ChannelInfo): void {
    clearInFlightExtensionRefreshes(info.connection);
    if (info.quarantine) armQuarantineExitCheck(info, info.quarantine);
  }

  const harness = createHarness({
    channelFactory,
    executionEngines,
    boundWorkspace,
    childEnvOverrides,
    initTimeoutMs,
    telemetry,
    initialRuntimeEpoch,
    runtimeEpochSource,
    fileCapabilities: {
      readTextFile: hostFs && (opts.delegateReadTextFileToClient ?? true),
      writeTextFile: hostFs,
    },
    desktopProject: Boolean(opts.previewDesktopProject),
    ...(stagingEnabled
      ? { getSameHostStaging: () => staging.getCapability() }
      : {}),
    isExternalToolGuardRequired: () => !!opts.externalToolGuard,
    isShuttingDown: () => shuttingDown,
    isRuntimeStopping: () => runtimeStop !== undefined,
    constructHarnessChannel: constructChannelInfo,
    handleChannelTransportUnavailable: (channel) =>
      handleChannelTransportUnavailable(getChannelInfo(channel)),
    onChannelTerminationStart: (channel) => {
      const info = getChannelInfo(channel);
      if (info.quarantine) armQuarantineExitCheck(info, info.quarantine);
    },
    beforeChannelExit: (channel) => beforeChannelExit(getChannelInfo(channel)),
    handleChannelExit: (channel, exitInfo) =>
      handleChannelExit(getChannelInfo(channel), exitInfo),
    sessionCount: (channel) => getChannelInfo(channel).sessionIds.size,
    hasNoSessionWork: (channel, exclusions) =>
      hasNoSessionWork(getChannelInfo(channel), exclusions),
    hasNoWorkspaceWork: (channel) => {
      const info = getChannelInfo(channel);
      return (
        !info.workspaceMcpDiscoveryInFlight &&
        info.workspaceMcpAuthenticationServerNames.size === 0
      );
    },
    channelShouldReapWhenIdle: (channel) =>
      channelShouldReapWhenIdle(getChannelInfo(channel)),
    getChannelIdleTimeoutMs: () => opts.channelIdleTimeoutMs,
    maxSessionsPerChild,
    shardMemoryHighWaterBytes,
    describeShardCandidate: (channel) =>
      describeShardCandidateFor(channel, getChannelInfo(channel), {
        unavailable:
          channelUnavailableReason(getChannelInfo(channel)) !== undefined,
        rssBytes: getFreshChildRssBytes(channel),
        highWaterEnabled: shardMemoryHighWaterBytes !== undefined,
        refreshRss: refreshChildResource,
      }),
  });

  function recordNewSessionPublicTimeout(
    ci: ChannelInfo,
    requestedSessionId: string | undefined,
  ): boolean {
    const channelWasEmpty = harness.hasNoChannelWork(ci.harness, {
      ignoreCurrentSessionSpawn: true,
    });
    telemetry.event('session.new.public_result', {
      'qwen-code.daemon.session_new.result': 'timeout',
      'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
      'qwen-code.daemon.acp_channel.id': ci.id,
      'qwen-code.daemon.session_new.channel_was_empty': channelWasEmpty,
      ...(requestedSessionId ? { 'session.id': requestedSessionId } : {}),
    });
    writeStderrLine(
      `qwen serve: newSession timed out after ${initTimeoutMs}ms${requestedSessionId ? ` for ${JSON.stringify(requestedSessionId)}` : ''} on channel ${ci.id}; decision=${channelWasEmpty ? 'kill_empty' : 'fence_shared'}`,
    );
    return channelWasEmpty;
  }

  async function settleAbandonedNewSession(
    ci: ChannelInfo,
    token: symbol,
    response: NewSessionResponse | undefined,
    requestedSessionId: string | undefined,
  ): Promise<boolean> {
    const lateSessionId = response?.sessionId;
    telemetry.event('session.new.late_result', {
      'qwen-code.daemon.session_new.result':
        response !== undefined ? 'success' : 'failure',
      'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
      'qwen-code.daemon.acp_channel.id': ci.id,
      ...(lateSessionId
        ? { 'session.id': lateSessionId }
        : requestedSessionId
          ? { 'session.id': requestedSessionId }
          : {}),
    });
    let cleanupReservation: symbol | undefined;
    let resolveCleanupReservation: (() => void) | undefined;
    try {
      if (
        executionEngines &&
        response !== undefined &&
        !isAddressableSessionId(lateSessionId)
      ) {
        await cleanupUnregisteredSession(ci, undefined);
        return true;
      }
      if (!lateSessionId) return true;
      while (byId.get(lateSessionId)?.channel !== ci.channel) {
        const restoreOwner = inFlightRestores.get(lateSessionId);
        if (restoreOwner) {
          await restoreOwner.settlementPromise.catch(() => undefined);
          continue;
        }
        const spawnOwner = inFlightSessionIdReservations.get(lateSessionId);
        if (spawnOwner && lateSessionId !== requestedSessionId) {
          await spawnOwner.settlementPromise;
          continue;
        }
        if (!spawnOwner) {
          cleanupReservation = Symbol(lateSessionId);
          const cleanupSettlement = new Promise<void>((resolve) => {
            resolveCleanupReservation = resolve;
          });
          inFlightSessionIdReservations.set(lateSessionId, {
            token: cleanupReservation,
            settlementPromise: cleanupSettlement,
          });
          abandonedSessionIdReservations.add(cleanupReservation);
        }
        break;
      }
      if (byId.get(lateSessionId)?.channel === ci.channel) {
        writeStderrLine(
          `qwen serve: skipping abandoned newSession cleanup for ${JSON.stringify(lateSessionId)}: the id is owned by a live session`,
        );
        telemetry.event('session.new.cleanup', {
          'qwen-code.daemon.session_new.cleanup_result': 'id_reclaimed',
          'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
          'qwen-code.daemon.acp_channel.id': ci.id,
          'session.id': lateSessionId,
        });
        return false;
      }
      if (ci.harness.isDying || !harness.has(ci.harness)) {
        await ci.channel.exited;
        telemetry.event('session.new.cleanup', {
          'qwen-code.daemon.session_new.cleanup_result': 'transport_closed',
          'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
          'qwen-code.daemon.acp_channel.id': ci.id,
          'session.id': lateSessionId,
        });
        return true;
      }
      try {
        const closeResult = await raceLongLived(
          withTimeout(
            requestChild(
              ci.connection,
              SERVE_CONTROL_EXT_METHODS.sessionClose,
              {
                sessionId: lateSessionId,
                drainTimeoutMs: sessionCloseDrainBudgetMs(initTimeoutMs),
              },
            ),
            initTimeoutMs,
            'abandonedNewSessionClose',
          ),
          getChannelClosedReject(ci),
        );
        if (!isRecord(closeResult) || closeResult['closed'] !== true) {
          throw new Error('ACP child refused abandoned newSession cleanup');
        }
        telemetry.event('session.new.cleanup', {
          'qwen-code.daemon.session_new.cleanup_result': 'closed',
          'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
          'qwen-code.daemon.acp_channel.id': ci.id,
          'session.id': lateSessionId,
        });
        return true;
      } catch (error) {
        if (isAcpSessionResourceNotFound(error, lateSessionId)) {
          telemetry.event('session.new.cleanup', {
            'qwen-code.daemon.session_new.cleanup_result': 'not_found',
            'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
            'qwen-code.daemon.acp_channel.id': ci.id,
            'session.id': lateSessionId,
          });
          return true;
        }
        if (ci.harness.isDying || !harness.has(ci.harness)) {
          await ci.channel.exited;
          telemetry.event('session.new.cleanup', {
            'qwen-code.daemon.session_new.cleanup_result': 'transport_closed',
            'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
            'qwen-code.daemon.acp_channel.id': ci.id,
            'session.id': lateSessionId,
          });
          return true;
        }
        ci.newSessionCleanupFailed = true;
        writeStderrLine(
          `qwen serve: quarantining ACP channel after timed-out newSession cleanup failed for ${JSON.stringify(lateSessionId)}: ${extractErrorMessage(error)}`,
        );
        telemetry.event('session.new.cleanup', {
          'qwen-code.daemon.session_new.cleanup_result': 'quarantined',
          'qwen-code.daemon.session_new.timeout_ms': initTimeoutMs,
          'qwen-code.daemon.acp_channel.id': ci.id,
          'session.id': lateSessionId,
        });
        syncChannelQuarantine(ci);
        if (harness.hasNoChannelWork(ci.harness)) {
          void harness.killChannelWithLog(
            ci.harness,
            'abandoned newSession cleanup',
          );
        }
        await ci.channel.exited;
        return true;
      } finally {
        ci.client.markSessionClosed(lateSessionId);
      }
    } finally {
      if (cleanupReservation !== undefined) {
        if (
          lateSessionId !== undefined &&
          inFlightSessionIdReservations.get(lateSessionId)?.token ===
            cleanupReservation
        ) {
          inFlightSessionIdReservations.delete(lateSessionId);
        }
        abandonedSessionIdReservations.delete(cleanupReservation);
        resolveCleanupReservation?.();
      }
      ci.unsettledAbandonedNewSessions.delete(token);
      ci.overdueAbandonedNewSessions.delete(token);
      syncChannelQuarantine(ci);
      const graceTimer = ci.newSessionSettlementTimers.get(token);
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        ci.newSessionSettlementTimers.delete(token);
      }
      void harness.reapPendingEmptyChannel(ci.harness);
    }
  }

  function isAddressableSessionId(value: unknown): value is string {
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 512 &&
      value.trim() === value &&
      [...value].every((char) => char.charCodeAt(0) >= 32 && char !== '\u007f')
    );
  }

  async function cleanupUnregisteredSession(
    ci: ChannelInfo,
    sessionId: unknown,
    requestedSessionId?: string,
  ): Promise<void> {
    const safeToClose =
      isAddressableSessionId(sessionId) &&
      byId.get(sessionId)?.channel !== ci.channel &&
      (sessionId === requestedSessionId ||
        (!inFlightRestores.has(sessionId) &&
          !inFlightSessionIdReservations.has(sessionId)));
    let cleanupReservation: symbol | undefined;
    let resolveCleanup: (() => void) | undefined;
    try {
      if (safeToClose) {
        if (!inFlightSessionIdReservations.has(sessionId)) {
          cleanupReservation = Symbol(sessionId);
          inFlightSessionIdReservations.set(sessionId, {
            token: cleanupReservation,
            settlementPromise: new Promise<void>((resolve) => {
              resolveCleanup = resolve;
            }),
          });
          abandonedSessionIdReservations.add(cleanupReservation);
        }
        try {
          const result = await raceLongLived(
            withTimeout(
              requestChild(
                ci.connection,
                SERVE_CONTROL_EXT_METHODS.sessionClose,
                {
                  sessionId,
                  drainTimeoutMs: sessionCloseDrainBudgetMs(initTimeoutMs),
                },
              ),
              initTimeoutMs,
              'rejected session close',
            ),
            getChannelClosedReject(ci),
          );
          if (!isRecord(result) || result['closed'] !== true) {
            throw new Error('ACP child refused rejected session cleanup');
          }
          ci.client.markSessionClosed(sessionId);
          return;
        } catch (error) {
          if (isAcpSessionResourceNotFound(error, sessionId)) {
            ci.client.markSessionClosed(sessionId);
            return;
          }
        }
      }
      ci.newSessionCleanupFailed = true;
      ci.harness.emptyReapPending = true;
      syncChannelQuarantine(ci);
      await harness.reapPendingEmptyChannel(ci.harness);
      await ci.channel.exited;
    } finally {
      if (cleanupReservation !== undefined && typeof sessionId === 'string') {
        if (
          inFlightSessionIdReservations.get(sessionId)?.token ===
          cleanupReservation
        ) {
          inFlightSessionIdReservations.delete(sessionId);
        }
        abandonedSessionIdReservations.delete(cleanupReservation);
        resolveCleanup?.();
      }
    }
  }

  async function doSpawn(
    modelServiceId: string | undefined,
    effectiveScope: 'single' | 'thread',
    approvalMode: ApprovalMode | undefined,
    requestedClientId?: string,
    onSessionRegistered?: () => void,
    parentSessionId?: string,
    sourceType?: string,
    sourceId?: string,
    worktree?: BridgeSpawnRequest['worktree'],
    branch?: BridgeSpawnRequest['branch'],
    baseCommit?: string | null,
    requestedSessionId?: string,
    daemonOwnedStandaloneCreation = false,
    onNewSessionDispatch?: () => void,
    onNewSessionAbandoned?: (settlement: Promise<void>) => void,
    selection?: BridgeExecutionSelection,
    startupConfig?: SessionStartupConfig,
    mcpServers?: BridgeSpawnRequest['mcpServers'],
    worktreeInit?: BridgeSpawnRequest,
  ): Promise<BridgeSession> {
    const {
      initialCwd,
      onFailedSpawnTeardown,
      planMode,
      automaticMemory,
      persistReasoningPreference,
    } = worktreeInit ?? {};
    const suppressStartup = worktreeInit?.suppressStartupEvents === true;
    // Get-or-create the daemon's single channel, then call
    // `connection.newSession()` on it. Sessions share the child's
    // process / OAuth / file-cache / hierarchy-memory parse.
    //
    // newSession on an established channel can fail (auth, config,
    // etc.) without the channel dying. We DON'T kill the channel on
    // newSession failure when OTHER sessions are still using it —
    // they'd lose their work for a problem orthogonal to them.
    //
    // BkwQA: when the failed newSession was the channel's ONLY
    // attempt (sessionIds.size === 0), the empty channel must NOT
    // linger — it would stay set as `channelInfo` invisible to
    // `sessionCount` / `maxSessions` (both backed by `byId`), and
    // repeated failing creates would still find this channel via
    // `ensureChannel`, never spawning a fresh one. Tear down the
    // empty channel so the next attempt gets a clean spawn.
    let engine: BridgeExecutionEngine | undefined;
    let ci: ChannelInfo;
    let channelPath: 'reused' | 'joined' | 'spawned_on_request';
    let releaseShardReservation: (() => void) | undefined;
    unboundSessionSpawns++;
    try {
      engine = selection ? await selectExecutionEngine(selection) : undefined;
      const current = harness.currentFor(engine);
      const starting = harness.startingFor(engine);
      const waited = await withChannelPathSpan(
        telemetry,
        current,
        starting,
        () => harness.acquireShardForFreshSession(engine),
      );
      const acquired = waited.result;
      channelPath = waited.path;
      releaseShardReservation = acquired.releaseReservation;
      ci = getChannelInfo(acquired.channel);
      if (ci.harness.isDying) {
        throw new BridgeChannelClosedError('before newSession');
      }
      // Selection checked the engine before the channel wait; a quarantine
      // that began during it must still keep this session out.
      if (engine !== undefined) assertFreshSessionsAvailable(engine);
      await runtimeMcpShards.synchronize(ci);
      ci.sessionSpawnsInFlight++;
      releaseShardReservation();
      releaseShardReservation = undefined;
    } finally {
      releaseShardReservation?.();
      unboundSessionSpawns--;
      void harness.settleReleasedRuntimeWork('session spawn owner selected');
    }
    if (requestedSessionId !== undefined) {
      // A caller-supplied id can legitimately reuse an id after an abandoned
      // restore settles. Transfer ownership before `newSession`, not at
      // registration, so the child's startup notifications are buffered even
      // while the ordinary post-close tombstone is still live.
      ci.client.markSessionRegistrationInFlight(requestedSessionId);
    }
    let sessionRegistered = false;
    let keepSuppressed = false;
    let sessionRemovedDuringInitialization = false;
    let emptyFailureTeardownStarted = false;
    let initializedSessionId: string | undefined;
    const abandonedToken = Symbol(requestedSessionId ?? 'newSession');
    let newSessionResp: {
      sessionId: string;
      _meta?: Record<string, unknown> | null;
      models?: { currentModelId?: unknown } | null;
      modes?: { currentModeId?: unknown } | null;
    };
    try {
      try {
        newSessionResp = await telemetry.withSpan(
          'session.new',
          {
            'qwen-code.daemon.bridge.operation': 'session.new',
            'qwen-code.daemon.session_scope': effectiveScope,
            'qwen-code.daemon.channel.path': channelPath,
            'qwen-code.daemon.acp_channel.id': ci.id,
          },
          async () => {
            await deliverRememberedUserLanguage(ci);
            const subscriptionSelector = startupConfig?.modelServiceId;
            const subscriptionSuffix = '(qwen-subscription)';
            const startupSubscriptionModel =
              engine !== 'managed' &&
              (sourceType === 'default' || sourceType === 'vscode') &&
              sourceId === undefined &&
              subscriptionSelector?.endsWith(subscriptionSuffix)
                ? subscriptionSelector.slice(0, -subscriptionSuffix.length)
                : undefined;
            // This legacy-named helper sanitizes and injects trace metadata
            // for any ACP request, not only prompts.
            const request = telemetry.injectPromptContext({
              cwd: boundWorkspace,
              mcpServers: mcpServers ?? [],
              _meta: {
                ...sessionSourceRequestMeta(
                  sourceType,
                  sourceId,
                  daemonOwnedStandaloneCreation,
                ),
                ...(requestedSessionId
                  ? {
                      [REQUESTED_SESSION_ID_META_KEY]: requestedSessionId,
                    }
                  : {}),
                ...(engine !== undefined
                  ? { [SESSION_EXECUTION_ENGINE_META_KEY]: engine }
                  : {}),
                [SESSION_INITIALIZATION_DEADLINE_META_KEY]:
                  Date.now() + initTimeoutMs,
                ...(startupSubscriptionModel
                  ? {
                      [SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY]:
                        startupSubscriptionModel,
                    }
                  : {}),
                ...(automaticMemory ? { automaticMemory } : {}),
              },
            });
            const newSessionRequest = harness.withWorktreeInitialization(
              request,
              !!worktree,
              initialCwd,
            );
            onNewSessionDispatch?.();
            const rawNewSession = raceChannelUnavailable(
              ci.channel,
              ci.connection.newSession(newSessionRequest),
              'during newSession',
            );
            const lifecycle: {
              phase: 'active' | 'abandoned';
              resolveSettlement?: (closed: boolean) => void;
            } = { phase: 'active' };
            const response = await new Promise<Awaited<typeof rawNewSession>>(
              (resolve, reject) => {
                const timer = setTimeout(() => {
                  if (lifecycle.phase !== 'active') return;
                  lifecycle.phase = 'abandoned';
                  ci.unsettledAbandonedNewSessions.add(abandonedToken);
                  lifecycle.resolveSettlement =
                    harness.createAbandonedSettlement(
                      abandonedNewSessionSettlements,
                      onNewSessionAbandoned,
                      onFailedSpawnTeardown,
                    );
                  const channelWasEmpty = recordNewSessionPublicTimeout(
                    ci,
                    requestedSessionId,
                  );
                  if (!channelWasEmpty) {
                    armNewSessionSettlementGrace(
                      ci,
                      abandonedToken,
                      requestedSessionId,
                    );
                  }
                  reject(new BridgeTimeoutError('newSession', initTimeoutMs));
                }, initTimeoutMs);
                timer.unref();

                const finishAbandoned = (value?: NewSessionResponse) => {
                  void settleAbandonedNewSession(
                    ci,
                    abandonedToken,
                    value,
                    requestedSessionId,
                  ).then(
                    (closed) => lifecycle.resolveSettlement?.(closed),
                    () => lifecycle.resolveSettlement?.(false),
                  );
                };

                void rawNewSession.then(
                  (value) => {
                    if (lifecycle.phase === 'active') {
                      clearTimeout(timer);
                      resolve(value);
                      return;
                    }
                    finishAbandoned(value);
                  },
                  (error: unknown) => {
                    if (lifecycle.phase === 'active') {
                      clearTimeout(timer);
                      if (
                        extractJsonRpcErrorField(error, 'errorKind') ===
                        SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND
                      ) {
                        recordNewSessionPublicTimeout(ci, requestedSessionId);
                        reject(
                          new BridgeTimeoutError('newSession', initTimeoutMs),
                        );
                      } else {
                        reject(error);
                      }
                      return;
                    }
                    finishAbandoned(undefined);
                  },
                );
              },
            );
            telemetry.event('session.new.completed', {
              'session.id':
                engine === undefined ? response.sessionId : response?.sessionId,
              'qwen-code.daemon.acp_channel.id': ci.id,
            });
            return response;
          },
        );
      } catch (err) {
        // Only reap when this newSession was the channel's first/only
        // attempt — a populated channel keeps running for its other
        // live sessions. If other work is still using the empty channel,
        // arm a deferred reap so the last blocker tears it down.
        if (
          harness.hasNoChannelWork(ci.harness, {
            ignoreCurrentSessionSpawn: true,
          })
        ) {
          // Mark dying SYNCHRONOUSLY so a concurrent `spawnOrAttach`
          // calling `ensureChannel()` between this point and the
          // `channel.exited` cleanup spawns a fresh channel instead of
          // attaching to the one we're about to tear down. `channelInfo`
          // stays set until OS reap so `killAllSync` mid-SIGTERM still
          // finds a target (BkUyD invariant).
          emptyFailureTeardownStarted = true;
          const emptyFailureKill = harness.killChannelWithLog(
            ci.harness,
            'empty newSession failure',
          );
          onFailedSpawnTeardown?.(emptyFailureKill);
        } else {
          ci.harness.emptyReapPending = true;
        }
        throw err;
      }

      // Let an already-settled transport failure publish its synchronous
      // lifecycle marker before installing a session from a response that was
      // admitted immediately ahead of the fatal frame.
      await Promise.resolve();
      if (ci.harness.isDying) {
        harness.notifyTeardown(onFailedSpawnTeardown, ci.channel.exited);
        throw new BridgeChannelClosedError('after newSession');
      }

      // Late-shutdown re-check (BUy4U): shutdown() may have flipped
      // while we were in `connection.newSession` (~1s on cold start).
      if (shuttingDown) {
        // Don't kill the channel — see comment above. Just throw.
        harness.notifyTeardown(onFailedSpawnTeardown, ci.channel.exited);
        throw new Error('AcpSessionBridge is shutting down');
      }

      if (engine !== undefined) {
        const returnedId = newSessionResp?.sessionId;
        try {
          if (
            !isAddressableSessionId(returnedId) ||
            (requestedSessionId !== undefined &&
              returnedId !== requestedSessionId) ||
            byId.has(returnedId) ||
            inFlightRestores.has(returnedId) ||
            (returnedId !== requestedSessionId &&
              inFlightSessionIdReservations.has(returnedId))
          ) {
            throw new Error(
              'ACP returned an invalid or already reserved session ID',
            );
          }
          assertEngineReceipt(newSessionResp, engine);
        } catch (error) {
          const settlement = cleanupUnregisteredSession(
            ci,
            returnedId,
            requestedSessionId,
          ).finally(() => {
            abandonedNewSessionSettlements.delete(settlement);
            void harness.startIdleTimer(ci.harness, 'rejected session');
            void harness.settleReleasedRuntimeWork('rejected session');
          });
          abandonedNewSessionSettlements.add(settlement);
          onNewSessionAbandoned?.(settlement);
          harness.notifyTeardown(onFailedSpawnTeardown, settlement);
          throw error;
        }
      }

      // A plain session (no branch/worktree meta) records its start commit so
      // the change overview's commit fallback can scope <baseCommit>..HEAD.
      // Captured here centrally for every plain producer (scheduled tasks,
      // sub-sessions, live tasks, a2a, …) that does not pass one (R5-1). Read
      // once at creation; a failed read stays undefined (no boundary). The
      // attach/coalesce paths return before this point, so an existing
      // session's recorded start commit is never recomputed from a moved HEAD.
      const startCommit = resolvePlainSessionStartCommit(
        boundWorkspace,
        baseCommit,
        Boolean(branch || worktree),
        hostFs,
      );
      const entry = createSessionEntry(
        ci,
        newSessionResp.sessionId,
        boundWorkspace,
        undefined,
        {
          freshZeroTurn: true,
          suppressEvents: suppressStartup,
          effectiveCwd: harness.extractAppliedInitialCwd(
            newSessionResp,
            initialCwd,
          ),
          parentSessionId,
          sourceType,
          sourceId,
          worktree,
          branch,
          baseCommit: startCommit,
        },
      );
      initializedSessionId = entry.sessionId;
      sessionRegistered = true;
      onSessionRegistered?.();
      seedSnapshotCaches(entry, newSessionResp);
      // An idle snapshot can arrive at the first await and reclaim an unowned entry.
      const clientId = registerClient(entry, requestedClientId);
      await confirmStartupAutomaticMemory(
        automaticMemory,
        entry,
        async () => {
          unregisterClient(entry, clientId);
          await closeSessionImpl(entry.sessionId, undefined, {
            reason: 'automatic_memory_not_honored',
          });
          sessionRemovedDuringInitialization = true;
        },
        () => onFailedSpawnTeardown?.(Promise.resolve(false)),
      );
      // Persist the parent lineage into the child's transcript so it survives a
      // daemon restart (rehydrated by `listSessions`). The live `SessionEntry`
      // already exposes `parentSessionId`, so the in-memory filter works this
      // run regardless — but WITHOUT the transcript record the link vanishes
      // from the persisted list on the next restart.
      //
      // So this is on the spawn critical path with the same discipline as the
      // other init round-trips: `withTimeout`-bounded and raced against
      // transport close (a child that never answers, or whose channel died,
      // must not pin the spawn/admission/concurrency slot). The definitive
      // outcome is surfaced to the caller via `BridgeSession.parentSessionPersisted`
      // (NOT just stderr, which is no API contract) so `create_sub_session` /
      // the SDK can tell a durably linked child from a live-only one. Success
      // REQUIRES `persisted === true`.
      //
      // A timeout or transport-close is TERMINAL, not retried: `withTimeout`
      // does not cancel the underlying `extMethod`, so a retry would start an
      // overlapping request whose late completion could contradict the reported
      // result. Only an IMMEDIATE (synchronous) rejection — definitively failed,
      // nothing left in flight — is retried, and the whole loop shares one
      // deadline. `recordParentSession` is idempotent on the child, so even a
      // late-completing timed-out write cannot double-append.
      //
      // The child is NOT rolled back when the write ultimately fails: it exists
      // and is linked in memory, and losing the whole sub-session over a
      // transcript hiccup is the worse failure — the caller is told via the flag
      // instead. Only sub-sessions carry a parent.
      let parentSessionPersisted: boolean | undefined;
      if (entry.parentSessionId) {
        const parentDeadline = Date.now() + initTimeoutMs;
        let lastParentErr: string | undefined;
        for (
          let attempt = 1;
          attempt <= MAX_PARENT_PERSIST_ATTEMPTS;
          attempt++
        ) {
          const remaining = parentDeadline - Date.now();
          if (remaining <= 0) {
            parentSessionPersisted = false;
            lastParentErr = 'deadline exceeded';
            break;
          }
          try {
            const parentResult = await raceLongLived(
              withTimeout(
                requestChild(
                  entry.connection,
                  SERVE_CONTROL_EXT_METHODS.sessionParent,
                  {
                    sessionId: entry.sessionId,
                    parentSessionId: entry.parentSessionId,
                  },
                ),
                remaining,
                'sessionParent',
              ),
              getTransportClosedReject(entry),
            );
            // A reachable child gives a definitive answer — do not retry a
            // `persisted: false` (recording service off; a retry can't fix it).
            parentSessionPersisted = parentResult?.persisted === true;
            break;
          } catch (err) {
            lastParentErr = err instanceof Error ? err.message : String(err);
            const terminal =
              err instanceof BridgeTimeoutError ||
              err instanceof BridgeChannelClosedError ||
              attempt === MAX_PARENT_PERSIST_ATTEMPTS;
            if (terminal) {
              parentSessionPersisted = false;
              break;
            }
            // else: immediate transient rejection — retry within the deadline.
          }
        }
        if (parentSessionPersisted === false) {
          // One diagnostic covering both the cause and the API consequence.
          writeStderrLine(
            `qwen serve: parentSessionId for ${entry.sessionId} was not persisted ` +
              `(${lastParentErr ?? 'unknown'}) — the parent link is live-only ` +
              `until restart (reported to the caller via parentSessionPersisted=false)`,
          );
        }
      }

      let sourcePersisted: boolean | undefined;
      if (entry.sourceType) {
        sourcePersisted = await persistSessionSource(
          entry,
          daemonOwnedStandaloneCreation,
        );
      }

      // ACP `newSession` doesn't take a model id; honor the caller's
      // `modelServiceId` via `unstable_setSessionModel`. See
      // `applyModelServiceId` for rationale (race against
      // transportClosedReject, publish model_switched on success,
      // model_switch_failed on failure, don't tear down the session).
      // The outcome is reported to the caller via `modelApplied` so a
      // create carrying a selection can tell a confirmed switch from a
      // silent fallback to the agent default model.
      let modelApplied: boolean | undefined;
      if (modelServiceId) {
        modelApplied = skipRpc.model(
          suppressStartup,
          entry,
          newSessionResp,
          modelServiceId,
        )
          ? true
          : await applyModelServiceId(
              entry,
              modelServiceId,
              initTimeoutMs,
              clientId,
              suppressStartup,
            ).then(
              () => true,
              () => false,
            );
      }

      const closeAfterInitFailure = async (reason: string) => {
        try {
          await closeSessionImpl(entry.sessionId, undefined, { reason });
          sessionRemovedDuringInitialization = true;
        } catch {
          onFailedSpawnTeardown?.(Promise.resolve(false));
        }
      };

      let startupConfigApplied;
      if (startupConfig) {
        try {
          startupConfigApplied = await applySessionStartupConfig(
            bridgeApi,
            entry.sessionId,
            startupConfig,
            persistReasoningPreference === true
              ? {
                  persistReasoningPreference: true,
                  onReasoningPersisted: (scope, key) => {
                    void refreshSiblingShardModelPreferences(ci).then(() => {
                      publishReasoningSelectionPersisted(
                        byId.get(entry.sessionId),
                        scope ?? 'user',
                        key ?? 'model.preferences',
                        clientId,
                        broadcastWorkspaceEvent,
                      );
                    });
                  },
                }
              : undefined,
          );
          modelApplied = true;
        } catch (error) {
          await closeAfterInitFailure('startup_config_failed');
          throw error;
        }
      }

      if (
        approvalMode &&
        !skipRpc.approval(suppressStartup, planMode, entry, approvalMode)
      ) {
        try {
          const applied = await applyApprovalMode(
            entry,
            approvalMode,
            false,
            clientId,
            planMode,
            suppressStartup,
          );
          assertStartupPlanModeApplied(planMode, approvalMode, applied, entry);
        } catch (err) {
          await closeAfterInitFailure('approval_mode_initialization_failed');
          throw err;
        }
      }

      await refreshGeneratedUiStatus(entry);

      // Bd1zc: re-check that the entry is still live before returning.
      // The model/approval-mode calls yield and race against
      // `channel.exited` — if the child crashed during the model
      // or approval-mode initialization, the exited handler already removed the entry from
      // byId. Without this check, the caller would get HTTP 200 with
      // a sessionId that already 404s on every subsequent request.
      if (!byId.has(entry.sessionId)) {
        throw new Error(
          `Session ${entry.sessionId} died during session initialization`,
        );
      }

      // `defaultEntry` is the single-scope attach target — only sessions
      // SPAWNED UNDER `'single'` may claim it. Publish it only after
      // fatal initialization has succeeded, otherwise a concurrent attach
      // can join a session that the failing initializer is about to close.
      if (effectiveScope === 'single' && !defaultEntry) defaultEntry = entry;
      keepSuppressed = suppressStartup;

      return {
        sessionId: entry.sessionId,
        workspaceCwd: entry.workspaceCwd,
        ...(entry.effectiveCwd !== entry.workspaceCwd
          ? { currentCwd: entry.effectiveCwd }
          : {}),
        attached: false,
        clientId,
        createdAt: entry.createdAt,
        ...(entry.generatedUi ? { generatedUi: entry.generatedUi } : {}),
        ...(entry.automaticMemory
          ? { automaticMemory: entry.automaticMemory }
          : {}),
        ...(entry.sourceType ? { sourceType: entry.sourceType } : {}),
        ...(entry.sourceId !== undefined ? { sourceId: entry.sourceId } : {}),
        ...(entry.sourceType
          ? { sourcePersisted: sourcePersisted === true }
          : {}),
        ...(entry.parentSessionId
          ? { parentSessionPersisted: parentSessionPersisted === true }
          : {}),
        ...(modelApplied !== undefined ? { modelApplied } : {}),
        ...(planMode === true && approvalMode ? { planModeApplied: true } : {}),
        ...(startupConfigApplied ? { startupConfigApplied } : {}),
        ...(entry.worktree ? { worktree: entry.worktree } : {}),
        ...(entry.branch ? { branch: entry.branch } : {}),
        ...(entry.baseCommit ? { baseCommit: entry.baseCommit } : {}),
      };
    } finally {
      if (suppressStartup && !keepSuppressed && initializedSessionId) {
        const failedEntry = byId.get(initializedSessionId);
        if (failedEntry?.channel === ci.channel)
          finishStartupEventSuppression(failedEntry, 'discard');
      }
      if (requestedSessionId !== undefined) {
        ci.client.clearSessionRegistrationInFlight(requestedSessionId);
        if (
          initializedSessionId !== requestedSessionId &&
          !byId.has(requestedSessionId)
        ) {
          // The child rejected the attempt or returned another id. Purge any
          // startup frames buffered for the requested id and restore the
          // ordinary post-close tombstone.
          ci.client.markSessionClosed(requestedSessionId);
        }
      }
      ci.sessionSpawnsInFlight = Math.max(0, ci.sessionSpawnsInFlight - 1);
      // A creation admitted before a quarantine began lands a settled session
      // on the quarantined channel.
      if (sessionRegistered) drainQuarantinedChannel(ci);
      if (!sessionRegistered) {
        if (!emptyFailureTeardownStarted) {
          await harness.reapPendingEmptyChannel(ci.harness);
        }
      } else if (
        sessionRemovedDuringInitialization &&
        harness.hasNoChannelWork(ci.harness)
      ) {
        await harness.reapPendingEmptyChannel(ci.harness);
        if (!ci.harness.isDying) {
          await harness.startIdleTimer(
            ci.harness,
            `approval-mode initialization failure "${initializedSessionId}"`,
          );
        }
      } else if (
        sessionRegistered &&
        harness.hasNoChannelWork(ci.harness) &&
        !ci.harness.isDying
      ) {
        await harness.startIdleTimer(
          ci.harness,
          `session orphaned during initialization "${initializedSessionId}"`,
        );
      }
    }
  }

  /**
   * Send `unstable_setSessionModel` and broadcast a `model_switched`
   * event. Used at create-session time (via doSpawn) AND on attach when
   * the caller passes a modelServiceId — the existing session may be
   * running a different model.
   *
   * Serialized through `entry.modelChangeQueue` so two concurrent
   * attach-with-different-model requests can't race into the agent.
   * On failure, publishes a `model_switch_failed` event for cross-client
   * observability and re-throws so the HTTP caller sees the error
   * (session keeps running its previous model — that's the safer
   * default than tearing down a shared session because one client
   * asked for an unknown model).
   */
  async function applyModelServiceId(
    entry: SessionEntry,
    modelId: string,
    timeoutMs: number,
    originatorClientId?: string,
    suppressEvents = false,
  ): Promise<void> {
    const conn = entry.connection as unknown as {
      unstable_setSessionModel(p: {
        sessionId: string;
        modelId: string;
        _meta?: Record<string, unknown>;
      }): Promise<unknown>;
    };
    // Race against `transportClosedReject` so a child crash during
    // model switch fails the call immediately instead of waiting the
    // full `timeoutMs`. Matches what `sendPrompt` and `setSessionModel`
    // already do — without this, a callback-attach with a broken model
    // wedges the HTTP handler for 10s.
    const transportClosed = getTransportClosedReject(entry);
    const work = entry.modelChangeQueue.then(async () => {
      // A1: mark a bridge-driven model roundtrip so the agent's
      // `current_model_update` extNotification (this path also drives
      // `Session.setModel`, which emits it) is suppressed by the demux —
      // the authoritative `model_switched` is published below.
      entry.modelRoundtripInFlight = true;
      // Mirror setSessionModel: only reconcile after a change that landed. A
      // rejected roundtrip leaves the cache unchanged (often still unset on
      // the create/attach path), so reconciling would emit a corrective
      // model_switched right beside the model_switch_failed below.
      let succeeded = false;
      statusCache.invalidate(entry.events, 'context');
      try {
        const persistDefault = !isScheduledTaskRunSource({
          sourceType: entry.sourceType,
          sourceId: entry.sourceId,
        });
        const result = await raceLongLived(
          withTimeout(
            conn.unstable_setSessionModel({
              sessionId: entry.sessionId,
              modelId,
              _meta: {
                [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: persistDefault,
              },
            }),
            timeoutMs,
            'setSessionModel',
          ),
          transportClosed,
        );
        publishModelSwitched(entry, modelId, originatorClientId);
        if (
          !suppressEvents &&
          persistDefault &&
          !isReservedStandaloneSessionSourceType(entry.sourceType)
        ) {
          broadcastWorkspaceEvent({
            type: 'settings_changed',
            data: {
              key: 'model.name',
              value: getCanonicalModelId(result, modelId),
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
        succeeded = true;
      } catch (err) {
        // Surface the failure to ALL attached clients, not just the
        // caller — a shared session swallowing a denied model change
        // silently would surprise the others. `publish()` never throws
        // (see `publishModelSwitched`), so no wrapper.
        entry.events.publish({
          type: 'model_switch_failed',
          data: {
            sessionId: entry.sessionId,
            requestedModelId: modelId,
            error: extractErrorMessage(err),
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
        throw err;
      } finally {
        statusCache.invalidate(entry.events, 'context');
        entry.modelRoundtripInFlight = false;
        if (succeeded && !suppressEvents) {
          void reconcileAfterRoundtrip(entry, 'model');
        } else if (!succeeded) {
          writeStderrLine(
            `[reconcile] session=${entry.sessionId} target=model action=skipped reason=roundtrip_failed`,
          );
        }
      }
    });
    // Tail swallows failures so subsequent model changes still run; the
    // original caller still observes the rejection on `work`.
    entry.modelChangeQueue = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  async function applyApprovalMode(
    entry: SessionEntry,
    mode: ApprovalMode,
    persist: boolean,
    originatorClientId?: string,
    planMode?: boolean,
    suppressEvents = false,
  ): Promise<{
    sessionId: string;
    mode: ApprovalMode;
    previous: ApprovalMode;
    persisted: boolean;
    planExecutionMode?: ApprovalMode;
  }> {
    if (persist && !persistApprovalMode) {
      throw new Error(
        'setSessionApprovalMode called with `persist: true` but no ' +
          '`persistApprovalMode` callback wired in BridgeOptions. ' +
          'runQwenServe wires the production callback; direct embeds ' +
          'and tests must opt in or omit `persist`.',
      );
    }

    const approvalWork = entry.approvalModeQueue.then(async () => {
      entry.approvalModeRoundtripInFlight = true;
      let succeeded = false;
      let cause: unknown;
      statusCache.invalidate(entry.events, 'context');
      let modeRequest:
        | Promise<{
            current: string;
            previous: string;
            planExecutionMode?: string;
          }>
        | undefined;
      try {
        modeRequest = requestChild(
          entry.connection,
          SERVE_CONTROL_EXT_METHODS.sessionApprovalMode,
          {
            sessionId: entry.sessionId,
            mode,
            ...(planMode !== undefined ? { planMode } : {}),
          },
        );
        const response = await raceLongLived(
          withTimeout(
            modeRequest,
            initTimeoutMs,
            SERVE_CONTROL_EXT_METHODS.sessionApprovalMode,
          ),
          getTransportClosedReject(entry),
        );

        if (
          typeof response.current !== 'string' ||
          !KNOWN_APPROVAL_MODES.has(response.current)
        ) {
          throw new Error(
            `Agent returned unknown approval mode: ${JSON.stringify(response.current)}`,
          );
        }

        if (
          response.planExecutionMode !== undefined &&
          (response.planExecutionMode === 'plan' ||
            !KNOWN_APPROVAL_MODES.has(response.planExecutionMode))
        ) {
          throw new Error('Agent returned an invalid plan execution mode');
        }
        const planExecutionMode = (
          response.current === 'plan' ? response.planExecutionMode : undefined
        ) as ApprovalMode | undefined;

        let persisted = false;
        if (persist) {
          try {
            await withTimeout(
              persistApprovalMode?.(boundWorkspace, mode) ?? Promise.resolve(),
              PERSIST_TIMEOUT_MS,
              'persistApprovalMode',
            );
            persisted = persistApprovalMode !== undefined;
          } catch (err) {
            writeStderrLine(
              `setSessionApprovalMode: persist failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
        publishApprovalModeChanged(
          entry,
          {
            previous: response.previous,
            next: response.current,
            persisted,
            planExecutionMode,
          },
          originatorClientId,
        );
        // Approval mode stays session-scoped; persistence only updates the
        // workspace default used by future sessions. Notify the workspace via
        // `settings_changed` (mirroring `model.name` above) without mutating
        // sibling sessions' cached modes or emitting `approval_mode_changed`
        // onto peer buses.
        if (persisted) {
          broadcastWorkspaceEvent({
            type: 'settings_changed',
            data: {
              key: 'tools.approvalMode',
              value: mode,
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
        succeeded = true;
        return {
          sessionId: entry.sessionId,
          mode: response.current as ApprovalMode,
          previous: response.previous as ApprovalMode,
          persisted,
          ...(planExecutionMode ? { planExecutionMode } : {}),
        };
      } catch (error) {
        cause = error;
        throw error;
      } finally {
        statusCache.invalidate(entry.events, 'context');
        entry.approvalModeRoundtripInFlight = false;
        if (succeeded && !suppressEvents) {
          void reconcileAfterRoundtrip(entry, 'approvalMode');
        } else if (!succeeded) {
          approvalModeGuards.recordFailure(entry.sessionId, cause, modeRequest);
        }
      }
    });
    entry.approvalModeQueue = approvalWork.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await approvalWork;
    } catch (err) {
      const data = (err as { data?: unknown })?.data;
      if (
        data &&
        typeof data === 'object' &&
        'errorKind' in data &&
        (data as { errorKind?: unknown }).errorKind === 'trust_gate'
      ) {
        const rawMessage = (err as { message?: unknown })?.message;
        const message =
          typeof rawMessage === 'string'
            ? rawMessage
            : 'Trust-gate rejection from ACP child';
        throw new TrustGateError(message);
      }
      throw err;
    }
  }

  async function applyApprovalModeForAttach(
    entry: SessionEntry,
    mode: ApprovalMode,
    clientId: string,
  ): Promise<ApprovalMode> {
    try {
      const result = await applyApprovalMode(entry, mode, false, clientId);
      return result.previous;
    } catch (err) {
      await rollbackAttachRegistration(entry, clientId);
      throw err;
    }
  }

  async function rollbackApprovalModeForRejectedAttach(
    entry: SessionEntry,
    previous: ApprovalMode,
    clientId: string,
  ): Promise<void> {
    if (byId.get(entry.sessionId) !== entry) return;
    try {
      await applyApprovalMode(entry, previous, false, clientId);
    } catch (err) {
      writeStderrLine(
        `attach: failed to restore approval mode for session ${entry.sessionId}: ${extractErrorMessage(err)}`,
      );
    }
  }

  // Session teardown also cancels work that outlives an individual turn.
  const cancelPendingForSession = (sessionId: string) => {
    // Mediator first (it cancels each pending,
    // emits `permission_resolved`, writes audit, settles the
    // Promise), THEN clear the bridge's fast cap-check index.
    permissionMediator.forgetSession(sessionId);
    byId.get(sessionId)?.pendingPermissionIds.clear();
    byId.get(sessionId)?.pendingInteractions.clear();
  };

  /**
   * Lazy-init the per-session `transportClosedReject` promise that
   * `sendPrompt` / `setSessionModel` / `applyModelServiceId` race their
   * ACP calls against. ONE unavailable race is attached to the channel
   * over the session's lifetime (the first caller "wins" and creates
   * the promise; subsequent callers reuse it) — a per-call attach
   * would grow Node's listener list linearly with prompt count on
   * chatty sessions. The rejection message names the FIRST caller,
   * which can be misleading if a later method observes the failure;
   * the cost-benefit favors the single-listener invariant.
   */
  const getTransportClosedReject = (entry: SessionEntry): Promise<never> => {
    if (!entry.transportClosedReject) {
      entry.transportClosedReject = channelUnavailableReject(
        entry.channel,
        `mid-request (session ${entry.sessionId})`,
      );
    }
    return entry.transportClosedReject;
  };

  const resolveWorkspaceKey = (rawWorkspaceCwd: string): string => {
    // #7139: host-shaped Windows paths reach the in-container bridge via
    // clients and persisted registrations; the shared helper maps them to
    // the bind mount before the absolute-path check.
    const workspaceCwd =
      translateAndCheckAbsoluteWorkspacePath(rawWorkspaceCwd);
    if (workspaceCwd === null) {
      throw new Error(
        `workspaceCwd must be an absolute path; got "${rawWorkspaceCwd}"`,
      );
    }
    const workspaceKey =
      workspaceCwd === boundWorkspace
        ? boundWorkspace
        : canonicalizeWorkspace(workspaceCwd);
    if (workspaceKey !== boundWorkspace) {
      throw new WorkspaceMismatchError(boundWorkspace, workspaceKey);
    }
    return workspaceKey;
  };

  const isShardHealthy = (info: ChannelInfo): boolean =>
    channelUnavailableReason(info) === undefined &&
    !info.harness.retireWhenSessionsDrain &&
    !info.harness.emptyReapPending &&
    info.unsettledAbandonedRestores.size === 0 &&
    info.unsettledAbandonedNewSessions.size === 0;

  const shardBroadcastContext = () =>
    createShardBroadcastContext<ChannelInfo>({
      boundWorkspace,
      liveChannels: liveChannelInfos,
      withWorkspaceControl: harness.withWorkspaceControl,
      closedReject: getChannelClosedReject,
      trackReload: trackApprovalModeReload,
      onWarning: writeStderrLine,
      retire: (info) =>
        harness.killChannelWithLog(info.harness, 'change not acknowledged'),
    });

  function refreshSiblingShardModelPreferences(
    origin: ChannelInfo | undefined,
  ): Promise<void> {
    if (!shardingEnabled) return Promise.resolve();
    const targets = liveChannelInfos().filter(
      (info) => info !== origin && !info.harness.isDying,
    );
    if (targets.length === 0) return Promise.resolve();
    const ctx = shardBroadcastContext();
    return Promise.allSettled(
      targets.map((info) =>
        ctx.withWorkspaceControl(
          info.harness,
          () =>
            ctx.invokeChannel(
              info,
              SERVE_CONTROL_EXT_METHODS.workspaceReload,
              { cwd: boundWorkspace, modelPreferencesOnly: true },
              initTimeoutMs,
            ),
          true,
          false,
        ),
      ),
    )
      .then((outcomes) => {
        outcomes.forEach((outcome, index) => {
          if (outcome.status === 'rejected') {
            ctx.onWarning(
              `qwen serve: reasoning model preference reload failed on ACP shard ${targets[index]?.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
            );
          }
        });
      })
      .catch(() => undefined);
  }

  const liveChannelInfo = (): ChannelInfo | undefined => {
    const current = currentChannelInfo();
    if (current && !current.harness.isDying) {
      if (!shardingEnabled || isShardHealthy(current)) return current;
      return liveChannelInfos().find(isShardHealthy) ?? current;
    }
    if (!shardingEnabled) return undefined;
    const live = liveChannelInfos();
    return live.find(isShardHealthy) ?? live[0];
  };

  const channelInfoForEntry = (
    entry: SessionEntry,
  ): ChannelInfo | undefined => {
    if (currentChannelInfo()?.channel === entry.channel)
      return currentChannelInfo();
    for (const info of channelInfos()) {
      if (info.channel === entry.channel) return info;
    }
    return undefined;
  };

  function finishStartupEventSuppression(
    entry: SessionEntry,
    bufferedEvents: 'publish' | 'discard',
  ): void {
    if (!entry.events.isPublishSuppressed) return;
    entry.events.setPublishSuppressed(false);
    const client = channelInfoForEntry(entry)?.client;
    if (bufferedEvents === 'publish') {
      client?.drainEarlyEvents(entry.sessionId, entry);
    } else {
      client?.discardEarlyEvents(entry.sessionId);
    }
  }

  const assertAttachableSessionEntry = (
    sessionId: string,
    entry: SessionEntry,
  ): void => {
    assertRuntimeNotStopping();
    if (byId.get(sessionId) !== entry) {
      throw new SessionNotFoundError(
        sessionId,
        'The session channel is unavailable; retry after teardown completes',
      );
    }
    if (isClosingOrAuthorizingClose(entry)) {
      throw new SessionNotFoundError(
        sessionId,
        'The session is closing; retry after close completes',
        'session_closing',
      );
    }
    const owner = channelInfoForEntry(entry);
    if (!owner || owner.harness.isDying) {
      throw new SessionNotFoundError(
        sessionId,
        'The session channel is unavailable; retry after teardown completes',
      );
    }
  };

  const assertLivePromptEntry = (
    sessionId: string,
    entry: SessionEntry,
  ): ChannelInfo => {
    assertRuntimeNotStopping();
    const info = channelInfoForEntry(entry);
    if (byId.get(sessionId) !== entry || !info || info.harness.isDying) {
      throw new SessionNotFoundError(sessionId);
    }
    return info;
  };

  const getChannelClosedReject = (info: ChannelInfo): Promise<never> => {
    if (!info.harness.statusClosedReject) {
      info.harness.statusClosedReject = channelUnavailableReject(
        info.channel,
        'mid-request (workspace status)',
      );
    }
    return info.harness.statusClosedReject;
  };

  const cacheWorkspaceMcpDetails = async (
    info: ChannelInfo,
    status: { servers?: unknown },
  ): Promise<void> => {
    if (!Array.isArray(status.servers)) return;
    const serverNames = status.servers.flatMap((server) =>
      isRecord(server) &&
      typeof server['name'] === 'string' &&
      server['mcpStatus'] === 'connected' &&
      // Bundled rows can be projected from the shared pool for diagnostics
      // only; they are absent from the workspace Config, so prefetching
      // tools/resources would just cache "not configured" errors.
      server['configOrigin'] !== 'bundled'
        ? [server['name']]
        : [],
    );
    const cacheDetail = async <M extends keyof DaemonToChildRequests>(
      serverName: string,
      method: M,
      cache: Map<string, ResultOf<DaemonToChildRequests, M>>,
    ): Promise<void> => {
      try {
        const result = await withTimeout(
          raceLongLived(
            requestChild(info.connection, method, {
              serverName,
              cwd: boundWorkspace,
            } as ParamsOf<DaemonToChildRequests, M>),
            getChannelClosedReject(info),
          ),
          initTimeoutMs,
          method,
        );
        cache.set(serverName, result);
      } catch (error) {
        await harness.retireChannelOnTimeout(
          info.harness,
          error,
          `workspace MCP detail timeout for ${serverName}`,
        );
        // The base MCP status remains useful when one detail query fails.
      }
    };
    await Promise.all(
      serverNames.flatMap((serverName) => [
        cacheDetail(
          serverName,
          SERVE_STATUS_EXT_METHODS.workspaceMcpTools,
          workspaceMcpToolsCache,
        ),
        cacheDetail(
          serverName,
          SERVE_STATUS_EXT_METHODS.workspaceMcpResources,
          workspaceMcpResourcesCache,
        ),
      ]),
    );
  };

  const mergeManagedWorkspaceMcpStatus = (
    serverNames: ReadonlySet<string>,
    previous: ServeWorkspaceMcpStatus | undefined,
    current: ServeWorkspaceMcpStatus,
  ): ServeWorkspaceMcpStatus => {
    if (
      Array.isArray(current.servers) &&
      previous?.discoveryState === 'completed' &&
      previous.runtimeEpoch === current.runtimeEpoch &&
      current.discoveryState === 'not_started'
    ) {
      if (current.servers.length === 0) {
        return {
          ...previous,
          runtimeEpoch: current.runtimeEpoch,
          source: current.source,
        };
      }
      const currentServers = new Map(
        current.servers.map((server) => [server.name, server]),
      );
      const previousNames = new Set(
        previous.servers.map((server) => server.name),
      );
      const servers = previous.servers.map((server) =>
        serverNames.has(server.name)
          ? (currentServers.get(server.name) ?? server)
          : server,
      );
      for (const server of current.servers) {
        if (serverNames.has(server.name) && !previousNames.has(server.name)) {
          servers.push(server);
        }
      }
      return {
        ...previous,
        runtimeEpoch: current.runtimeEpoch,
        source: current.source,
        discoveryState: 'completed',
        servers,
      };
    }
    return current;
  };

  const requestWorkspaceStatus = async <M extends keyof DaemonToChildRequests>(
    method: M,
    idle: () => ResultOf<DaemonToChildRequests, M>,
    params?: Omit<ParamsOf<DaemonToChildRequests, M>, 'cwd'>,
    managedServerNames?: ReadonlySet<string>,
  ): Promise<ResultOf<DaemonToChildRequests, M>> => {
    const info = liveChannelInfo();
    if (!info) {
      if (
        method === SERVE_STATUS_EXT_METHODS.workspaceMcp &&
        workspaceMcpStatusCache
      ) {
        return {
          ...workspaceMcpStatusCache,
          source: 'cache',
        } as ResultOf<DaemonToChildRequests, M>;
      }
      return idle();
    }
    const requestRuntimeEpoch = info.harness.runtimeEpoch;
    return await withWorkspaceStatusRead(info, async () => {
      let response: unknown = await withTimeout(
        raceLongLived(
          requestChild(info.connection, method, {
            ...params,
            cwd: boundWorkspace,
          } as ParamsOf<DaemonToChildRequests, M>),
          getChannelClosedReject(info),
        ),
        initTimeoutMs,
        method,
      );
      if (
        isRecord(response) &&
        (method === SERVE_STATUS_EXT_METHODS.workspaceSkills ||
          method === SERVE_STATUS_EXT_METHODS.workspaceMcp ||
          method === SERVE_STATUS_EXT_METHODS.workspaceMcpTools ||
          method === SERVE_STATUS_EXT_METHODS.workspaceMcpResources)
      ) {
        response = {
          ...response,
          runtimeEpoch: requestRuntimeEpoch,
          ...(method === SERVE_STATUS_EXT_METHODS.workspaceMcp
            ? { source: 'live' }
            : {}),
        };
      }
      if (method === SERVE_STATUS_EXT_METHODS.workspaceMcp) {
        const rawStatus = response as ServeWorkspaceMcpStatus;
        if (!Array.isArray(rawStatus.servers)) {
          return response as ResultOf<DaemonToChildRequests, M>;
        }
        const rawServers = rawStatus.servers;
        const effectiveManagedServerNames = new Set([
          ...info.workspaceMcpAuthenticationServerNames,
          ...(managedServerNames ?? []),
        ]);
        if (effectiveManagedServerNames.size > 0) {
          response = mergeManagedWorkspaceMcpStatus(
            effectiveManagedServerNames,
            workspaceMcpStatusCache,
            rawStatus,
          );
        }
        const status = response as {
          discoveryState?: unknown;
          servers?: unknown;
          errors?: unknown;
        };
        if (status.discoveryState === 'completed') {
          await cacheWorkspaceMcpDetails(
            info,
            effectiveManagedServerNames.size > 0
              ? {
                  servers: rawServers.filter((server) =>
                    effectiveManagedServerNames.has(server.name),
                  ),
                }
              : status,
          );
        }
        if (
          info.workspaceMcpDiscoveryInFlight &&
          (status.discoveryState === 'completed' ||
            (Array.isArray(status.errors) && status.errors.length > 0))
        ) {
          finishWorkspaceMcpDiscovery(info);
        }
        if (status.discoveryState === 'completed') {
          info.workspaceMcpDiscoveryRequested = true;
        } else if (status.discoveryState === 'in_progress') {
          info.workspaceMcpDiscoveryRequested = true;
        } else if (Array.isArray(status.errors) && status.errors.length > 0) {
          info.workspaceMcpDiscoveryRequested = false;
        }
        await reconcileCompletedMcpAuthentications(
          shardingEnabled ? shardBroadcastContext() : undefined,
          info,
          rawServers,
          initTimeoutMs,
        );
        workspaceMcpStatusCache = response as ServeWorkspaceMcpStatus;
      }
      return response as ResultOf<DaemonToChildRequests, M>;
    });
  };

  const expireWorkspaceMcpAuthentication = async (
    info: ChannelInfo,
    serverName: string,
    timer: NodeJS.Timeout,
  ): Promise<void> => {
    if (
      info.harness.isDying ||
      liveChannelInfo() !== info ||
      info.workspaceMcpAuthenticationTimers.get(serverName) !== timer
    ) {
      return;
    }
    try {
      await requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceMcp,
        () => createIdleWorkspaceMcpStatus(boundWorkspace),
        {},
        new Set([serverName]),
      );
    } catch {
      // Failure to observe completion is not proof that uncancellable auth
      // work stopped. Retiring its owning channel is the safe drain.
    }
    if (
      info.harness.isDying ||
      liveChannelInfo() !== info ||
      info.workspaceMcpAuthenticationTimers.get(serverName) !== timer ||
      !info.workspaceMcpAuthenticationServerNames.has(serverName)
    ) {
      return;
    }
    await harness.retireChannelAfterSessionsDrain(
      info.harness,
      `workspace MCP authentication timeout for ${serverName}`,
    );
  };

  const { refreshChildResource, getChildResourceSnapshot, legacyWorkers } =
    createChannelResourceTracker({
      sessions: (info) =>
        new Map(
          [...info.sessionIds].flatMap((id) => {
            const entry = byId.get(id);
            return entry?.channel === info.channel
              ? [[id, entry] as const]
              : [];
          }),
        ),
      boundWorkspace,
      initTimeoutMs,
      liveChannelInfos,
      primaryChannel: () => harness.current,
      getChannelClosedReject,
      withWorkspaceStatusRead,
      onDebugLine: teeServeDebugLine,
    });

  // The last sessionless language change on a paired Bridge. A Legacy child
  // re-reads the persisted settings when it starts; a Managed channel that
  // starts later is sent this before its first session request instead.
  let rememberedUserLanguage: UserLanguageParams | undefined;
  const sendUserLanguage = (
    info: ChannelInfo,
    params: UserLanguageParams,
  ): Promise<UserLanguageResult> => {
    const response = statusCache.withChannelContextMutation(info, () =>
      withTimeout(
        raceLongLived(
          requestChild(
            info.connection,
            SERVE_CONTROL_EXT_METHODS.userLanguage,
            {
              language: params.language,
              syncOutputLanguage: params.syncOutputLanguage,
              ...(params.scope ? { scope: params.scope } : {}),
              ...(params.outputOnly ? { outputOnly: true } : {}),
            },
          ),
          getChannelClosedReject(info),
        ),
        initTimeoutMs,
        SERVE_CONTROL_EXT_METHODS.userLanguage,
      ),
    );
    info.userLanguageDelivery = response.then(
      () => undefined,
      () => undefined,
    );
    return response;
  };
  /** Best-effort: a failure is logged and never blocks the session. */
  const deliverRememberedUserLanguage = async (
    info: ChannelInfo,
  ): Promise<void> => {
    const params = rememberedUserLanguage;
    if (info.harness.executionEngine !== 'managed' || params === undefined) {
      return;
    }
    if (info.userLanguageDelivery === undefined) {
      void sendUserLanguage(info, params).catch((err: unknown) => {
        writeStderrLine(
          `qwen serve: could not send the user language to Managed ACP channel ${info.id}: ${extractErrorMessage(err)}`,
        );
      });
    }
    await info.userLanguageDelivery;
  };

  const {
    requestSessionStatus,
    requestSessionSources,
    resolveSessionSourcesEntry,
  } = statusCache;

  type UiState = ui.GeneratedUiStateRequests;
  const requestGeneratedUiState = async <M extends keyof UiState>(
    sessionId: string,
    method: M,
    params: Omit<ParamsOf<UiState, M>, 'sessionId'>,
    clientId: string,
  ): Promise<Exclude<ResultOf<UiState, M>, ui.GeneratedUiStateFailure>> => {
    const entry = byId.get(sessionId);
    if (!entry) throw new SessionNotFoundError(sessionId);
    if (!resolveTrustedClientId(entry, clientId))
      throw new Error('A session-bound client id is required');
    if (entry.closing) throw new SessionNotFoundError(sessionId);
    assertSessionResetNotPending(sessionId);
    const result = await requestSessionStatus(sessionId, method, params);
    const { stateError } = result as Partial<ui.GeneratedUiStateFailure>;
    if (stateError)
      throw new GeneratedUiStateError(stateError.code, stateError.message);
    return result as Exclude<typeof result, ui.GeneratedUiStateFailure>;
  };

  const notifyAgentSessionClose = async (
    entry: SessionEntry,
    ci: ChannelInfo | undefined,
    label: 'closeSession' | 'killSession',
    opts?: {
      throwOnFailure?: boolean;
      requireFlush?: boolean;
      onlyIfUnheld?: boolean;
      skipTitleReanchor?: boolean;
      timeoutMs?: number;
      receiptTimeoutMs?: number;
      retirement?: SessionRetirementIdentity;
      cancelReason?: 'user';
    },
  ): Promise<'closed' | 'active' | 'unknown'> => {
    if (!ci || ci.channel !== entry.channel) {
      if (opts?.throwOnFailure === true) {
        writeStderrLine(
          `qwen serve: ${label} ACP session close channel unavailable ` +
            `for session ${JSON.stringify(entry.sessionId)}; agent close skipped`,
        );
        throw new Error(
          `ACP session close channel unavailable for ${entry.sessionId}`,
        );
      }
      return 'unknown';
    }
    try {
      const closeRequest = requestChild(
        entry.connection,
        SERVE_CONTROL_EXT_METHODS.sessionClose,
        {
          sessionId: entry.sessionId,
          drainTimeoutMs: sessionCloseDrainBudgetMs(
            opts?.timeoutMs ?? initTimeoutMs,
          ),
          ...(opts?.requireFlush === true ? { requireFlush: true } : {}),
          ...(opts?.onlyIfUnheld === true
            ? { [ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM]: true }
            : {}),
          ...(opts?.skipTitleReanchor ? { skipTitleReanchor: true } : {}),
          ...(opts?.cancelReason ? { cancelReason: opts.cancelReason } : {}),
          ...(opts?.retirement
            ? { retirementOperationId: opts.retirement.operationId }
            : {}),
        },
      );
      const receiptTimeoutMs = opts?.receiptTimeoutMs ?? opts?.timeoutMs;
      const observedCloseRequest = receiptTimeoutMs
        ? withTimeout(closeRequest, receiptTimeoutMs, label)
        : closeRequest;
      const response = await raceLongLived(
        opts?.throwOnFailure === true
          ? observedCloseRequest
          : withTimeout(
              observedCloseRequest,
              initTimeoutMs,
              SERVE_CONTROL_EXT_METHODS.sessionClose,
            ),
        getTransportClosedReject(entry),
      );
      if (
        opts?.retirement &&
        (response.sessionId !== entry.sessionId ||
          response.retirementOperationId !== opts.retirement.operationId ||
          typeof response.closed !== 'boolean')
      )
        throw new Error('Missing native retirement acknowledgement');
      if (
        opts?.retirement &&
        response.closed === false &&
        response.retirementUnavailable === true
      )
        throw new SessionRetirementError(
          'session_retire_unavailable',
          'The native session cannot provide a strict recorder receipt',
          opts.retirement,
        );
      if (response.closed === true) return 'closed';
      // The child can acquire a hold after the last idle heartbeat.
      return response.closed === false &&
        Array.isArray(response.holds) &&
        response.holds.length > 0
        ? 'active'
        : 'unknown';
    } catch (err) {
      // The child's close refusal crosses the ACP wire as a JSON-RPC
      // error record (plain object with `code`/`message`), not an `Error`
      // instance — `String()` would collapse it to `[object Object]`.
      writeStderrLine(
        `qwen serve: ${label} ACP session close notification failed ` +
          `for session ${JSON.stringify(entry.sessionId)}: ${extractErrorMessage(
            err,
          )}`,
      );
      if (opts?.throwOnFailure === true) {
        throw err;
      }
      return 'unknown';
    }
  };

  /**
   * Fan-out an event to every live session bus. Workspace-scoped mutation
   * events (`tool_toggled`, `workspace_initialized`, `mcp_server_restart*`,
   * `settings_changed`) call this.
   *
   * Kept as a local closure rather than a member method because call
   * sites within the bridge implementation run inside the factory
   * scope where `this` is not yet the proxy.
   */
  const broadcastWorkspaceEvent = (
    envelope: Omit<BridgeEvent, 'id' | 'v'>,
  ): void => {
    const sessions = Array.from(byId.values());
    let successCount = 0;
    let failureCount = 0;
    for (const entry of sessions) {
      try {
        const published = entry.events.publish(envelope);
        if (published === undefined) {
          failureCount += 1;
          teeServeDebugLine(
            `broadcastWorkspaceEvent: publish on session ${entry.sessionId} no-op (bus closed or unserializable)`,
          );
        } else {
          successCount += 1;
        }
      } catch (err) {
        failureCount += 1;
        const detail =
          `broadcastWorkspaceEvent: bus publish failed for session ` +
          `${JSON.stringify(entry.sessionId)} (type=${envelope.type}): ` +
          `${err instanceof Error ? err.message : String(err)}`;
        if (shuttingDown) {
          teeServeDebugLine(detail);
        } else {
          writeStderrLine(`qwen serve: ${detail}`);
        }
      }
    }
    if (sessions.length > 0 && successCount === 0 && !shuttingDown) {
      writeStderrLine(
        `qwen serve: broadcastWorkspaceEvent type=${envelope.type} dropped on ALL ${failureCount} session bus(es); SSE subscribers will miss this event (GET fallback still authoritative)`,
      );
    }
  };

  const createSessionEventBus = (sessionId: string): EventBus =>
    buildSessionEventBus({
      sessionId,
      eventRingSize,
      eventRingMaxBytes,
      compactedReplayMaxBytes,
      maxJournalEvents,
      maxJournalBytes,
      journalGrowthPolicy,
      collectSessionLimits: () =>
        journalGrowthSessionLimits
          ? [...journalGrowthSessionLimits()]
          : journalSessionLimits(),
      isSessionAccounted: () =>
        byId.has(sessionId) || pendingRestoreEvents.has(sessionId),
      teeServeDebugLine,
      onPublish: (event, bus) => statusCache.onEvent(bus, event),
      onClose: (bus) => statusCache.delete(bus),
      onLastSubscriberRemoved: (bus) => {
        if (shuttingDown) return;
        const entry = byId.get(sessionId);
        if (!entry || entry.events !== bus) return;
        entry.lastSubscriberLeftAt = Date.now();
        if (isClosingOrAuthorizingClose(entry)) return;
        void promptSettledClose.finishIdleDetach(
          entry,
          'last_subscriber_disconnected',
          entry.clientIds.size === 0,
        );
        rearmPromptSettledClose(entry);
      },
    });

  // §2.3 publish helpers — centralise cache + generation + bus publish so
  // every `model_switched` / `approval_mode_changed` site stays atomic.

  const publishModelSwitched = (
    entry: SessionEntry,
    modelId: string,
    originatorClientId: string | undefined,
    subscriptionSignedOut?: boolean,
    opts?: { reconciled?: boolean },
  ): void => {
    const previousModelId = entry.currentModelId;
    if (previousModelId === modelId && !subscriptionSignedOut) return;
    entry.currentModelId = modelId;
    entry.modelPublishGeneration++;
    // `EventBus.publish` never throws (a closed bus is a return-undefined
    // no-op); per its documented contract we don't wrap it — a try/catch
    // here would be dead code for "bus closed" and would mislabel a real
    // programming error (e.g. a `TypeError`) as a benign bus-closed swallow.
    entry.events.publish({
      type: 'model_switched',
      ...(entry.activePromptId ? { promptId: entry.activePromptId } : {}),
      data: buildModelSwitchedEventData({
        sessionId: entry.sessionId,
        modelId,
        previousModelId,
        modelsState: entry.advertisedModels,
        initialSelection: !entry.hasAdmittedPrompt,
        reconciled: opts?.reconciled,
        subscriptionSignedOut,
      }),
      ...(originatorClientId ? { originatorClientId } : {}),
    });
  };

  const syncRestoreStateApprovalMode = (
    entry: SessionEntry,
    mode: string,
    planExecutionMode: string | undefined,
  ): void => {
    const state = entry.restoreState;
    if (!state) return;
    if (state.modes) {
      state.modes = { ...state.modes, currentModeId: mode };
      const metadata: Record<string, unknown> = { ...state.modes._meta };
      delete metadata['planExecutionMode'];
      if (planExecutionMode) {
        metadata['planExecutionMode'] = planExecutionMode;
      }
      if (Object.keys(metadata).length > 0) {
        state.modes._meta = metadata;
      } else {
        delete state.modes._meta;
      }
    }
    if (Array.isArray(state.configOptions)) {
      state.configOptions = state.configOptions.map((option) =>
        option.id === 'mode' && option.type === 'select'
          ? { ...option, currentValue: mode }
          : option,
      );
    }
  };

  const publishApprovalModeChanged = (
    entry: SessionEntry,
    payload: {
      previous: string;
      next: string;
      persisted: boolean;
      planExecutionMode?: string;
    },
    originatorClientId: string | undefined,
  ): void => {
    entry.currentApprovalMode = payload.next;
    if (payload.next === 'plan') {
      permissionMediator.cancelDesktopProjectApprovalsForSession?.(
        entry.sessionId,
      );
    }
    entry.planExecutionMode =
      payload.next === 'plan' ? payload.planExecutionMode : undefined;
    syncRestoreStateApprovalMode(entry, payload.next, entry.planExecutionMode);
    entry.approvalModePublishGeneration++;
    approvalModeGuards.recordMode(
      entry.sessionId,
      payload.next,
      entry.planExecutionMode,
    );
    // See `publishModelSwitched`: `publish()` never throws, so no wrapper.
    entry.events.publish({
      type: 'approval_mode_changed',
      ...(entry.activePromptId ? { promptId: entry.activePromptId } : {}),
      data: {
        sessionId: entry.sessionId,
        previous: payload.previous,
        next: payload.next,
        persisted: payload.persisted,
        ...(entry.planExecutionMode
          ? { planExecutionMode: entry.planExecutionMode }
          : {}),
      },
      ...(originatorClientId ? { originatorClientId } : {}),
    });
  };

  // §2.2 post-roundtrip reconciliation — after a bridge-driven model or
  // approval-mode change settles, re-read the agent's actual state and
  // emit a corrective event if it drifted from the cached value.
  const reconcileAfterRoundtrip = async (
    entry: SessionEntry,
    target: 'model' | 'approvalMode',
  ): Promise<void> => {
    const flagKey =
      target === 'model'
        ? 'modelReconciliationInFlight'
        : 'approvalModeReconciliationInFlight';
    const genOf = () =>
      target === 'model'
        ? entry.modelPublishGeneration
        : entry.approvalModePublishGeneration;
    if (entry[flagKey]) return;
    entry[flagKey] = true;
    const genBefore = genOf();
    // Set when a newer change published while our status read was in
    // flight; we re-run once after releasing the guard (see `finally`).
    let rerun = false;
    try {
      const status = await requestSessionStatus(
        entry.sessionId,
        SERVE_STATUS_EXT_METHODS.sessionContext,
        {},
      );
      if (genOf() !== genBefore) {
        // A newer change published during our RPC; its own
        // `reconcileAfterRoundtrip` bailed on the in-flight guard above,
        // so without a re-run the latest change would never be
        // reconciled. Skip this (now-stale) read and re-run once. The
        // re-run is gated on this generation-change signal — NOT on a
        // bare `genOf() !== genBefore` at `finally` time — because a
        // corrective publish below bumps the generation itself and would
        // otherwise self-trigger an unbounded reconcile loop.
        rerun = true;
        writeStderrLine(
          `[reconcile] session=${entry.sessionId} target=${target} action=skipped reason=generation_changed genBefore=${genBefore} genAfter=${genOf()}`,
        );
        return;
      }

      // A model switch can move the effective effort: refresh the cache.
      rememberAdvertisedSessionState(entry, status?.state);

      if (target === 'model') {
        const actual = (
          status?.state?.models as { currentModelId?: string } | undefined
        )?.currentModelId;
        if (
          typeof actual === 'string' &&
          actual &&
          actual !== entry.currentModelId
        ) {
          writeStderrLine(
            `[reconcile] session=${entry.sessionId} target=model action=corrected cached=${entry.currentModelId ?? '<unset>'} actual=${actual}`,
          );
          publishModelSwitched(entry, actual, undefined, undefined, {
            reconciled: true,
          });
        }
      } else {
        const modes = status?.state?.modes as
          | { currentModeId?: string; _meta?: Record<string, unknown> | null }
          | undefined;
        const actual = modes?.currentModeId;
        const selected = modes?._meta?.['planExecutionMode'];
        const planExecutionMode =
          actual === 'plan' &&
          typeof selected === 'string' &&
          selected !== 'plan' &&
          KNOWN_APPROVAL_MODES.has(selected)
            ? selected
            : undefined;
        // Same enum backstop as the demux path (`handleInSessionModeUpdate`):
        // `actual` is an agent-supplied id typed `unknown`, and the SDK's
        // `isApprovalModeChangedData` is a structural check (deliberately
        // forward-compatible with a future 5th mode), NOT an enum gate. An
        // unknown id here would fan out to every SSE client and land in the
        // reducer's `state.approvalMode`, so drop it before publishing.
        if (actual && !KNOWN_APPROVAL_MODES.has(actual)) {
          writeStderrLine(
            `[reconcile] session=${entry.sessionId} target=approvalMode action=dropped reason=unknown_mode mode=${actual}`,
          );
        } else if (
          actual &&
          (actual !== entry.currentApprovalMode ||
            planExecutionMode !== entry.planExecutionMode)
        ) {
          writeStderrLine(
            `[reconcile] session=${entry.sessionId} target=approvalMode action=corrected cached=${entry.currentApprovalMode ?? '<unset>'} actual=${actual}`,
          );
          publishApprovalModeChanged(
            entry,
            {
              previous: entry.currentApprovalMode ?? 'default',
              next: actual,
              persisted: false,
              planExecutionMode,
            },
            undefined,
          );
        }
      }
    } catch (err) {
      // The status read failed — drift can be neither confirmed nor
      // corrected. Keep the signal in the operator log rather than
      // emitting a bus event no client can decode: `reconciliation_failed`
      // is not a known SDK event type, so `asKnownDaemonEvent` drops it
      // and the reducer never sees it. Long-lived SSE connections that
      // never disconnect will hold their last-seen state until the next
      // successful roundtrip triggers another reconcile; reconnecting
      // clients get a fresh `session_snapshot` on attach.
      writeStderrLine(
        `[reconcile] session=${entry.sessionId} target=${target} action=failed error=${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      entry[flagKey] = false;
      if (rerun) void reconcileAfterRoundtrip(entry, target);
    }
  };

  const createSessionEntry = (
    ci: ChannelInfo,
    sessionId: string,
    workspaceCwd: string,
    events = entryBus(sessionId, pendingRestoreEvents, createSessionEventBus),
    options: {
      drainEarlyEvents?: boolean;
      lifecycleReason?: string;
      lastUserPromptAt?: string;
      recencyAt?: string;
      effectiveCwd?: string;
      parentSessionId?: string;
      sourceType?: string;
      sourceId?: string;
      worktree?: BridgeSpawnRequest['worktree'];
      branch?: BridgeSpawnRequest['branch'];
      baseCommit?: string;
      freshZeroTurn?: boolean;
      suppressEvents?: boolean;
    } = {},
  ): SessionEntry => {
    if (options.suppressEvents) events.setPublishSuppressed(true);
    const childSnapshot = ci.harness.activeWork?.snapshot;
    const reportedChildHolds = childSnapshot?.sessions.get(sessionId);
    const createdAt = new Date().toISOString();
    const recencyAt = resolveInitialSessionRecencyAt(
      workspaceCwd,
      sessionId,
      createdAt,
      opts.artifactSnapshotRuntimeBaseDir,
      {
        executionEngine: ci.harness.executionEngine,
        recencyAt: options.recencyAt,
        freshZeroTurn: options.freshZeroTurn,
        lifecycleReason: options.lifecycleReason,
        hostFs,
      },
    );
    const rawEntry: SessionEntry = {
      sessionId,
      workspaceCwd,
      effectiveCwd: options.effectiveCwd ?? workspaceCwd,
      createdAt,
      ...(options.lastUserPromptAt !== undefined
        ? { lastUserPromptAt: options.lastUserPromptAt }
        : {}),
      ...(recencyAt !== undefined ? { recencyAt } : {}),
      ...(options.parentSessionId
        ? { parentSessionId: options.parentSessionId }
        : {}),
      ...(options.sourceType ? { sourceType: options.sourceType } : {}),
      ...(options.sourceId !== undefined ? { sourceId: options.sourceId } : {}),
      ...(options.worktree ? { worktree: options.worktree } : {}),
      ...(options.branch ? { branch: options.branch } : {}),
      ...(options.baseCommit ? { baseCommit: options.baseCommit } : {}),
      channel: ci.channel,
      connection: ci.connection,
      events,
      artifacts: new SessionArtifactStore({
        sessionId,
        workspaceCwd,
        allowWorkspaceArtifacts: hostFs,
        videoOutputCwd: () => entry.effectiveCwd,
        runtimeBaseDir: opts.artifactSnapshotRuntimeBaseDir,
        persistence: createSessionArtifactPersistence(ci.connection, sessionId),
        ...(opts.resolveWorktreeRoot !== undefined
          ? { worktreeRoot: opts.resolveWorktreeRoot }
          : {}),
        onCountChange: liveSummary.markChanged,
      }),
      artifactWorkspaceCwd: workspaceCwd,
      artifactWorkspaceReady: !isReservedStandaloneSessionSourceType(
        options.sourceType,
      ),
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      attachments: new SessionAttachmentStore(
        opts.sessionAttachmentsRoot,
        sessionId,
        opts.sessionAttachmentsFallbackRoot,
      ),
      recordingDegraded: false,
      closing: false,
      cwdChangeQueue: Promise.resolve(),
      cwdChangeEpoch: 0,
      promptQueue: Promise.resolve(),
      rewindTail: Promise.resolve(),
      pendingPromptCount: 0,
      hasAdmittedPrompt: options.freshZeroTurn !== true,
      cancelGeneration: 0,
      pendingAgentNotificationCount: 0,
      sideRequestCount: 0,
      checkoutSideRequestCount: 0,
      branchSourceCapacityHoldCount: 0,
      ...(hostFs && opts.promptLedger
        ? { promptLedger: opts.promptLedger }
        : {}),
      pendingPromptList: [],
      terminalTurnStatuses: new Map(),
      enrichedTerminalPromptIds: new Set(),
      rewindGeneration: 0,
      midTurnMessageQueue: [],
      settledMidTurnMessageIds: [],
      promotedMidTurnMessageIds: [],
      modelChangeQueue: Promise.resolve(),
      approvalModeQueue: Promise.resolve(),
      modelPublishGeneration: 0,
      approvalModePublishGeneration: 0,
      pendingPermissionIds: new Set(),
      pendingInteractions: liveSummary.createNotifyingMap(),
      clientIds: liveSummary.createCountMap(),
      clientLastSeenAt: new Map(),
      attachCount: 0,
      attachRefs: new Map(),
      spawnOwnerWantedKill: false,
      promptActive: false,
      childHolds: reportedChildHolds ?? null,
      childHoldsAt:
        childSnapshot && reportedChildHolds !== undefined
          ? childSnapshot.receivedAt
          : null,
      activeWorkCloseInFlight: false,
      activeWorkCloseFailures: 0,
      activeWorkCloseRetryAt: null,
      retryAllowed: false,
      promptSettledAt: null,
      promptSettledCloseTimer: undefined,
      // A restore or creation already in flight when the channel missed a
      // tightening change lands under the same fence as the sessions it found.
      ...(ci.workspaceChangeFence !== undefined
        ? { workspaceChangeFence: ci.workspaceChangeFence }
        : {}),
    };
    const entry = liveSummary.trackEntry(rawEntry);
    if (isReservedStandaloneSessionSourceType(options.sourceType)) {
      entry.prepareArtifactWorkspace = () =>
        prepareStandaloneArtifactWorkspace(entry);
    }
    if (hostFs) {
      void new SessionService(entry.workspaceCwd, {
        runtimeBaseDir: opts.artifactSnapshotRuntimeBaseDir,
      }).setLastUserPromptAt(entry.sessionId, undefined);
    }
    ci.sessionIds.add(entry.sessionId);
    byId.set(entry.sessionId, entry);
    sessionReaper.start();
    // A legitimate owner supersedes any abandoned-restore fence on this id.
    // The fence has no TTL by design, and it silently drops session updates,
    // guardrail events, and notifications — so leaving it standing would hand
    // this session a working id that never emits anything. Restore and
    // caller-supplied spawn paths transfer ownership before their ACP call;
    // this remains a defense for routes that only learn the id from the child.
    ci.client.clearAbandonedRestoreFence(entry.sessionId);
    touchActivity(entry);
    telemetry.metrics?.sessionLifecycle('spawn');
    emitSessionLifecycle({
      type: 'registered',
      sessionId: entry.sessionId,
      workspaceCwd: entry.workspaceCwd,
      reason: options.lifecycleReason ?? 'spawn',
    });
    if (options.drainEarlyEvents !== false) {
      // Drain any guardrail events that fired during this session's
      // `newSession` handler (before this entry registered) onto the
      // freshly-created EventBus. Idempotent on unknown sessionIds.
      ci.client.drainEarlyEvents(entry.sessionId, entry);
    }
    return entry;
  };

  async function persistSessionSource(
    entry: SessionEntry,
    daemonOwnedStandaloneCreation = false,
  ): Promise<boolean> {
    let reason = 'unknown';
    try {
      const acknowledgement = await raceLongLived(
        withTimeout(
          requestChild(
            entry.connection,
            SERVE_CONTROL_EXT_METHODS.sessionSource,
            {
              sessionId: entry.sessionId,
              sourceType: entry.sourceType!,
              sourceId: entry.sourceId,
              ...(daemonOwnedStandaloneCreation
                ? { [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true }
                : {}),
            },
          ),
          initTimeoutMs,
          'sessionSource',
        ),
        getTransportClosedReject(entry),
      );
      if (acknowledgement?.persisted === true) return true;
      reason =
        acknowledgement?.persisted !== false
          ? 'invalid_ack'
          : acknowledgement.reason === undefined
            ? 'negative_ack'
            : acknowledgement.reason === 'recording_unavailable' ||
                acknowledgement.reason === 'write_not_confirmed'
              ? acknowledgement.reason
              : 'unknown';
    } catch (err) {
      reason =
        err instanceof BridgeTimeoutError
          ? 'rpc_timeout'
          : err instanceof BridgeChannelClosedError
            ? 'transport_closed'
            : 'rpc_rejected';
    }
    const message = `qwen serve: source_persistence_failed sessionId=${entry.sessionId} reason=${reason} sourcePersisted=false`;
    try {
      opts.onDiagnosticLine?.(message, 'warn');
    } catch {
      /* Best effort. */
    }
    try {
      writeStderrLine(message);
    } catch {
      /* Best effort. */
    }
    return false;
  }

  async function applyRestoreSourceIfMissing(
    entry: SessionEntry,
    req: BridgeRestoreSessionRequest,
  ): Promise<boolean | undefined> {
    if (entry.sourceType !== undefined || req.sourceType === undefined) {
      return undefined;
    }
    entry.sourceType = req.sourceType;
    if (req.sourceId !== undefined) {
      entry.sourceId = req.sourceId;
    } else {
      delete entry.sourceId;
    }
    markSessionCatalogChanged();
    return await persistSessionSource(entry);
  }

  const prepareStandaloneArtifactWorkspace = async (
    entry: SessionEntry,
  ): Promise<void> => {
    if (!entry.artifactWorkspaceReady) {
      throw standaloneWorkingDirectoryMissingError();
    }
    if (entry.artifactWorkspacePreparation) {
      return entry.artifactWorkspacePreparation;
    }
    const owner = channelInfoForEntry(entry);
    if (!owner) throw standaloneWorkingDirectoryMissingError();
    const preparation = (async () => {
      const pending = entry.pendingArtifactRestore;
      if (pending) {
        delete entry.pendingArtifactRestore;
        try {
          await owner.client.ingestSessionUpdateArtifactsReady(
            entry,
            pending.replayUpdates,
          );
        } catch (error) {
          entry.pendingArtifactRestore = pending;
          throw error;
        }
      }
      await owner.client.drainDeferredSessionArtifacts(entry);
    })();
    entry.artifactWorkspacePreparation = preparation;
    try {
      await preparation;
    } finally {
      if (entry.artifactWorkspacePreparation === preparation) {
        entry.artifactWorkspacePreparation = undefined;
      }
    }
  };

  const publishArtifactChanges = (
    entry: SessionEntry,
    changes: SessionArtifactChange[],
    originatorClientId?: string,
    promptId?: string,
  ): void => {
    for (const change of changes) {
      entry.events.publish({
        type: 'artifact_changed',
        data: { sessionId: entry.sessionId, change },
        ...(originatorClientId ? { originatorClientId } : {}),
        ...(promptId ? { promptId } : {}),
      });
    }
  };

  const artifactReseedChanges = (
    before: readonly DaemonSessionArtifact[],
    after: readonly DaemonSessionArtifact[],
  ): SessionArtifactChange[] => {
    const beforeById = new Map(
      before.map((artifact) => [artifact.id, artifact]),
    );
    const afterById = new Map(after.map((artifact) => [artifact.id, artifact]));
    const changes: SessionArtifactChange[] = [];
    for (const artifact of before) {
      if (!afterById.has(artifact.id)) {
        changes.push({
          action: 'removed',
          artifactId: artifact.id,
          artifact,
          reason: 'eviction',
        });
      }
    }
    for (const artifact of after) {
      const previous = beforeById.get(artifact.id);
      if (!previous) {
        changes.push({
          action: 'created',
          artifactId: artifact.id,
          artifact,
        });
        continue;
      }
      if (!publicArtifactsEqual(previous, artifact)) {
        changes.push({
          action: 'updated',
          artifactId: artifact.id,
          artifact,
        });
      }
    }
    return changes;
  };

  const activeArtifactTurnId = (entry: SessionEntry): string | undefined => {
    const background = entry.promptActive ? undefined : entry.backgroundTurn;
    return background?.turnId ?? entry.activePromptId;
  };

  function createSessionArtifactPersistence(
    connection: ClientSideConnection,
    sessionId: string,
  ): SessionArtifactPersistence {
    return {
      recordEvent: async (payload) => {
        await requestChild(
          connection,
          SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist,
          { sessionId, kind: 'event', payload },
        );
      },
      recordSnapshot: async (payload) => {
        await requestChild(
          connection,
          SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist,
          { sessionId, kind: 'snapshot', payload },
        );
      },
    };
  }

  const parseGeneratedUiStatus = (
    value: unknown,
  ): BridgeSession['generatedUi'] => {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      !('version' in value) ||
      value.version !== 1 ||
      !('enabled' in value) ||
      typeof value.enabled !== 'boolean'
    )
      return undefined;
    const status: NonNullable<BridgeSession['generatedUi']> = {
      version: 1,
      enabled: value.enabled,
    };
    const reason = 'reason' in value ? value.reason : undefined;
    if (
      reason === 'setting-disabled' ||
      reason === 'unsupported-client' ||
      reason === 'unsupported-runtime' ||
      reason === 'workspace-untrusted' ||
      reason === 'provider-conflict' ||
      reason === 'assets-missing' ||
      reason === 'policy-disabled'
    )
      status.reason = reason;
    return status;
  };

  const setGeneratedUiStatus = (
    entry: SessionEntry,
    status: BridgeSession['generatedUi'],
  ): void => {
    entry.generatedUi = status;
    statusCache.invalidate(entry.events, 'context');
    if (!entry.restoreState) return;
    const { generatedUi: _previous, ...meta } = entry.restoreState._meta ?? {};
    entry.restoreState = {
      ...entry.restoreState,
      _meta: { ...meta, ...(status ? { generatedUi: status } : {}) },
    };
  };

  const refreshGeneratedUiStatus = async (
    entry: SessionEntry,
  ): Promise<void> => {
    if (!entry.generatedUiReceiptKnown) return;
    const generation = (entry.generatedUiRefreshGeneration ?? 0) + 1;
    entry.generatedUiRefreshGeneration = generation;
    setGeneratedUiStatus(entry, undefined);
    try {
      const response = await requestSessionStatus(
        entry.sessionId,
        SERVE_STATUS_EXT_METHODS.sessionContext,
        {},
        Math.min(initTimeoutMs, 5_000),
      );
      if (
        byId.get(entry.sessionId) !== entry ||
        entry.generatedUiRefreshGeneration !== generation ||
        response?.v !== STATUS_SCHEMA_VERSION ||
        response.sessionId !== entry.sessionId
      )
        return;
      const meta = response.state?.['_meta'];
      const status = parseGeneratedUiStatus(
        meta && typeof meta === 'object' && 'generatedUi' in meta
          ? meta.generatedUi
          : undefined,
      );
      setGeneratedUiStatus(entry, status);
    } catch {
      // Missing status support cannot revive the last enabled receipt.
    }
  };

  // A5: seed the snapshot caches from the agent's session-create response
  // (`newSession` / `loadSession` / `resumeSession` all return `models` +
  // `modes`). Without this the caches stay unset until the first change, so a
  // cold `?snapshot=1` attach to a session that never switched would return
  // `{ currentModelId: null, currentApprovalMode: null }` and the SDK reducer's
  // `!= null` guard would leave the client unseeded — defeating A5's primary
  // (initial-attach) use case. The agent's `currentModelId` is already the
  // advertised selector (legacy or opaque), matching what
  // `reconcileAfterRoundtrip` reads back, so seeding it keeps the comparison
  // format-stable. Mode ids pass the same `KNOWN_APPROVAL_MODES` backstop the
  // demux/reconcile paths use.
  const seedSnapshotCaches = (
    entry: SessionEntry,
    resp: {
      _meta?: Record<string, unknown> | null;
      models?: { currentModelId?: unknown } | null;
      modes?: {
        currentModeId?: unknown;
        _meta?: Record<string, unknown> | null;
      } | null;
    },
  ): void => {
    const generatedUi = parseGeneratedUiStatus(resp._meta?.['generatedUi']);
    if (generatedUi) {
      entry.generatedUiReceiptKnown = true;
      entry.generatedUi = generatedUi;
    }
    rememberAdvertisedSessionState(entry, resp);
    Object.assign(entry, extractAutomaticMemoryMeta(resp._meta));
    const model = resp.models?.currentModelId;
    if (typeof model === 'string' && model.length > 0) {
      entry.currentModelId = model;
    } else if (model != null) {
      writeStderrLine(
        `[seed] session=${entry.sessionId} target=model action=dropped value=${JSON.stringify(model)} reason=invalid_type`,
      );
    }
    const mode = resp.modes?.currentModeId;
    if (typeof mode === 'string' && KNOWN_APPROVAL_MODES.has(mode)) {
      entry.currentApprovalMode = mode;
      const selected = resp.modes?._meta?.['planExecutionMode'];
      entry.planExecutionMode =
        mode === 'plan' &&
        typeof selected === 'string' &&
        selected !== 'plan' &&
        KNOWN_APPROVAL_MODES.has(selected)
          ? selected
          : undefined;
      approvalModeGuards.recordMode(
        entry.sessionId,
        mode,
        entry.planExecutionMode,
      );
    } else if (mode != null) {
      approvalModeGuards.recordAbortedRoundtrip(entry.sessionId);
      writeStderrLine(
        `[seed] session=${entry.sessionId} target=approvalMode action=dropped value=${JSON.stringify(mode)} reason=${typeof mode !== 'string' ? 'invalid_type' : 'unknown_mode'}`,
      );
    }
  };

  const isAcpSessionResourceNotFound = (
    err: unknown,
    sessionId: string,
  ): boolean => {
    if (!err || typeof err !== 'object') return false;
    const maybe = err as {
      code?: unknown;
      data?: unknown;
      message?: unknown;
    };
    if (maybe.code !== -32002) return false;
    const expectedUri = `session:${sessionId}`;
    if (
      maybe.data &&
      typeof maybe.data === 'object' &&
      (maybe.data as { uri?: unknown }).uri === expectedUri
    ) {
      return true;
    }
    // Fallback for ACP servers that omit `data.uri` and embed the
    // URI in the human-readable message. Use exact equality on the
    // canonical "Resource not found: <uri>" form rather than
    // `includes(expectedUri)` — a substring match would cause a
    // sessionId of `"a"` to falsely match a message containing
    // `"session:abc"`.
    return (
      typeof maybe.message === 'string' &&
      maybe.message === `Resource not found: ${expectedUri}`
    );
  };

  const replayFieldsFor = (
    entry: Pick<
      SessionEntry,
      | 'events'
      | 'restoreReplayPartial'
      | 'restoreReplayError'
      | 'restoreHistoryHasMore'
      | 'restoreHistoryAnchorRecordId'
      | 'resumeFromZero'
      | 'activePromptId'
    >,
    action: 'load' | 'resume',
    liveReplayMode: 'full' | 'summary' = 'full',
    freshResume = false,
  ): Pick<
    BridgeRestoredSession,
    | 'compactedReplay'
    | 'liveJournal'
    | 'lifecycleReplay'
    | 'lifecycleReplayIncomplete'
    | 'lastEventId'
    | 'eventEpoch'
    | 'replayProjectionWatermark'
    | 'replayDegraded'
    | 'partial'
    | 'replayError'
    | 'historyHasMore'
    | 'historyAnchorRecordId'
  > => {
    const replayStatus =
      action === 'load' && entry.restoreReplayPartial === true
        ? {
            partial: true as const,
            ...(typeof entry.restoreReplayError === 'string'
              ? { replayError: entry.restoreReplayError }
              : {}),
          }
        : {};
    // Clients seed their reconnect cursor from `lastEventId`; the epoch
    // token must travel with it so a daemon restart between this response
    // and the first subscribe is detected (stale cursor + dead epoch).
    const eventEpoch = entry.events.epoch;
    const snapshot = entry.events.snapshotReplay(liveReplayMode);
    const resumeCursor = freshResume || entry.resumeFromZero ? 0 : undefined;
    if (!snapshot) {
      return {
        lastEventId: resumeCursor ?? entry.events.lastEventId,
        eventEpoch,
        ...replayStatus,
        ...(action === 'load' &&
        entry.restoreHistoryAnchorRecordId !== undefined
          ? { historyAnchorRecordId: entry.restoreHistoryAnchorRecordId }
          : {}),
      };
    }
    if (action === 'load') {
      const liveJournal = snapshot.liveJournal.map((event) => {
        if (
          !entry.activePromptId ||
          event.type !== 'history_truncated' ||
          !event.data ||
          typeof event.data !== 'object' ||
          (event.data as { scope?: unknown }).scope !== 'live_journal'
        ) {
          return event;
        }
        return { ...event, promptId: entry.activePromptId };
      });
      return {
        compactedReplay: snapshot.compactedTurns,
        liveJournal,
        lastEventId: snapshot.lastEventId,
        eventEpoch,
        ...replayStatus,
        ...(snapshot.replayProjectionWatermark !== undefined
          ? { replayProjectionWatermark: snapshot.replayProjectionWatermark }
          : {}),
        ...(snapshot.degraded ? { replayDegraded: true } : {}),
        ...(entry.restoreHistoryHasMore === true
          ? { historyHasMore: true }
          : {}),
        ...(entry.restoreHistoryAnchorRecordId !== undefined
          ? { historyAnchorRecordId: entry.restoreHistoryAnchorRecordId }
          : {}),
      };
    }
    const lastEventId = resumeCursor ?? snapshot.lastEventId;
    return { lastEventId, eventEpoch, ...replayStatus };
  };

  const restoredArtifactSnapshotFromState = (
    state: Pick<BridgeSessionState, 'artifactSnapshot'>,
  ): RebuiltSessionArtifactSnapshot | undefined => {
    const candidate = state.artifactSnapshot;
    const warnings: string[] = [];
    const snapshot = normalizeSnapshotPayload(candidate, warnings);
    if (!snapshot) return undefined;
    const snapshotWarnings =
      isRecord(candidate) && Array.isArray(candidate['warnings'])
        ? candidate['warnings']
            .filter(
              (warning): warning is string =>
                typeof warning === 'string' && warning.length <= 1000,
            )
            .slice(-500)
        : [];
    return {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId: snapshot.sessionId,
      sequence: snapshot.sequence,
      artifacts: snapshot.artifacts,
      ...(snapshot.markerArtifacts
        ? { markerArtifacts: snapshot.markerArtifacts }
        : {}),
      tombstonedIds: snapshot.tombstonedIds ?? [],
      stickyEphemeralIds: snapshot.stickyEphemeralIds ?? [],
      warnings: [...warnings, ...snapshotWarnings],
    };
  };

  const artifactSnapshotUnavailableReason = (
    state: Pick<BridgeSessionState, 'artifactSnapshotUnavailable'>,
  ): string | undefined => {
    const reason = state.artifactSnapshotUnavailable;
    return typeof reason === 'string' && reason ? reason : undefined;
  };

  const publicRestoreState = (
    state: BridgeSessionState,
  ): BridgeSessionState => {
    const {
      artifactSnapshot: _artifactSnapshot,
      artifactSnapshotUnavailable: _artifactSnapshotUnavailable,
      ...publicState
    } = state;
    return stripInternalAutomaticMemoryMeta(publicState);
  };

  async function withSessionReadControl<T>(
    sessionId: string,
    fn: (ci: ChannelInfo) => Promise<T>,
  ): Promise<T> {
    const entry = byId.get(sessionId);
    if (!entry) return withEnsuredWorkspaceControl(fn);
    const ci = assertLivePromptEntry(sessionId, entry);
    return harness.withWorkspaceControl(ci.harness, () => fn(ci));
  }

  async function requestSessionTranscriptPageViaChannel(
    req: BridgeSessionTranscriptPageRequest,
  ): Promise<BridgeSessionTranscriptPage> {
    try {
      const page: BridgeSessionTranscriptPage = await withSessionReadControl(
        req.sessionId,
        (info) =>
          withTimeout(
            raceLongLived(
              requestChild(
                info.connection,
                SERVE_STATUS_EXT_METHODS.sessionTranscript,
                { ...req, cwd: boundWorkspace },
              ),
              getChannelClosedReject(info),
            ),
            Math.max(initTimeoutMs, SESSION_TRANSCRIPT_TIMEOUT_MS),
            SERVE_STATUS_EXT_METHODS.sessionTranscript,
          ),
      );
      for (const event of page.events ?? []) {
        if (event.type === 'session_update') {
          event.data = withEffortInitialSelection(event.data, false);
        } else if (event.type === 'model_switched' && isRecord(event.data)) {
          // Unlike subscriptionSignedOut, only the daemon can set these flags.
          const {
            initialSelection: _initialSelection,
            reconciled: _reconciled,
            ...data
          } = event.data;
          event.data = data;
        }
      }
      return page;
    } catch (err) {
      if (isAcpSessionResourceNotFound(err, req.sessionId)) {
        throw new SessionNotFoundError(req.sessionId);
      }
      throw err;
    }
  }

  const requestSessionTranscriptPage = createTranscriptPageReader({
    lookup: (id) => byId.get(id),
    readLocal: readLocalTranscriptPage,
    viaChannel: requestSessionTranscriptPageViaChannel,
    timeoutMs: Math.max(initTimeoutMs, SESSION_TRANSCRIPT_TIMEOUT_MS),
  });

  async function requestSessionTurnIndexPage(
    req: BridgeSessionTurnIndexPageRequest,
  ): Promise<BridgeSessionTurnIndexPage> {
    try {
      return await withSessionReadControl(req.sessionId, (info) =>
        withTimeout(
          raceLongLived(
            requestChild(
              info.connection,
              SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
              { ...req, cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          Math.max(initTimeoutMs, SESSION_TRANSCRIPT_TIMEOUT_MS),
          SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
        ),
      );
    } catch (err) {
      if (isAcpSessionResourceNotFound(err, req.sessionId)) {
        throw new SessionNotFoundError(req.sessionId);
      }
      throw err;
    }
  }

  function entryMetadataFields(entry: SessionEntry) {
    return {
      ...(entry.generatedUi ? { generatedUi: entry.generatedUi } : {}),
      ...(entry.automaticMemory
        ? { automaticMemory: entry.automaticMemory }
        : {}),
      ...(entry.sourceType ? { sourceType: entry.sourceType } : {}),
      ...(entry.sourceId !== undefined ? { sourceId: entry.sourceId } : {}),
      ...(entry.displayName !== undefined
        ? { displayName: entry.displayName }
        : {}),
    };
  }

  async function refreshedReplayFieldsFor(
    entry: SessionEntry,
    historyPageSize: number,
    liveReplayMode: 'full' | 'summary',
  ): Promise<ReturnType<typeof replayFieldsFor>> {
    // Active turns need the live journal; persisted pages cannot replace it.
    // A pending permission/question lives only in the in-memory journal — it
    // is never persisted to the chat transcript — and the turns that park on
    // one without an RPC prompt (Goal and background-notification turns)
    // never flip promptActive, so the !promptActive check below does not
    // cover them. Serving the persisted page with an empty liveJournal here
    // would strand the interaction: the session summary still advertises it
    // (input-needed badge) while the re-opening client receives nothing to
    // answer.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const lastEventId = entry.events.lastEventId;
        const eventEpoch = entry.events.epoch;
        const projectionWatermark = entry.events.replayProjectionWatermark;
        const seenCursors = new Set<string>();
        let emptyPageCount = 0;
        let cursor: string | undefined;
        let page: BridgeSessionTranscriptPage;
        do {
          // Check before every read, including empty-page traversal and a
          // retry after activity started while the previous read was pending.
          if (
            entry.promptActive ||
            entry.goalTurnActive === true ||
            entry.backgroundTurn ||
            entry.pendingInteractions.size > 0
          ) {
            return replayFieldsFor(entry, 'load', liveReplayMode);
          }
          page = await requestSessionTranscriptPage({
            sessionId: entry.sessionId,
            ...(cursor ? { cursor } : { direction: 'backward' }),
            limit: historyPageSize,
          });
          const nextCursor = page.nextCursor;
          if (
            page.events.length === 0 &&
            page.hasMore &&
            (nextCursor === undefined || seenCursors.has(nextCursor))
          ) {
            throw new Error('Transcript cursor did not advance');
          }
          if (
            page.events.length === 0 &&
            page.hasMore &&
            ++emptyPageCount >= MAX_EMPTY_TRANSCRIPT_PAGES
          ) {
            throw new Error('Transcript empty-page limit exceeded');
          }
          cursor = nextCursor;
          if (cursor !== undefined) seenCursors.add(cursor);
        } while (
          page.events.length === 0 &&
          page.hasMore &&
          cursor !== undefined &&
          page.partial !== true &&
          page.replayError === undefined
        );
        if (
          byId.get(entry.sessionId) === entry &&
          !entry.promptActive &&
          !entry.goalTurnActive &&
          !entry.backgroundTurn &&
          entry.events.epoch === eventEpoch &&
          entry.events.lastEventId === lastEventId &&
          entry.events.replayProjectionWatermark === projectionWatermark
        ) {
          const lifecycleSnapshot = entry.events.snapshotReplay();
          let compactedReplay = withCompactedModLogs(
            page.events,
            lifecycleSnapshot?.compactedTurns ?? [],
          );
          const turnErrorEvent = entry.turnErrorEvent;
          if (turnErrorEvent) {
            // Append only while no newer turn content was journaled after
            // the in-memory terminal: automatic turns (cron/background
            // notification) run without clearing entry.turnError, and
            // re-appending the stale error after their newer content would
            // misplace it in the refreshed transcript. Bookkeeping events
            // carry no turn content and must not defeat the append; a
            // newer turn terminal clears turnErrorEvent at broadcast. The
            // journal holds exactly the events published since the last
            // turn boundary (the terminal itself folds into the replay
            // window), so no history scan is needed.
            const journal = lifecycleSnapshot?.liveJournal ?? [];
            const hasNewerTurnContent = journal.some(
              isRefreshAppendTurnContent,
            );
            if (!hasNewerTurnContent) {
              compactedReplay = [...compactedReplay, turnErrorEvent];
            }
          }
          const liveJournal = includeRecoveredShellNotices(
            liveReplayMode === 'summary'
              ? entry.events.liveJournalSnapshot('summary')
              : lifecycleSnapshot?.liveJournal,
            compactedReplay,
            lifecycleSnapshot?.compactedTurns,
          );
          const lifecycleReplay: BridgeEvent[] = [];
          let lifecycleReplayIncomplete =
            lifecycleSnapshot === undefined ||
            lifecycleSnapshot.degraded === true;
          if (lifecycleSnapshot) {
            for (const event of [
              ...lifecycleSnapshot.compactedTurns,
              ...lifecycleSnapshot.liveJournal,
            ]) {
              if (event.type === 'history_truncated')
                lifecycleReplayIncomplete = true;
              if (event.type !== 'session_update' || !isRecord(event.data))
                continue;
              const update = isRecord(event.data['update'])
                ? event.data['update']
                : event.data;
              const meta = update['_meta'];
              if (!isRecord(meta)) continue;
              if (
                !isRecord(meta['executionLifecycle']) &&
                !isRecord(meta['toolLifecycle']) &&
                !isRecord(meta['hookLifecycle'])
              )
                continue;
              lifecycleReplay.push({
                v: 1,
                type: 'session_update',
                ...(event.id !== undefined ? { id: event.id } : {}),
                data: {
                  _meta: {
                    ...(isRecord(meta['executionLifecycle'])
                      ? { executionLifecycle: meta['executionLifecycle'] }
                      : {}),
                    ...(isRecord(meta['hookLifecycle'])
                      ? { hookLifecycle: meta['hookLifecycle'] }
                      : {}),
                    ...(isRecord(meta['toolLifecycle'])
                      ? { toolLifecycle: meta['toolLifecycle'] }
                      : {}),
                  },
                },
              });
            }
          }
          if (lifecycleReplay.length > 1024) {
            lifecycleReplay.splice(0, lifecycleReplay.length - 1024);
            lifecycleReplayIncomplete = true;
          }
          return attachFastPath.markCacheableReplay(
            {
              compactedReplay,
              liveJournal,
              lifecycleReplay,
              lifecycleReplayIncomplete,
              lastEventId,
              eventEpoch,
              ...(page.partial === true ? { partial: true as const } : {}),
              ...(page.replayError !== undefined
                ? { replayError: page.replayError }
                : {}),
              ...(page.hasMore ? { historyHasMore: true as const } : {}),
            },
            page.partial !== true && page.replayError === undefined,
          );
        }
        // Not transient: only a human answer, a cancel or a timeout clears
        // a pending interaction, so a re-fetched page cannot contain it
        // either. Keep retrying only the genuinely transient terms.
        if (entry.pendingInteractions.size > 0) break;
      } catch {
        // A failed bounded read (missing/unreadable persisted transcript or a
        // workspace timeout) must not tear down a healthy live session; fall
        // back to the in-memory replay instead of surfacing a terminal error.
        break;
      }
    }
    return replayFieldsFor(entry, 'load', liveReplayMode);
  }

  /**
   * Read a `qwen.session.recordId` off a transcript-page event. Unlike
   * `replayRecordId` (which only handles the eventBus-wrapped
   * `data.update._meta` shape), persisted-transcript events carry the
   * ACP update flat under `data` with `_meta` at `data._meta`, so this
   * accepts both shapes.
   */
  function transcriptEventRecordId(event: BridgeEvent): string | undefined {
    if (event.type !== 'session_update') return undefined;
    const data = event.data;
    if (!data || typeof data !== 'object' || Array.isArray(data))
      return undefined;
    const rec = data as Record<string, unknown>;
    const update = rec['update'];
    const meta =
      update && typeof update === 'object' && !Array.isArray(update)
        ? (update as Record<string, unknown>)['_meta']
        : rec['_meta'];
    if (!meta || typeof meta !== 'object' || Array.isArray(meta))
      return undefined;
    const recordId = (meta as Record<string, unknown>)[META_KEYS.recordId];
    return typeof recordId === 'string' ? recordId : undefined;
  }

  function withCompactedModLogs(
    pageEvents: BridgeEvent[],
    compactedTurns: readonly BridgeEvent[],
  ): BridgeEvent[] {
    const logs = compactedTurns.filter((event) => event.type === 'mod_log');
    if (logs.length === 0) return pageEvents;

    const timestamps: number[] = [];
    for (const log of logs) {
      const timestamp = log._meta?.['serverTimestamp'];
      if (
        typeof timestamp !== 'number' ||
        !Number.isFinite(timestamp) ||
        timestamp < (timestamps.at(-1) ?? -Infinity)
      ) {
        return pageEvents.concat(logs);
      }
      timestamps.push(timestamp);
    }

    // Anchor to the start of each persisted main user record. A wall-clock
    // timestamp alone can't place logs within a multi-frame reply safely.
    const result: BridgeEvent[] = [];
    let recordId: string | undefined;
    let recordStart = 0;
    let pageIndex = 0;
    let logIndex = 0;
    let lastPromptTimestamp = -Infinity;
    for (const [index, event] of pageEvents.entries()) {
      const id = transcriptEventRecordId(event);
      if (id !== recordId) {
        recordId = id;
        recordStart = index;
      }
      const update = event.data;
      if (
        id === undefined ||
        recordStart < pageIndex ||
        !isRecord(update) ||
        update['sessionUpdate'] !== 'user_message_chunk' ||
        !isRecord(update['_meta']) ||
        update['_meta']['source'] !== undefined ||
        update['_meta'][QWEN_AGENT_MESSAGE_META_KEY] !== undefined
      ) {
        continue;
      }
      const rawTimestamp = update['timestamp'];
      const timestamp =
        typeof rawTimestamp === 'string'
          ? Date.parse(rawTimestamp)
          : rawTimestamp;
      if (
        typeof timestamp !== 'number' ||
        !Number.isFinite(timestamp) ||
        timestamp <= lastPromptTimestamp
      ) {
        return pageEvents.concat(logs);
      }
      lastPromptTimestamp = timestamp;
      for (; pageIndex < recordStart; pageIndex++) {
        result.push(pageEvents[pageIndex]!);
      }
      while (logIndex < logs.length && timestamps[logIndex]! < timestamp) {
        result.push(logs[logIndex++]!);
      }
      pageIndex = recordStart + 1;
      result.push(pageEvents[recordStart]!);
    }
    return result.concat(pageEvents.slice(pageIndex), logs.slice(logIndex));
  }

  /**
   * Backfill a pagination anchor when the replay snapshot carries a
   * `history_truncated` marker with no `recordId`.
   *
   * Live sessions whose in-flight turn pushed the journal past its cap
   * before any turn boundary fired have no recordId-bearing
   * `session_update` in the retained window — `qwen.session.recordId`
   * is only stamped during replay of the persisted transcript
   * (HistoryReplayer), never on the live event stream — so the
   * compaction engine's marker ships without an anchor and the client
   * has no `beforeRecordId` to page backward with. Read the oldest
   * recordId from the last persisted transcript page and return it so
   * the client can still recover the dropped history. The oldest anchor
   * is deliberately conservative: it cannot re-fetch records the client
   * already displays, at the cost of leaving records newer than the
   * anchor in the same page unreachable via backward pagination.
   * Best-effort: any failure
   * (missing transcript, workspace timeout, no recordId in the page)
   * yields `undefined` and the caller simply omits the field.
   */
  async function resolveHistoryAnchorRecordId(
    entry: SessionEntry,
    replayFields: Pick<
      BridgeRestoredSession,
      'compactedReplay' | 'liveJournal'
    >,
  ): Promise<string | undefined> {
    const events = [
      ...(replayFields.compactedReplay ?? []),
      ...(replayFields.liveJournal ?? []),
    ];
    const hasMarker = events.some((e) => e.type === 'history_truncated');
    if (!hasMarker) return undefined;
    // A marker that already carries a recordId (or a retained
    // session_update that does) needs no backfill — the client can
    // anchor on it directly. `transcriptEventRecordId` reads both the
    // eventBus-wrapped (`data.update._meta`) and the flat persisted
    // (`data._meta`) shapes so this holds for the in-memory snapshot
    // and the refreshed persisted page alike.
    const hasRecordId = events.some(
      (e) =>
        transcriptEventRecordId(e) !== undefined ||
        (e.type === 'history_truncated' &&
          isRecord(e.data) &&
          typeof e.data['recordId'] === 'string'),
    );
    if (hasRecordId) return undefined;
    try {
      const page = await requestSessionTranscriptPage({
        sessionId: entry.sessionId,
        direction: 'backward',
        limit: 50,
      });
      // The backward page is chronological ascending; the first recordId
      // we hit is the oldest in the last page — a conservative anchor
      // that cannot re-fetch displayed records.
      for (const event of page.events) {
        const recordId = transcriptEventRecordId(event);
        if (recordId !== undefined) return recordId;
      }
    } catch {
      // Best-effort: a failed read must not break session load.
    }
    return undefined;
  }

  const sendTrackedPrompt: {
    fn: AcpSessionBridge['sendPrompt'] | undefined;
  } = { fn: undefined };

  // Fire-and-forget restore prompt for a session whose transcript ends on an
  // unanswered ask_user_question. Returns true only when the prompt was
  // admitted synchronously. Best-effort: admission failures (sendPrompt
  // throws synchronously by contract) and async failures are logged, never
  // propagated — a successful load/resume must not error over a side effect.
  const maybeFireRestoreAskUserQuestionPrompt = (
    entry: SessionEntry,
    restoreAskUserQuestionHint: boolean,
    requestedClientId: string | undefined,
    registeredClientId: string,
    options: { suppressRestorePrompt?: boolean },
  ): boolean => {
    if (
      opts.restoreAskUserQuestion !== true ||
      restoreAskUserQuestionHint !== true ||
      // Nobody can answer the re-hung question without an attached client;
      // internal restores (boot rehydrate, keepalive, sub-session resume)
      // pass no clientId and must not fabricate an unbounded permission wait.
      requestedClientId === undefined ||
      options.suppressRestorePrompt === true ||
      // Admission-time busy check: pendingPromptCount flips synchronously
      // when a prompt is accepted, before the queue callback sets
      // promptActive; Goal turns never set promptActive at all.
      entry.promptActive ||
      entry.pendingPromptCount > 0 ||
      entry.goalTurnActive === true ||
      entry.backgroundTurn !== undefined
    ) {
      return false;
    }
    let restorePrompt: Promise<PromptResponse> | undefined;
    try {
      restorePrompt = sendTrackedPrompt.fn?.(
        entry.sessionId,
        { sessionId: entry.sessionId, prompt: [] } as Parameters<
          AcpSessionBridge['sendPrompt']
        >[1],
        undefined,
        { clientId: registeredClientId, restoreAskUserQuestion: true },
      );
    } catch (err) {
      teeServeDebugLine(
        `restoreAskUserQuestion: restore prompt admission failed for ${entry.sessionId}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
    restorePrompt?.catch((err) => {
      teeServeDebugLine(
        `restoreAskUserQuestion: restore prompt failed for ${entry.sessionId}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    });
    return true;
  };

  const deferOrFireRestoreAskUserQuestionPrompt = (
    entry: SessionEntry,
    restoreAskUserQuestionHint: boolean,
    requestedClientId: string | undefined,
    registeredClientId: string,
    options: {
      suppressRestorePrompt?: boolean;
      deferRestorePrompt?: boolean;
    },
  ): boolean => {
    if (
      options.deferRestorePrompt === true &&
      restoreAskUserQuestionHint &&
      requestedClientId !== undefined &&
      options.suppressRestorePrompt !== true
    ) {
      entry.deferredRestoreAskUserQuestionPrompts ??=
        liveSummary.createCountMap();
      entry.deferredRestoreAskUserQuestionPrompts.set(
        registeredClientId,
        requestedClientId,
      );
      return false;
    }
    return maybeFireRestoreAskUserQuestionPrompt(
      entry,
      restoreAskUserQuestionHint,
      requestedClientId,
      registeredClientId,
      options,
    );
  };

  async function restoreSession(
    action: 'load' | 'resume',
    req: BridgeRestoreSessionRequest,
    options: {
      skipFreshSessionAdmission?: boolean;
      capacityReservation?: () => void;
      suppressRestorePrompt?: boolean;
      deferRestorePrompt?: boolean;
      daemonOwnedStandaloneRestore?: boolean;
      expectedExecutionEngine?: BridgeExecutionEngine;
      onRestoreChannel?: (channel: ChannelInfo) => void;
    } = {},
  ): Promise<BridgeRestoredSession> {
    if (
      req.compactedReplayMode !== undefined &&
      req.compactedReplayMode !== 'full' &&
      req.compactedReplayMode !== 'summary'
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid compactedReplayMode; expected full or summary',
      );
    }
    const restored = await restoreSessionWithReplay(action, req, options);
    if (
      action === 'load' &&
      (req.compactedReplayMode === 'summary' ||
        req.liveReplayMode === 'summary')
    ) {
      const projected = {
        ...restored,
        ...(req.compactedReplayMode === 'summary' && restored.compactedReplay
          ? { compactedReplay: summarizeReplay(restored.compactedReplay) }
          : {}),
      };
      // Coalesced summary waiters can inherit the full owner's fields.
      delete projected.replayProjectionWatermark;
      return projected;
    }
    return restored;
  }

  async function restoreSessionWithReplay(
    action: 'load' | 'resume',
    req: BridgeRestoreSessionRequest,
    options: {
      skipFreshSessionAdmission?: boolean;
      capacityReservation?: () => void;
      suppressRestorePrompt?: boolean;
      deferRestorePrompt?: boolean;
      daemonOwnedStandaloneRestore?: boolean;
      expectedExecutionEngine?: BridgeExecutionEngine;
      onRestoreChannel?: (channel: ChannelInfo) => void;
    } = {},
  ): Promise<BridgeRestoredSession> {
    function assertExpectedEngine(engine: BridgeExecutionEngine | undefined) {
      if (
        options.expectedExecutionEngine !== undefined &&
        engine !== options.expectedExecutionEngine
      ) {
        throw new Error(
          'Branched session execution engine differs from its source',
        );
      }
    }
    retirementLedger?.assertOpen(req.sessionId);
    req = { ...req };
    if (shuttingDown) {
      throw new Error('AcpSessionBridge is shutting down');
    }
    const daemonOwnedStandaloneRestore =
      options.daemonOwnedStandaloneRestore === true;
    if (
      isReservedStandaloneSessionSourceType(req.sourceType) &&
      !daemonOwnedStandaloneRestore
    ) {
      throw new InvalidSessionMetadataError(
        'sourceType',
        '`standalone` is reserved for daemon-owned session restore',
      );
    }
    const workspaceKey = resolveWorkspaceKey(req.workspaceCwd);
    if (
      req.approvalMode !== undefined &&
      !KNOWN_APPROVAL_MODES.has(req.approvalMode)
    ) {
      throw new Error(
        `Invalid approvalMode: ${JSON.stringify(req.approvalMode)}`,
      );
    }
    const resume = action === 'resume';
    const historyReplay =
      action === 'load' ? (req.historyReplay ?? 'stream') : 'stream';
    const historyPageSize =
      action === 'load' && historyReplay === 'response'
        ? req.historyPageSize
        : undefined;
    const requestedLiveReplayMode = req.liveReplayMode;
    if (
      requestedLiveReplayMode !== undefined &&
      requestedLiveReplayMode !== 'full' &&
      requestedLiveReplayMode !== 'summary'
    ) {
      throw new Error(
        `Invalid liveReplayMode: ${JSON.stringify(requestedLiveReplayMode)}`,
      );
    }
    const liveReplayMode =
      action === 'load' ? (requestedLiveReplayMode ?? 'full') : 'full';
    if (
      historyPageSize !== undefined &&
      (!Number.isSafeInteger(historyPageSize) ||
        historyPageSize < 1 ||
        historyPageSize > SESSION_TRANSCRIPT_MAX_LIMIT)
    ) {
      throw new Error(
        `Invalid historyPageSize; expected 1..${SESSION_TRANSCRIPT_MAX_LIMIT}`,
      );
    }
    const hideInheritedHistory =
      action === 'load' && req.hideInheritedHistory === true;

    const existing = byId.get(req.sessionId);
    if (existing) {
      assertExpectedEngine(
        channelInfoForEntry(existing)?.harness.executionEngine,
      );
      assertAttachableSessionEntry(req.sessionId, existing);
      const replay = await attachFastPath.resolveReplay(
        existing,
        historyPageSize,
        liveReplayMode,
        (size) => refreshedReplayFieldsFor(existing, size, liveReplayMode),
        () => replayFieldsFor(existing, action, liveReplayMode),
        (fields) => resolveHistoryAnchorRecordId(existing, fields),
      );
      const { replayFields } = replay;
      assertAttachableSessionEntry(req.sessionId, existing);
      existing.attachCount++;
      const clientId = registerClient(existing, req.clientId);
      recordAttachRef(existing, clientId);
      let previousApprovalMode: ApprovalMode | undefined;
      if (req.approvalMode) {
        previousApprovalMode = await applyApprovalModeForAttach(
          existing,
          req.approvalMode,
          clientId,
        );
        try {
          assertAttachableSessionEntry(req.sessionId, existing);
        } catch (error) {
          await rollbackApprovalModeForRejectedAttach(
            existing,
            previousApprovalMode,
            clientId,
          );
          await rollbackAttachRegistration(existing, clientId);
          throw error;
        }
      }
      const sourcePersisted = await applyRestoreSourceIfMissing(existing, req);
      let tail: Awaited<ReturnType<typeof attachFastPath.finishAttachTail>>;
      try {
        tail = await attachFastPath.finishAttachTail(
          existing,
          refreshGeneratedUiStatus,
          replay.historyAnchorRecordId,
          !replay.anchorResolved && action === 'load'
            ? () => resolveHistoryAnchorRecordId(existing, replayFields)
            : undefined,
        );
        assertAttachableSessionEntry(req.sessionId, existing);
      } catch (error) {
        if (previousApprovalMode !== undefined) {
          await rollbackApprovalModeForRejectedAttach(
            existing,
            previousApprovalMode,
            clientId,
          );
        }
        await rollbackAttachRegistration(existing, clientId);
        throw error;
      }
      const { artifacts: existingArtifacts, historyAnchorRecordId } = tail;
      await ackLoadedShells(existing, action, replayFields, req);
      return {
        sessionId: existing.sessionId,
        workspaceCwd: existing.workspaceCwd,
        ...(existing.effectiveCwd !== existing.workspaceCwd
          ? { currentCwd: existing.effectiveCwd }
          : {}),
        attached: true,
        clientId,
        createdAt: existing.createdAt,
        ...entryMetadataFields(existing),
        // Late attachers get the same ACP state the original restore
        // caller saw; spawn-only sessions don't carry a state payload.
        state: existing.restoreState ?? {},
        ...(existingArtifacts.length > 0
          ? { artifacts: existingArtifacts }
          : {}),
        hasRunningBackgroundTasks: existing.hasRunningBackgroundTasks,
        hasActivePrompt:
          existing.promptActive ||
          existing.goalTurnActive === true ||
          !!existing.backgroundTurn,
        ...(existing.backgroundTurn
          ? { backgroundTurn: existing.backgroundTurn }
          : {}),
        ...(sourcePersisted !== undefined ? { sourcePersisted } : {}),
        ...replayFields,
        ...(historyAnchorRecordId !== undefined
          ? { historyAnchorRecordId }
          : {}),
      };
    }

    if (inFlightSessionIdReservations.has(req.sessionId)) {
      const owner = inFlightSessionIdReservations.get(req.sessionId);
      throw new RestoreInProgressError(
        req.sessionId,
        'spawn',
        action,
        owner !== undefined && abandonedSessionIdReservations.has(owner.token)
          ? {
              reason: 'awaiting_abandoned_cleanup',
              retryAfterSeconds: abandonedNewSessionRetryAfterSeconds,
            }
          : undefined,
      );
    }

    const inFlight = inFlightRestores.get(req.sessionId);
    if (inFlight) {
      // Cold restores only coalesce when their effective request shapes
      // match. Sharing across actions, replay transports, response pages, or
      // inherited-history policies can return replay selected for another
      // caller. Same-shape coalescing is unaffected. The one directional
      // exception is liveReplayMode: a summary request safely shares an
      // in-flight full restore because once the restore settles the daemon
      // recomputes the waiter's replay fields for its own mode from the
      // registered entry — the two journals can diverge under cap pressure
      // (each evicts independently against the shared caps), so the owner's
      // projected fields can never be reused or filtered down for a waiter
      // of a different mode. Only the reverse — a full request joining a
      // summary restore — stays fenced: that projection lacks the nested
      // detail the full client expects.
      if (
        inFlight.lifecycle.phase === 'abandoned' ||
        action !== inFlight.action ||
        historyReplay !== inFlight.historyReplay ||
        historyPageSize !== inFlight.historyPageSize ||
        (inFlight.liveReplayMode === 'summary' && liveReplayMode === 'full') ||
        hideInheritedHistory !== inFlight.hideInheritedHistory
      ) {
        // An abandoned restore is fenced until the real ACP request and its
        // cleanup settle, which takes at least as long as the budget the
        // request already blew through. Hinting the ordinary 5s here would
        // just spin the caller against a fence it cannot clear.
        const abandoned = inFlight.lifecycle.phase === 'abandoned';
        throw new RestoreInProgressError(
          req.sessionId,
          inFlight.action,
          action,
          abandoned
            ? {
                reason: 'awaiting_abandoned_cleanup',
                retryAfterSeconds: abandonedRestoreRetryAfterSeconds,
              }
            : undefined,
        );
      }
      // Reserve the attach SYNCHRONOUSLY before awaiting so the spawn
      // owner's `requireZeroAttaches` disconnect-reaper observes our
      // intent. The IIFE folds this counter into `entry.attachCount`
      // at `createSessionEntry` time.
      inFlight.coalesceState.count++;
      let restored: BridgeRestoredSession;
      try {
        restored = await inFlight.publicPromise;
      } catch (err) {
        // Roll back our reservation so a subsequent retry isn't
        // permanently skewed if the in-flight restore failed.
        inFlight.coalesceState.count--;
        throw err;
      }
      const entry = byId.get(restored.sessionId);
      if (!entry) {
        // Restore owner's session got reaped before our await
        // resumed (channel died mid-microtask, etc). Roll back the
        // reservation too — there's no entry for it to live on.
        inFlight.coalesceState.count--;
        throw new SessionNotFoundError(
          restored.sessionId,
          'the agent child likely crashed during session restore — retry to restore the session',
        );
      }
      try {
        assertExpectedEngine(
          channelInfoForEntry(entry)?.harness.executionEngine,
        );
        assertAttachableSessionEntry(restored.sessionId, entry);
      } catch (error) {
        inFlight.coalesceState.count--;
        entry.attachCount = Math.max(0, entry.attachCount - 1);
        throw error;
      }
      // The owner's result carries replay fields selected for the OWNER'S
      // live replay mode. A waiter whose mode differs (a summary load that
      // joined a full restore — the only asymmetric direction the fence
      // admits) recomputes its own fields from the registered entry, exactly
      // as the existing-entry attach path above does — before registering —
      // instead of inheriting the owner's unprojected full journal — which
      // would include nested frames the summary client discards and the full
      // journal's `history_truncated` marker even when the summary journal
      // never truncated.
      const waiterReplayFields =
        liveReplayMode !== inFlight.liveReplayMode
          ? historyPageSize !== undefined
            ? await refreshedReplayFieldsFor(
                entry,
                historyPageSize,
                liveReplayMode,
              )
            : replayFieldsFor(entry, action, liveReplayMode)
          : undefined;
      // `refreshedReplayFieldsFor` swallows fetch failures into the
      // in-memory fallback, so re-assert after the await above: a channel
      // death mid-fetch would otherwise attach the waiter to a session the
      // daemon already tore down.
      try {
        assertAttachableSessionEntry(restored.sessionId, entry);
      } catch (error) {
        inFlight.coalesceState.count--;
        entry.attachCount = Math.max(0, entry.attachCount - 1);
        throw error;
      }
      // NOTE: do NOT bump entry.attachCount here — `createSessionEntry`
      // already initialized it from coalesceState.count synchronously
      // when the IIFE registered the entry. Spread `restored` so the
      // ACP state propagates to coalesced waiters (BQ9tV-equivalent
      // for restore waiter consistency).
      const clientId = registerClient(entry, req.clientId);
      // This coalescer's attachCount contribution was pre-folded via
      // `coalesceState.count`, so only the ledger is updated here.
      recordAttachRef(entry, clientId);
      let previousApprovalMode: ApprovalMode | undefined;
      if (req.approvalMode) {
        previousApprovalMode = await applyApprovalModeForAttach(
          entry,
          req.approvalMode,
          clientId,
        );
        try {
          assertAttachableSessionEntry(restored.sessionId, entry);
        } catch (error) {
          await rollbackApprovalModeForRejectedAttach(
            entry,
            previousApprovalMode,
            clientId,
          );
          await rollbackAttachRegistration(entry, clientId);
          throw error;
        }
      }
      const sourcePersisted = await applyRestoreSourceIfMissing(entry, req);
      try {
        await refreshGeneratedUiStatus(entry);
        assertAttachableSessionEntry(restored.sessionId, entry);
      } catch (error) {
        if (previousApprovalMode !== undefined) {
          await rollbackApprovalModeForRejectedAttach(
            entry,
            previousApprovalMode,
            clientId,
          );
        }
        await rollbackAttachRegistration(entry, clientId);
        throw error;
      }
      const { generatedUi: _previousGeneratedUi, ...restoredState } = restored;
      return {
        ...restoredState,
        state: entry.restoreState ?? {},
        attached: true,
        clientId,
        createdAt: entry.createdAt,
        ...entryMetadataFields(entry),
        // Unlike the owner-side restore responses, the waiter has no
        // `restorePromptAdmitted` term; a prompt the owner parked while the
        // restore was in flight must still read as active here so the
        // waiter's caller never relocates or resets under a deferred prompt.
        hasActivePrompt: hasInFlightPromptActivity(entry),
        hasRunningBackgroundTasks: entry.hasRunningBackgroundTasks,
        ...(entry.backgroundTurn
          ? { backgroundTurn: entry.backgroundTurn }
          : {}),
        ...(sourcePersisted !== undefined ? { sourcePersisted } : {}),
        ...(waiterReplayFields ?? {}),
      };
    }

    assertFreshSessionAdmissionOpen();
    const admission = createLazyFreshSessionAdmission(
      {
        operation: action,
        workspaceCwd: workspaceKey,
        sessionId: req.sessionId,
      },
      options.skipFreshSessionAdmission === true,
    );
    const releaseAdmissionOnce = admission.releaseOnce;
    let releaseCapacity: (() => void) | undefined;
    let restoreEvents: EventBus;
    try {
      if (options.capacityReservation) {
        releaseCapacity = options.capacityReservation;
      } else {
        const syncRelease = capacityEviction.tryReserveSlotSync();
        if (syncRelease) {
          releaseCapacity = syncRelease;
        } else {
          const acquired = await capacityEviction.acquireSlotWithEviction({
            beforeCheck: assertFreshSessionAdmissionOpen,
            beforeEvict: admission.ensure,
            shouldBypass: () =>
              byId.has(req.sessionId) ||
              inFlightRestores.has(req.sessionId) ||
              inFlightSessionIdReservations.has(req.sessionId),
            holdMutexUntilRelease: true,
          });
          if (acquired.bypassed) {
            releaseAdmissionOnce();
            return restoreSessionWithReplay(action, req, options);
          }
          releaseCapacity = acquired.release;
        }
      }
      restoreEvents = createSessionEventBus(req.sessionId);
      admission.ensure();
    } catch (error) {
      releaseCapacity?.();
      releaseAdmissionOnce();
      throw error;
    }
    let registeredEntry: SessionEntry | undefined;
    let ci: ChannelInfo | undefined;
    // Live counter shared with coalesced waiters (see InFlightRestore
    // doc comment). Mutated synchronously by the coalesce branch above
    // and read once by the IIFE when seeding `entry.attachCount`.
    const coalesceState = { count: 0 };
    let resolveSettlement!: () => void;
    const settlementPromise = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    const restoreLifecycle: InFlightRestore['lifecycle'] = {
      phase: 'active',
    };
    const settleAbandonedRestore = async (
      channel: ChannelInfo,
      lateResult: 'success' | 'failure',
    ) => {
      telemetry.event('session.restore.late_result', {
        'qwen-code.daemon.session_restore.action': action,
        'qwen-code.daemon.session_restore.result': lateResult,
        'qwen-code.daemon.session_restore.timeout_ms': sessionRestoreTimeoutMs,
        'qwen-code.daemon.acp_channel.id': channel.id,
        'session.id': req.sessionId,
      });
      // Defense in depth behind the same-id spawn rejection above. An
      // abandoned restore never reaches `createSessionEntry` — the deadline
      // rejects before registration — so ANY live entry under this id belongs
      // to someone else. Closing by bare id would tear down that owner and
      // tombstone its id. Bail out and let the usurper's own lifecycle govern
      // the child session instead.
      const usurper = byId.get(req.sessionId);
      if (usurper?.channel === channel.channel) {
        writeStderrLine(
          `qwen serve: skipping abandoned session/${action} cleanup for ${JSON.stringify(req.sessionId)}: the id is now owned by a live session`,
        );
        telemetry.event('session.restore.cleanup', {
          'qwen-code.daemon.session_restore.action': action,
          'qwen-code.daemon.session_restore.cleanup_result': 'id_reclaimed',
          'qwen-code.daemon.session_restore.timeout_ms':
            sessionRestoreTimeoutMs,
          'qwen-code.daemon.acp_channel.id': channel.id,
          'session.id': req.sessionId,
        });
        channel.unsettledAbandonedRestores.delete(req.sessionId);
        const reclaimedTimer = channel.restoreSettlementTimers.get(
          req.sessionId,
        );
        if (reclaimedTimer !== undefined) {
          clearTimeout(reclaimedTimer);
          channel.restoreSettlementTimers.delete(req.sessionId);
        }
        channel.overdueAbandonedRestores.delete(req.sessionId);
        syncChannelQuarantine(channel);
        releaseAdmissionOnce();
        resolveSettlement();
        return;
      }
      try {
        if (channel.harness.isDying || !harness.has(channel.harness)) {
          await channel.channel.exited;
          telemetry.event('session.restore.cleanup', {
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.cleanup_result':
              'transport_closed',
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            'qwen-code.daemon.acp_channel.id': channel.id,
            'session.id': req.sessionId,
          });
          return;
        }
        try {
          const closeResult = await raceLongLived(
            withTimeout(
              requestChild(
                channel.connection,
                SERVE_CONTROL_EXT_METHODS.sessionClose,
                {
                  sessionId: req.sessionId,
                  drainTimeoutMs: sessionCloseDrainBudgetMs(initTimeoutMs),
                },
              ),
              initTimeoutMs,
              'abandonedRestoreClose',
            ),
            getChannelClosedReject(channel),
          );
          if (!isRecord(closeResult) || closeResult['closed'] !== true) {
            throw new Error('ACP child refused abandoned restore cleanup');
          }
          telemetry.event('session.restore.cleanup', {
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.cleanup_result': 'closed',
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            'qwen-code.daemon.acp_channel.id': channel.id,
            'session.id': req.sessionId,
          });
        } catch (error) {
          if (isAcpSessionResourceNotFound(error, req.sessionId)) {
            telemetry.event('session.restore.cleanup', {
              'qwen-code.daemon.session_restore.action': action,
              'qwen-code.daemon.session_restore.cleanup_result': 'not_found',
              'qwen-code.daemon.session_restore.timeout_ms':
                sessionRestoreTimeoutMs,
              'qwen-code.daemon.acp_channel.id': channel.id,
              'session.id': req.sessionId,
            });
            return;
          }
          if (channel.harness.isDying || !harness.has(channel.harness)) {
            await channel.channel.exited;
            telemetry.event('session.restore.cleanup', {
              'qwen-code.daemon.session_restore.action': action,
              'qwen-code.daemon.session_restore.cleanup_result':
                'transport_closed',
              'qwen-code.daemon.session_restore.timeout_ms':
                sessionRestoreTimeoutMs,
              'qwen-code.daemon.acp_channel.id': channel.id,
              'session.id': req.sessionId,
            });
            return;
          }
          // `isQuarantined` is itself both a reap-when-idle reason and a
          // fresh-admission blocker, so there is no separate flag to set here.
          channel.isQuarantined = true;
          writeStderrLine(
            `qwen serve: quarantining ACP channel after timed-out session/${action} cleanup failed for ${JSON.stringify(req.sessionId)}: ${extractErrorMessage(error)}`,
          );
          telemetry.event('session.restore.cleanup', {
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.cleanup_result': 'quarantined',
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            'qwen-code.daemon.acp_channel.id': channel.id,
            'session.id': req.sessionId,
          });
          syncChannelQuarantine(channel);
          if (
            harness.hasNoChannelWork(channel.harness, {
              ignoreRestoreId: req.sessionId,
            })
          ) {
            void harness.killChannelWithLog(
              channel.harness,
              `abandoned session/${action} cleanup`,
            );
          }
          await channel.channel.exited;
        }
      } finally {
        channel.client.markSessionClosed(req.sessionId);
        // The hidden work is over. If nothing else condemns this channel it
        // goes back to the normal idle policy; if the channel is quarantined
        // or another abandoned restore is still outstanding, those reasons
        // keep standing on their own.
        channel.unsettledAbandonedRestores.delete(req.sessionId);
        const graceTimer = channel.restoreSettlementTimers.get(req.sessionId);
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          channel.restoreSettlementTimers.delete(req.sessionId);
        }
        channel.overdueAbandonedRestores.delete(req.sessionId);
        syncChannelQuarantine(channel);
        releaseAdmissionOnce();
        resolveSettlement();
      }
    };
    const promise = (async (): Promise<BridgeRestoredSession> => {
      const engine = executionEngines
        ? await selectExecutionEngine({
            operation: action,
            request: Object.freeze({ ...req, workspaceCwd: workspaceKey }),
            daemonOwnedStandalone: daemonOwnedStandaloneRestore,
          })
        : undefined;
      assertExpectedEngine(engine);
      pendingRestoreEvents.set(req.sessionId, restoreEvents);
      const acquired = await harness.acquireShardForFreshSession(engine);
      let restoreChannel: ChannelInfo;
      try {
        restoreChannel = getChannelInfo(acquired.channel);
        options.onRestoreChannel?.(restoreChannel);
        restoreLifecycle.channel = restoreChannel;
        if (restoreChannel.harness.isDying) {
          throw new BridgeChannelClosedError(`before session/${action}`);
        }
        if (engine !== undefined) assertFreshSessionsAvailable(engine);
        ci = restoreChannel;
        await runtimeMcpShards.synchronize(restoreChannel);
        restoreChannel.pendingRestoreIds.add(req.sessionId);
      } finally {
        acquired.releaseReservation();
        void harness.settleReleasedRuntimeWork(
          'session restore owner selected',
        );
      }
      // Mark this id as in-flight restore BEFORE the ACP
      // `loadSession`/`resumeSession` call. Restore-time
      // guardrail events arriving during that ACP call hit
      // `bufferEarlyEvent` BEFORE the post-restore
      // `createSessionEntry -> drainEarlyEvents` clears the tombstone,
      // so without this allow-list the tombstone would silently drop
      // them. Cleared in the matching `finally` below.
      restoreChannel.client.markRestoreInFlight(req.sessionId);
      let state: BridgeSessionState;
      let replayUpdates: SessionUpdate[] = [];
      let replayPartial: true | undefined;
      let replayError: string | undefined;
      let replayHasMore: true | undefined;
      let replayAnchorRecordId: string | undefined;
      let promptTerminalReconciliation:
        | SessionPromptReconciliationResult
        | undefined;
      let restoreAskUserQuestionHint = false;
      // Before the restore deadline starts; this never throws.
      await deliverRememberedUserLanguage(restoreChannel);
      const restoreInitialCwd =
        engine !== 'managed' ? req.initialCwd : undefined;
      const initialCwdMeta = restoreInitialCwd
        ? {
            [SESSION_INITIAL_CWD_META_KEY]: {
              path: restoreInitialCwd.path,
              ...(restoreInitialCwd.allowedRoots !== undefined
                ? { allowedRoots: restoreInitialCwd.allowedRoots }
                : {}),
            },
          }
        : undefined;
      const prefetchController =
        action === 'load' &&
        readLocalTranscriptPage &&
        restoreChannel.harness.executionEngine !== 'managed'
          ? new AbortController()
          : undefined;
      const promptTimePrefetch = prefetchController
        ? prefetchRestorePromptTime(
            workspaceKey,
            req.sessionId,
            opts.artifactSnapshotRuntimeBaseDir,
            prefetchController.signal,
          ).catch(() => undefined)
        : undefined;
      try {
        const rawRestore = telemetry.withSpan(
          'session.restore',
          {
            'qwen-code.daemon.bridge.operation': `session.${action}`,
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.acp_channel.id': restoreChannel.id,
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            'session.id': req.sessionId,
          },
          async () => {
            if (action === 'load') {
              const request = telemetry.injectPromptContext({
                sessionId: req.sessionId,
                cwd: workspaceKey,
                // Daemon-wide MCP comes from settings on the agent
                // side. Only a daemon-internal caller sets
                // `req.mcpServers` (the SDK's `RestoreSessionRequest`
                // intentionally has no such field).
                mcpServers: req.mcpServers ?? [],
                _meta: {
                  ...sessionSourceRequestMeta(
                    req.sourceType,
                    req.sourceId,
                    daemonOwnedStandaloneRestore,
                  ),
                  ...(engine !== undefined
                    ? { [SESSION_EXECUTION_ENGINE_META_KEY]: engine }
                    : {}),
                  // Decline decisions known before the child RPC: keep the
                  // child's replay finalize-skip aligned with the re-hang.
                  ...(opts.restoreAskUserQuestion === true &&
                  (req.clientId === undefined ||
                    options.suppressRestorePrompt === true)
                    ? {
                        [DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY]: true,
                      }
                    : {}),
                  ...(historyReplay === 'response'
                    ? {
                        [LOAD_REPLAY_MODE_META_KEY]: LOAD_REPLAY_BULK_MODE,
                        ...(historyPageSize !== undefined
                          ? {
                              [LOAD_REPLAY_PAGE_SIZE_META_KEY]: historyPageSize,
                            }
                          : {}),
                      }
                    : {}),
                  ...promptReconciliationRequestMeta(
                    req.promptReconciliationTarget,
                  ),
                  ...(hideInheritedHistory
                    ? { [LOAD_REPLAY_HIDE_INHERITED_META_KEY]: true }
                    : {}),
                  ...(req.suppressWorktreeContextRestore
                    ? {
                        [DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY]: true,
                      }
                    : {}),
                  ...(req.deferAutomaticWorkUntilCwdRestore
                    ? {
                        [DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY]: true,
                      }
                    : {}),
                  ...initialCwdMeta,
                },
              });
              return await restoreChannel.connection.loadSession(request);
            }
            const request = telemetry.injectPromptContext({
              sessionId: req.sessionId,
              cwd: workspaceKey,
              mcpServers: req.mcpServers ?? [],
              _meta: {
                ...sessionSourceRequestMeta(
                  req.sourceType,
                  req.sourceId,
                  daemonOwnedStandaloneRestore,
                ),
                ...(engine !== undefined
                  ? { [SESSION_EXECUTION_ENGINE_META_KEY]: engine }
                  : {}),
                ...(opts.restoreAskUserQuestion === true &&
                (req.clientId === undefined ||
                  options.suppressRestorePrompt === true)
                  ? {
                      [DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY]: true,
                    }
                  : {}),
                ...(req.suppressWorktreeContextRestore
                  ? {
                      [DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY]: true,
                    }
                  : {}),
                ...(req.deferAutomaticWorkUntilCwdRestore
                  ? {
                      [DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY]: true,
                    }
                  : {}),
                ...initialCwdMeta,
              },
            });
            return await restoreChannel.connection.resumeSession(request);
          },
        );
        const observedRestore = raceChannelUnavailable(
          restoreChannel.channel,
          rawRestore,
          `during session/${action}`,
        );
        state = await new Promise<BridgeSessionState>((resolve, reject) => {
          const timer = setTimeout(() => {
            if (restoreLifecycle.phase !== 'active') return;
            restoreLifecycle.phase = 'abandoned';
            restoreChannel.pendingRestoreIds.delete(req.sessionId);
            restoreChannel.client.markRestoreAbandoned(req.sessionId);
            pendingRestoreEvents.delete(req.sessionId);
            restoreEvents.close();
            // Condemn the channel only for as long as this restore is
            // genuinely unresolved. `settleAbandonedRestore` clears the entry,
            // so a late result that lands cleanly hands the channel back to
            // the configured idle policy instead of forcing a cold respawn on
            // the strength of a timeout it already recovered from.
            restoreChannel.unsettledAbandonedRestores.add(req.sessionId);
            const channelWasEmpty = harness.hasNoChannelWork(
              restoreChannel.harness,
              {
                ignoreRestoreId: req.sessionId,
              },
            );
            telemetry.event('session.restore.public_result', {
              'qwen-code.daemon.session_restore.action': action,
              'qwen-code.daemon.session_restore.result': 'timeout',
              'qwen-code.daemon.session_restore.timeout_ms':
                sessionRestoreTimeoutMs,
              'qwen-code.daemon.acp_channel.id': restoreChannel.id,
              'qwen-code.daemon.session_restore.channel_was_empty':
                channelWasEmpty,
              'session.id': req.sessionId,
            });
            writeStderrLine(
              `qwen serve: session/${action} timed out after ${sessionRestoreTimeoutMs}ms for ${JSON.stringify(req.sessionId)} on channel ${restoreChannel.id}; decision=${channelWasEmpty ? 'kill_empty' : 'fence_shared'}`,
            );
            if (channelWasEmpty) {
              void harness.killChannelWithLog(
                restoreChannel.harness,
                `timed-out session/${action} on empty channel`,
              );
            } else {
              armRestoreSettlementGrace(restoreChannel, req.sessionId, action);
            }
            reject(
              new SessionRestoreTimeoutError(
                req.sessionId,
                action,
                sessionRestoreTimeoutMs,
              ),
            );
          }, sessionRestoreTimeoutMs);
          timer.unref();
          void observedRestore.then(
            (value) => {
              if (restoreLifecycle.phase === 'active') {
                clearTimeout(timer);
                resolve(value);
                return;
              }
              void discardStagedLoadReplayState(value, staging.getDir());
              void settleAbandonedRestore(restoreChannel, 'success');
            },
            (error: unknown) => {
              if (restoreLifecycle.phase === 'active') {
                clearTimeout(timer);
                reject(error);
                return;
              }
              void settleAbandonedRestore(restoreChannel, 'failure');
            },
          );
        });
        try {
          assertEngineReceipt(state, engine);
        } catch (error) {
          await discardStagedLoadReplayState(state, staging.getDir());
          restoreLifecycle.phase = 'abandoned';
          restoreChannel.pendingRestoreIds.delete(req.sessionId);
          restoreChannel.client.markRestoreAbandoned(req.sessionId);
          pendingRestoreEvents.delete(req.sessionId);
          restoreEvents.close();
          restoreChannel.unsettledAbandonedRestores.add(req.sessionId);
          void settleAbandonedRestore(restoreChannel, 'success');
          throw error;
        }
        if (action === 'load' && historyReplay === 'response') {
          state = await resolveStagedLoadReplayState(state, staging.getDir());
          const extracted = extractLoadReplayResponse(state);
          state = extracted.state;
          replayUpdates = extracted.updates;
          replayPartial = extracted.partial;
          replayError = extracted.replayError;
          replayHasMore = extracted.hasMore === true ? true : undefined;
          replayAnchorRecordId = extracted.anchorRecordId;
        }
        const extractedReconciliation = takePromptReconciliationResult(
          state,
          req.promptReconciliationTarget,
        );
        state = extractedReconciliation.state;
        promptTerminalReconciliation = extractedReconciliation.result;
        const restoreHint = takeRestoreAskUserQuestionHint(state);
        restoreAskUserQuestionHint = restoreHint.hint;
        state = restoreHint.state;
      } catch (err) {
        prefetchController?.abort();
        void promptTimePrefetch?.then((batch) => batch?.dispose());
        if (restoreLifecycle.phase === 'abandoned') throw err;
        if (err instanceof SessionRestoreTimeoutError) throw err;
        restoreEvents.close();
        if (isAcpSessionResourceNotFound(err, req.sessionId)) {
          if (
            !ci.harness.isDying &&
            harness.hasNoChannelWork(ci.harness, {
              ignoreRestoreId: req.sessionId,
            })
          ) {
            await harness.startIdleTimer(
              ci.harness,
              `session ${action} not found`,
              { ignoreRestoreId: req.sessionId },
            );
          }
          throw new SessionNotFoundError(req.sessionId);
        }
        await harness.retireChannelOnTimeout(
          ci.harness,
          err,
          `session ${action} timeout`,
        );
        if (!ci.harness.isDying) {
          ci.harness.emptyReapPending = harness.hasNoChannelWork(ci.harness, {
            ignoreRestoreId: req.sessionId,
          });
          if (ci.harness.emptyReapPending) {
            ci.harness.isDying = true;
          }
        }
        throw err;
      }

      const restoredTimeline =
        !hostFs || ci.harness.executionEngine === 'managed'
          ? {}
          : await preloadRestoredSessionTimeline(
              workspaceKey,
              req.sessionId,
              opts.artifactSnapshotRuntimeBaseDir,
              promptTimePrefetch,
            );
      if (shuttingDown) {
        restoreEvents.close();
        throw new Error('AcpSessionBridge is shutting down');
      }
      if (ci.harness.isDying || !harness.has(ci.harness)) {
        restoreEvents.close();
        throw new Error(
          `Session ${req.sessionId} restored on a closed agent channel`,
        );
      }
      const racedEntry = byId.get(req.sessionId);
      if (racedEntry) {
        assertAttachableSessionEntry(req.sessionId, racedEntry);
        transferRacedEvents(restoreEvents, racedEntry, action, historyReplay);
        racedEntry.resumeFromZero ||= resume;
        restoreEvents.close();
        // Self + any coalescers we accumulated while the restore was
        // in flight. Coalescers must not bump attachCount themselves
        // (they read it off the registered entry on the next tick).
        racedEntry.attachCount += 1 + coalesceState.count;
        const clientId = registerClient(racedEntry, req.clientId);
        recordAttachRef(racedEntry, clientId);
        let previousApprovalMode: ApprovalMode | undefined;
        if (req.approvalMode) {
          try {
            const result = await applyApprovalMode(
              racedEntry,
              req.approvalMode,
              false,
              clientId,
            );
            previousApprovalMode = result.previous;
          } catch (err) {
            await rollbackAttachRegistration(
              racedEntry,
              clientId,
              1 + coalesceState.count,
            );
            throw err;
          }
          try {
            assertAttachableSessionEntry(req.sessionId, racedEntry);
          } catch (error) {
            await rollbackApprovalModeForRejectedAttach(
              racedEntry,
              previousApprovalMode,
              clientId,
            );
            await rollbackAttachRegistration(
              racedEntry,
              clientId,
              1 + coalesceState.count,
            );
            throw error;
          }
        }
        let restorePromptAdmitted = false;
        if (options.deferRestorePrompt !== true) {
          restorePromptAdmitted = deferOrFireRestoreAskUserQuestionPrompt(
            racedEntry,
            restoreAskUserQuestionHint,
            req.clientId,
            clientId,
            options,
          );
        }
        const sourcePersisted = await applyRestoreSourceIfMissing(
          racedEntry,
          req,
        );
        try {
          await refreshGeneratedUiStatus(racedEntry);
          assertAttachableSessionEntry(req.sessionId, racedEntry);
        } catch (error) {
          if (previousApprovalMode !== undefined) {
            await rollbackApprovalModeForRejectedAttach(
              racedEntry,
              previousApprovalMode,
              clientId,
            );
          }
          await rollbackAttachRegistration(
            racedEntry,
            clientId,
            1 + coalesceState.count,
          );
          throw error;
        }
        if (options.deferRestorePrompt === true) {
          restorePromptAdmitted = deferOrFireRestoreAskUserQuestionPrompt(
            racedEntry,
            restoreAskUserQuestionHint,
            req.clientId,
            clientId,
            options,
          );
        }
        // A restore that raced another registration attaches to the live
        // entry; carry the same early artifact snapshot as a fresh restore.
        const racedArtifacts = await racedEntry.artifacts.listRestored();
        const raced = {
          sessionId: racedEntry.sessionId,
          workspaceCwd: racedEntry.workspaceCwd,
          ...(racedEntry.effectiveCwd !== racedEntry.workspaceCwd
            ? { currentCwd: racedEntry.effectiveCwd }
            : {}),
          attached: true,
          clientId,
          createdAt: racedEntry.createdAt,
          ...entryMetadataFields(racedEntry),
          state: racedEntry.restoreState ?? {},
          ...(racedArtifacts.length > 0 ? { artifacts: racedArtifacts } : {}),
          hasRunningBackgroundTasks: racedEntry.hasRunningBackgroundTasks,
          hasActivePrompt:
            restorePromptAdmitted ||
            racedEntry.promptActive ||
            racedEntry.goalTurnActive === true ||
            !!racedEntry.backgroundTurn,
          ...(racedEntry.backgroundTurn
            ? { backgroundTurn: racedEntry.backgroundTurn }
            : {}),
          ...(sourcePersisted !== undefined ? { sourcePersisted } : {}),
          ...replayFieldsFor(racedEntry, action, liveReplayMode, resume),
        };
        await ackLoadedShells(racedEntry, action, raced, req, ci?.connection);
        return raced;
      }

      const entry = createSessionEntry(
        ci,
        req.sessionId,
        workspaceKey,
        restoreEvents,
        {
          effectiveCwd: harness.extractAppliedInitialCwd(
            state,
            restoreInitialCwd,
          ),
          drainEarlyEvents: replayUpdates.length === 0,
          lifecycleReason: action,
          lastUserPromptAt: restoredTimeline.lastUserPromptAt,
          recencyAt: restoredTimeline.recencyAt,
          // Re-seed the persisted parent lineage the caller recovered from the
          // transcript, so a restored sub-session's status reports its parent.
          ...(req.parentSessionId
            ? { parentSessionId: req.parentSessionId }
            : {}),
          ...(req.sourceType ? { sourceType: req.sourceType } : {}),
          ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
        },
      );
      releaseAdmissionOnce();
      const restoredArtifactSnapshot = restoredArtifactSnapshotFromState(state);
      const publicState = publicRestoreState(state);
      entry.restoreState = publicState;
      entry.backgroundTurn = parseBackgroundNotificationTurn(
        state._meta?.['backgroundTurn'],
      );
      if (typeof state._meta?.['hasRunningBackgroundTasks'] === 'boolean') {
        entry.hasRunningBackgroundTasks =
          state._meta['hasRunningBackgroundTasks'];
      }
      Object.assign(entry, extractAutomaticMemoryMeta(state._meta));
      if (hostFs) {
        hydrateRestoredTitle(workspaceKey, req.sessionId, opts, entry);
      }
      entry.resumeFromZero = resume;
      if (replayPartial === true) {
        entry.restoreReplayPartial = true;
      }
      if (replayError !== undefined) {
        entry.restoreReplayError = replayError;
      }
      if (replayHasMore === true) {
        entry.restoreHistoryHasMore = true;
      }
      if (replayAnchorRecordId !== undefined) {
        entry.restoreHistoryAnchorRecordId = replayAnchorRecordId;
      }
      seedSnapshotCaches(entry, publicState);
      if (req.approvalMode && req.approvalMode !== entry.currentApprovalMode)
        approvalModeGuards.recordAbortedRoundtrip(entry.sessionId);
      const deferArtifactWorkspace = isReservedStandaloneSessionSourceType(
        entry.sourceType,
      );
      const artifactRestoreWarnings: string[] = [];
      if (deferArtifactWorkspace) {
        artifactRestoreWarnings.push(
          ...(await entry.artifacts.restore(restoredArtifactSnapshot, {
            workspaceAccess: 'metadata-only',
          })),
        );
      } else {
        artifactRestoreWarnings.push(
          ...(await entry.artifacts.restore(restoredArtifactSnapshot)),
        );
      }
      const legacyOnlyDrop = entry.artifacts.consumeLegacyOnlyRestore();
      for (const warning of artifactRestoreWarnings) {
        writeStderrLine(
          `[artifacts] session=${entry.sessionId} action=restore_warning warning=${JSON.stringify(
            warning,
          )}`,
        );
      }
      const artifactRestoreFailed =
        legacyOnlyDrop ||
        artifactRestoreWarnings.some((warning) =>
          isArtifactRestoreFailureWarning(warning),
        );
      if (deferArtifactWorkspace) {
        entry.pendingArtifactRestore = {
          ...(restoredArtifactSnapshot !== undefined
            ? { snapshot: restoredArtifactSnapshot }
            : {}),
          replayUpdates:
            restoredArtifactSnapshot === undefined || artifactRestoreFailed
              ? replayUpdates
              : [],
          warnings: artifactRestoreWarnings,
        };
      }
      if (replayUpdates.length > 0) {
        const pendingLiveEvents = entry.events.retainedEventsForReseed();
        const seedUpdates = ci.client.seedSessionUpdates(entry, replayUpdates, {
          ingestArtifacts:
            !deferArtifactWorkspace &&
            (restoredArtifactSnapshot === undefined || artifactRestoreFailed),
        });
        for (const event of pendingLiveEvents) entry.events.retain(event);
        await seedUpdates;
        if (
          historyPageSize !== undefined &&
          entry.events
            .snapshotReplay()
            ?.compactedTurns.some((event) => event.type === 'history_truncated')
        ) {
          entry.restoreHistoryHasMore = true;
        }
        ci.client.drainEarlyEvents(entry.sessionId, entry);
      }
      assertAttachableSessionEntry(req.sessionId, entry);
      const clientId = registerClient(entry, req.clientId);
      let previousApprovalMode: ApprovalMode | undefined;
      if (req.approvalMode) {
        previousApprovalMode = await applyApprovalModeForAttach(
          entry,
          req.approvalMode,
          clientId,
        );
        assertAttachableSessionEntry(req.sessionId, entry);
      }
      // Fold synchronous coalesce reservations into the new entry's
      // `attachCount`. By this point all coalescers that beat us must
      // have hit the inFlightRestores branch and bumped
      // `coalesceState.count`; later coalescers will hit the byId
      // early-return path instead and increment `entry.attachCount`
      // directly.
      entry.attachCount = coalesceState.count;
      registeredEntry = entry;
      let restorePromptAdmitted = false;
      if (options.deferRestorePrompt !== true) {
        restorePromptAdmitted = deferOrFireRestoreAskUserQuestionPrompt(
          entry,
          restoreAskUserQuestionHint,
          req.clientId,
          clientId,
          options,
        );
      }
      const sourcePersisted = entry.sourceType
        ? await persistSessionSource(entry, daemonOwnedStandaloneRestore)
        : undefined;
      try {
        await refreshGeneratedUiStatus(entry);
        assertAttachableSessionEntry(req.sessionId, entry);
      } catch (error) {
        if (previousApprovalMode !== undefined) {
          await rollbackApprovalModeForRejectedAttach(
            entry,
            previousApprovalMode,
            clientId,
          );
        }
        await rollbackAttachRegistration(entry, clientId);
        throw error;
      }
      if (options.deferRestorePrompt === true) {
        restorePromptAdmitted = deferOrFireRestoreAskUserQuestionPrompt(
          entry,
          restoreAskUserQuestionHint,
          req.clientId,
          clientId,
          options,
        );
      }
      const restoredArtifacts = await entry.artifacts.listRestored();
      // Explicit `session/load` / `session/resume` is "give me THIS
      // id"; it must NOT become the implicit attach target for
      // subsequent omitted-id `POST /session` callers under `single`
      // scope. Those callers asked for "any default", and silently
      // joining a restored live history would surprise them.
      // `defaultEntry` is reserved for sessions created through
      // `doSpawn` under `'single'` scope.
      const restored = {
        sessionId: entry.sessionId,
        workspaceCwd: entry.workspaceCwd,
        ...(entry.effectiveCwd !== entry.workspaceCwd
          ? { currentCwd: entry.effectiveCwd }
          : {}),
        attached: false,
        clientId,
        createdAt: entry.createdAt,
        ...entryMetadataFields(entry),
        ...(sourcePersisted !== undefined ? { sourcePersisted } : {}),
        state: entry.restoreState ?? {},
        ...(deferArtifactWorkspace || artifactRestoreWarnings.length > 0
          ? { artifactWarnings: artifactRestoreWarnings }
          : {}),
        ...(restoredArtifacts.length > 0
          ? { artifacts: restoredArtifacts }
          : {}),
        hasRunningBackgroundTasks: entry.hasRunningBackgroundTasks,
        hasActivePrompt:
          restorePromptAdmitted ||
          entry.promptActive ||
          entry.goalTurnActive === true ||
          !!entry.backgroundTurn,
        ...(entry.backgroundTurn
          ? { backgroundTurn: entry.backgroundTurn }
          : {}),
        ...replayFieldsFor(entry, action, liveReplayMode, resume),
      };
      await ackLoadedShells(entry, action, restored, req);
      return attachPromptTerminalReconciliation(
        restored,
        promptTerminalReconciliation,
      );
    })().finally(async () => {
      if (restoreLifecycle.phase === 'abandoned') return;
      releaseAdmissionOnce();
      ci?.pendingRestoreIds.delete(req.sessionId);
      // A restore admitted before a quarantine began lands a settled session
      // on the quarantined channel.
      if (ci) drainQuarantinedChannel(ci);
      // Pair with `markRestoreInFlight`. Once the IIFE settles, either
      // `createSessionEntry` ran (`drainEarlyEvents` already cleared
      // the tombstone) or the restore failed (handled below).
      ci?.client.clearRestoreInFlight(req.sessionId);
      pendingRestoreEvents.delete(req.sessionId);
      if (!registeredEntry) {
        restoreEvents.close();
        let removedRestoreEntry = false;
        const restoreEntry = byId.get(req.sessionId);
        if (restoreEntry?.events === restoreEvents) {
          byId.delete(req.sessionId);
          approvalModeGuards.recordTermination(req.sessionId);
          sessionReaper.start();
          await restoreEntry.attachments.close().catch((error) => {
            writeStderrLine(
              `qwen serve: failed to close attachments after restoring session ${JSON.stringify(req.sessionId)}: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
          ci?.sessionIds.delete(req.sessionId);
          emitSessionLifecycle({
            type: 'removed',
            sessionId: req.sessionId,
            workspaceCwd: restoreEntry.workspaceCwd,
            reason: 'restore_failed',
          });
          removedRestoreEntry = true;
        }
        if (
          removedRestoreEntry &&
          ci &&
          harness.hasNoChannelWork(ci.harness, {
            ignoreRestoreId: req.sessionId,
          })
        ) {
          ci.harness.emptyReapPending = true;
          ci.harness.isDying = true;
        }
        // On restore failure, purge any guardrail events that the
        // child buffered during this restore window AND re-tombstone
        // the id. Without this, a subsequent successful restore for
        // the same id within 60s would drain stale frames into the
        // new session. `markSessionClosed` already does both: refresh
        // tombstone + delete `earlyEvents[id]`.
        ci?.client.markSessionClosed(req.sessionId);
      }
      if (ci) {
        await harness.reapPendingEmptyChannel(ci.harness);
      }
    });

    void promise.then(
      () => {
        if (restoreLifecycle.phase === 'active') {
          telemetry.event('session.restore.public_result', {
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.result': 'success',
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            ...(ci ? { 'qwen-code.daemon.acp_channel.id': ci.id } : {}),
            'session.id': req.sessionId,
          });
          resolveSettlement();
        }
      },
      () => {
        if (restoreLifecycle.phase === 'active') {
          telemetry.event('session.restore.public_result', {
            'qwen-code.daemon.session_restore.action': action,
            'qwen-code.daemon.session_restore.result': 'failure',
            'qwen-code.daemon.session_restore.timeout_ms':
              sessionRestoreTimeoutMs,
            ...(ci ? { 'qwen-code.daemon.acp_channel.id': ci.id } : {}),
            'session.id': req.sessionId,
          });
          resolveSettlement();
        }
      },
    );

    inFlightRestores.set(req.sessionId, {
      action,
      historyReplay,
      ...(historyPageSize !== undefined ? { historyPageSize } : {}),
      liveReplayMode,
      hideInheritedHistory,
      publicPromise: promise,
      settlementPromise,
      lifecycle: restoreLifecycle,
      coalesceState,
    });
    releaseCapacity();
    void settlementPromise.finally(() => {
      const current = inFlightRestores.get(req.sessionId);
      if (current?.settlementPromise === settlementPromise) {
        inFlightRestores.delete(req.sessionId);
        // Delete BEFORE settling: `hasNoChannelWork` counts in-flight
        // restores as channel work, so this restore's own entry would
        // otherwise block the reap of a channel it left empty.
        if (ci) void harness.startIdleTimer(ci.harness, 'session restore');
        void harness.settleReleasedRuntimeWork('session restore');
      }
    });
    return await promise;
  }

  async function closeSessionImpl(
    sessionId: string,
    context?: BridgeClientRequestContext,
    closeOpts?: CloseSessionOpts,
    retirement?: SessionRetirementIdentity,
  ): Promise<void> {
    if (shuttingDown) throw new WorkspaceDrainingError(boundWorkspace ?? '');
    if (closeOpts?.cause !== 'workspace_runtime_stop')
      assertRuntimeNotStopping();
    const forDeletion = closeOpts?.forDeletion === true;
    const entry = byId.get(sessionId);
    if (!entry) {
      if (forDeletion || retirement)
        approvalModeGuards.recordTermination(sessionId);
      throw new SessionNotFoundError(sessionId);
    }
    if (entry.closing && !(forDeletion && entry.deleteCloseUnconfirmed)) {
      throw new SessionNotFoundError(
        sessionId,
        'The session is already closing',
        'session_closing',
      );
    }
    const requireIdle = closeOpts?.requireIdle === true;
    if (requireIdle) {
      const state = entryActiveWorkState(entry);
      if (state !== 'idle') {
        throw new SessionBusyError(
          sessionId,
          `Session ${sessionId} has active or unconfirmed work (state: ${state})`,
        );
      }
    }
    if (closeOpts?.closeIfUnheld === true) {
      if (context?.clientId !== undefined) {
        resolveTrustedClientId(entry, context.clientId);
      }
      if (entry.activeWorkCloseInFlight) return;
      await closeIfChildUnheld(entry, {
        trigger: closeOpts.reason ?? 'conditional_close',
        closeReason: closeOpts.reason ?? 'client_close',
        allowCondemnedOwnerClose: false,
        context,
        closeOpts,
      });
      return;
    }
    let originatorClientId: string | undefined;
    if (context?.clientId !== undefined) {
      originatorClientId = resolveTrustedClientId(entry, context.clientId);
    }
    if (retirement) retirementLedger?.begin(retirement);
    entry.terminationPending = forDeletion || !!retirement;
    entry.closing = true;
    delete entry.deleteCloseUnconfirmed;
    // DAEMON-005: remember the deferred-close stamp before clearing it. If the
    // child refuses the close, the session is still alive and may need the
    // grace window again once the prompt settles and no subscriber remains.
    const deferredCloseStamp = entry.promptSettledAt;
    clearPromptSettledClose(entry);
    const reason = closeOpts?.reason ?? 'client_close';
    writeStderrLine(
      `qwen serve: closing session ${JSON.stringify(sessionId)}` +
        ` (reason: ${reason})` +
        (originatorClientId
          ? ` by client ${JSON.stringify(originatorClientId)}`
          : ''),
    );
    telemetry.event('session.close', {
      'qwen-code.daemon.bridge.operation': 'session.close',
      'session.id': sessionId,
      'session.close.reason': reason,
    });
    // HAZARD: Resolve the channel via `channelInfoForEntry(entry)` (search
    // `aliveChannels` for the entry's actual channel) instead of the
    // module-scoped `channelInfo` (the CURRENT attach target). The two
    // diverge during the channel-overlap window — A dying, B freshly
    // spawned as `channelInfo` — where capturing `channelInfo` would
    // (1) skip the `sessionIds.delete()` since `B.channel !==
    // entry.channel`, and (2) call `markSessionClosed` on B's client
    // instead of A's. The regression test is single-channel smoke only
    // and WILL NOT fail if this reverts to module-scoped channelInfo.
    // Keep `channelInfoForEntry(entry)` until a deterministic overlap
    // test lands.
    const ci = channelInfoForEntry(entry);
    if (!ci) {
      writeStderrLine(
        `qwen serve: closeSession channelInfoForEntry returned undefined ` +
          `for session ${JSON.stringify(sessionId)} — channel cleanup skipped (entry's channel already torn down)`,
      );
    }
    let agentSessionCloseResult: 'closed' | 'active' | 'unknown';
    try {
      // Resolve permission waits before asking the agent to drain active turns;
      // otherwise a turn blocked in requestPermission can deadlock close.
      if (!requireIdle) {
        // A permission reply can reach ACP before the native close abort.
        if (
          closeOpts?.cause !== 'workspace_runtime_stop' &&
          closeOpts?.cancelReason === 'user'
        ) {
          permissionMediator.cancelForTurnCancel(sessionId);
        }
        permissionMediator.forgetSession(sessionId);
        entry.pendingPermissionIds.clear();
        entry.pendingInteractions.clear();
      }
      agentSessionCloseResult = await notifyAgentSessionClose(
        entry,
        ci,
        'closeSession',
        {
          throwOnFailure: true,
          requireFlush: forDeletion || closeOpts?.requireAgentClose === true,
          onlyIfUnheld: requireIdle,
          skipTitleReanchor: closeOpts?.skipTitleReanchor,
          cancelReason:
            closeOpts?.cause === 'workspace_runtime_stop'
              ? undefined
              : closeOpts?.cancelReason,
          ...(!forDeletion && closeOpts?.agentCloseTimeoutMs !== undefined
            ? { timeoutMs: closeOpts.agentCloseTimeoutMs }
            : {}),
          ...(retirement
            ? {
                retirement,
                receiptTimeoutMs: RETIREMENT_NATIVE_RECEIPT_WAIT_MS,
              }
            : {}),
        },
      );
      if (
        !requireIdle &&
        (forDeletion || closeOpts?.cause === 'workspace_runtime_stop') &&
        agentSessionCloseResult !== 'closed'
      ) {
        throw new RequestError(
          -32603,
          'Agent did not acknowledge session close',
        );
      }
    } catch (error) {
      // A child RequestError is a definitive close refusal: the child kept
      // the session live, so a retry is safe. A transport failure has an
      // unknown outcome because the close RPC may already have succeeded.
      // Terminate that process so its leases become stale and channel-exit
      // cleanup removes every bridge entry it owned.
      const retirementRefused =
        retirement &&
        error instanceof SessionRetirementError &&
        error.code === 'session_retire_unavailable';
      if (retirement && !retirementRefused) {
        // The durable fence remains authoritative after any ambiguous close.
        // Do not terminate a shared ACP child and disturb other sessions.
        throw error;
      }
      if (retirementRefused || isDefinitiveAcpRequestError(error)) {
        if (retirementRefused) retirementLedger?.releaseNotStarted(retirement);
        entry.terminationPending = false;
        entry.closing = false;
        // DAEMON-005: the child refused the close and the session remains live.
        // Restore the prompt-settled grace stamp so the grace window continues
        // to hold the session open and a reconnecting poll-based client can
        // still cancel the deferred close. Do not re-arm the timer here: the
        // deferred-close path would just call closeSessionImpl again and be
        // refused again. The idle reaper closes the session once the grace
        // window expires.
        if (deferredCloseStamp !== null) {
          entry.promptSettledAt = deferredCloseStamp;
        }
      } else if (forDeletion) {
        entry.deleteCloseUnconfirmed = true;
      } else if (ci) {
        await harness.killChannelWithLog(
          ci.harness,
          `recover unknown close outcome for session ${JSON.stringify(sessionId)}`,
        );
      } else {
        entry.terminationPending = false;
        entry.closing = false;
      }
      throw error;
    }
    if (requireIdle && agentSessionCloseResult !== 'closed') {
      if (retirement) retirementLedger?.releaseNotStarted(retirement);
      entry.terminationPending = false;
      entry.closing = false;
      if (deferredCloseStamp !== null) {
        entry.promptSettledAt = deferredCloseStamp;
      }
      if (retirement) {
        throw new SessionRetirementError(
          'session_retire_busy',
          'The native owner refused retirement before starting it',
          retirement,
        );
      }
      throw new SessionBusyError(
        sessionId,
        `Session ${sessionId} has active or unconfirmed work (state: ${agentSessionCloseResult})`,
      );
    }
    if (requireIdle) {
      permissionMediator.forgetSession(sessionId);
      entry.pendingPermissionIds.clear();
      entry.pendingInteractions.clear();
    }
    if (defaultEntry === entry) defaultEntry = undefined;
    if (ci && ci.channel === entry.channel) {
      ci.sessionIds.delete(sessionId);
    }
    // Agent-owned state, including the writer lease, is gone before bridge
    // visibility is removed. A failed strict close remains retryable.
    if (entry.promptActive) {
      entry.wakeUserInputWait?.();
      entry.promptActive = false;
      activePromptCounter--;
      touchActivity(entry);
    }
    approvalModeGuards.recordClosed(sessionId, forDeletion || !!retirement);
    byId.delete(sessionId);
    sessionReaper.start();
    telemetry.metrics?.sessionLifecycle('close');
    emitSessionLifecycle({
      type: 'removed',
      sessionId,
      workspaceCwd: entry.workspaceCwd,
      reason,
    });
    // Tombstone the closed sessionId so any late `extNotification`
    // from the (now-defunct) child can't seed the early-event buffer
    // and leak into a future load/resume of the same persisted id.
    ci?.client.markSessionClosed(sessionId);
    finishStartupEventSuppression(entry, 'discard');
    // DAEMON-002/005: publish the formal terminal for every still-pending
    // prompt (active AND queued) before `session_closed` and the bus close
    // below — afterwards the bus swallows publishes and subscribers keyed
    // on promptId would never see a turn terminal.
    flushPromptTerminals(
      entry,
      'session_closed',
      'session closed before the prompt completed',
    );
    try {
      entry.events.publish({
        type: 'session_closed',
        data: {
          sessionId,
          reason,
          ...(closeOpts?.cause ? { cause: closeOpts.cause } : {}),
          // `data.closedBy` is kept for back-compat with existing
          // wire consumers; new code should read envelope-level
          // `originatorClientId` (matches `session_metadata_updated`,
          // `model_switched`, `approval_mode_changed`, etc.).
          ...(originatorClientId ? { closedBy: originatorClientId } : {}),
        },
        ...(originatorClientId ? { originatorClientId } : {}),
      });
    } catch {
      /* bus already closed */
    }
    // `session_closed` is terminal. Close the bus before ACP cancel so any
    // late cancellation frames from the agent are intentionally dropped.
    entry.events.close();
    await entry.attachments.close().catch((error) => {
      writeStderrLine(
        `qwen serve: failed to close attachments for session ${JSON.stringify(sessionId)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    if (agentSessionCloseResult !== 'closed') {
      try {
        const cancelActivePrompt = () =>
          telemetry.withSpan(
            'session.close.cancel_active_prompt',
            {
              'qwen-code.daemon.bridge.operation':
                'session.close.cancel_active_prompt',
              'session.id': sessionId,
            },
            async () =>
              await withTimeout(
                entry.connection.cancel({ sessionId }),
                initTimeoutMs,
                'closeSession cancel',
              ),
          );
        if (ci) {
          await harness.withWorkspaceControl(ci.harness, cancelActivePrompt);
        } else {
          await cancelActivePrompt();
        }
      } catch {
        /* no active prompt or session already torn down */
      }
    }
    if (ci) {
      await harness.reapPendingEmptyChannel(ci.harness);
      if (!ci.harness.isDying) {
        await harness.startIdleTimer(ci.harness, `closeSession "${sessionId}"`);
      }
    }
  }

  function copyRuntimeStop(
    result: BridgeRuntimeStopResult,
  ): BridgeRuntimeStopResult {
    return {
      ...result,
      channels: result.channels.map((channel) => ({ ...channel })),
      affectedSessionIds: [...result.affectedSessionIds],
      closedSessionIds: [...result.closedSessionIds],
      interruptedSessionIds: [...result.interruptedSessionIds],
      remainingSessionIds: [...result.remainingSessionIds],
    };
  }

  // Every live channel, workspace control first.
  function runtimeStopTargets(): ChannelInfo[] {
    const control = liveChannelInfo();
    return liveChannelInfos().sort(
      (a, b) => Number(b === control) - Number(a === control),
    );
  }

  function runtimeStopSnapshot(): BridgeRuntimeStopSnapshot {
    const channels = runtimeStopTargets();
    const blockedReasons: string[] = [];
    if (
      shuttingDown ||
      runtimeStop ||
      [...harness.values()].some((c) => c.isDying) ||
      // A quarantined channel is already on its way out, and one whose
      // process tree the registry has not released yet is not gone.
      [...channelInfos()].some((c) => c.quarantine !== undefined) ||
      releasingQuarantines.size > 0
    )
      blockedReasons.push('stopping');
    if (channels.length === 0) blockedReasons.push('not_live');
    else if (channels.some((ci) => !ci.channel.registryReleased))
      blockedReasons.push('release_unavailable');
    if (
      [...harness.startups()].length ||
      inFlightSpawns.size ||
      inFlightRestores.size ||
      abandonedNewSessionSettlements.size ||
      harness.runtimeOperationReservations ||
      harness.pendingKeepAliveCount ||
      inFlightSessionIdReservations.size ||
      abandonedSessionIdReservations.size ||
      channels.some(
        (ci) => ci.sessionSpawnsInFlight || ci.pendingRestoreIds.size,
      )
    )
      blockedReasons.push('session_start_pending');
    if (
      channels.some(
        (ci) =>
          ci.harness.workspaceControlInFlight ||
          ci.workspaceMcpDiscoveryInFlight ||
          ci.workspaceMcpAuthenticationServerNames.size,
      )
    )
      blockedReasons.push('workspace_control_pending');
    if (
      [...byId.values()].some(
        (e) =>
          isClosingOrAuthorizingClose(e) ||
          resetPendingBarrier.isPending(e.sessionId),
      )
    )
      blockedReasons.push('session_closing');
    return {
      ...(channels[0] ? { channelId: channels[0].id } : {}),
      // Epochs are allocated monotonically, so a channel started after this
      // snapshot always raises the newest one and stales its confirmation.
      runtimeEpoch:
        channels.length > 0
          ? Math.max(...channels.map((ci) => ci.harness.runtimeEpoch))
          : harness.epoch,
      channels: channels.map((ci) => ({
        channelId: ci.id,
        runtimeEpoch: ci.harness.runtimeEpoch,
        ...(ci.harness.executionEngine
          ? { executionEngine: ci.harness.executionEngine }
          : {}),
      })),
      stopToken: runtimeStopToken,
      blockedReasons,
      sessions: [...byId.values()].map((entry) => {
        const summary = toSessionSummary(entry);
        return {
          sessionId: entry.sessionId,
          displayName: summary.displayName,
          hasActivePrompt: summary.hasActivePrompt,
          queuedPrompts:
            entry.pendingPromptList.filter((p) => p.state === 'queued').length +
            entry.midTurnMessageQueue.length,
          isWaitingForPermission: summary.isWaitingForPermission === true,
          isWaitingForUserQuestion: summary.isWaitingForUserQuestion === true,
          ...(summary.hasRunningBackgroundTasks !== undefined
            ? { hasRunningBackgroundTasks: summary.hasRunningBackgroundTasks }
            : {}),
        };
      }),
      ...(lastRuntimeStop
        ? { lastStop: copyRuntimeStop(lastRuntimeStop) }
        : {}),
    };
  }

  function stopWorkspaceRuntime(
    request: BridgeRuntimeStopRequest,
    timeoutMs = 60_000,
  ): Promise<BridgeRuntimeStopResult> {
    if (
      lastRuntimeStop?.stopToken === request.expectedStopToken &&
      lastRuntimeStop.channelId === request.expectedChannelId &&
      lastRuntimeStop.runtimeEpoch === request.expectedRuntimeEpoch
    ) {
      return (
        runtimeStop?.promise ??
        Promise.resolve(copyRuntimeStop(lastRuntimeStop))
      );
    }
    const snapshot = runtimeStopSnapshot();
    const ids = snapshot.sessions.map((session) => session.sessionId).sort();
    if (
      request.confirmInterruptions !== true ||
      snapshot.stopToken !== request.expectedStopToken ||
      snapshot.channelId !== request.expectedChannelId ||
      snapshot.runtimeEpoch !== request.expectedRuntimeEpoch ||
      JSON.stringify(ids) !==
        JSON.stringify([...request.expectedSessionIds].sort())
    ) {
      throw new WorkspaceRuntimeStopError('workspace_runtime_stop_stale');
    }
    if (
      snapshot.blockedReasons.length ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0
    ) {
      throw new WorkspaceRuntimeStopError('workspace_runtime_stop_blocked');
    }
    const channels = runtimeStopTargets();
    const released = Promise.all(
      channels.map((ci) => ci.channel.registryReleased!),
    );
    const receipt: BridgeRuntimeStopResult = {
      channelId: snapshot.channelId!,
      runtimeEpoch: snapshot.runtimeEpoch,
      channels: snapshot.channels.map((channel) => ({ ...channel })),
      stopToken: runtimeStopToken,
      state: 'stopping',
      stopped: false,
      released: false,
      affectedSessionIds: ids,
      closedSessionIds: [],
      interruptedSessionIds: [],
      remainingSessionIds: [...ids],
    };
    lastRuntimeStop = receipt;
    runtimeStopToken = randomUUID();
    harness.cancelIdleTimer();
    const deadline = Date.now() + timeoutMs;
    const operation = {
      channels,
      promise: Promise.resolve(receipt),
      completion: Promise.resolve(receipt),
    };
    runtimeStop = operation;
    void released.then(() => {
      receipt.released = true;
    });
    operation.completion = Promise.resolve().then(async () => {
      try {
        for (const sessionId of ids) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            receipt.state = 'incomplete';
            receipt.error =
              'Session close budget exhausted; remaining sessions were not closed.';
            return copyRuntimeStop(receipt);
          }
          receipt.interruptedSessionIds.push(sessionId);
          try {
            await closeSessionImpl(sessionId, undefined, {
              cause: 'workspace_runtime_stop',
              requireAgentClose: true,
              agentCloseTimeoutMs: Math.min(initTimeoutMs, remainingMs),
            });
            receipt.closedSessionIds.push(sessionId);
            receipt.remainingSessionIds = receipt.remainingSessionIds.filter(
              (id) => id !== sessionId,
            );
          } catch (error) {
            receipt.error =
              error instanceof Error ? error.message : String(error);
            const exited = channels.filter(
              (ci) => ci.harness.isDying || !harness.has(ci.harness),
            );
            if (exited.length > 0) {
              // Root exit/transport failure can precede the owned descendants.
              await Promise.all(
                exited.map((ci) => ci.channel.registryReleased),
              );
              receipt.remainingSessionIds = ids.filter((id) => byId.has(id));
              receipt.interruptedSessionIds = ids.filter(
                (id) =>
                  receipt.interruptedSessionIds.includes(id) || !byId.has(id),
              );
            }
            receipt.state = 'incomplete';
            return copyRuntimeStop(receipt);
          }
        }
        const failure = (
          await Promise.allSettled(
            channels.map((ci) => harness.stopChannel(ci.harness)),
          )
        ).find((result) => result.status === 'rejected');
        if (failure) {
          receipt.state = 'failed';
          receipt.error =
            failure.reason instanceof Error
              ? failure.reason.message
              : String(failure.reason);
        }
        await released;
        receipt.state = 'stopped';
        receipt.stopped = true;
        return copyRuntimeStop(receipt);
      } finally {
        if (runtimeStop === operation) runtimeStop = undefined;
        // The stop cancelled idle timers; channels it left running return to
        // the idle policy.
        for (const ci of channels) {
          if (!ci.harness.isDying && harness.has(ci.harness)) {
            void harness.startIdleTimer(ci.harness, 'workspace runtime stop');
          }
        }
      }
    });
    let timer: ReturnType<typeof setTimeout>;
    operation.promise = Promise.race([
      operation.completion,
      new Promise<BridgeRuntimeStopResult>((resolve) => {
        timer = setTimeout(() => {
          receipt.state = 'failed';
          receipt.error ??=
            'Workspace stop timed out before cleanup completed.';
          resolve(copyRuntimeStop(receipt));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    return operation.promise;
  }

  sessionReaper.start();

  const rememberMidTurnId = (ring: string[], messageId: string) => {
    ring.push(messageId);
    if (ring.length > MID_TURN_RECONCILIATION_RING_SIZE) {
      ring.splice(0, ring.length - MID_TURN_RECONCILIATION_RING_SIZE);
    }
  };

  const promoteMidTurnMessage = (
    entry: SessionEntry,
    messageId: string,
    text: string,
    originatorClientId?: string,
    content?: readonly BridgePromptContentBlock[],
    eventDetailMode?: LiveReplayMode,
  ): boolean => {
    // Drop references that are already gone BEFORE admission: the admission
    // check throws on the first dead reference, and the fallback would then
    // replace the ENTIRE prompt with the marker, discarding the siblings the
    // store still holds.
    const resolvableBlocks: BridgePromptContentBlock[] = [];
    let degraded = 0;
    for (const block of content ?? []) {
      try {
        entry.attachments.assertReference(block);
        resolvableBlocks.push(block);
      } catch (error) {
        if (!(error instanceof SessionAttachmentReferenceError)) throw error;
        degraded += 1;
      }
    }
    let prompt: BridgePromptContentBlock[] = [
      ...(text ? [{ type: 'text', text } as ContentBlock] : []),
      ...resolvableBlocks,
    ];
    if (degraded > 0) {
      prompt = withAttachmentDegradationMarker(prompt);
    }
    const context = {
      promptId: messageId,
      promotedMidTurn: { originatorClientId },
      onPromptAdmitted: () => {
        rememberMidTurnId(entry.promotedMidTurnMessageIds, messageId);
      },
    };
    const sendFallback = () =>
      bridgeApi.sendPrompt(
        entry.sessionId,
        {
          sessionId: entry.sessionId,
          eventDetailMode,
          prompt: withAttachmentDegradationMarker(
            text ? [{ type: 'text', text } as ContentBlock] : [],
          ),
        },
        undefined,
        context,
      );
    let result: Promise<PromptResponse>;
    try {
      result = bridgeApi.sendPrompt(
        entry.sessionId,
        {
          sessionId: entry.sessionId,
          eventDetailMode,
          prompt,
        },
        undefined,
        context,
      );
    } catch (error) {
      try {
        if (!(error instanceof SessionAttachmentReferenceError)) throw error;
        result = sendFallback();
      } catch (fallbackError) {
        writeStderrLine(
          `[mid-turn] session=${JSON.stringify(entry.sessionId)} failed to run promoted message ${JSON.stringify(messageId)}: ${JSON.stringify(fallbackError instanceof Error ? fallbackError.message : String(fallbackError))}`,
        );
        return false;
      }
    }
    // SessionAttachmentReferenceError can no longer reject this result
    // asynchronously: admission-time reference checks throw synchronously
    // (handled above) and dispatch degrades in place.
    void result.catch((error: unknown) => {
      writeStderrLine(
        `[mid-turn] session=${JSON.stringify(entry.sessionId)} failed to run promoted message ${JSON.stringify(messageId)}: ${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    });
    return true;
  };

  /**
   * Hand back every mid-turn message the turn that just ended never drained:
   * `queueOnly` callers drive their own follow-through, everything else starts
   * through the normal prompt path.
   */
  const settleUndrainedMidTurnMessages = (
    entry: SessionEntry,
    messages: readonly MidTurnQueueEntry[],
  ) => {
    for (const message of messages) {
      if (message.queueOnly) {
        try {
          message.onSettledWithoutDrain?.();
        } catch (error) {
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} failed to hand undrained queue-only message ${JSON.stringify(message.messageId)} back to its caller: ${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
          );
        }
        continue;
      }
      const promoted = promoteMidTurnMessage(
        entry,
        message.messageId,
        message.text,
        message.originatorClientId,
        message.content,
        message.eventDetailMode,
      );
      // Refused (for example on a quarantined channel): the message left the
      // queue without a turn, so take it out of the queue views that showed
      // it. It is not remembered as settled, so a retry is refused again
      // rather than acknowledged.
      if (!promoted && message.originatorClientId) {
        try {
          entry.events.publish({
            type: 'pending_prompt_completed',
            promptId: message.messageId,
            data: {
              sessionId: entry.sessionId,
              promptId: message.messageId,
              state: 'removed',
            },
            originatorClientId: message.originatorClientId,
          });
        } catch {
          /* bus may be closed during session teardown */
        }
      }
    }
  };

  /**
   * Close the Goal turn's drain window. A Goal turn drains the mid-turn queue
   * from inside the child, so a message enqueued after its last drain would
   * otherwise sit in the queue with nothing scheduled to consume it — the same
   * race the prompt settle already closes. Promoting is the supported path
   * while a Goal is still active: the child's `claimGoalTurn` makes the
   * promoted prompt wait for the permit and run as the next Goal turn.
   */
  const settleMidTurnQueueAfterAutomaticTurn = (sessionId: string) => {
    const entry = byId.get(sessionId);
    if (!entry) return;
    delete entry.sendNowAfterDrains;
    advanceTurnActivity(entry);
    entry.sessionLastSeenAt = Date.now();
    touchActivity(entry);
    // A prompt owns the queue and settles it on its own terminal; a Goal turn
    // that started again already re-armed the child's drain.
    if (
      entry.goalTurnActive === true ||
      entry.backgroundTurn !== undefined ||
      entry.pendingPromptCount > 0 ||
      entry.closing
    ) {
      return;
    }
    const undrained = entry.midTurnMessageQueue.splice(0);
    if (undrained.length === 0) return;
    settleUndrainedMidTurnMessages(entry, undrained);
  };

  const trustedStandaloneSpawnRequests = new WeakMap<
    BridgeSpawnRequest,
    { dispatched: boolean }
  >();
  // Runtime-added MCP servers live only in the live child. Keep their names
  // so a paired Bridge can tell that the Managed engine cannot reproduce this
  // runtime's configuration.
  const runtimeMcpServerNames = new Set<string>();
  let runtimeMcpServerChannelId: string | undefined;
  const runtimeMcpServerConfigs = new Map<string, Record<string, unknown>>();
  const runtimeMcpServerDisabled = new Set<string>();
  let runtimeMcpServerConfigRevision = 0;
  const runtimeMcpShards = createRuntimeMcpShardSynchronizer({
    enabled: shardingEnabled,
    configs: runtimeMcpServerConfigs,
    disabled: runtimeMcpServerDisabled,
    revision: () => runtimeMcpServerConfigRevision,
    timeoutMs: MCP_RESTART_SERVER_DEADLINE_MS,
    context: shardBroadcastContext(),
  });

  function startSessionGeneration(
    sessionId: string,
    prompt: string,
    signal: AbortSignal,
    context?: BridgeClientRequestContext,
    purpose?: 'btw',
  ): AsyncIterable<BridgeGenerationStreamEvent> {
    const entry = byId.get(sessionId);
    if (!entry) throw new SessionNotFoundError(sessionId);
    const info = channelInfoForEntry(entry);
    if (!info || info.harness.isDying)
      throw new SessionNotFoundError(sessionId);
    resolveTrustedClientId(entry, context?.clientId);
    const endSideRequest = beginSideRequest(entry);

    const requestId = randomUUID();
    const queue = new GenerationStreamQueue<BridgeGenerationStreamEvent>(
      GENERATION_STREAM_QUEUE_CAPACITY,
    );
    const request = {
      sessionId,
      connection: entry.connection,
      queue,
      settled: false,
    };
    generationRequests.set(requestId, request);

    const cancel = () => {
      if (request.settled) return;
      request.settled = true;
      generationRequests.delete(requestId);
      queue.close();
      void requestChild(
        entry.connection,
        SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
        { sessionId, requestId },
      ).catch(() => undefined);
    };
    signal.addEventListener('abort', cancel, { once: true });

    if (signal.aborted) {
      cancel();
      endSideRequest();
      return queue;
    }

    void raceLongLived(
      withTimeout(
        requestChild(
          entry.connection,
          SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
          { sessionId, requestId, prompt, ...(purpose ? { purpose } : {}) },
        ),
        purpose === 'btw'
          ? SESSION_BTW_STREAM_TIMEOUT_MS
          : SESSION_GENERATION_TIMEOUT_MS,
        SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
      ),
      getTransportClosedReject(entry),
    )
      .then((response) => {
        if (request.settled) return;
        if (response.cancelled === true) {
          queue.close();
          return;
        }
        const { model, modelSource, inputTokens, outputTokens } = response;
        if (
          typeof model !== 'string' ||
          (modelSource !== 'fast' && modelSource !== 'main')
        ) {
          throw new Error('Malformed generation completion');
        }
        const accepted = queue.push({
          type: 'done',
          requestId,
          model,
          modelSource,
          ...(typeof inputTokens === 'number' ? { inputTokens } : {}),
          ...(typeof outputTokens === 'number' ? { outputTokens } : {}),
        });
        if (accepted) queue.close();
        else queue.fail(new Error('Generation stream consumer too slow'));
      })
      .catch((error: unknown) => {
        if (!request.settled) {
          queue.fail(error);
          if (purpose === 'btw' && error instanceof BridgeTimeoutError)
            cancel();
        }
      })
      .finally(() => {
        request.settled = true;
        signal.removeEventListener('abort', cancel);
        generationRequests.delete(requestId);
        endSideRequest();
      });

    return queue;
  }

  const titleSuggestionDeps: SessionTitleSuggestionDeps<
    SessionEntry,
    ChannelInfo
  > = {
    getLiveEntry: (id) => byId.get(id),
    channelInfoForEntry,
    beginSideRequest: (entry) => beginSideRequest(entry, false),
    resolveTrustedClientId,
    getTransportClosedReject,
    getChannelClosedReject,
    withEnsuredWorkspaceControl,
    raceLongLived,
    withTimeout,
    recapTimeoutMs: SESSION_RECAP_TIMEOUT_MS,
    onDiagnosticLine: opts.onDiagnosticLine,
  };

  const isolated = privateThreads({
    workspace: boundWorkspace,
    assertOpen: assertFreshSessionAdmissionOpen,
    emit: emitSessionLifecycle,
    markChanged: liveSummary.markChanged,
    touchActivity: () => (lastActivityTimestamp = Date.now()),
    reservations: inFlightSessionIdReservations,
    capacity: () => capacityEviction.tryReserveSlotSync(),
    admission: createLazyFreshSessionAdmission,
    check(sessionId) {
      retirementLedger?.assertOpen(sessionId);
      if (
        executionEngines ||
        bridgeApi.hasSessionOrPendingRegistration(sessionId)
      ) {
        throw new Error('Private session unavailable');
      }
    },
  });
  const bridgeApi: AcpSessionBridge = {
    ...(executionEngines ? {} : { reservePrivateSession: isolated.reserve }),
    // Derived once from the frozen overrides and the configured channel
    // factory; immutable for the bridge's lifetime.
    mandatoryLeaseAttested,
    setLiveScreenContextCaptureHandler(handler) {
      liveScreenContextCaptureHandler = handler;
    },
    setLiveTaskToolRequestHandler(handler) {
      liveTaskToolRequestHandler = handler;
    },
    setLiveSpeakToUserHandler(handler) {
      liveSpeakToUserHandler = handler;
    },
    getQuarantinedChannels(): BridgeChannelQuarantineSnapshot[] {
      return collectQuarantinedChannelSnapshots(
        [...channelInfos(), ...releasingQuarantines],
        channelUnavailableReason,
        quarantineDrainTimeoutMs,
      );
    },
    getDaemonStatusSnapshot(): BridgeDaemonStatusSnapshot {
      const quarantinedChannels = collectQuarantinedChannelSnapshots(
        [...channelInfos(), ...releasingQuarantines],
        channelUnavailableReason,
        quarantineDrainTimeoutMs,
      );
      return {
        limits: {
          maxSessions: maxSessions === Infinity ? null : maxSessions,
          maxPendingPromptsPerSession:
            maxPendingPromptsPerSession === Infinity
              ? null
              : maxPendingPromptsPerSession,
          eventRingSize,
          eventRingMaxBytes,
          compactedReplayMaxBytes,
          maxJournalEvents,
          maxJournalBytes,
          journalGrowth:
            journalGrowthPoolBytes !== undefined
              ? {
                  poolBytes: journalGrowthPoolBytes,
                  hardCapBytes: JOURNAL_GROWTH_HARD_CAP_BYTES,
                }
              : null,
          channelIdleTimeoutMs: harness.configuredChannelIdleTimeoutMs(),
          sessionIdleTimeoutMs,
          sessionPromptSettledCloseGraceMs,
          maxSessionsPerChild:
            maxSessionsPerChild === Infinity ? null : maxSessionsPerChild,
        },
        sessionCount: byId.size + isolated.live.size,
        privateSessionCount: isolated.live.size,
        pendingPermissionCount: permissionMediator.pendingCount,
        channelLive: liveChannelInfos().length > 0,
        liveChannelCount: liveChannelInfos().length,
        legacyWorkers: legacyWorkers(),
        ...(quarantinedChannels.length > 0 ? { quarantinedChannels } : {}),
        permissionPolicy: permissionMediator.policy,
        sessions: [...byId.values()].map((entry) => {
          const journalLimits = entry.events.journalLimits();
          const retention = entry.events.retentionSnapshot();
          return {
            sessionId: entry.sessionId,
            workspaceCwd: entry.workspaceCwd,
            createdAt: entry.createdAt,
            ...(entry.displayName ? { displayName: entry.displayName } : {}),
            clientCount: entry.clientIds.size,
            subscriberCount: entry.events.subscriberCount,
            attachCount: entry.attachCount,
            pendingPromptCount: entry.pendingPromptCount,
            pendingPermissionCount: entry.pendingPermissionIds.size,
            hasActivePrompt: hasInFlightPromptActivity(entry),
            hasRunningBackgroundTasks: entry.hasRunningBackgroundTasks,
            ...(entry.backgroundTurn
              ? { backgroundTurn: entry.backgroundTurn }
              : {}),
            lastEventId: entry.events.lastEventId,
            eventRingCount: retention.ringCount,
            eventRingBytes: retention.ringBytes,
            ...(retention.earliestEventId !== undefined
              ? { eventRingEarliestEventId: retention.earliestEventId }
              : {}),
            eventRingEvictedEvents: retention.evictedEvents,
            eventRingEvictedBytes: retention.evictedBytes,
            availableCommandsSnapshotBytes:
              retention.availableCommandsSnapshotBytes,
            ...(entry.sessionLastSeenAt !== undefined
              ? { lastSeenAt: entry.sessionLastSeenAt }
              : {}),
            ...(entry.currentModelId
              ? { currentModelId: entry.currentModelId }
              : {}),
            ...(entry.currentApprovalMode
              ? { currentApprovalMode: entry.currentApprovalMode }
              : {}),
            ...(entry.planExecutionMode
              ? { planExecutionMode: entry.planExecutionMode }
              : {}),
            maxJournalEvents: journalLimits?.maxEvents ?? maxJournalEvents,
            maxJournalBytes: journalLimits?.maxBytes ?? maxJournalBytes,
          };
        }),
      };
    },

    get sessionCount() {
      return byId.size + isolated.live.size;
    },

    get pendingPromptTotal() {
      // Queue-depth gauge for the Daemon Status "Queued" chart: count only
      // prompts still waiting in the per-session FIFO (`state === 'queued'`),
      // NOT the running one. `pendingPromptCount` bundles running + queued, so
      // summing it would overstate backpressure by the number of in-flight
      // prompts and shadow the separate "Active tasks" line. Cheap: each list
      // is bounded by maxPendingPromptsPerSession.
      let total = 0;
      for (const entry of byId.values()) {
        for (const pending of entry.pendingPromptList) {
          if (pending.state === 'queued') total += 1;
        }
      }
      return total;
    },

    // Daemon Status child-resource: sync cache read for the sampler + the async
    // refresh it fires each tick to update that cache.
    getChildResourceSnapshot,
    refreshChildResource,

    get activePromptCount() {
      return activePromptCounter + isolated.activeCount();
    },

    get activeWork() {
      if (isolated.activeCount() > 0) return true;
      for (const entry of byId.values()) {
        if (entryHasActiveWork(entry)) return true;
      }
      return false;
    },

    /**
     * Raw coverage counts rather than a pre-collapsed grade.
     *
     * The grade has to be computed over the whole daemon, not per runtime and
     * then combined: a runtime with zero Sessions is vacuously `full`, and
     * folding that in as evidence made a deployment whose only real Sessions
     * were unreported aggregate to `partial`. Counts compose; grades do not.
     */
    get activeWorkCoverage() {
      const privateLive = isolated.live.size;
      let covered = privateLive;
      let onNegotiatedChannel = 0;
      let total = privateLive;
      let oldestCoveredReportAt: number | null = null;
      for (const entry of byId.values()) {
        total++;
        const owner = channelInfoForEntry(entry);
        const capability = owner?.harness.activeWork;
        if (!capability) continue;
        // A child that negotiated but reports late or omits a category still
        // tells us *something*; only a channel that never negotiated at all
        // leaves us with nothing, which is what `none` is reserved for.
        onNegotiatedChannel++;
        // Missing categories and a stale snapshot are the same kind of defect
        // from a controller's point of view: the boolean does not cover what
        // it claims to. Both land in `partial` rather than being invisible.
        if (
          ACTIVE_WORK_HOLD_CATEGORIES.some(
            (category) => !capability.categories.includes(category),
          )
        ) {
          continue;
        }
        if (!childHoldsAreFresh(entry, capability)) continue;
        covered++;
        // Deliberately the oldest *covered* report, not the oldest report of
        // any kind. An uncovered Session already shows up as a downgraded
        // grade; letting it also drag the age down would double-count it, and
        // it would make a positive staleness coexist with a grade saying
        // nothing is covered. Bounded by the stale window by construction.
        if (
          entry.childHoldsAt !== null &&
          (oldestCoveredReportAt === null ||
            entry.childHoldsAt < oldestCoveredReportAt)
        ) {
          oldestCoveredReportAt = entry.childHoldsAt;
        }
      }
      return { total, covered, onNegotiatedChannel, oldestCoveredReportAt };
    },

    get lastActivityAt() {
      return lastActivityTimestamp;
    },

    get idleSinceMs() {
      return lastActivityTimestamp !== null
        ? Date.now() - lastActivityTimestamp
        : null;
    },

    isChannelLive() {
      return liveChannelInfos().length > 0;
    },

    get liveChannelCount() {
      return liveChannelInfos().length;
    },

    getWorkspaceControlPid() {
      return liveChannelInfo()?.channel.pid;
    },

    getWorkspaceRuntimeLifecycleSnapshot() {
      const channels = liveChannelInfos();
      const runtimeLive = channels.length > 0;
      const sourceRuntimeEpoch = runtimeEpochSource.current();
      if (
        !Number.isSafeInteger(sourceRuntimeEpoch) ||
        sourceRuntimeEpoch < harness.epoch
      ) {
        throw new Error(
          `Runtime epoch source regressed (local=${harness.epoch}, current=${sourceRuntimeEpoch}).`,
        );
      }
      const starting = [...harness.startups()].length > 0;
      const stopping =
        runtimeStop !== undefined ||
        Array.from(channelInfos()).some(
          (candidate) => candidate.harness.isDying,
        ) ||
        releasingQuarantines.size > 0;
      const reservedWork =
        isolated.activeCount() > 0 ||
        harness.runtimeOperationReservations > 0 ||
        inFlightSpawns.size > 0 ||
        inFlightRestores.size > 0 ||
        abandonedNewSessionSettlements.size > 0 ||
        harness.pendingKeepAliveCount > 0;
      const activeWork =
        starting ||
        stopping ||
        reservedWork ||
        channels.some((info) => !harness.hasNoChannelWork(info.harness));
      const control = liveChannelInfo();
      return {
        state: runtimeStop
          ? 'stopping'
          : !runtimeLive
            ? stopping
              ? 'stopping'
              : starting
                ? 'starting'
                : 'cold'
            : activeWork
              ? 'active'
              : 'idle',
        runtimeLive,
        runtimeEpoch: control
          ? control.harness.runtimeEpoch
          : sourceRuntimeEpoch,
        activeWork,
        ...(executionEngines
          ? {
              workspaceControl: control
                ? 'live'
                : runtimeStop ||
                    harness.current?.isDying ||
                    Array.from(releasingQuarantines).some(
                      (candidate) =>
                        candidate.harness.executionEngine === 'legacy',
                    )
                  ? 'stopping'
                  : harness.starting
                    ? 'starting'
                    : 'cold',
            }
          : {}),
      };
    },

    isWorkspaceControlLive() {
      return liveChannelInfo() !== undefined;
    },

    getRuntimeStopSnapshot: runtimeStopSnapshot,
    getRuntimeStopCompletion: () => runtimeStop?.completion,
    stopWorkspaceRuntime,

    getIdleChannelCandidate() {
      return selectIdleChannelCandidate(liveChannelInfos(), {
        shuttingDown,
        shardingEnabled,
        totalSessions: byId.size,
        workspaceActiveWork: () =>
          bridgeApi.getWorkspaceRuntimeLifecycleSnapshot!().activeWork,
        shouldReapWhenIdle: channelShouldReapWhenIdle,
        hasNoChannelWork: (ci) => harness.hasNoChannelWork(ci.harness),
      });
    },

    async reclaimIdleChannel(candidate, signal) {
      if (signal?.aborted) return false;
      const current = bridgeApi.getIdleChannelCandidate!();
      if (
        !current ||
        current.channelId !== candidate.channelId ||
        current.runtimeEpoch !== candidate.runtimeEpoch ||
        current.lastUsedAt !== candidate.lastUsedAt
      ) {
        return false;
      }
      await harness.reclaimIdleChannel(
        liveChannelInfos().find((info) => info.id === candidate.channelId)!
          .harness,
      );
      return true;
    },

    get pendingPermissionCount() {
      return permissionMediator.pendingCount;
    },

    get permissionPolicy() {
      return permissionMediator.policy;
    },

    async loadSession(req) {
      return restoreSession('load', req, {
        ...(req.deferRestoreAskUserQuestionPrompt
          ? { deferRestorePrompt: true }
          : {}),
      });
    },

    async resumeSession(req) {
      return restoreSession('resume', req, {
        ...(req.deferRestoreAskUserQuestionPrompt
          ? { deferRestorePrompt: true }
          : {}),
      });
    },

    async spawnStandaloneSession(req) {
      const spawnRequest: BridgeSpawnRequest = {
        workspaceCwd: req.workspaceCwd,
        sessionId: req.sessionId,
        sessionScope: 'thread',
        sourceType: STANDALONE_SESSION_SOURCE_TYPE,
        ...(req.parentSessionId !== undefined
          ? { parentSessionId: req.parentSessionId }
          : {}),
        ...(req.modelServiceId !== undefined
          ? { modelServiceId: req.modelServiceId }
          : {}),
        ...(req.approvalMode !== undefined
          ? { approvalMode: req.approvalMode }
          : {}),
        ...(req.automaticMemory
          ? { automaticMemory: req.automaticMemory }
          : {}),
      };
      const state = { dispatched: false };
      trustedStandaloneSpawnRequests.set(spawnRequest, state);
      try {
        return await bridgeApi.spawnOrAttach(spawnRequest);
      } catch (error) {
        throw new StandaloneSessionSpawnError(state.dispatched, error);
      }
    },

    async restoreStandaloneSession(action, req) {
      return restoreSession(
        action,
        {
          ...req,
          sourceType: STANDALONE_SESSION_SOURCE_TYPE,
        },
        { daemonOwnedStandaloneRestore: true },
      );
    },

    async spawnOrAttach(req) {
      if (req.sessionId !== undefined)
        retirementLedger?.assertOpen(req.sessionId);
      if (shuttingDown) {
        // `runQwenServe.close()` calls `bridge.shutdown()` BEFORE
        // `server.close()`. During that window, established HTTP
        // connections can still hit `POST /session`. Refuse here so
        // late-arrivers don't spawn children the shutdown path won't
        // see — they'd otherwise leak past `process.exit(0)`.
        throw new Error('AcpSessionBridge is shutting down');
      }
      // Fast-path the common case: clients pre-flight `caps.workspaceCwd`
      // and post back the exact same string, so the equality check
      // saves a `realpathSync.native` syscall per spawnOrAttach. The
      // omit-cwd path in `server.ts` also synthesizes `cwd =
      // boundWorkspace` before calling here, so it hits this branch
      // too. Falls through to the full canonicalize when the client
      // sent a non-canonical alias (`/work/./bound`, mixed casing on
      // case-insensitive FS, a symlinked aliased path, …) — that
      // still needs the realpath to compare correctly.
      const originalReq = req;
      const workspaceKey = resolveWorkspaceKey(req.workspaceCwd);
      const trustedStandaloneSpawn = trustedStandaloneSpawnRequests.get(req);
      trustedStandaloneSpawnRequests.delete(req);
      req = {
        ...req,
        ...(req.worktree
          ? { worktree: Object.freeze({ ...req.worktree }) }
          : {}),
        ...(req.branch ? { branch: Object.freeze({ ...req.branch }) } : {}),
      };
      const daemonOwnedStandaloneCreation =
        trustedStandaloneSpawn !== undefined;

      // Resolve the effective scope for THIS call. A per-request
      // `req.sessionScope` overrides the daemon-wide default; omitting
      // it falls back to `defaultSessionScope`. The string-validation
      // happens here (rather than at the route layer alone) so direct
      // callers — tests, embeds, future entry points — can't bypass it.
      if (
        req.sessionScope !== undefined &&
        req.sessionScope !== 'single' &&
        req.sessionScope !== 'thread'
      ) {
        throw new InvalidSessionScopeError(req.sessionScope);
      }
      const { startupConfig, effectiveScope } = parseStartupOptions(
        req,
        defaultSessionScope,
      );
      const source = parseSessionSource(req.sourceType, req.sourceId);
      if ('error' in source) {
        throw new InvalidSessionMetadataError('sourceType', source.error);
      }
      if (
        isReservedStandaloneSessionSourceType(source.sourceType) &&
        !daemonOwnedStandaloneCreation
      ) {
        throw new InvalidSessionMetadataError(
          'sourceType',
          '`standalone` is reserved for daemon-owned session creation',
        );
      }
      if (
        req.approvalMode !== undefined &&
        !KNOWN_APPROVAL_MODES.has(req.approvalMode)
      ) {
        throw new Error(
          `Invalid approvalMode: ${JSON.stringify(req.approvalMode)}`,
        );
      }

      if (effectiveScope === 'single') {
        const existing = defaultEntry;
        if (existing) {
          assertAttachableSessionEntry(existing.sessionId, existing);
          // BRSCi: bump attach counter BEFORE any await so the
          // spawn-owner's disconnect reaper (server.ts:
          // `requireZeroAttaches: true`) sees this attach even when
          // we yield on the model-switch below. Increment is
          // synchronous → atomic against the killSession
          // sync-prefix check.
          //
          // BVryk + BWGSL: counter is NOT strictly monotonic any
          // more — `detachClient()` decrements it to roll back an
          // attach whose HTTP response couldn't be written
          // The race-guard invariant we still
          // hold is "attachCount reflects the number of attaching
          // clients whose response was written or is about to be
          // written"; decrementing is the symmetric cleanup for
          // attaches that turned out to be fictitious. The
          // ordering guarantee that matters for the killSession
          // race is "bump runs before any await inside this
          // microtask," which is what we get here.
          existing.attachCount++;
          const clientId = registerClient(existing, req.clientId);
          recordAttachRef(existing, clientId);
          // If the caller passed a modelServiceId on attach, the session
          // may currently be running a DIFFERENT model. Honor the request
          // by issuing setSessionModel — same call we'd use on
          // /session/:id/model. Surfaces a `model_switched` event so
          // every attached client sees the change. If the new model is
          // rejected, propagate as a spawn-style error rather than
          // silently returning an attach-with-stale-model.
          if (req.modelServiceId) {
            // Swallow: matches the create-session catch in `doSpawn`
            // below — a model-switch rejection on an already-running
            // session must NOT 500 the attach (the session is fully
            // operational on its current model; tearing it down or
            // returning an error without the sessionId would deny
            // the caller any way to recover). The
            // `model_switch_failed` SSE event is the visible signal.
            await applyModelServiceId(
              existing,
              req.modelServiceId,
              initTimeoutMs,
              clientId,
            ).catch(() => {});
          }
          let previousApprovalMode: ApprovalMode | undefined;
          if (req.approvalMode) {
            previousApprovalMode = await applyApprovalModeForAttach(
              existing,
              req.approvalMode,
              clientId,
            );
          }
          try {
            await refreshGeneratedUiStatus(existing);
            assertAttachableSessionEntry(existing.sessionId, existing);
          } catch (error) {
            if (previousApprovalMode !== undefined) {
              await rollbackApprovalModeForRejectedAttach(
                existing,
                previousApprovalMode,
                clientId,
              );
            }
            await rollbackAttachRegistration(existing, clientId);
            throw error;
          }
          return {
            sessionId: existing.sessionId,
            workspaceCwd: existing.workspaceCwd,
            ...(existing.effectiveCwd !== existing.workspaceCwd
              ? { currentCwd: existing.effectiveCwd }
              : {}),
            attached: true,
            clientId,
            createdAt: existing.createdAt,
            ...entryMetadataFields(existing),
            hasRunningBackgroundTasks: existing.hasRunningBackgroundTasks,
            hasActivePrompt:
              existing.promptActive ||
              existing.goalTurnActive === true ||
              !!existing.backgroundTurn,
            ...(existing.backgroundTurn
              ? { backgroundTurn: existing.backgroundTurn }
              : {}),
          };
        }
        // Coalesce: if another caller is already mid-spawn for this same
        // workspace, await their result. The reporter's call appears as an
        // attach (the spawn was someone else's, not theirs). If the
        // reporter asked for a different modelServiceId than the spawn
        // chose, apply it now.
        const inFlight = inFlightSpawns.get(workspaceKey);
        if (inFlight) {
          const session = await inFlight;
          // BRSCi: bump attach counter SYNCHRONOUSLY in the same
          // microtask the in-flight spawn resolves to us, BEFORE
          // any further await. The spawn-owner's route handler
          // microtask (which calls `killSession({requireZeroAttaches})`)
          // runs after our spawnOrAttach() resolves; the ordering
          // guarantee is "every attach-bump runs before the
          // matching killSession sync prefix" only if the bump is
          // the first sync step after `await inFlight`. Doing the
          // model-switch await first re-opens the race.
          const attachedEntry = byId.get(session.sessionId);
          // BX9_U: even with the BRSCi bump-before-await ordering,
          // there are still adversarial paths where the entry could
          // be torn down between `await inFlight` resolving and our
          // continuation running (e.g. channel.exited firing during
          // a crash spawn, or a direct bridge.killSession call from
          // outside the route handler). In those cases byId.get()
          // returned undefined. Fail loud with a descriptive error
          // so the caller can distinguish "immediate agent death"
          // from a stale sessionId and retry into a fresh spawn.
          if (!attachedEntry) {
            throw new SessionNotFoundError(
              session.sessionId,
              'the agent child likely crashed during initialization — retry to spawn a new session',
            );
          }
          assertAttachableSessionEntry(session.sessionId, attachedEntry);
          attachedEntry.attachCount++;
          const clientId = registerClient(attachedEntry, req.clientId);
          recordAttachRef(attachedEntry, clientId);
          if (req.modelServiceId) {
            // Same swallow as above — we picked up an in-flight
            // spawn, the session is real, model-switch failure
            // shouldn't deny us the sessionId.
            await applyModelServiceId(
              attachedEntry,
              req.modelServiceId,
              initTimeoutMs,
              clientId,
            ).catch(() => {});
          }
          let previousApprovalMode: ApprovalMode | undefined;
          if (req.approvalMode) {
            previousApprovalMode = await applyApprovalModeForAttach(
              attachedEntry,
              req.approvalMode,
              clientId,
            );
          }
          try {
            assertAttachableSessionEntry(session.sessionId, attachedEntry);
          } catch (error) {
            if (previousApprovalMode !== undefined) {
              await rollbackApprovalModeForRejectedAttach(
                attachedEntry,
                previousApprovalMode,
                clientId,
              );
            }
            await rollbackAttachRegistration(attachedEntry, clientId);
            throw error;
          }
          return {
            ...session,
            ...entryMetadataFields(attachedEntry),
            attached: true,
            clientId,
            hasRunningBackgroundTasks: attachedEntry.hasRunningBackgroundTasks,
            hasActivePrompt:
              attachedEntry.promptActive ||
              attachedEntry.goalTurnActive === true ||
              !!attachedEntry.backgroundTurn,
            ...(attachedEntry.backgroundTurn
              ? { backgroundTurn: attachedEntry.backgroundTurn }
              : {}),
          };
        }
      }

      // A caller-supplied id is used verbatim by the agent, so a fresh spawn
      // can collide with a restore that owns the same id. Admitting it would
      // hand the new session an id the restore lifecycle still controls: the
      // abandoned notification fence would silently swallow its events, and a
      // late `settleAbandonedRestore` would close it out from under its owner.
      // Reject instead — the restore either completes and the caller attaches,
      // or it settles and the id frees up.
      if (req.sessionId !== undefined) {
        if (executionEngines) {
          if (!isAddressableSessionId(req.sessionId)) {
            throw new RequestedSessionIdRejectedError('invalid_session_id');
          }
          if (byId.has(req.sessionId)) {
            throw new RequestedSessionIdRejectedError(
              'session_id_conflict',
              req.sessionId,
            );
          }
        }
        const restoreOwner = inFlightRestores.get(req.sessionId);
        if (restoreOwner) {
          const abandoned = restoreOwner.lifecycle.phase === 'abandoned';
          throw new RestoreInProgressError(
            req.sessionId,
            restoreOwner.action,
            'spawn',
            abandoned
              ? {
                  reason: 'awaiting_abandoned_cleanup',
                  retryAfterSeconds: abandonedRestoreRetryAfterSeconds,
                }
              : undefined,
          );
        }
        if (inFlightSessionIdReservations.has(req.sessionId)) {
          const owner = inFlightSessionIdReservations.get(req.sessionId);
          throw new RestoreInProgressError(
            req.sessionId,
            'spawn',
            'spawn',
            owner !== undefined &&
            abandonedSessionIdReservations.has(owner.token)
              ? {
                  reason: 'awaiting_abandoned_cleanup',
                  retryAfterSeconds: abandonedNewSessionRetryAfterSeconds,
                }
              : undefined,
          );
        }
      }
      assertFreshSessionAdmissionOpen();
      const admission = createLazyFreshSessionAdmission({
        operation: 'spawn',
        workspaceCwd: workspaceKey,
        ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
      });
      const releaseAdmissionOnce = admission.releaseOnce;
      let releaseCapacity: (() => void) | undefined;
      try {
        releaseCapacity = capacityEviction.tryReserveSlotSync() ?? undefined;
        if (!releaseCapacity) {
          const acquired = await capacityEviction.acquireSlotWithEviction({
            beforeCheck: assertFreshSessionAdmissionOpen,
            beforeEvict: admission.ensure,
            shouldBypass: () =>
              (effectiveScope === 'single' &&
                (defaultEntry !== undefined ||
                  inFlightSpawns.has(workspaceKey))) ||
              (req.sessionId !== undefined &&
                ((executionEngines !== undefined && byId.has(req.sessionId)) ||
                  inFlightRestores.has(req.sessionId) ||
                  inFlightSessionIdReservations.has(req.sessionId))),
            holdMutexUntilRelease: true,
          });
          if (acquired.bypassed) {
            releaseAdmissionOnce();
            if (trustedStandaloneSpawn) {
              trustedStandaloneSpawnRequests.set(
                originalReq,
                trustedStandaloneSpawn,
              );
            }
            return bridgeApi.spawnOrAttach(originalReq);
          }
          releaseCapacity = acquired.release;
        }
        admission.ensure();
      } catch (error) {
        releaseCapacity?.();
        releaseAdmissionOnce();
        throw error;
      }

      const requestedSessionRegistrationOwner =
        req.sessionId !== undefined ? Symbol(req.sessionId) : undefined;
      let resolveRequestedSessionSpawnSettlement: (() => void) | undefined;
      if (
        req.sessionId !== undefined &&
        requestedSessionRegistrationOwner !== undefined
      ) {
        const requestedSessionSpawnSettlement = new Promise<void>((resolve) => {
          resolveRequestedSessionSpawnSettlement = resolve;
        });
        inFlightSessionIdReservations.set(req.sessionId, {
          token: requestedSessionRegistrationOwner,
          settlementPromise: requestedSessionSpawnSettlement,
        });
      }
      const releaseRequestedSessionRegistration = () => {
        if (requestedSessionRegistrationOwner !== undefined) {
          abandonedSessionIdReservations.delete(
            requestedSessionRegistrationOwner,
          );
        }
        if (
          req.sessionId !== undefined &&
          requestedSessionRegistrationOwner !== undefined &&
          inFlightSessionIdReservations.get(req.sessionId)?.token ===
            requestedSessionRegistrationOwner
        ) {
          inFlightSessionIdReservations.delete(req.sessionId);
        }
        if (requestedSessionRegistrationOwner !== undefined) {
          resolveRequestedSessionSpawnSettlement?.();
          resolveRequestedSessionSpawnSettlement = undefined;
        }
      };
      const tracker =
        effectiveScope === 'single'
          ? workspaceKey
          : `${workspaceKey}#${randomUUID()}`;
      let abandonedSettlement: Promise<void> | undefined;
      const promise = doSpawn(
        req.modelServiceId,
        effectiveScope,
        req.approvalMode,
        req.clientId,
        () => {
          registeredInFlightSpawns.add(tracker);
          releaseAdmissionOnce();
        },
        req.parentSessionId,
        source.sourceType,
        source.sourceId,
        req.worktree,
        req.branch,
        req.baseCommit,
        req.sessionId,
        daemonOwnedStandaloneCreation,
        trustedStandaloneSpawn
          ? () => {
              trustedStandaloneSpawn.dispatched = true;
            }
          : undefined,
        (settlement) => {
          abandonedSettlement = settlement;
          if (requestedSessionRegistrationOwner !== undefined) {
            abandonedSessionIdReservations.add(
              requestedSessionRegistrationOwner,
            );
          }
        },
        executionEngines
          ? {
              operation: 'spawn',
              request: Object.freeze({
                ...req,
                ...source,
                workspaceCwd: workspaceKey,
                sessionScope: effectiveScope,
              }),
              daemonOwnedStandalone: daemonOwnedStandaloneCreation,
            }
          : undefined,
        startupConfig,
        req.mcpServers,
        req,
      );
      // Track in-flight spawns regardless of scope. Under `single`
      // this also serves the coalescing path above (a parallel
      // `spawnOrAttach` finds the entry and waits for the same
      // promise). Under `thread` we don't need coalescing — every
      // call gets its own session — but `shutdown()` snapshots
      // `inFlightSpawns.values()` to know which spawns to await
      // for graceful tear-down. Without this, a `thread`-scope
      // shutdown returns before in-progress spawns finish their
      // child cleanup, surfacing stderr noise after the daemon
      // claimed graceful shutdown. Use a unique key per spawn so
      // simultaneous thread-scope spawns don't collide on the
      // workspace key.
      // Coalesced callers must see the retried outcome, not the rejection.
      const coalesced = createDeferred<Awaited<typeof promise>>();
      void coalesced.promise.catch(() => {});
      inFlightSpawns.set(tracker, coalesced.promise);
      releaseCapacity();
      let spawnFailure: unknown;
      let spawned: Awaited<typeof promise> | undefined;
      try {
        spawned = await promise;
      } catch (error) {
        spawnFailure = error;
      } finally {
        if (abandonedSettlement) {
          void abandonedSettlement.then(
            () => {
              releaseAdmissionOnce();
              releaseRequestedSessionRegistration();
            },
            () => {
              releaseAdmissionOnce();
              releaseRequestedSessionRegistration();
            },
          );
        } else {
          releaseAdmissionOnce();
          releaseRequestedSessionRegistration();
        }
        // Always clear the in-flight slot whether the spawn resolved
        // or rejected — leaving a rejected promise behind would
        // poison every future coalescing-path call for this
        // workspace (single-scope) or grow unbounded (thread-scope).
        registeredInFlightSpawns.delete(tracker);
        inFlightSpawns.delete(tracker);
      }
      if (spawnFailure === undefined) {
        coalesced.resolve(spawned!);
        return spawned!;
      }
      if (
        planWedgedShardRetry(spawnFailure, {
          shardingEnabled,
          shuttingDown,
          // Only a requested sessionId stays fenced; an anonymous create
          // retries on a shard its abandoned newSession already excludes.
          abandoned:
            abandonedSettlement !== undefined &&
            originalReq.sessionId !== undefined,
          retried: wedgedShardRetriedRequests,
          request: originalReq,
          trustRequests: trustedStandaloneSpawnRequests,
          trustToken: trustedStandaloneSpawn,
        })
      ) {
        try {
          const retried = await bridgeApi.spawnOrAttach(originalReq);
          coalesced.resolve(retried);
          return retried;
        } catch (retryError) {
          coalesced.reject(retryError);
          throw retryError;
        }
      }
      coalesced.reject(spawnFailure);
      throw spawnFailure;
    },

    // Keep this method non-async: admission failures must throw before
    // HTTP routes return 202.
    sendPrompt(sessionId, req, signal, context) {
      if (
        req.eventDetailMode !== undefined &&
        req.eventDetailMode !== 'full' &&
        req.eventDetailMode !== 'summary'
      ) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid eventDetailMode; expected full or summary',
        );
      }
      const eventDetailMode = req.eventDetailMode ?? 'full';
      opts.onDiagnosticLine?.(
        `qwen serve: bridge sendPrompt for session=${sessionId}`,
        'info',
      );
      const capturedContext = telemetry.captureContext();
      const queuedAt = Date.now();
      const entry = byId.get(sessionId);
      // Admission-phase failures throw SYNCHRONOUSLY (same contract as the
      // worktree-reset barrier below and the continue path's closing check):
      // a rejected promise would let the HTTP route return a phantom 202 for
      // a prompt that was never enqueued, and a channel relay would mark the
      // event delivered and lose it instead of waking the session and
      // retrying.
      retirementLedger?.assertOpen(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (isClosingOrAuthorizingClose(entry)) {
        throw new SessionNotFoundError(
          sessionId,
          'The session is closing; retry after close completes',
          'session_closing',
        );
      }
      // Worktree-reset barrier: the transfer owns this session's worktree
      // from barrier-arm to outcome, and a prompt admitted in between would
      // write to a checkout whose ownership just moved. Synchronous throw so
      // the prompt route rejects before returning 202 (same admission
      // contract as PromptQueueFullError).
      if (resetPendingBarrier.isPending(sessionId)) {
        throw new SessionResetPendingError(sessionId);
      }
      assertChannelAdmitsPrompts(entry);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        // Synchronous like every reachable sibling admission check: a
        // deferred rejection would let the prompt route return a phantom
        // 202 that the channel relay consumes as durable acceptance, losing
        // the event (the route's key-forget cannot un-send the 202).
        throw standaloneWorkingDirectoryMissingError();
      }
      if (!Array.isArray(req.prompt)) {
        return Promise.reject(
          RequestError.invalidParams(undefined, 'Prompt must be an array'),
        );
      }
      const promotedMidTurn = context?.promotedMidTurn;
      const isPromotedMidTurn = promotedMidTurn !== undefined;
      const originatorClientId = promotedMidTurn
        ? promotedMidTurn.originatorClientId
        : resolveTrustedClientId(entry, context?.clientId);
      entry.attachments.assertReferences(req.prompt);
      const modelPrompt = context?.modelPrompt;
      if (
        modelPrompt !== undefined &&
        !isValidTrustedModelPrompt(modelPrompt)
      ) {
        throw new TypeError(
          'Bridge modelPrompt must be a non-empty bounded string.',
        );
      }
      // Pre-aborted: skip the queue entirely. Without this the prompt
      // chains onto promptQueue, waits its turn, and the FIFO worker
      // checks `signal.aborted` only AFTER reaching the head — wasted
      // queue churn on every retry-after-abort, plus a confusing trace
      // where the prompt appears to "run" before erroring.
      const dispatchSignal = context?.dispatchSignal;
      dispatchSignal?.throwIfAborted();
      if (signal?.aborted) {
        throw new DOMException('Prompt aborted', 'AbortError');
      }
      if (
        !isPromotedMidTurn &&
        entry.pendingPromptCount >= maxPendingPromptsPerSession
      ) {
        throw new PromptQueueFullError(
          maxPendingPromptsPerSession,
          entry.pendingPromptCount,
          sessionId,
        );
      }
      entry.pendingPromptCount += 1;
      entry.hasAdmittedPrompt = true;
      finishStartupEventSuppression(entry, 'publish');
      let promptSlotReleased = false;
      const releasePromptSlot = () => {
        if (promptSlotReleased) return;
        promptSlotReleased = true;
        entry.pendingPromptCount = Math.max(0, entry.pendingPromptCount - 1);
        statusCache.invalidateContextAndStats(entry.events);
      };
      // Track this prompt in the pending queue for observability. Only
      // publish an SSE `pending_prompt_added` event when the prompt is
      // genuinely queued (another prompt is already running/queued) —
      // the first prompt on an idle session starts immediately and
      // doesn't need a queue event.
      const promptId = context?.promptId ?? randomUUID();
      const invocationContext: InvocationContextV1 = Object.freeze({
        version: 1,
        sessionId,
        promptId,
        ...(originatorClientId ? { originatorClientId } : {}),
      });
      const isQueued = entry.pendingPromptCount > 1;
      const pendingAbort = new AbortController();
      const onCallerAbort = () => pendingAbort.abort(signal?.reason);
      const channelDisplayText = getChannelPromptDisplayText(
        entry,
        context?.promptDisplayText,
      );
      const pendingText =
        channelDisplayText === undefined
          ? extractPromptText(req.prompt)
          : channelDisplayText ||
            (req.prompt.some(
              (block) => isRecord(block) && block['type'] === 'image',
            )
              ? IMAGE_ONLY_PROMPT_TEXT
              : '');
      const pendingEntry: PendingPromptEntry = {
        eventDetailMode,
        promptId,
        queuedAt,
        ...(originatorClientId !== undefined ? { originatorClientId } : {}),
        ...(isPromotedMidTurn ? { promotedMidTurn: true } : {}),
        text: pendingText,
        content: extractMediaBlocks(req.prompt),
        abortController: pendingAbort,
        state: isQueued ? 'queued' : 'running',
      };
      entry.pendingPromptList.push(pendingEntry);
      const requestedRetry = (req as { retry?: unknown }).retry === true;
      if (
        !isPromotedMidTurn &&
        !requestedRetry &&
        modelPrompt === undefined &&
        req.prompt.length > 0 &&
        isHumanPrompt(context)
      ) {
        void reportUserMessageAccepted(
          entry.connection,
          entry.sessionId,
          context?.channelAttendance,
        );
      }
      if (context?.restoreAskUserQuestion === true) {
        unansweredRestorePrompts.add(pendingEntry);
      }
      // Dispatch marker: capture the transcript tail uuid before the
      // write-ahead `in_flight` lands so cold-load reconciliation can
      // require visible writes beyond it (identity-based attribution,
      // immune to clock skew). Best-effort: absence degrades reconcile
      // to its marker-less evidence chain, never blocks admission.
      let tailUuid: string | undefined;
      try {
        tailUuid = entry.promptLedger?.transcriptTailUuid?.(sessionId);
      } catch (error) {
        opts.onDiagnosticLine?.(
          `qwen serve: prompt ledger dispatch marker failed for session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
          'warn',
        );
      }
      appendPromptLedgerBestEffort(entry, {
        v: 1,
        promptId,
        state: 'in_flight',
        ...(tailUuid !== undefined ? { tailUuid } : {}),
        at: queuedAt,
      });
      try {
        context?.onPromptAdmitted?.();
      } catch (error) {
        opts.onDiagnosticLine?.(
          `qwen serve: prompt admission observer failed for session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
          'warn',
        );
      }
      // DAEMON-003: absolute wallclock deadline. Armed at admission (the
      // 202 point) so it covers queue wait AND execution. On expiry the
      // prompt gets its formal `turn_error{code:'prompt_deadline_exceeded'}`
      // terminal, the per-session FIFO is released via `deadlineReject`
      // racing the (possibly wedged) `promptPromise`, and the agent is
      // best-effort cancelled through the existing abort path. The channel
      // is NOT killed — it may be shared by other sessions; reclaiming a
      // wedged agent's channel is a tracked follow-up. Releasing the FIFO
      // while the wedged call is still outstanding also means the next
      // prompt overlaps it on the same ACP session: an agent that ignored
      // `cancel()` but keeps streaming will interleave its stale
      // `session/update`s with the new turn's output. Accepted trade-off —
      // the alternative (poisoning the session until the old call settles)
      // would give up the "follow-up prompt dispatches normally" recovery
      // property the deadline exists to provide.
      const deadlineMs = context?.deadlineMs;
      const hasDeadline =
        typeof deadlineMs === 'number' &&
        Number.isFinite(deadlineMs) &&
        deadlineMs > 0;
      let deadlineReject: ((err: unknown) => void) | undefined;
      let deadlinePromise: Promise<never> | undefined;
      let deadlineTimer: NodeJS.Timeout | undefined;
      if (hasDeadline) {
        deadlinePromise = new Promise<never>((_resolve, reject) => {
          deadlineReject = reject;
        });
        // The race consumer may not be attached yet (or ever, for a queued
        // prompt that never dispatches) — keep the rejection handled.
        deadlinePromise.catch(() => {});
        pendingEntry.cancelForwardDeadline = deadlinePromise.then(
          () => undefined,
          () => undefined,
        );
        const onDeadline = () => {
          if (pendingEntry.terminalPublished) return;
          const deadlineErr = new PromptDeadlineExceededError(deadlineMs);
          writeStderrLine(
            `sendPrompt: prompt ${promptId} exceeded ${deadlineMs}ms deadline ` +
              `for session ${sessionId}; agent may still be executing`,
          );
          publishPromptTerminal(entry, pendingEntry, {
            kind: 'error',
            err: {
              code: 'prompt_deadline_exceeded',
              message: deadlineErr.message,
            },
          });
          settleActivePromptState(entry, pendingEntry.promptId);
          // Unlock the dispatch race / FIFO first, then abort so the
          // existing onAbort path (prompt_cancelled UI signal +
          // prompt approval cancellation + best-effort connection.cancel) runs.
          deadlineReject?.(deadlineErr);
          pendingAbort.abort(deadlineErr);
        };
        deadlineTimer = setTimeout(onDeadline, deadlineMs);
        deadlineTimer.unref();
      }
      const publishPromptFailure = (err: unknown) => {
        publishPromptTerminal(
          entry,
          pendingEntry,
          err instanceof DOMException && err.name === 'AbortError'
            ? { kind: 'cancelled' }
            : { kind: 'error', err },
        );
      };
      const onQueuedDispatchAbort = () => {
        if (pendingEntry.state === 'queued') {
          pendingAbort.abort(dispatchSignal?.reason);
          publishPromptFailure(dispatchSignal?.reason);
        }
      };
      if (isQueued) {
        entry.events.publish({
          type: 'pending_prompt_added',
          promptId: pendingEntry.promptId,
          data: {
            sessionId,
            promptId: pendingEntry.promptId,
            text: pendingEntry.text,
            queuedAt: pendingEntry.queuedAt,
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
        dispatchSignal?.addEventListener('abort', onQueuedDispatchAbort, {
          once: true,
        });
        if (dispatchSignal?.aborted) onQueuedDispatchAbort();
      }
      // Force the body's sessionId to match the routing id — a client that
      // sent a stale id in the body would otherwise be dispatched to the
      // wrong agent process.
      const result = entry.promptQueue.then(() =>
        telemetry.runWithContext(capturedContext, async () => {
          const queueWaitMs = Date.now() - queuedAt;
          telemetry.metrics?.promptQueueWait(queueWaitMs);
          // Check abort BEFORE promoting state — if `removePendingPrompt`
          // already aborted this entry, skip the running transition and
          // the `pending_prompt_started` event entirely.
          dispatchSignal?.throwIfAborted();
          if (pendingAbort.signal.aborted) {
            // A deadline that expired while this prompt was still queued
            // aborted with the typed error; surface it to the caller so
            // queued and running expiry reject identically.
            if (
              pendingAbort.signal.reason instanceof PromptDeadlineExceededError
            ) {
              throw pendingAbort.signal.reason;
            }
            throw new DOMException('Prompt aborted', 'AbortError');
          }
          if (
            isReservedStandaloneSessionSourceType(entry.sourceType) &&
            entry.managedConversationBinding?.released !== true
          ) {
            throw standaloneWorkingDirectoryMissingError();
          }
          // A prompt queued before the quarantine began is still a new turn.
          assertChannelAdmitsPrompts(entry);
          pendingEntry.startedAt = Date.now();
          // If this prompt was queued behind another, promote it to
          // 'running' and publish a started event now that it has reached the
          // head of the FIFO. A promoted mid-turn message that starts
          // immediately (the turn settled while the POST was in flight) never
          // has a queued phase but still needs the started event: the
          // originator suppresses its own stream echo, and a daemon-owned
          // mid-turn message has no client-side row to render.
          if (pendingEntry.state === 'queued' || isPromotedMidTurn) {
            pendingEntry.state = 'running';
            entry.events.publish({
              type: 'pending_prompt_started',
              promptId: pendingEntry.promptId,
              data: {
                sessionId,
                promptId: pendingEntry.promptId,
                text: pendingEntry.text,
              },
              ...(originatorClientId ? { originatorClientId } : {}),
            });
          }
          const dispatchStartMs = Date.now();
          try {
            return await telemetry.withSpan(
              'prompt.dispatch',
              {
                'qwen-code.daemon.bridge.operation': 'prompt.dispatch',
                'session.id': sessionId,
                'qwen-code.daemon.prompt.queue_wait_ms': queueWaitMs,
                ...(context?.clientId
                  ? { 'qwen-code.client_id': context.clientId }
                  : {}),
              },
              async () => {
                // Degrade in place, never by re-admission: a fallback
                // re-admitted at the FIFO tail would double the terminal
                // for this promptId, transpose the turn behind later
                // prompts, and race the deferred close-on-prompt-complete
                // on a detached session.
                let dispatchBlocks = req.prompt;
                let resolvedPrompt: ContentBlock[];
                try {
                  resolvedPrompt =
                    await entry.attachments.resolveContent(dispatchBlocks);
                } catch (error) {
                  if (
                    !isPromotedMidTurn ||
                    !(error instanceof SessionAttachmentReferenceError)
                  ) {
                    throw error;
                  }
                  // Degrade per block: one dead reference drops itself and
                  // keeps its resolvable siblings instead of replacing the
                  // whole prompt with the marker.
                  const perBlock =
                    await entry.attachments.resolveContentDegrading(
                      dispatchBlocks,
                    );
                  dispatchBlocks = perBlock.retainedBlocks;
                  // The batch resolve threw on a dead reference, so the
                  // marker always applies here.
                  resolvedPrompt = withAttachmentDegradationMarker(
                    perBlock.resolvedBlocks,
                  );
                }
                const normalized: PromptRequest = telemetry.injectPromptContext(
                  {
                    ...req,
                    sessionId,
                    prompt: resolvedPrompt,
                  },
                );
                assertLivePromptEntry(sessionId, entry);
                const isRetry = requestedRetry && entry.retryAllowed;
                entry.retryAllowed = false;
                // Trusted continuation: only `continueSession` sets this on the
                // context. It re-arms the continuation meta key that the strip
                // below removes from untrusted callers (see IDX-7 / the
                // `META_KEYS.continueLastTurn` note), so the continuation runs
                // through this tracked admission path instead of an untracked
                // internal agent prompt.
                const isContinue = context?.continue === true;
                const isRestoreAskUserQuestion =
                  context?.restoreAskUserQuestion === true;
                const promptRequest = (() => {
                  const copy = {
                    ...normalized,
                  } as PromptRequest & {
                    retry?: unknown;
                    delivery?: unknown;
                    eventDetailMode?: LiveReplayMode;
                  };
                  delete copy.retry;
                  delete copy.delivery;
                  delete copy.eventDetailMode;
                  const meta =
                    copy._meta && typeof copy._meta === 'object'
                      ? { ...copy._meta }
                      : {};
                  const promptDisplayText = channelDisplayText;
                  const channelOutputMode = meta[CHANNEL_OUTPUT_MODE_META_KEY];
                  delete meta[META_KEYS.retry];
                  delete meta[INVOCATION_CONTEXT_META_KEY];
                  delete meta[PRIVATE_PARENT_CAPABILITY_META_KEY];
                  delete meta[TURN_TIMING_REQUEST_META_KEY];
                  if (telemetry.metrics?.turnTiming) {
                    meta[TURN_TIMING_REQUEST_META_KEY] = true;
                  }
                  // External prompt callers cannot self-trigger a continuation;
                  // only `continueSession` (via the trusted `isContinue` flag
                  // below) re-arms it after this strip.
                  delete meta[META_KEYS.continueLastTurn];
                  delete meta[META_KEYS.confirmCancellation];
                  delete meta[DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY];
                  delete meta[DAEMON_CHANNEL_DELIVERY_META_KEY];
                  delete meta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY];
                  delete meta[SUBMITTED_PROMPT_META_KEY];
                  delete meta[DAEMON_SUBMITTED_PROMPT_META_KEY];
                  meta[DAEMON_USER_PROMPT_META_KEY] =
                    context?.userPrompt === true || isPromotedMidTurn;
                  delete meta[DAEMON_PROMPT_SOURCE_META_KEY];
                  if (context?.userPrompt === true && context.promptSource) {
                    meta[DAEMON_PROMPT_SOURCE_META_KEY] = {
                      sessionId: context.promptSource.sessionId,
                      workspaceCwd: context.promptSource.workspaceCwd,
                    };
                  }
                  if (
                    typeof context?.submittedPrompt === 'string' &&
                    !isPromotedMidTurn &&
                    context?.channelPrompt !== true
                  ) {
                    meta[DAEMON_SUBMITTED_PROMPT_META_KEY] =
                      context.submittedPrompt;
                  }
                  delete meta[TURN_SKILL_LEASE_META_KEY];
                  if (context?.turnSkillLease)
                    meta[TURN_SKILL_LEASE_META_KEY] = context.turnSkillLease;
                  delete meta[DAEMON_MODEL_PROMPT_META_KEY];
                  delete meta[DAEMON_TURN_MODEL_OVERRIDE_META_KEY];
                  delete meta[DAEMON_EXPECTED_APPROVAL_MODE_META_KEY];
                  delete meta[DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY];
                  delete meta[DAEMON_ATTACHMENT_REFERENCES_META_KEY];
                  // Channel classification is authenticated channel-worker
                  // metadata; the daemon prompt route validates the worker
                  // authorization and re-arms it through the trusted
                  // `channelPrompt` context flag below.
                  delete meta[CHANNEL_ATTENDANCE_META_KEY];
                  delete meta[CHANNEL_PROMPT_META_KEY];
                  delete meta[CHANNEL_OUTPUT_MODE_META_KEY];
                  delete meta[CHANNEL_WORKFLOW_ORIGIN_META_KEY];
                  delete meta[META_KEYS.goalProposalApproval];
                  const asyncQuestions =
                    meta[META_KEYS.asyncQuestions] === true;
                  delete meta[META_KEYS.asyncQuestions];
                  if (
                    originatorClientId !== undefined &&
                    entry.clientIds.has(originatorClientId) &&
                    !context?.channelPrompt &&
                    !isContinue &&
                    !isRestoreAskUserQuestion
                  ) {
                    meta[META_KEYS.goalProposalApproval] = true;
                    if (asyncQuestions) meta[META_KEYS.asyncQuestions] = true;
                  }
                  if (isRetry) {
                    meta[META_KEYS.retry] = true;
                  }
                  if (isContinue) {
                    meta[META_KEYS.continueLastTurn] = true;
                    if (typeof context?.confirmCancellation === 'string')
                      meta[META_KEYS.confirmCancellation] =
                        context.confirmCancellation;
                  }
                  if (isRestoreAskUserQuestion) {
                    meta[DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY] = true;
                  }
                  if (context?.channelDelivery) {
                    meta[DAEMON_CHANNEL_DELIVERY_META_KEY] =
                      context.channelDelivery;
                  }
                  if (promptDisplayText !== undefined) {
                    meta[DAEMON_PROMPT_DISPLAY_TEXT_META_KEY] =
                      promptDisplayText;
                  }
                  if (modelPrompt !== undefined) {
                    meta[DAEMON_MODEL_PROMPT_META_KEY] = modelPrompt;
                  }
                  if (!isPromotedMidTurn && context?.turnModelOverride) {
                    meta[DAEMON_TURN_MODEL_OVERRIDE_META_KEY] = {
                      modelServiceId: context.turnModelOverride.modelServiceId,
                      ...(context.turnModelOverride.reasoningEffort !==
                      undefined
                        ? {
                            reasoningEffort:
                              context.turnModelOverride.reasoningEffort,
                          }
                        : {}),
                    };
                  }
                  if (context?.expectedApprovalMode !== undefined) {
                    meta[DAEMON_EXPECTED_APPROVAL_MODE_META_KEY] =
                      context.expectedApprovalMode;
                  }
                  if (context?.approvalModeBeforeStart !== undefined) {
                    meta[DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY] =
                      context.approvalModeBeforeStart;
                  }
                  const attachmentReferences = dispatchBlocks.filter(
                    isSessionAttachmentReference,
                  );
                  if (attachmentReferences.length > 0) {
                    meta[DAEMON_ATTACHMENT_REFERENCES_META_KEY] =
                      attachmentReferences;
                  }
                  if (context?.channelPrompt === true) {
                    meta[CHANNEL_PROMPT_META_KEY] = true;
                    if (channelOutputMode === 'per_task') {
                      meta[CHANNEL_OUTPUT_MODE_META_KEY] = channelOutputMode;
                    }
                    if (context.channelWorkflowOrigin) {
                      meta[CHANNEL_WORKFLOW_ORIGIN_META_KEY] =
                        context.channelWorkflowOrigin;
                    }
                  }
                  meta[INVOCATION_CONTEXT_META_KEY] =
                    opts.isWorkflowModeWriteAllowed
                      ? {
                          ...invocationContext,
                          workflowModeWriteAllowed:
                            opts.isWorkflowModeWriteAllowed(sessionId) === true,
                        }
                      : invocationContext;
                  if (Object.keys(meta).length > 0) {
                    copy._meta = meta;
                  } else {
                    delete copy._meta;
                  }
                  return copy;
                })();
                const discovery = opts.artifactDiscovery;
                const outputs =
                  discovery?.enabled === true
                    ? await prepareOutputTurn(
                        discovery,
                        entry,
                        byId,
                        pendingAbort.signal,
                        deadlinePromise,
                      )
                    : undefined;
                if (discovery?.enabled === true) {
                  pendingAbort.signal.throwIfAborted();
                  if (byId.get(sessionId) !== entry)
                    throw new SessionNotFoundError(sessionId);
                }
                // Resolving attachments can yield; a quarantine that began
                // meanwhile still refuses the prompt before it is sent.
                assertChannelAdmitsPrompts(entry);
                if (isPromotedMidTurn && pendingEntry.removed) {
                  throw new DOMException('Prompt aborted', 'AbortError');
                }
                dispatchSignal?.throwIfAborted();
                context?.assertCanDispatch?.();
                entry.events.setEventDetailMode(eventDetailMode);
                entry.backgroundStartsSuspended = false;
                let resolveTerminal!: () => void;
                entry.activePromptTerminal = {
                  promptId: pendingEntry.promptId,
                  promise: new Promise<void>((resolve) => {
                    resolveTerminal = resolve;
                  }),
                  resolve: () => resolveTerminal(),
                };
                // The terminal can already be published bridge-side while
                // this dispatch was resolving attachments (deadline expiry,
                // teardown flush); the terminalPublished latch then
                // suppresses the resolve in publishPromptTerminal, and a
                // background admission awaiting this record would hang.
                if (pendingEntry.terminalPublished) {
                  entry.activePromptTerminal.resolve();
                }
                entry.promptActive = true;
                statusCache.onPromptStart(entry.events);
                entry.activePromptId = pendingEntry.promptId;
                desktopProject.resolveDesktopProjectPromptEligibility(
                  entry,
                  opts.previewDesktopProject,
                  context,
                  isPromotedMidTurn || isContinue || requestedRetry,
                );
                entry.artifacts.resolveTurnOrder(pendingEntry.promptId);
                delete entry.cancelBroadcastWithoutPrompt;
                clearSessionRetryStatus(entry);
                delete entry.turnError;
                delete entry.turnErrorEvent;
                activePromptCounter++;
                entry.sessionLastSeenAt = Date.now();
                touchActivity(entry);
                if (originatorClientId === undefined) {
                  delete entry.activePromptOriginatorClientId;
                } else {
                  entry.activePromptOriginatorClientId = originatorClientId;
                }
                try {
                  // Echo the user prompt to the session bus so other SSE-subscribed
                  // clients see the input alongside the agent response.
                  //
                  // The interactive prompt path was the only one not emitting
                  // `user_message_chunk` — `Session#executePrompt` (the agent
                  // side) forwards the prompt directly to the LLM; the cron path
                  // (Session.ts:1402) and `HistoryReplayer` (line 65) emit it
                  // explicitly. Without this echo, multi-client UIs only saw
                  // assistant text from peer prompts — no record of who said what.
                  //
                  // Originator dedup: SDK consumers' `normalizeDaemonEvent` with
                  // `suppressOwnUserEcho: true` filters the echo when
                  // `event.originatorClientId === opts.clientId`. So the
                  // originator's local UI doesn't double-render its own input.
                  //
                  // Multi-modal: one envelope per content block. Non-text blocks
                  // pass through verbatim (the agent's Core multimodal echo is a
                  // for now the common text path is the immediate fix.
                  //
                  // Retry: skip echo — the original user_message_chunk is already
                  // in the transcript from the first attempt.
                  // Continuations carry no user prompt to echo (empty `prompt`);
                  // the original user_message_chunk is already in the transcript.
                  if (!isRetry && !isContinue && !isRestoreAskUserQuestion) {
                    echoPromptToSessionBus(
                      entry,
                      {
                        ...promptRequest,
                        prompt: dispatchBlocks,
                      },
                      pendingEntry.promptId,
                      originatorClientId,
                      channelDisplayText,
                    );
                  }
                } catch (echoErr) {
                  settleActivePromptState(entry, pendingEntry.promptId);
                  throw echoErr;
                }
                const precedingBackgroundTurnId = entry.backgroundTurn?.turnId;
                const onWriteStarted = context?.onPromptWriteStarted;
                const onDispatched = context?.onPromptDispatched;
                const guardedDispatch =
                  context?.assertCanDispatch !== undefined ||
                  dispatchSignal !== undefined ||
                  onWriteStarted !== undefined ||
                  onDispatched !== undefined;
                const notifyDispatchObserver = (observer?: () => void) => {
                  try {
                    observer?.();
                  } catch (error) {
                    opts.onDiagnosticLine?.(
                      `qwen serve: prompt dispatch observer failed for session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
                      'warn',
                    );
                  }
                };
                const markPromptDispatched = () => {
                  pendingEntry.dispatched = true;
                  // A guarded write can still be refused before this point.
                  // Keep the Goal's ID for its terminal, retiring only its
                  // permission ownership once the prompt starts writing.
                  if (entry.goalTurnId !== undefined) {
                    entry.retiringGoalTurnId = entry.goalTurnId;
                  }
                  clearGoalTurn(entry, permissionMediator);
                };
                if (!guardedDispatch) markPromptDispatched();
                const promptPromise = forwardPrompt(
                  entry.connection,
                  promptRequest,
                  guardedDispatch
                    ? {
                        signal: dispatchSignal,
                        assertCanWrite() {
                          if (pendingAbort.signal.aborted) {
                            throw new DOMException(
                              'Prompt aborted',
                              'AbortError',
                            );
                          }
                          if (
                            byId.get(sessionId) !== entry ||
                            isClosingOrAuthorizingClose(entry)
                          ) {
                            throw new SessionNotFoundError(sessionId);
                          }
                          assertChannelAdmitsPrompts(entry);
                          context?.assertCanDispatch?.();
                        },
                        onWriteStarted() {
                          markPromptDispatched();
                          notifyDispatchObserver(onWriteStarted);
                        },
                        onWritten() {
                          notifyDispatchObserver(onDispatched);
                        },
                      }
                    : undefined,
                )
                  .then((response) => {
                    // A successful RPC response proves the child drained its preceding automatic execution.
                    if (
                      precedingBackgroundTurnId &&
                      byId.get(sessionId) === entry
                    )
                      channelInfoForEntry(entry)?.client.finishBackgroundTurn(
                        sessionId,
                        precedingBackgroundTurnId,
                        'end_turn',
                      );
                    return response;
                  })
                  .finally(() => {
                    // Ownership-gated: a late settle after a deadline
                    // already released the FIFO must not clear the NEXT
                    // prompt's active state. The deferred
                    // close-on-prompt-complete lives in `result.finally`
                    // (after the terminal broadcast), not here.
                    settleActivePromptState(entry, pendingEntry.promptId);
                  });
                // Race against channel termination: if the underlying transport
                // dies (child crashed, stream torn down) WHILE the prompt is in
                // flight, the SDK's pending-request promise can hang because the
                // wire never delivers a response. Make the prompt fail-fast in
                // that case so the per-session FIFO doesn't poison the next
                // queued prompt with an unbounded await. See
                // `getTransportClosedReject` for the single-listener invariant.
                //
                // The optional `deadlinePromise` (DAEMON-003) joins the same
                // race: a buggy agent that ignores `cancel()` while keeping
                // the channel alive can otherwise hold this race open
                // indefinitely — the deadline rejection settles the raced
                // promise so the FIFO moves on even though the agent-side
                // `promptPromise` never resolves.
                const racedPromise = deadlinePromise
                  ? raceLongLived(
                      [promptPromise, deadlinePromise],
                      getTransportClosedReject(entry),
                    )
                  : raceLongLived(
                      promptPromise,
                      getTransportClosedReject(entry),
                    );

                const cancelDispatchedTurnApprovals = () => {
                  if (pendingEntry.dispatched) {
                    permissionMediator.cancelForTurnCancel(sessionId);
                  }
                };
                // The user echo (`echoPromptToSessionBus`) was already published
                // BEFORE the forward. If the forward itself fails (transport died,
                // ACP child error) and it wasn't a user-initiated cancel that
                // already broadcast, peers would be stuck with no terminal signal.
                // Emit a compensating `prompt_cancelled{reason:'forward_failed'}`
                // so the turn visibly ends. The `...Once` latch dedups against
                // the abort path. Side-effect only — the caller's `racedPromise`
                // reference still surfaces the rejection.
                void racedPromise
                  .then(
                    () => {},
                    (err) => {
                      if (err instanceof PromptDeadlineExceededError) {
                        // onDeadline already published the terminal and
                        // aborted the prompt — the abort listener (onAbort)
                        // ran synchronously and handled the cancel broadcast
                        // and cancellation handshake. Nothing to compensate.
                        return;
                      }
                      if (
                        err instanceof DOMException &&
                        err.name === 'AbortError' &&
                        pendingEntry.state === 'queued'
                      ) {
                        writeStderrLine(
                          `sendPrompt: queued prompt removed before agent forward for session ${sessionId}`,
                        );
                        return;
                      }
                      if (extractJsonRpcErrorField(err, 'errorKind')) {
                        // Structured turn error (e.g. loop_detected): the
                        // forward succeeded and the daemon rejected the turn
                        // after running it. The formal turn_error terminal
                        // already ends the turn visibly; a phantom
                        // forward-failure line and prompt_cancelled broadcast
                        // would misreport it.
                        cancelDispatchedTurnApprovals();
                        return;
                      }
                      writeStderrLine(
                        `sendPrompt: forward failed for session ${sessionId}: ${extractErrorMessage(err)}`,
                      );
                      broadcastPromptCancelledOnce(
                        entry,
                        sessionId,
                        pendingEntry.promptId,
                        originatorClientId,
                        'forward_failed',
                      );
                      cancelDispatchedTurnApprovals();
                    },
                  )
                  .catch(() => {});

                // Always wire `pendingAbort.signal` (not the caller's
                // `signal` directly) so that `removePendingPrompt` can
                // trigger the cancel path on running prompts too.
                const abortSignal = pendingAbort.signal;
                const onAbort = () => {
                  const isUserCancel =
                    abortSignal.reason === USER_CANCEL_ABORT_REASON ||
                    pendingEntry.userCancelRequested;
                  broadcastPromptCancelledOnce(
                    entry,
                    sessionId,
                    pendingEntry.promptId,
                    originatorClientId,
                    isUserCancel ? 'user' : undefined,
                  );
                  cancelDispatchedTurnApprovals();
                  if (
                    pendingEntry.dispatched &&
                    byId.get(sessionId) === entry
                  ) {
                    void forwardRunningPromptCancel(entry, pendingEntry, {
                      sessionId,
                      _meta: {
                        [PROMPT_CANCEL_REASON_META_KEY]: isUserCancel
                          ? 'user'
                          : 'interrupted',
                      },
                    }).catch((err) => {
                      writeStderrLine(
                        `[pending-prompt] cancel forward failed after removePendingPrompt session=${sessionId}: ${extractErrorMessage(err)}`,
                      );
                    });
                  }
                };
                if (abortSignal.aborted) {
                  onAbort();
                } else {
                  abortSignal.addEventListener('abort', onAbort, {
                    once: true,
                  });
                  if (abortSignal.aborted) onAbort();
                  racedPromise
                    .finally(() =>
                      abortSignal.removeEventListener('abort', onAbort),
                    )
                    .catch(() => {});
                }
                if (!outputs) return racedPromise;
                return outputs(
                  racedPromise,
                  promptId,
                  () => !!pendingEntry.terminalPublished,
                  (changes) =>
                    publishArtifactChanges(
                      entry,
                      changes,
                      originatorClientId,
                      promptId,
                    ),
                );
              },
            );
          } finally {
            telemetry.metrics?.promptDuration(Date.now() - dispatchStartMs);
          }
        }),
      );
      // Do not reorder — this `result.then` must stay registered before the
      // `result.finally` below: handlers on the same promise run in
      // registration order and the broadcasts are synchronous, which is what
      // guarantees the terminal frame precedes the deferred
      // close-on-prompt-complete in `result.finally`.
      result.then(
        (promptResult) => {
          if (telemetry.metrics?.turnTiming) {
            const rawTurnTiming = (
              promptResult._meta as Record<string, unknown> | undefined
            )?.[TURN_TIMING_META_KEY];
            const parsedTurnTiming = parseTurnTimingMeta(rawTurnTiming);
            if (parsedTurnTiming) {
              try {
                telemetry.metrics.turnTiming(parsedTurnTiming);
              } catch {
                // Telemetry must never affect prompt settlement.
              }
            }
          }
          publishPromptTerminal(entry, pendingEntry, {
            kind: 'complete',
            result: promptResult,
          });
        },
        (err) => {
          publishPromptFailure(err);
        },
      );
      // Tail swallows failures so subsequent prompts still run. The caller
      // still sees rejections on its own `result` reference.
      const drainCancelForwarding = async (): Promise<void> => {
        try {
          await pendingEntry.cancelForwardDrain;
        } catch {
          // The initiating mutation already reports or logs forwarding
          // failures. The queue only needs to fence any in-flight write.
        }
      };
      entry.promptQueue = result.then(
        drainCancelForwarding,
        drainCancelForwarding,
      );
      result
        .finally(() => {
          promptDispatchWaiter.recordSettled(sessionId, pendingEntry.promptId);
          signal?.removeEventListener('abort', onCallerAbort);
          dispatchSignal?.removeEventListener('abort', onQueuedDispatchAbort);
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
          // Remove this prompt from the pending list and publish a
          // completed event so SSE subscribers can update their queue view.
          // A removed RUNNING prompt is still on the list (see
          // `removePendingPrompt`) — splice it now, but skip the `completed`
          // event: its `pending_prompt_completed{state:'removed'}` already
          // announced the queue-view change.
          const listIdx = entry.pendingPromptList.indexOf(pendingEntry);
          if (listIdx !== -1) {
            entry.pendingPromptList.splice(listIdx, 1);
            // Only publish `completed` when the prompt was genuinely queued
            // (and thus had an `added` event). The first prompt on an idle
            // session starts immediately without `added`, so publishing
            // `completed` would produce an unpaired event.
            if (isQueued && !pendingEntry.removed) {
              try {
                entry.events.publish({
                  type: 'pending_prompt_completed',
                  promptId: pendingEntry.promptId,
                  data: {
                    sessionId,
                    promptId: pendingEntry.promptId,
                    state: 'completed',
                  },
                  ...(originatorClientId ? { originatorClientId } : {}),
                });
              } catch {
                /* bus may be closed during session teardown */
              }
            }
          }
          const goalOwnsQueue =
            !pendingEntry.dispatched && entry.goalTurnActive === true;
          const shouldSettleMidTurnQueue =
            !goalOwnsQueue &&
            entry.pendingPromptCount === 1 &&
            !entry.backgroundTurn &&
            !entry.closing &&
            byId.get(entry.sessionId) === entry;
          const undrainedMessages = shouldSettleMidTurnQueue
            ? entry.midTurnMessageQueue.splice(0)
            : [];
          // A refused prompt never took ownership of the active Goal's
          // queue or its held send-now request.
          if (!goalOwnsQueue) delete entry.sendNowAfterDrains;
          // An approval this turn asked for can no longer be answered: a
          // send-now interrupt ends the turn from inside the child, which
          // stops waiting on the request without the host's cancel path.
          if (pendingEntry.dispatched) {
            permissionMediator.cancelForPrompt(
              sessionId,
              pendingEntry.promptId,
            );
          }
          // Release the old turn before handing back queue-only messages. Its
          // caller synchronously reserves the next FIFO slot, then ordinary
          // promotions follow it without exposing the fallback as queued.
          releasePromptSlot();
          settleUndrainedMidTurnMessages(entry, undrainedMessages);
          // DAEMON-005: deferred close-on-prompt-complete. Lives here (not
          // in `promptPromise.finally`) so the terminal broadcast — the
          // `result.then` registered above on this same promise — runs
          // before the bus closes. Conditions: nobody attached or
          // subscribed, no other prompt pending (a queued successor keeps
          // the session draining and triggers its own close), and this
          // exact entry is still registered — after killSession's eager
          // delete the same persisted id can be re-registered as a NEW
          // entry by `session/load`, which a late settle must not close.
          // schedulePromptSettledClose defers the close by
          // sessionPromptSettledCloseGraceMs (default 0 = immediate) so
          // poll-based clients can reconnect without a session rebuild.
          schedulePromptSettledClose(entry);
          drainQuarantinedChannelFor(entry);
        })
        .catch(() => {});
      // Arm only after synchronous admission succeeds. The signal may have
      // aborted in an admission callback, before the queued work can run.
      if (signal?.aborted) {
        onCallerAbort();
      } else {
        signal?.addEventListener('abort', onCallerAbort, {
          once: true,
          signal: pendingAbort.signal,
        });
      }
      return result;
    },

    async skipRetryDelay(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (!entry.retryStatus) return { skipped: false };
      try {
        const response = await requestChild(
          entry.connection,
          SKIP_RETRY_DELAY_EXT_METHOD,
          { sessionId },
        );
        return { skipped: response.skipped === true };
      } catch {
        return { skipped: false };
      }
    },

    async cancelSession(sessionId, req, context) {
      opts.onDiagnosticLine?.(
        `qwen serve: bridge cancelSession for session=${sessionId}`,
        'info',
      );
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const cancelOriginatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );
      entry.cancelGeneration += 1;
      entry.backgroundAdmissionEpoch =
        (entry.backgroundAdmissionEpoch ?? 0) + 1;
      entry.backgroundStartsSuspended = true;
      const runningPrompt = entry.pendingPromptList.find(
        (pending) => pending.state === 'running' && !pending.terminalPublished,
      );
      // Broadcast `prompt_cancelled` so other SSE-subscribed clients see
      // the cancel as a first-class event rather than inferring it from
      // the absence of further `agent_message_chunk` frames. Mirrors
      // `session_closed` — same audit gap (cross-client sync audit,
      // 2026-05-24). Published before the ACP cancel forward (see the
      // "cancel requested, not confirmed" semantic in
      // `broadcastPromptCancelled`).
      //
      // Unconditional by design: not gated on `activePromptOriginatorClientId`
      // because that field is only set when the active prompt carried an
      // originator — gating on it would drop the broadcast for anonymous
      // active prompts. A cancel against a genuinely idle session is a
      // harmless no-op that consumers treat idempotently.
      //
      // The pending-permission resolution below intentionally omits the
      // originator stamp (those resolutions are system-initiated, not
      // user-voted); this top-level `prompt_cancelled` carries the
      // cancelling client so peer UIs can attribute it.
      //
      // `...Once` dedups against the `sendPrompt` abort path by prompt id, so
      // a client that POSTs /cancel and then drops its socket doesn't emit two
      // `prompt_cancelled` frames for the same turn.
      broadcastPromptCancelledOnce(
        entry,
        sessionId,
        entry.activePromptId ??
          entry.backgroundTurn?.turnId ??
          runningPrompt?.promptId,
        cancelOriginatorClientId,
        req?._meta?.[PROMPT_CANCEL_REASON_META_KEY] === 'user'
          ? 'user'
          : undefined,
      );
      // ACP spec: cancelling a prompt MUST resolve outstanding
      // requestPermission calls with outcome.cancelled. Do this *before*
      // forwarding the notification so the agent's wind-down sees the
      // resolutions.
      permissionMediator.cancelForTurnCancel(sessionId);
      // Cancel intentionally bypasses the prompt queue: it's a notification
      // that the agent uses to wind down the *currently active* prompt, not
      // something to wait behind queued work.
      //
      // CONTRACT (multi-prompt clients): cancel affects ONLY the active
      // prompt. Any prompts the client previously POSTed and that are
      // still queued behind the active one will continue to execute
      // after the active prompt resolves with `stopReason: 'cancelled'`.
      // This matches ACP's "cancel is a wind-down notification for the
      // current turn" semantics — multi-prompt queueing is a daemon
      // convenience, not in spec, so we don't extend cancel's reach
      // there. Clients that want a hard stop should stop posting new
      // prompts and call `cancelSession` after their last prompt
      // resolves, or kill the session via the channel-exit path.
      const notif: CancelNotification = req
        ? { ...req, sessionId }
        : { sessionId };
      telemetry.metrics?.cancelled();
      await telemetry.withSpan(
        'session.cancel',
        {
          'qwen-code.daemon.bridge.operation': 'session.cancel',
          'session.id': sessionId,
        },
        async () => {
          if (runningPrompt) {
            const forwarding =
              runningPrompt.dispatched === true &&
              entry.activePromptId === runningPrompt.promptId
                ? forwardRunningPromptCancel(entry, runningPrompt, notif)
                : Promise.resolve();
            // The abort reason, not `notif`, is what `onAbort` translates back
            // into forwarded cancel metadata, so a cancel that lands before
            // dispatch (gate false, no direct forward) must still carry the
            // caller-declared provenance instead of being re-labelled 'user'.
            // A user cancel after an earlier interruption cannot rewrite that
            // immutable reason, so it is latched on the entry for `onAbort`.
            if (
              getPromptCancelAbortReason(notif._meta) ===
              USER_CANCEL_ABORT_REASON
            ) {
              runningPrompt.userCancelRequested = true;
            }
            runningPrompt.abortController.abort(
              getPromptCancelAbortReason(notif._meta),
            );
            await forwarding;
            return;
          }
          try {
            await entry.connection.cancel(notif);
          } catch (err) {
            if (isNotCurrentlyGeneratingCancelError(err)) return;
            throw err;
          }
        },
      );
    },

    subscribeEvents(sessionId, subOpts) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const raw = armShellAck(entry, subOpts, entry.events.subscribe(subOpts));
      // DAEMON-005: a reconnecting poll-based client stops the deferred timer
      // but keeps the grace-hold stamp alive so the session survives the
      // subscribe → drain → detach cycle. `detachClient` re-arms the timer
      // for the remaining window once the last subscriber drops. Only cancel
      // after subscribe succeeds so a failed subscribe preserves the pending
      // close. A probe in flight may refuse and leave the session live; its
      // refusal path re-arms the remaining window (`closeIfChildUnheld`).
      cancelPromptSettledTimer(entry);
      if (!subOpts?.snapshot) return raw;

      // A5: wrap the iterator to inject a synthetic `session_snapshot`
      // frame so a freshly attached / reconnecting client can seed its
      // side-channel reducer without an extra round-trip. Captures cached
      // state synchronously at yield time.
      //
      // The bus only emits `replay_complete` on the `Last-Event-ID`
      // resume path (`eventBus.subscribe` gates the whole replay block on
      // `opts.lastEventId !== undefined`). A fresh connection has no
      // `Last-Event-ID`, so it never sees `replay_complete` — keying the
      // snapshot solely off that sentinel silently no-ops on the primary
      // use case (initial attach). So inject up front when there is no
      // resume cursor, and otherwise after `replay_complete` so the
      // client applies replayed deltas before the snapshot seeds state.
      const snapshotFrame = (): BridgeEvent => ({
        v: EVENT_SCHEMA_VERSION,
        type: 'session_snapshot',
        data: {
          sessionId: entry.sessionId,
          currentModelId: entry.currentModelId ?? null,
          currentApprovalMode: entry.currentApprovalMode ?? null,
          ...(entry.planExecutionMode
            ? { planExecutionMode: entry.planExecutionMode }
            : {}),
          recordingDegraded: entry.recordingDegraded,
        },
      });
      async function* withSnapshot(): AsyncIterable<BridgeEvent> {
        let injected = false;
        if (subOpts?.lastEventId === undefined) {
          yield snapshotFrame();
          injected = true;
        }
        for await (const event of raw) {
          yield event;
          if (!injected && event.type === 'replay_complete') {
            yield snapshotFrame();
            injected = true;
          }
        }
      }
      return withSnapshot();
    },

    getSessionLastEventId(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return entry.events.lastEventId;
    },

    getSessionPendingPermissionIds(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return [...entry.pendingPermissionIds];
    },

    ackRecoveredShells: (sessionId) => ackDeferredShells(byId.get(sessionId)),
    getSessionEventEpoch(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return entry.events.epoch;
    },

    isFreshZeroTurnSession(sessionId) {
      const e = byId.get(sessionId);
      return (
        !!e && !e.hasAdmittedPrompt && !e.goalTurnActive && !e.backgroundTurn
      );
    },

    waitForPromptLlmDispatch: (s, p, t, sig) =>
      promptDispatchWaiter.waitForDispatch(s, p, t, sig),

    getSessionCurrentCwd(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return entry.effectiveCwd;
    },

    getSessionReplaySnapshot(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return entry.events.snapshotReplay();
    },

    respondToPermission(requestId, response, context) {
      // Legacy workspace-level vote route. Look up the session via
      // mediator's resolved+pending peek, forward to session-scoped
      // handler if both ids agree.
      const sessionId = permissionMediator.peekSessionFor(requestId);
      // Also check `byId.has(sessionId)`. The mediator's resolved LRU
      // survives session teardown by design; without this guard,
      // `respondToSessionPermission` would throw `SessionNotFoundError`
      // once `byId.delete(sessionId)` ran.
      if (sessionId === undefined || !byId.has(sessionId)) {
        // Short-circuit to false (404) BEFORE clientId validation when
        // the requestId is unknown. Without this, a probe with a
        // fabricated clientId could distinguish "session exists with
        // these clients" (400) from "no such request" (404), creating
        // a cross-session client-registration oracle.
        writeStderrLine(
          `qwen serve: legacy permission vote ${JSON.stringify(requestId)} ` +
            `has no live session (peek returned ${JSON.stringify(sessionId)}); ` +
            `returning 404.`,
        );
        return false;
      }
      return this.respondToSessionPermission(
        sessionId,
        requestId,
        response,
        context,
      );
    },

    respondToSessionPermission(sessionId, requestId, response, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Cross-session reject: a vote whose requestId belongs to a
      // DIFFERENT session must return false (404) WITHOUT validating
      // `context.clientId` against this session's registry.
      const actualSessionId = permissionMediator.peekSessionFor(requestId);
      if (actualSessionId !== undefined && actualSessionId !== sessionId) {
        teeServeDebugLine(
          `rejected permission vote ${JSON.stringify(requestId)} ` +
            `for session ${JSON.stringify(sessionId)}; request belongs to ` +
            `session ${JSON.stringify(actualSessionId)}.`,
        );
        return false;
      }
      // Error precedence: when `peekSessionFor` returns `undefined`
      // (timed out / LRU-evicted / never registered), return `false`
      // (404) BEFORE any clientId validation. Without this guard,
      // execution falls through to `resolveTrustedClientId` which
      // throws `InvalidClientIdError` (400), leaking session-exists
      // information. Logged unconditionally so operators can correlate
      // unexpected 404s without debug mode.
      if (actualSessionId === undefined) {
        writeStderrLine(
          `qwen serve: rejected permission vote ${JSON.stringify(requestId)} ` +
            `for session ${JSON.stringify(sessionId)}; mediator has no ` +
            `pending or resolved record (unknown / timed out / LRU-evicted).`,
        );
        return false;
      }
      // requestId matches THIS session — only now validate clientId.
      // `resolveTrustedClientId` throws `InvalidClientIdError`
      // (mapped to 400 by the route) when the supplied id isn't in
      // `entry.clientIds`.
      const trustedClientId = resolveTrustedClientId(entry, context?.clientId);
      // Voter cancel sentinel: when the ACP body is
      // `{outcome: 'cancelled'}`, the wire frame doesn't carry an
      // `optionId`. Map it to the mediator-internal sentinel so
      // the mediator can resolve the pending as cancelled
      // regardless of the active policy.
      //
      // The mediator recognizes `CANCEL_VOTE_SENTINEL` BEFORE
      // validating the option against `allowedOptionIds`, so a wire
      // client sending `{outcome: 'selected', optionId: '__cancelled__'}`
      // would short-circuit all policy dispatch. Enforce the
      // precondition here — the collision-defense at request issue
      // time already prevents agents from advertising the sentinel
      // as an option, so this guard closes the only remaining vector.
      if (
        response.outcome.outcome === 'selected' &&
        response.outcome.optionId === CANCEL_VOTE_SENTINEL
      ) {
        throw new InvalidPermissionOptionError(requestId, CANCEL_VOTE_SENTINEL);
      }
      const optionId =
        response.outcome.outcome === 'selected'
          ? response.outcome.optionId
          : CANCEL_VOTE_SENTINEL;
      const voterMetadata = extractPermissionResponseMetadata(response);
      const answersQuestion =
        entry.pendingInteractions.get(requestId)?.kind === 'user_question';
      const activePrompt = entry.pendingPromptList.find(
        (pending) => pending.state === 'running',
      );
      const outcome = permissionMediator.vote({
        requestId,
        sessionId,
        clientId: trustedClientId,
        optionId,
        receivedAtMs: Date.now(),
        fromLoopback: context?.fromLoopback ?? false,
        ...desktopProject.desktopVoteContext(context),
        ...(voterMetadata ? { metadata: voterMetadata } : {}),
      });
      switch (outcome.kind) {
        case 'resolved':
          if (
            answersQuestion &&
            activePrompt &&
            !context?.abandonedPermission
          ) {
            unansweredRestorePrompts.delete(activePrompt);
          }
          return outcome.resolvedOptionId === optionId;
        case 'recorded': // consensus-policy intermediate vote
          return true;
        case 'already_resolved':
          // Mediator already emitted `permission_already_resolved`.
          return false;
        case 'unknown_request':
          teeServeDebugLine(
            `rejected permission vote ${JSON.stringify(requestId)} ` +
              `for session ${JSON.stringify(sessionId)}; mediator has no ` +
              `pending or resolved record.`,
          );
          return false;
        case 'forbidden':
          throw new PermissionForbiddenError(
            requestId,
            sessionId,
            outcome.reason,
          );
        default: {
          const _exhaustive: never = outcome;
          throw new Error(
            `unreachable PermissionVoteOutcome: ${JSON.stringify(_exhaustive)}`,
          );
        }
      }
    },

    async branchSession(sessionId, req, context) {
      if (shuttingDown) throw new Error('AcpSessionBridge is shutting down');

      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (channelInfoForEntry(entry)?.harness.executionEngine === 'managed') {
        throw new ManagedSessionBranchUnsupportedError(sessionId);
      }
      if (isClosingOrAuthorizingClose(entry)) {
        throw new SessionNotFoundError(sessionId, 'The session is closing');
      }
      if (isReservedStandaloneSessionSourceType(entry.sourceType)) {
        throw new InvalidSessionMetadataError(
          'sourceType',
          'Standalone sessions cannot be branched through the generic session API',
        );
      }
      const source = parseSessionSource(req.sourceType, req.sourceId);
      if ('error' in source) {
        throw new InvalidSessionMetadataError('sourceType', source.error);
      }
      if (isReservedStandaloneSessionSourceType(source.sourceType)) {
        throw new InvalidSessionMetadataError(
          'sourceType',
          '`standalone` is reserved for daemon-owned session creation',
        );
      }
      const isSideTask = source.sourceType === 'side_task';
      const restoreBranch =
        !req.persistOnly && (isSideTask || req.atRecordId === undefined);

      if (context?.clientId !== undefined) {
        resolveTrustedClientId(entry, context.clientId);
      }

      // A branch mutates the superseded session's persisted history and spawns
      // a derivative session while the checkout's ownership is in flux.
      assertSessionResetNotPending(sessionId);

      const concurrentSideTask =
        isSideTask && (entry.promptActive || !!entry.backgroundTurn);
      // Admission-time check: pendingPromptCount changes synchronously when a
      // prompt is accepted, before its queue callback sets promptActive. A
      // check inside the branch callback would observe post-prompt state and
      // silently wait instead of rejecting.
      if (
        !isSideTask &&
        (entry.pendingPromptCount > 0 ||
          entry.promptActive ||
          !!entry.backgroundTurn ||
          entry.checkoutSideRequestCount > 0)
      ) {
        throw BranchWhilePromptActiveError.forState(sessionId, entry);
      }
      const branchResult = (
        concurrentSideTask ? Promise.resolve() : entry.promptQueue
      ).then(async () => {
        entry.branchSourceCapacityHoldCount++;
        try {
          const assertBranchReady = () => {
            if (shuttingDown)
              throw new Error('AcpSessionBridge is shutting down');
            const ci = assertLivePromptEntry(sessionId, entry);
            if (isClosingOrAuthorizingClose(entry)) {
              throw new SessionNotFoundError(
                sessionId,
                'The session is closing',
              );
            }
            if (
              (entry.promptActive ||
                entry.backgroundTurn ||
                entry.checkoutSideRequestCount > 0) &&
              !isSideTask
            ) {
              throw BranchWhilePromptActiveError.forState(sessionId, entry);
            }
            assertFreshSessionsAvailable(ci.harness.executionEngine);
            return ci;
          };
          let sourceCi = assertBranchReady();
          const admission = createLazyFreshSessionAdmission(
            {
              operation: 'branch',
              workspaceCwd: boundWorkspace,
              sourceSessionId: sessionId,
            },
            !restoreBranch,
          );
          const releaseAdmissionOnce = admission.releaseOnce;
          let releaseBranchCapacity: (() => void) | undefined;
          try {
            if (restoreBranch) {
              releaseBranchCapacity =
                capacityEviction.tryReserveSlotSync() ?? undefined;
              if (!releaseBranchCapacity) {
                const acquired = await capacityEviction.acquireSlotWithEviction(
                  {
                    excludeSessionId: sessionId,
                    beforeCheck: () => {
                      sourceCi = assertBranchReady();
                    },
                    beforeEvict: admission.ensure,
                    holdMutexUntilRelease: false,
                  },
                );
                releaseBranchCapacity = acquired.release;
              }
              admission.ensure();
            } else if (req.persistOnly) {
              // A persist-only branch consumes live slots, not another
              // caller's reservation: counting reservations here would make
              // the reclaim's stop condition unsatisfiable and close every
              // detached-retained session before rejecting anyway.
              if (activeSessionSlots() >= maxSessions) {
                await promptSettledClose.reclaimForCapacity(
                  sessionId,
                  () => activeSessionSlots() < maxSessions,
                  (e) => !hasLocalIdleEvictionBlocker(e, retiringSessions),
                );
                sourceCi = assertBranchReady();
                if (activeSessionSlots() >= maxSessions) {
                  throw new SessionLimitExceededError(maxSessions);
                }
              }
            }
            harness.reserveRuntimeOperation(sourceCi.harness.executionEngine);
          } catch (error) {
            releaseBranchCapacity?.();
            releaseAdmissionOnce();
            throw error;
          }
          try {
            // HAZARD: dispatch the source-session mutation on the entry's
            // OWN connection, not `ci.connection` (the current attach
            // target). During the channel-overlap window (A dying, B
            // freshly spawned as `channelInfo`) the source session still
            // lives on A; routing through B reports session-not-found or
            // operates on the wrong runtime state. The NEW session's
            // restore below stays on the intended channel.
            const params: SessionBranchParams = {
              sessionId,
              cwd: boundWorkspace,
              name: req.name,
              ...(req.atRecordId !== undefined
                ? { atRecordId: req.atRecordId }
                : {}),
              ...(req.targetSessionId !== undefined
                ? { targetSessionId: req.targetSessionId }
                : {}),
            };
            const mutation = isSideTask
              ? requestChild(
                  entry.connection,
                  SERVE_CONTROL_EXT_METHODS.sessionSideTask,
                  params,
                )
              : requestChild(
                  entry.connection,
                  SERVE_CONTROL_EXT_METHODS.sessionBranch,
                  params,
                );
            // ACP cannot cancel a branch after dispatch. Keep the queue and
            // reservation until its real outcome is known so a caller never sees
            // a timeout followed by an unobserved committed session. The
            // transport-closed race rejects only when the channel exits — a
            // branch whose channel died cannot be observed or delivered anyway —
            // so a slow-but-alive fork still waits for its real outcome.
            const result = await harness.withWorkspaceControl(
              sourceCi.harness,
              async () => {
                try {
                  return await raceLongLived(
                    mutation,
                    getTransportClosedReject(entry),
                  );
                } catch (err) {
                  const data = (err as { data?: unknown })?.data;
                  if (
                    !isSideTask &&
                    data &&
                    typeof data === 'object' &&
                    (data as { errorKind?: unknown }).errorKind ===
                      'session_busy'
                  ) {
                    const msg =
                      (err as { message?: string })?.message ?? 'Branch failed';
                    throw new SessionBusyError(sessionId, msg);
                  }
                  throw err;
                }
              },
            );

            if (!result || typeof result.newSessionId !== 'string') {
              throw new Error(
                `branchSession: agent returned invalid response: ${JSON.stringify(result)}`,
              );
            }
            if (
              req.targetSessionId !== undefined &&
              result.newSessionId !== req.targetSessionId
            ) {
              throw new Error(
                'branchSession: agent returned a different target session id',
              );
            }
            // The fork is durably committed at this point, including the
            // persisted-only path that never becomes a live session. Mark
            // before any restore attempt so a committed branch is visible to
            // catalog-version watchers even when the restore later fails.
            markSessionCatalogChanged();
            const sourceWarnings: string[] = [];
            const copySources = async (
              attachments?: SessionAttachmentStore,
            ) => {
              try {
                const attachmentIds = attachments
                  ? (await attachments.list()).map((item) => item.attachmentId)
                  : [];
                // Let the child release the target writer before restore, even
                // if copying sources exceeds the normal request timeout.
                const copied = await raceLongLived(
                  requestChild(entry.connection, SESSION_SOURCES_METHODS.copy, {
                    sessionId,
                    targetSessionId: result.newSessionId,
                    targetCwd: boundWorkspace,
                    attachmentIds,
                  }),
                  getTransportClosedReject(entry),
                );
                if ('sourceError' in copied) {
                  sourceWarnings.push('Session sources could not be copied.');
                } else {
                  sourceWarnings.push(...(copied.warnings ?? []));
                }
              } catch {
                sourceWarnings.push('Session sources could not be copied.');
              }
            };
            if (opts.sessionAttachmentsRoot) {
              const branchAttachments = new SessionAttachmentStore(
                opts.sessionAttachmentsRoot,
                result.newSessionId,
                opts.sessionAttachmentsFallbackRoot,
              );
              try {
                await branchAttachments.copyFrom(entry.attachments);
              } catch (error) {
                writeStderrLine(
                  `qwen serve: failed to copy attachments for branched session ${result.newSessionId}: ${error instanceof Error ? error.message : String(error)}`,
                );
              } finally {
                await copySources(branchAttachments);
                await branchAttachments.close();
              }
            } else if (!restoreBranch) {
              await copySources();
            }
            const rawBranchName = result.displayName ?? result.title;
            const branchDisplayName =
              typeof rawBranchName === 'string'
                ? rawBranchName
                : result.newSessionId.slice(0, 8);

            if (!restoreBranch) {
              return {
                ...(sourceWarnings.length > 0 ? { sourceWarnings } : {}),
                sessionId: result.newSessionId,
                displayName: branchDisplayName,
                forkedFrom: {
                  sessionId,
                  displayName: entry.displayName ?? sessionId.slice(0, 8),
                },
              };
            }

            let restoreChannel: ChannelInfo | undefined;
            let restored;
            try {
              const hideInheritedHistory = req.replayInheritedHistory === false;
              restored = await restoreSession(
                'load',
                {
                  sessionId: result.newSessionId,
                  workspaceCwd: boundWorkspace,
                  clientId: context?.clientId,
                  ...(hideInheritedHistory
                    ? {
                        historyReplay: 'response',
                        hideInheritedHistory: true,
                      }
                    : {}),
                  ...source,
                },
                {
                  skipFreshSessionAdmission: true,
                  capacityReservation: releaseBranchCapacity,
                  expectedExecutionEngine: sourceCi.harness.executionEngine,
                  onRestoreChannel: (channel) => {
                    restoreChannel = channel;
                  },
                  // A fork inherits the parent's dangling ask_user_question
                  // tail, but forks cannot run that tool — never fire a
                  // restore prompt into a brand-new branch.
                  suppressRestorePrompt: true,
                },
              );
              releaseAdmissionOnce();
            } catch (restoreErr) {
              writeStderrLine(
                `qwen serve: branchSession load failed for ${result.newSessionId}; closing partial live state while preserving the committed session...`,
              );
              try {
                if (restoreChannel && !restoreChannel.harness.isDying) {
                  const cleanupChannel = restoreChannel;
                  await harness.withWorkspaceControl(
                    cleanupChannel.harness,
                    () =>
                      withTimeout(
                        raceChannelUnavailable(
                          cleanupChannel.channel,
                          requestChild(
                            cleanupChannel.connection,
                            SERVE_CONTROL_EXT_METHODS.sessionClose,
                            {
                              sessionId: result.newSessionId,
                              cwd: boundWorkspace,
                              drainTimeoutMs:
                                sessionCloseDrainBudgetMs(initTimeoutMs),
                            },
                          ),
                          'during branchSession cleanup',
                        ),
                        initTimeoutMs,
                        'branchSession cleanup',
                      ),
                  );
                }
              } catch (cleanupErr) {
                // Same wire-shape hazard as `notifyAgentSessionClose`: a
                // child refusal arrives as a plain JSON-RPC error record.
                writeStderrLine(
                  `qwen serve: branchSession live-state close for ${result.newSessionId} failed: ${extractErrorMessage(cleanupErr)}`,
                );
              }
              throw restoreErr;
            }

            const newEntry = byId.get(result.newSessionId);
            if (newEntry && !opts.sessionAttachmentsRoot) {
              try {
                await newEntry.attachments.copyFrom(entry.attachments);
              } catch (error) {
                writeStderrLine(
                  `qwen serve: failed to copy attachments for branched session ${result.newSessionId}: ${error instanceof Error ? error.message : String(error)}`,
                );
              }
            }
            if (!opts.sessionAttachmentsRoot) {
              await copySources(newEntry?.attachments);
            }
            if (newEntry) newEntry.displayName = branchDisplayName;
            let sourcePersisted: boolean | undefined;
            if (newEntry?.sourceType) {
              try {
                const sourceResult = await withTimeout(
                  requestChild(
                    newEntry.connection,
                    SERVE_CONTROL_EXT_METHODS.sessionSource,
                    {
                      sessionId: newEntry.sessionId,
                      sourceType: newEntry.sourceType,
                      sourceId: newEntry.sourceId,
                    },
                  ),
                  initTimeoutMs,
                  'sessionSource',
                );
                sourcePersisted = sourceResult?.persisted === true;
              } catch (error) {
                sourcePersisted = false;
                writeStderrLine(
                  `qwen serve: source metadata for branched session ${result.newSessionId} was not persisted: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
              }
            }

            return {
              ...restored,
              ...(sourceWarnings.length > 0 ? { sourceWarnings } : {}),
              displayName: branchDisplayName,
              forkedFrom: {
                sessionId,
                displayName: entry.displayName ?? sessionId.slice(0, 8),
              },
              ...(sourcePersisted !== undefined ? { sourcePersisted } : {}),
            };
          } finally {
            releaseBranchCapacity?.();
            releaseAdmissionOnce();
            await harness.releaseRuntimeOperationReservation(
              'session branch',
              sourceCi.harness.executionEngine,
            );
          }
        } finally {
          entry.branchSourceCapacityHoldCount--;
          statusCache.invalidateContextAndStats(entry.events);
          void maybeCloseIdleSession(entry, 'side_request_settled');
        }
      });
      if (!concurrentSideTask) {
        entry.promptQueue = branchResult.then(
          () => undefined,
          () => undefined,
        );
      }
      return branchResult;
    },

    async createSideTaskSession(sessionId, req, context) {
      const result = await this.branchSession(
        sessionId,
        {
          name: req.name,
          sourceType: 'side_task',
          sourceId: sessionId,
          replayInheritedHistory: false,
        },
        context,
      );
      const restoredResult = result as typeof result & BridgeRestoredSession;
      const { forkedFrom: _forkedFrom, ...sideTask } = restoredResult;
      return {
        ...sideTask,
        parentSessionId: sessionId,
      };
    },

    async changeSessionCwd(
      sessionId: string,
      req: ChangeSessionCwdRequest,
      context?: BridgeClientRequestContext,
    ): Promise<ChangeSessionCwdResult> {
      if (shuttingDown) throw new Error('AcpSessionBridge is shutting down');

      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        (req.managedRelocation !== 'live-conversation' ||
          req.conversationDirectoryExpectation === undefined)
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }

      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );

      // Relocation moves the session's cwd — including into a subdir of the
      // checkout the transfer is moving. The reset route relocates the
      // *replacement* (never armed), so the superseded id fails closed here.
      // The handoff route arms the barrier on the session it is moving and
      // owns it for the whole transfer; it alone may pass the exemption.
      if (!req.allowWhileResetPending) {
        assertSessionResetNotPending(sessionId);
      }

      // Chain onto promptQueue and update tail — ensures:
      // 1. cd waits for any in-flight prompt to complete
      // 2. Subsequent prompts wait for cd to complete (prevents stale config.cwd)
      const cdPromise = entry.promptQueue.then(async () => {
        const ci = assertLivePromptEntry(sessionId, entry);
        harness.reserveRuntimeOperation(ci.harness.executionEngine);
        entry.cwdChangeEpoch += 1;
        try {
          if (entry.promptActive || entry.backgroundTurn) {
            throw new CdWhilePromptActiveError(sessionId);
          }
          statusCache.invalidate(entry.events, 'context');
          const extResult = await harness.withWorkspaceControl(ci.harness, () =>
            raceLongLived(
              harness.changeSessionCwd(ci.harness, sessionId, req),
              getTransportClosedReject(entry),
            ),
          );
          if (
            typeof extResult?.previousCwd !== 'string' ||
            typeof extResult?.newCwd !== 'string' ||
            !Array.isArray(extResult?.warnings)
          ) {
            throw new Error(
              `changeSessionCwd: unexpected response shape from agent: ${JSON.stringify(extResult)}`,
            );
          }

          if (
            isReservedStandaloneSessionSourceType(entry.sourceType) &&
            (req.conversationDirectoryExpectation === undefined ||
              extResult.newCwd !==
                req.conversationDirectoryExpectation.child.canonicalPath)
          ) {
            throw standaloneWorkingDirectoryMissingError();
          }

          // State update inside the queue lambda — always executes when
          // the extMethod settles, regardless of caller timeout.
          entry.effectiveCwd = extResult.newCwd;
          if (
            isReservedStandaloneSessionSourceType(entry.sourceType) &&
            req.conversationDirectoryExpectation !== undefined
          ) {
            entry.artifactWorkspaceReady = false;
            entry.managedConversationBinding = {
              expectation: req.conversationDirectoryExpectation,
              released: false,
            };
          }
          if (extResult.previousCwd !== extResult.newCwd) {
            entry.events.publish({
              type: 'session_cwd_changed',
              data: {
                sessionId,
                previousCwd: extResult.previousCwd,
                newCwd: extResult.newCwd,
              },
              ...(originatorClientId ? { originatorClientId } : {}),
            });
          }
          return extResult;
        } finally {
          try {
            await harness.releaseRuntimeOperationReservation(
              'session cwd change',
              ci.harness.executionEngine,
            );
          } finally {
            statusCache.invalidate(entry.events, 'context');
            entry.cwdChangeEpoch += 1;
          }
        }
      });

      // Queue tail follows the physical cd attempt, including its deadline.
      entry.promptQueue = cdPromise.then(
        () => undefined,
        () => undefined,
      );
      entry.cwdChangeQueue = cdPromise.then(
        () => undefined,
        () => undefined,
      );

      // Timeout is caller-facing only: surfaces a deadline exceeded error
      // to the HTTP client without advancing the queue prematurely.
      const result = await withTimeout(
        cdPromise,
        Math.max(initTimeoutMs, 30_000),
        'changeSessionCwd',
      );

      writeStderrLine(
        `qwen serve: session ${sessionId} cwd changed: ` +
          `${result.previousCwd} -> ${result.newCwd}` +
          (result.warnings.length > 0
            ? ` (warnings: ${result.warnings.join('; ')})`
            : ''),
      );

      return { sessionId, ...result };
    },

    async commitManagedConversationBinding(sessionId, expectation) {
      let entry = byId.get(sessionId);
      if (!entry) throw standaloneWorkingDirectoryMissingError();
      await entry.cwdChangeQueue;
      if (byId.get(sessionId) !== entry) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const binding = entry.managedConversationBinding;
      if (
        !isReservedStandaloneSessionSourceType(entry.sourceType) ||
        !binding ||
        !sameConversationDirectoryExpectation(binding.expectation, expectation)
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const response = await withTimeout(
        raceLongLived(
          requestChild(
            entry.connection,
            SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit,
            {
              sessionId,
              conversationDirectoryExpectation: expectation,
            },
          ),
          getTransportClosedReject(entry),
        ),
        initTimeoutMs,
        'commitManagedConversationBinding',
      );
      if (response?.committed !== true) {
        throw new Error(
          'commitManagedConversationBinding returned an invalid acknowledgement',
        );
      }
      entry = byId.get(sessionId);
      if (
        !entry ||
        entry.managedConversationBinding !== binding ||
        !sameConversationDirectoryExpectation(binding.expectation, expectation)
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      if (entry.artifactWorkspaceCwd !== expectation.child.canonicalPath) {
        const artifacts = new SessionArtifactStore({
          sessionId,
          workspaceCwd: expectation.child.canonicalPath,
          allowWorkspaceArtifacts: hostFs,
          runtimeBaseDir: opts.artifactSnapshotRuntimeBaseDir,
          persistence: createSessionArtifactPersistence(
            entry.connection,
            sessionId,
          ),
          ...(opts.resolveWorktreeRoot !== undefined
            ? { worktreeRoot: opts.resolveWorktreeRoot }
            : {}),
          onCountChange: liveSummary.markChanged,
        });
        const pending = entry.pendingArtifactRestore;
        if (pending) {
          const warnings = await artifacts.restore(pending.snapshot, {
            workspaceAccess: 'metadata-only',
          });
          for (const warning of warnings) {
            if (!pending.warnings.includes(warning)) {
              pending.warnings.push(warning);
              writeStderrLine(
                `[artifacts] session=${entry.sessionId} action=restore_warning warning=${JSON.stringify(
                  warning,
                )}`,
              );
            }
          }
        }
        entry.artifacts = artifacts;
        entry.artifactWorkspaceCwd = expectation.child.canonicalPath;
      } else {
        entry.artifacts.resetWorkspaceResolutionCache();
      }
    },

    async releaseManagedConversationBinding(sessionId, expectation) {
      let entry = byId.get(sessionId);
      if (!entry) throw standaloneWorkingDirectoryMissingError();
      await entry.cwdChangeQueue;
      if (byId.get(sessionId) !== entry) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const binding = entry.managedConversationBinding;
      if (
        !isReservedStandaloneSessionSourceType(entry.sourceType) ||
        !binding ||
        !sameConversationDirectoryExpectation(binding.expectation, expectation)
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const response = await withTimeout(
        raceLongLived(
          requestChild(
            entry.connection,
            SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease,
            {
              sessionId,
              conversationDirectoryExpectation: expectation,
            },
          ),
          getTransportClosedReject(entry),
        ),
        initTimeoutMs,
        'releaseManagedConversationBinding',
      );
      if (response?.released !== true) {
        throw new Error(
          'releaseManagedConversationBinding returned an invalid acknowledgement',
        );
      }
      entry = byId.get(sessionId);
      if (
        !entry ||
        entry.managedConversationBinding !== binding ||
        !sameConversationDirectoryExpectation(binding.expectation, expectation)
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      binding.released = true;
      entry.artifactWorkspaceReady = true;
    },

    setSessionWorktree(sessionId, worktree) {
      const entry = byId.get(sessionId);
      if (entry) {
        entry.worktree = worktree;
        markSessionCatalogChanged();
      }
    },

    clearSessionWorktree(sessionId) {
      const entry = byId.get(sessionId);
      if (entry?.worktree !== undefined) {
        delete entry.worktree;
        markSessionCatalogChanged();
      }
    },

    setSessionBaseCommit(sessionId, baseCommit) {
      const entry = byId.get(sessionId);
      // Fill-only: the start commit is immutable once recorded at creation.
      // A plain session that visits a worktree already carries its creation
      // start S; promoting the worktree's later creation tip T on hand-back
      // must not overwrite S (that would permanently hide the S..T commits).
      // A branch session records its start on branch.baseCommit and has no
      // top-level value, so the guard must treat that as already recorded too
      // — otherwise hand-back installs T top-level, the summary-first hook
      // composes T..HEAD, and the branch session's window empties (R7-1).
      // Sessions created as a worktree have neither a top-level nor a branch
      // start (only worktree.baseCommit, which is NOT gated here because this
      // runs before clearSessionWorktree), so this still fills their boundary
      // on hand-back (R6-1).
      if (
        entry &&
        baseCommit &&
        entry.baseCommit === undefined &&
        entry.branch?.baseCommit === undefined
      ) {
        entry.baseCommit = baseCommit;
        markSessionCatalogChanged();
      }
    },

    ...createResetPendingMethods(
      resetPendingBarrier,
      (sessionId) => byId.has(sessionId),
      (sessionId) => {
        const entry = byId.get(sessionId);
        if (entry) drainQuarantinedChannelFor(entry);
      },
    ),

    async severSessionClients(sessionId) {
      // Detach every registered client. The last detach runs the natural
      // idle-close path (transcript and persisted record survive), which is
      // the desired end state for a superseded session: no client may keep
      // writing through it once its worktree moved to the replacement.
      //
      // Registrations are refcounted and one `detachClient` drops exactly one,
      // so a clientId registered twice (an SDK reconnect whose first detach
      // never arrived) survives a single pass over the key snapshot at count 1
      // — and a non-empty `clientIds` is precisely what holds the idle close
      // off. Re-snapshot the keys each pass, once per remaining registration.
      const entry = byId.get(sessionId);
      if (!entry) return true;
      const registrations = (): number => {
        let total = 0;
        for (const count of entry.clientIds.values()) total += count;
        return total;
      };
      let outstanding = registrations();
      while (outstanding > 0 && byId.get(sessionId) === entry) {
        for (const clientId of [...entry.clientIds.keys()]) {
          await bridgeApi.detachClient(sessionId, clientId);
        }
        // Bail on a pass that made no net progress: a client reconnecting as
        // fast as we detach would otherwise spin this request forever, and the
        // reset route holds the worktree ownership lock while it runs.
        const remaining = registrations();
        if (remaining >= outstanding) break;
        outstanding = remaining;
      }
      // The idle close is conditional: a child that holds work (a background
      // shell inside the worktree) refuses it and the close is deferred, so
      // the documented end state above is not reached and the superseded
      // session stays live and re-attachable. Report which happened rather
      // than leaving the caller to assume the entry is gone.
      return !byId.has(sessionId);
    },

    fireDeferredRestoreAskUserQuestionPrompt(sessionId, clientId) {
      if (clientId === undefined) return false;
      const entry = byId.get(sessionId);
      const requestedClientId =
        entry?.deferredRestoreAskUserQuestionPrompts?.get(clientId);
      if (!entry || requestedClientId === undefined) return false;
      entry.deferredRestoreAskUserQuestionPrompts?.delete(clientId);
      return maybeFireRestoreAskUserQuestionPrompt(
        entry,
        true,
        requestedClientId,
        clientId,
        {},
      );
    },

    discardDeferredRestoreAskUserQuestionPrompt(sessionId, clientId) {
      if (clientId === undefined) return;
      const entry = byId.get(sessionId);
      entry?.deferredRestoreAskUserQuestionPrompts?.delete(clientId);
    },

    ...(retirementLedger
      ? {
          getSessionRetirement,
          async retireSessionIfIdle(
            identity: SessionRetirementIdentity,
            context?: BridgeClientRequestContext,
          ): Promise<SessionRetirementReceipt> {
            const { sessionId, eventEpoch, operationId } = identity;
            if (!isRetirementId(operationId) || !isRetirementId(eventEpoch)) {
              throw new TypeError('Invalid session retirement identity');
            }
            const previous = retirementLedger.read(sessionId);
            if (previous) {
              if (
                previous.operationId !== operationId ||
                previous.eventEpoch !== eventEpoch
              ) {
                throw new SessionRetirementError(
                  'session_retire_identity_conflict',
                  'A different retirement already owns this native session',
                  identity,
                );
              }
              if (
                !retirementLedger.canRetryFenceSync(previous) ||
                retiringSessions.get(sessionId) === 'retiring'
              ) {
                return getSessionRetirement(sessionId, operationId)!;
              }
            }
            const entry = byId.get(sessionId);
            if (!entry || entry.events.epoch !== eventEpoch) {
              throw new SessionRetirementError(
                'session_retire_epoch_mismatch',
                'The native session generation has changed',
                identity,
              );
            }
            if (
              isClosingOrAuthorizingClose(entry) ||
              entryActiveWorkState(entry) !== 'idle' ||
              entry.pendingPermissionIds.size > 0 ||
              entry.pendingInteractions.size > 0 ||
              entry.attachments.hasRetirementHold()
            ) {
              throw new SessionRetirementError(
                'session_retire_busy',
                'Native session has active, unconfirmed, or unarchived work',
                identity,
              );
            }
            if (!channelInfoForEntry(entry)?.harness.retirementReceipts)
              throw new SessionRetirementError(
                'session_retire_unavailable',
                'The native owner cannot confirm a strict retirement',
                identity,
              );
            retiringSessions.set(sessionId, 'retiring');

            const observeNativeReceipt =
              async (): Promise<SessionRetirementReceipt> => {
                try {
                  await closeSessionImpl(
                    sessionId,
                    context,
                    {
                      requireIdle: true,
                      requireAgentClose: true,
                      reason: 'retirement',
                      agentCloseTimeoutMs: RETIREMENT_ADMISSION_WAIT_MS,
                    },
                    identity,
                  );
                } catch (error) {
                  if (
                    error instanceof SessionRetirementError &&
                    error.code === 'session_retire_identity_conflict'
                  )
                    throw error;
                  const recorded = retirementLedger.read(sessionId);
                  if (
                    recorded?.operationId !== operationId ||
                    recorded.eventEpoch !== eventEpoch
                  )
                    throw error;
                  entry.terminationPending = true;
                  if (retirementLedger.canRetryFenceSync(recorded))
                    return { ...recorded, awaitingFenceSync: true };
                  return recorded.state === 'retiring'
                    ? retirementLedger.settle(identity, 'result_unknown')
                    : recorded;
                }
                return retirementLedger.settle(identity, 'retired');
              };
            const observer = observeNativeReceipt().finally(() => {
              retiringSessions.delete(sessionId);
            });
            try {
              return await withTimeout(
                observer,
                RETIREMENT_ADMISSION_WAIT_MS,
                'retirement acknowledgement',
              );
            } catch (error) {
              if (!(error instanceof BridgeTimeoutError)) throw error;
              const recorded = retirementLedger.read(sessionId);
              if (
                recorded?.operationId !== operationId ||
                recorded.eventEpoch !== eventEpoch
              )
                throw error;
              if (retirementLedger.canRetryFenceSync(recorded))
                return { ...recorded, awaitingFenceSync: true };
              if (recorded.state !== 'retiring') return recorded;
              // Keep the durable fence. Only the outstanding native call can
              // later confirm a close or explicitly refuse before starting.
              retiringSessions.set(sessionId, 'result_unknown');
              return { ...recorded, state: 'result_unknown' };
            }
          },
        }
      : {}),
    async closeSession(sessionId, context, closeOpts) {
      const close = closeSessionImpl(sessionId, context, closeOpts);
      // Keep processing a late acknowledgement while blocking new work for
      // this session. Deleting after a timeout requires a fresh request.
      return closeOpts?.forDeletion
        ? withTimeout(
            close,
            closeOpts.agentCloseTimeoutMs ?? initTimeoutMs,
            'closeSession',
          )
        : close;
    },

    async ensureDefaultSessionPersisted(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const result = await withTimeout(
        raceLongLived(
          requestChild(
            entry.connection,
            SERVE_CONTROL_EXT_METHODS.sessionSource,
            { sessionId, sourceType: 'default' },
          ),
          getTransportClosedReject(entry),
        ),
        initTimeoutMs,
        'ensureDefaultSessionPersisted',
      );
      if (result?.persisted !== true) {
        throw new Error(`Session '${sessionId}' could not be persisted`);
      }
    },

    initializeSessionTitle(sessionId, displayName, context) {
      validateSessionDisplayName(displayName);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      if (entry.displayName === undefined) {
        applyOptimisticInitialTitle(entry, displayName, {
          isCurrent: () => byId.get(sessionId) === entry,
          persist: (name) =>
            requestChild(
              entry.connection,
              SERVE_CONTROL_EXT_METHODS.sessionTitle,
              { sessionId, initialDisplayName: name },
            ),
          onPublished: markSessionCatalogChanged,
          publishAuto: (name) =>
            entry.events.publish({
              type: 'session_metadata_updated',
              data: { sessionId, displayName: name, titleSource: 'auto' },
            }),
          onError: (error) =>
            writeStderrLine(
              `qwen serve: failed to initialize displayName for ${sessionId}: ${String(error)}`,
            ),
        });
      }
      return { displayName: entry.displayName };
    },

    updateSessionMetadata(sessionId, metadata, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Capture the trusted originator so the broadcast envelope can
      // attribute the change to a specific client (parity with
      // `model_switched`, `approval_mode_changed`, etc., which stamp
      // envelope-level `originatorClientId`). Prior to this, the
      // metadata broadcast had no originator stamp at all — UIs
      // couldn't tell which client renamed the session.
      const metadataOriginatorClientId =
        context?.clientId !== undefined
          ? resolveTrustedClientId(entry, context.clientId)
          : undefined;
      // Validate everything before mutating anything: a combined
      // displayName+pr/unbindPr request must not partially apply when the PR
      // payload is invalid.
      validateSessionMetadataPrUpdate(metadata);
      if (metadata.displayName !== undefined) {
        if (
          metadata.titleSource !== undefined &&
          metadata.titleSource !== 'manual' &&
          metadata.titleSource !== 'auto'
        ) {
          throw new InvalidSessionMetadataError(
            'titleSource',
            'must be either `manual` or `auto`',
          );
        }
        // Empty names could clear the live entry without recording a
        // tombstone, allowing the old title to reappear in the catalog.
        validateSessionDisplayName(metadata.displayName);
        const nextDisplayName = metadata.displayName || undefined;
        const titleSource = metadata.titleSource ?? 'manual';
        const wasUntitled = entry.displayName === undefined;
        // A folded initial automatic title must never clobber a title that
        // already exists (for example a manual rename that landed while the
        // fresh spawn was still attaching).
        const skipInitialTitleClobber =
          metadata.initialTitle === true && !wasUntitled;
        const upgradesPendingInitialTitle = shouldUpgradePendingInitialTitle(
          entry,
          titleSource,
          nextDisplayName,
        );
        if (
          !skipInitialTitleClobber &&
          (entry.displayName !== nextDisplayName || upgradesPendingInitialTitle)
        ) {
          entry.pendingInitialTitle = undefined;
          entry.displayName = nextDisplayName;
          entry.displayNameSource = nextDisplayName ? titleSource : undefined;
          // The catalog exposes display names; an actual rename is a
          // static-metadata change. Mark before the SSE publish so the
          // revision never trails the client-visible event.
          markSessionCatalogChanged();
          writeStderrLine(
            `qwen serve: updated session metadata ${JSON.stringify(sessionId)} ` +
              `displayName=${entry.displayName === undefined ? 'cleared' : 'set'}` +
              (context?.clientId
                ? ` by client ${JSON.stringify(context.clientId)}`
                : ''),
          );
          if (nextDisplayName) {
            requestChild(
              entry.connection,
              SERVE_CONTROL_EXT_METHODS.sessionTitle,
              metadata.initialTitle === true && wasUntitled
                ? { sessionId, initialDisplayName: nextDisplayName }
                : {
                    sessionId,
                    displayName: nextDisplayName,
                    titleSource,
                  },
            )
              .then((result) => {
                if (result?.persisted === false) {
                  writeStderrLine(
                    `qwen serve: displayName for ${sessionId} was not persisted`,
                  );
                }
              })
              .catch((err: unknown) => {
                writeStderrLine(
                  `qwen serve: failed to persist displayName for ${sessionId}: ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                );
              });
          }
          try {
            entry.events.publish({
              type: 'session_metadata_updated',
              data: {
                sessionId,
                displayName: entry.displayName,
                ...(entry.displayName ? { titleSource } : {}),
              },
              ...(metadataOriginatorClientId
                ? { originatorClientId: metadataOriginatorClientId }
                : {}),
            });
          } catch {
            /* bus already closed */
          }
        }
      }
      if (metadata.pr !== undefined) {
        // Already validated above, before any mutation.
        const bound = metadata.pr;
        const existing = entry.prs ?? [];
        const latest = existing[existing.length - 1];
        // Re-binding a number refreshes it and moves it to latest; an
        // omitted state preserves the known one (mirrors the sidecar) —
        // only for the same PR: a different repository's same-numbered
        // PR is a different PR and must not inherit its state.
        const boundIdentity =
          canonicalDependencyBindingUrl(bound.url) ??
          canonicalSessionPrUrl(bound.url);
        const known = existing.find(
          (p) =>
            p.number === bound.number &&
            (canonicalDependencyBindingUrl(p.url) ??
              canonicalSessionPrUrl(p.url)) === boundIdentity,
        );
        const source = resolveMetadataPrSource(known?.source, bound.source);
        const role = (bound.role ?? known?.role) as SessionPrInfo['role'];
        const delivery =
          (source === 'create' || source === 'worktree') &&
          role !== 'review' &&
          role !== 'verify';
        const dependsOnPrs = delivery ? known?.dependsOnPrs : undefined;
        const dependsOnPrsUpdatedAt = delivery
          ? known?.dependsOnPrsUpdatedAt
          : undefined;
        const effectiveUrl = dependsOnPrs && known ? known.url : bound.url;
        const effectiveState = bound.state ?? known?.state;
        if (
          latest?.number === bound.number &&
          (canonicalDependencyBindingUrl(latest.url) ??
            canonicalSessionPrUrl(latest.url)) === boundIdentity &&
          latest.url === effectiveUrl &&
          // A re-bind carrying a new state, role, or source is a change:
          // the live entry, the metadata event, and the catalog revision
          // must all see it. Prefer the effective persisted values over
          // raw inputs.
          latest.source === source &&
          latest.state === effectiveState &&
          latest.role === role
        ) {
          // Same binding repeated — no change, no event.
        } else {
          entry.prs = [
            ...existing.filter((p) => p.number !== bound.number),
            {
              number: bound.number,
              url: effectiveUrl,
              source,
              ...(effectiveState ? { state: effectiveState } : {}),
              ...(role ? { role } : {}),
              ...(dependsOnPrs ? { dependsOnPrs } : {}),
              ...(dependsOnPrsUpdatedAt ? { dependsOnPrsUpdatedAt } : {}),
              // The issue and activity snapshots are daemon-derived, never client-bound.
              ...(known?.activity ? { activity: known.activity } : {}),
              ...(known?.issues ? { issues: known.issues } : {}),
            },
          ].slice(-SESSION_PR_LIST_LIMIT);
          recordSessionPrWrite(entry, 'bind', bound);
          markSessionCatalogChanged();
          writeStderrLine(
            `qwen serve: updated session metadata ${JSON.stringify(sessionId)} ` +
              `pr=${bound.number} bound (${bound.url})` +
              (context?.clientId
                ? ` by client ${JSON.stringify(context.clientId)}`
                : ''),
          );
          try {
            entry.events.publish({
              type: 'session_metadata_updated',
              // Echo the current name: SDK folds treat an absent displayName
              // as "cleared", so a pr-only event must not blank the title.
              data: {
                sessionId,
                ...(entry.displayName !== undefined
                  ? { displayName: entry.displayName }
                  : {}),
                prs: entry.prs,
              },
              ...(metadataOriginatorClientId
                ? { originatorClientId: metadataOriginatorClientId }
                : {}),
            });
          } catch {
            /* bus already closed */
          }
        }
      }
      let removedLivePr: SessionPrInfo | undefined;
      if (metadata.unbindPr !== undefined) {
        const { next, removed } = applySessionPrUnbind(
          entry.prs ?? [],
          metadata.unbindPr,
        );
        if (removed) {
          removedLivePr = removed;
          entry.prs = next;
          recordSessionPrWrite(entry, 'unbind', removed);
          markSessionCatalogChanged();
          writeStderrLine(
            `qwen serve: updated session metadata ${JSON.stringify(sessionId)} ` +
              `pr=${removed.number} unbound (${removed.url})` +
              (context?.clientId
                ? ` by client ${JSON.stringify(context.clientId)}`
                : ''),
          );
          try {
            entry.events.publish({
              type: 'session_metadata_updated',
              data: {
                sessionId,
                ...(entry.displayName !== undefined
                  ? { displayName: entry.displayName }
                  : {}),
                prs: entry.prs,
              },
              ...(metadataOriginatorClientId
                ? { originatorClientId: metadataOriginatorClientId }
                : {}),
            });
          } catch {
            /* bus already closed */
          }
        }
      }
      return {
        displayName: entry.displayName,
        ...(entry.prs !== undefined &&
        (entry.prs.length > 0 || metadata.unbindPr !== undefined)
          ? { prs: entry.prs }
          : metadata.unbindPr !== undefined
            ? { prs: [] }
            : {}),
        ...(removedLivePr ? { unboundPr: removedLivePr } : {}),
      };
    },

    seedSessionPrs(sessionId, prs) {
      seedSessionPrList(byId.get(sessionId), prs);
    },

    reconcileSessionPrs(sessionId, prs) {
      reconcileSessionPrList(byId.get(sessionId), prs);
    },

    setSessionPrs(sessionId, prs, options) {
      const entry = byId.get(sessionId);
      if (!entry) return;
      const next = prs.map(toSessionPrInfo).slice(-SESSION_PR_LIST_LIMIT);
      const current = entry.prs ?? [];
      const sameIssueList = (
        left: SessionPrInfo['issues'],
        right: SessionPrInfo['issues'],
      ): boolean =>
        JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
      const sameActivity = (
        left: SessionPrInfo['activity'],
        right: SessionPrInfo['activity'],
      ): boolean =>
        JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
      const sameDependencies = (
        left: SessionPrInfo['dependsOnPrs'],
        right: SessionPrInfo['dependsOnPrs'],
      ): boolean =>
        JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
      const unchanged =
        current.length === next.length &&
        current.every(
          (p, index) =>
            p.number === next[index]!.number &&
            p.url === next[index]!.url &&
            p.state === next[index]!.state &&
            sameActivity(p.activity, next[index]!.activity) &&
            sameIssueList(p.issues, next[index]!.issues) &&
            sameDependencies(p.dependsOnPrs, next[index]!.dependsOnPrs) &&
            p.dependsOnPrsUpdatedAt === next[index]!.dependsOnPrsUpdatedAt,
        );
      entry.prs = next;
      recordSessionPrWrite(entry, 'persisted');
      if (unchanged && !options?.forceNotify) return;
      // The reconciled list DIVERGES from what the caller's mutation
      // already published: past the cap the positional merge above and the
      // sidecar's provenance-ranked cap evict different entries, so the
      // mutation's own `session_metadata_updated` event carried the
      // pre-reconcile list, and a revision-gated refetch landing in the
      // bump→rewrite window cached it with no re-trigger. Publish the
      // authoritative list and advance the catalog so event consumers and
      // refetchers converge now instead of on unrelated churn. The
      // matching-list case above stays silent — reconciliation below the
      // cap is a no-op and must not double the event stream.
      markSessionCatalogChanged();
      try {
        entry.events.publish({
          type: 'session_metadata_updated',
          data: {
            sessionId,
            // Echo the current name: SDK folds treat an absent displayName
            // as "cleared", so a pr-only event must not blank the title.
            ...(entry.displayName !== undefined
              ? { displayName: entry.displayName }
              : {}),
            prs: entry.prs,
          },
        });
      } catch {
        /* bus already closed */
      }
    },

    async getSessionSources(sessionId, context) {
      resolveSessionSourcesEntry(sessionId, context?.clientId, false);
      return statusCache.read(sessionId, 'sources', () =>
        requestSessionSources(sessionId, SESSION_SOURCES_METHODS.list, {}),
      );
    },

    async registerSessionSource(sessionId, input) {
      const entry = resolveSessionSourcesEntry(sessionId, undefined, false);
      const validated = validateSessionSourceInput(input);
      if (
        validated.locator.type !== 'session' ||
        validated.locator.scope === 'external'
      ) {
        throw new SessionSourceError(
          'invalid_source',
          'Expected a delegated session',
        );
      }
      // The last client may detach while the accepted task is being recorded.
      entry.pendingAgentNotificationCount++;
      try {
        await requestSessionSources(sessionId, SESSION_SOURCES_METHODS.upsert, {
          input: validated,
        });
      } finally {
        entry.pendingAgentNotificationCount--;
        void maybeCloseIdleSession(entry, 'agent_notification_settled');
        drainQuarantinedChannelFor(entry);
      }
    },

    async upsertSessionSource(sessionId, input, context) {
      const entry = resolveSessionSourcesEntry(
        sessionId,
        context.clientId,
        true,
      );
      const validated = validateSessionSourceInput(input);
      if (validated.locator.type === 'attachment') {
        const attachmentId = validated.locator.attachmentId;
        const attachments = await entry.attachments.list();
        if (byId.get(sessionId) !== entry) {
          throw new SessionNotFoundError(sessionId);
        }
        resolveTrustedClientId(entry, context.clientId);
        if (!attachments.some((item) => item.attachmentId === attachmentId)) {
          throw new RequestError(-32602, 'Session attachment not found', {
            errorKind: 'source_attachment_not_found',
          });
        }
      }
      return requestSessionSources(sessionId, SESSION_SOURCES_METHODS.upsert, {
        input: validated,
      });
    },

    async removeSessionSource(sessionId, sourceId, context) {
      resolveSessionSourcesEntry(sessionId, context.clientId, true);
      return requestSessionSources(sessionId, SESSION_SOURCES_METHODS.remove, {
        sourceId,
      });
    },

    async getSessionArtifacts(sessionId, context, filter) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      resolveTrustedClientId(entry, context?.clientId);
      await entry.prepareArtifactWorkspace?.();
      return entry.artifacts.list(filter);
    },

    async addSessionArtifact(sessionId, artifact, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      const defaultTurnId = activeArtifactTurnId(entry);
      const input = makeClientArtifactInput(artifact, clientId, defaultTurnId);
      await entry.prepareArtifactWorkspace?.();
      const result: SessionArtifactMutationResult =
        await entry.artifacts.upsertMany([input], {
          validationStrict: true,
          persistenceStrict: false,
        });
      publishArtifactChanges(entry, result.changes, clientId, input.turnId);
      const warnings = [...(result.warnings ?? [])];
      return warnings.length > 0 ? { ...result, warnings } : result;
    },

    async removeSessionArtifactForWorkspaceOwner(sessionId, artifactId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      await entry.prepareArtifactWorkspace?.();
      const result = await entry.artifacts.remove(artifactId, {
        workspaceOwner: true,
      });
      publishArtifactChanges(entry, result.changes, undefined);
      return result;
    },

    async removeSessionArtifact(sessionId, artifactId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        isReservedStandaloneSessionSourceType(entry.sourceType) &&
        entry.managedConversationBinding?.released !== true
      ) {
        throw standaloneWorkingDirectoryMissingError();
      }
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      await entry.prepareArtifactWorkspace?.();
      const activeTurnId = activeArtifactTurnId(entry);
      const result = await entry.artifacts.remove(artifactId, {
        clientId,
        ...(activeTurnId ? { turnId: activeTurnId } : {}),
      });
      publishArtifactChanges(entry, result.changes, clientId, activeTurnId);
      const warnings = [...(result.warnings ?? [])];
      return warnings.length > 0 ? { ...result, warnings } : result;
    },

    listWorkspaceSessions(workspaceCwd) {
      if (!path.isAbsolute(workspaceCwd)) return [];
      const key =
        workspaceCwd === boundWorkspace
          ? boundWorkspace
          : canonicalizeWorkspace(workspaceCwd);
      if (key !== boundWorkspace) return [];
      const out: BridgeSessionSummary[] = [];
      for (const entry of byId.values()) {
        if (entry.workspaceCwd === key) {
          out.push(toSessionSummary(entry));
        }
      }
      for (const summary of isolated.live.values()) out.push(summary());
      return out;
    },

    getSessionCatalogVersion,

    getLiveSessionSummaryVersion: liveSummary.getVersion,

    markSessionCatalogChanged,

    getSessionSummary(sessionId) {
      const privateOwner = isolated.live.get(sessionId);
      if (privateOwner) return privateOwner();
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return toSessionSummary(entry);
    },

    getLiveAndPendingSessionIds() {
      return [
        ...new Set([
          ...byId.keys(),
          ...inFlightRestores.keys(),
          ...inFlightSessionIdReservations.keys(),
        ]),
      ];
    },
    hasSessionOrPendingRegistration(sessionId) {
      const id = sessionId.toLowerCase();
      for (const sessions of [
        byId,
        inFlightRestores,
        inFlightSessionIdReservations,
      ]) {
        for (const registeredId of sessions.keys()) {
          if (registeredId.toLowerCase() === id) return true;
        }
      }
      return false;
    },

    getSessionExecutionSnapshot(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return {
        workspaceCwd: entry.workspaceCwd,
        effectiveCwd: entry.effectiveCwd,
        ...(entry.worktree ? { worktree: { ...entry.worktree } } : {}),
        ...(entry.automaticMemoryOptOut ? { automaticMemoryOptOut: true } : {}),
      };
    },

    recordHeartbeat(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Validate the optional client id BEFORE bumping any timestamp so
      // an unknown client doesn't get to advance the per-session
      // watermark — that would let an attacker with a valid bearer
      // token mask client absence by spamming heartbeats with random
      // ids. `resolveTrustedClientId` throws `InvalidClientIdError`,
      // which the route layer maps to `400 invalid_client_id`.
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      const lastSeenAt = Date.now();
      entry.sessionLastSeenAt = lastSeenAt;
      if (clientId !== undefined) {
        entry.clientLastSeenAt.set(clientId, lastSeenAt);
      }
      return {
        sessionId: entry.sessionId,
        ...(clientId !== undefined ? { clientId } : {}),
        lastSeenAt,
      };
    },

    getHeartbeatState(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) return undefined;
      // Snapshot the client map so callers can't mutate the live one;
      // `sessionLastSeenAt` is undefined for sessions that have never
      // received a heartbeat (the typical state right after spawn).
      return {
        ...(entry.sessionLastSeenAt !== undefined
          ? { sessionLastSeenAt: entry.sessionLastSeenAt }
          : {}),
        clientLastSeenAt: new Map(entry.clientLastSeenAt),
      };
    },

    publishWorkspaceEvent(event) {
      // Workspace-level mutations (memory writes / agent CRUD) need a
      // fan-out path that doesn't require a session id. Iterate every
      // live session's bus best-effort — a closed bus (mid-shutdown,
      // or evicted under load) is silently skipped.
      //
      // The route handler's contract is "read-after-write" and any SSE
      // subscriber that misses the event can re-fetch via the route's
      // GET sibling.
      //
      // Per-entry exceptions go to stderr in normal operation, but
      // are downgraded to the debug channel when `shuttingDown` is
      // true. `EventBus.publish` is documented never to throw, so
      // anything landing here in normal ops is unexpected — silencing
      // via QWEN_SERVE_DEBUG would let a regression succeed at the
      // route layer while SSE subscribers stop seeing events.
      //
      // PR #4255 fold-in 9: track per-session success/fail. A
      // closed-bus return (`undefined` from `EventBus.publish` —
      // see eventBus.ts:195-207) counts as a failure (operator
      // signal), distinct from a thrown exception (regression
      // signal). When zero sessions are active OR every active bus
      // dropped the event, we elevate to unconditional stderr so
      // monitoring catches the all-buses-dropped scenario.
      // Two near-duplicate fan-outs coexist in this file:
      //   - this `publishWorkspaceEvent` member (PR 16) — used by
      //     workspace-mutation routes that have a bridge proxy
      //     reference (memory / agents).
      //   - the local `broadcastWorkspaceEvent` closure declared above
      //     in this factory body (PR 17 mutation surface) — used by
      //     call sites inside the factory closure where `this` isn't yet
      //     the proxy.
      // The duplication is acknowledged debt — addressed in #4297
      // fold-in 11 (#3263954688). A future refactor can extract a
      // shared `fanOutToSessions(envelope, sessions)` helper.
      const sessions = Array.from(byId.values());
      let successCount = 0;
      let failureCount = 0;
      for (const entry of sessions) {
        try {
          const published = entry.events.publish(event);
          if (published === undefined) {
            failureCount += 1;
            teeServeDebugLine(
              `publishWorkspaceEvent: publish on session ${entry.sessionId} no-op (bus closed or unserializable)`,
            );
          } else {
            successCount += 1;
          }
        } catch (err) {
          failureCount += 1;
          const detail =
            `publishWorkspaceEvent: bus publish failed for session ` +
            `${JSON.stringify(entry.sessionId)} (type=${event.type}): ` +
            `${err instanceof Error ? err.message : String(err)}`;
          if (shuttingDown) {
            teeServeDebugLine(detail);
          } else {
            writeStderrLine(`qwen serve: ${detail}`);
          }
        }
      }
      if (sessions.length > 0 && successCount === 0 && !shuttingDown) {
        writeStderrLine(
          `qwen serve: publishWorkspaceEvent type=${event.type} dropped on ALL ${failureCount} session bus(es); SSE subscribers will miss this event (GET fallback still authoritative)`,
        );
      }
    },

    knownClientIds() {
      // Snapshot the union of every live session's stamped client ids.
      // Returned as a fresh Set so callers can mutate-safely (the live
      // per-session maps stay private). Workspace-level mutation routes
      // use this to validate `X-Qwen-Client-Id` without owning a
      // session id.
      const out = new Set<string>();
      for (const entry of byId.values()) {
        for (const id of entry.clientIds.keys()) out.add(id);
      }
      return out;
    },

    async queryWorkspaceStatus(method, idle, params) {
      return requestWorkspaceStatus(method, idle, params);
    },

    async invokeWorkspaceCommand<M extends keyof DaemonToChildRequests>(
      method: M,
      request: ParamsOf<DaemonToChildRequests, M>,
      invokeOpts?: { timeoutMs?: number },
    ) {
      type Result = ResultOf<DaemonToChildRequests, M>;
      const params = request as Record<string, unknown>;
      if (
        method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh &&
        params['sessionIds'] !== undefined
      ) {
        const rawSessionIds = params['sessionIds'];
        if (
          !Array.isArray(rawSessionIds) ||
          !rawSessionIds.every(
            (id) => typeof id === 'string' && id.trim().length > 0,
          )
        ) {
          throw RequestError.invalidParams(
            undefined,
            'sessionIds must be an array of non-empty strings',
          );
        }
        const reason =
          params['reason'] === undefined ? 'all' : params['reason'];
        if (reason !== 'settings' && reason !== 'content' && reason !== 'all') {
          throw RequestError.invalidParams(
            undefined,
            'reason must be settings, content, or all',
          );
        }
        const sessions = [...new Set(rawSessionIds as string[])].map((id) => {
          const entry = byId.get(id);
          if (!entry) throw new SessionNotFoundError(id);
          return entry;
        });
        assertRuntimeNotStopping();
        const result = {
          sessionsRefreshed: 0,
          sessionsFailed: 0,
          configsRefreshed: 0,
          configsFailed: 0,
          reason,
        };
        const groups = new Map<ChannelInfo, string[]>();
        for (const entry of sessions) {
          const info = channelInfoForEntry(entry);
          if (
            isClosingOrAuthorizingClose(entry) ||
            !info ||
            info.harness.isDying
          ) {
            result.sessionsFailed += 1;
            continue;
          }
          const ids = groups.get(info) ?? [];
          ids.push(entry.sessionId);
          groups.set(info, ids);
        }
        const targets = [...groups];
        const results = await Promise.allSettled(
          targets.map(async ([info, sessionIds]) =>
            statusCache.withChannelContextMutation(info, () =>
              harness.withWorkspaceControl(info.harness, async () =>
                withTimeout(
                  raceLongLived(
                    requestChild(
                      info.connection,
                      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
                      { ...(params as SkillsRefreshParams), sessionIds },
                    ),
                    getChannelClosedReject(info),
                  ),
                  invokeOpts?.timeoutMs ?? initTimeoutMs,
                  method,
                ),
              ),
            ),
          ),
        );
        results.forEach((settled, index) => {
          if (settled.status === 'rejected') {
            result.sessionsFailed += targets[index]![1].length;
            return;
          }
          const counts = settled.value;
          result.sessionsRefreshed += counts.sessionsRefreshed;
          result.sessionsFailed += counts.sessionsFailed;
          result.configsRefreshed += counts.configsRefreshed ?? 0;
          result.configsFailed += counts.configsFailed ?? 0;
        });
        return result as Result;
      }
      if (
        method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh &&
        liveChannelInfos().length === 0
      ) {
        assertRuntimeNotStopping();
        return {
          sessionsRefreshed: 0,
          sessionsFailed: 0,
          configsRefreshed: 0,
          configsFailed: 0,
          reason: params['reason'] ?? 'all',
        } as Result;
      }
      // Workspace directory management must work before the first session
      // exists: the Settings panel edits it for a freshly opened workspace.
      const startsWorkspaceChannel =
        method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart ||
        method === SERVE_CONTROL_EXT_METHODS.workspaceDirectories ||
        method === SERVE_CONTROL_EXT_METHODS.workspaceMemoryImportPlan;
      const invoke = async (info: ChannelInfo) => {
        const run = async (): Promise<Result> => {
          const timeout = invokeOpts?.timeoutMs ?? initTimeoutMs;
          const pending = raceLongLived(
            requestChild(info.connection, method, request),
            getChannelClosedReject(info),
          );
          const response = await withTimeout(
            method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
              params['generatedUiOnly'] !== true &&
              params['modelPreferencesOnly'] !== true
              ? trackApprovalModeReload(info, pending)
              : pending,
            timeout,
            method,
          );
          if (
            method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart &&
            typeof params['serverName'] === 'string'
          ) {
            invalidateWorkspaceMcpDetailCache(params['serverName']);
            await requestWorkspaceStatus(
              SERVE_STATUS_EXT_METHODS.workspaceMcp,
              () => {
                throw new BridgeChannelClosedError(
                  'workspace MCP restart status refresh',
                );
              },
              {},
              new Set([params['serverName']]),
            );
          }
          return response as Result;
        };
        return isWorkspaceContextInvalidatingMethod(method)
          ? statusCache.withChannelContextMutation(info, run)
          : run();
      };
      // Only a command that reaches siblings may drop their snapshots.
      const fanOutToSiblings = (
        primary: ChannelInfo,
        primaryResult: unknown,
      ) => {
        const run = () =>
          fanOutWorkspaceCommandToShards(
            shardBroadcastContext(),
            primary,
            primaryResult,
            method,
            request,
            invokeOpts?.timeoutMs ?? initTimeoutMs,
          );
        return isShardFanoutMethod(method)
          ? statusCache.withAllContextMutation(run)
          : run();
      };
      if (startsWorkspaceChannel) {
        return await withEnsuredWorkspaceControl(async (primary) => {
          const primaryResult = await invoke(primary);
          if (shardingEnabled) {
            return (await fanOutToSiblings(primary, primaryResult)) as Result;
          }
          return primaryResult;
        });
      }
      const info = liveChannelInfo();
      if (!info && !runtimeStop && !shuttingDown)
        approvalModeGuards.recordOfflineWorkspaceReload(method, params);
      // A stopping runtime refuses workspace control as before, so nothing is
      // propagated and no engine is treated as unacknowledged.
      const change =
        executionEngines && !runtimeStop
          ? sessionAffectingChange(method, params)
          : undefined;
      const retireOnWorkspaceControlTimeout = !(
        method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
        params['modelPreferencesOnly'] === true
      );
      if (!change || (!info && change.persistedByControl)) {
        if (!info) {
          throw new SessionNotFoundError(`workspace-command:${method}`);
        }
        const primaryResult = await harness.withWorkspaceControl(
          info.harness,
          () => invoke(info),
          true,
          retireOnWorkspaceControlTimeout,
        );
        if (shardingEnabled) {
          return (await fanOutToSiblings(info, primaryResult)) as Result;
        }
        return primaryResult;
      }
      // Other engines still need a change already on disk when workspace
      // control failed or is not live.
      let result: Result | undefined;
      let controlError: unknown;
      if (info) {
        try {
          result = await harness.withWorkspaceControl(
            info.harness,
            () => invoke(info),
            true,
            retireOnWorkspaceControlTimeout,
          );
        } catch (error) {
          controlError = error;
        }
      } else {
        controlError = new SessionNotFoundError(`workspace-command:${method}`);
      }
      const { revision, unacknowledged, skillsRefreshFailed } =
        await propagateWorkspaceChange(
          change,
          invokeOpts?.timeoutMs ?? initTimeoutMs,
        );
      if (unacknowledged.length > 0) {
        throw new WorkspaceChangePartiallyAppliedError(
          revision,
          change.kind,
          unacknowledged,
          result,
          controlError,
        );
      }
      if (controlError !== undefined) throw controlError;
      if (skillsRefreshFailed) {
        throw new Error('User Skill settings did not reach every session');
      }
      return result as Result;
    },

    async isWorkspaceMemoryRememberAvailable(): Promise<boolean> {
      return await withEnsuredWorkspaceControl(async (info) => {
        const response = await withTimeout(
          raceLongLived(
            requestChild(
              info.connection,
              SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
              { cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          initTimeoutMs,
          SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
        );
        return response?.available === true;
      });
    },

    async runWorkspaceMemoryRemember(
      request: BridgeWorkspaceMemoryRememberRequest,
    ): Promise<BridgeWorkspaceMemoryRememberResult> {
      return await withEnsuredWorkspaceControl(async (info) => {
        const response = await withTimeout(
          raceLongLived(
            requestChild(
              info.connection,
              SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember,
              { ...request, cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS,
          SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember,
        );
        return parseWorkspaceMemoryRememberResult(response);
      });
    },

    async runWorkspaceMemoryForget(
      request: BridgeWorkspaceMemoryForgetRequest,
    ): Promise<BridgeWorkspaceMemoryForgetResult> {
      return await withEnsuredWorkspaceControl(async (info) => {
        const response = await withTimeout(
          raceLongLived(
            requestChild(
              info.connection,
              SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget,
              { ...request, cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS,
          SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget,
        );
        return parseWorkspaceMemoryForgetResult(response);
      });
    },

    async runWorkspaceMemoryDream(): Promise<BridgeWorkspaceMemoryDreamResult> {
      return await withEnsuredWorkspaceControl(async (info) => {
        const response = await withTimeout(
          raceLongLived(
            requestChild(
              info.connection,
              SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream,
              { cwd: boundWorkspace },
            ),
            getChannelClosedReject(info),
          ),
          WORKSPACE_MEMORY_REMEMBER_TIMEOUT_MS,
          SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream,
        );
        return parseWorkspaceMemoryDreamResult(response);
      });
    },

    async getWorkspaceMcpToolsStatus(serverName) {
      const result = await requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceMcpTools,
        () => {
          const cached = workspaceMcpToolsCache.get(serverName);
          return cached
            ? { ...cached, acpChannelLive: false }
            : {
                v: STATUS_SCHEMA_VERSION,
                workspaceCwd: boundWorkspace,
                serverName,
                initialized: false,
                acpChannelLive: false,
                tools: [],
                errors: [
                  {
                    kind: 'mcp_tools' as const,
                    status: 'not_started' as const,
                    hint: 'initialize MCP discovery to populate',
                  },
                ],
              };
        },
        { serverName },
      );
      if (result.acpChannelLive) {
        workspaceMcpToolsCache.set(serverName, result);
      }
      return result;
    },

    async getWorkspaceMcpResourcesStatus(serverName) {
      const result = await requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceMcpResources,
        () => {
          const cached = workspaceMcpResourcesCache.get(serverName);
          return cached
            ? { ...cached, acpChannelLive: false }
            : {
                v: STATUS_SCHEMA_VERSION,
                workspaceCwd: boundWorkspace,
                serverName,
                initialized: false,
                acpChannelLive: false,
                resources: [],
                errors: [
                  {
                    kind: 'mcp_resources' as const,
                    status: 'not_started' as const,
                    hint: 'initialize MCP discovery to populate',
                  },
                ],
              };
        },
        { serverName },
      );
      if (result.acpChannelLive) {
        workspaceMcpResourcesCache.set(serverName, result);
      }
      return result;
    },

    async getWorkspaceToolsStatus() {
      return requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceTools,
        () => ({
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd: boundWorkspace,
          initialized: true as const,
          acpChannelLive: false,
          tools: [],
          errors: [
            {
              kind: 'tools',
              status: 'not_started' as const,
              hint: 'spawn a session to populate',
            },
          ],
        }),
      );
    },

    async getSessionContextStatus(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return statusCache.read(sessionId, 'context', async () =>
        modelSwitch.guardedContext(
          entry,
          await requestSessionStatus(
            sessionId,
            SERVE_STATUS_EXT_METHODS.sessionContext,
            {},
          ),
        ),
      );
    },

    async getConfirmedSessionContextStatus(sessionId) {
      return readConfirmedSessionContextStatus(sessionId, {
        getEntry: (id) => byId.get(id),
        readContext: (id) =>
          statusCache.read<ServeSessionContextStatus>(id, 'context', () =>
            requestSessionStatus(
              id,
              SERVE_STATUS_EXT_METHODS.sessionContext,
              {},
            ),
          ),
        invalidateContext: (entry) =>
          statusCache.invalidate(entry.events, 'context'),
      });
    },

    captureSessionApprovalModeGuard(sessionId, guardOpts) {
      return approvalModeGuards.captureGuard(sessionId, guardOpts);
    },

    async getSessionContextUsageStatus(sessionId, opts) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionContextUsage,
        { detail: opts?.detail === true },
      );
    },

    async getSessionSupportedCommandsStatus(sessionId) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionSupportedCommands,
        {},
      );
    },

    async getSessionTasksStatus(sessionId, reqOpts) {
      const entryBeforeTasks = byId.get(sessionId);
      return resolveSessionTasksStatus({
        includeWorkflows: reqOpts?.includeWorkflows === true,
        includeMonitorEvents: reqOpts?.includeMonitorEvents === true,
        request: (p) =>
          requestSessionStatus(
            sessionId,
            SERVE_STATUS_EXT_METHODS.sessionTasks,
            p,
          ),
        readLocalWorkflowHistory,
        lookupEntry: () => entryBeforeTasks,
        fallbackCwd: boundWorkspace,
      });
    },

    async getSessionTaskRuntime(sessionId, taskId, options) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionTaskRuntime,
        options?.tailBytes !== undefined
          ? { taskId, tailBytes: options.tailBytes }
          : { taskId },
      );
    },

    async getSessionAgentsStatus(sessionId) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionAgents,
        {},
      );
    },

    async getSessionTeamStatus(sessionId, opts) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionTeam,
        {
          ...(opts?.teamName !== undefined ? { teamName: opts.teamName } : {}),
          ...(opts?.createdAt !== undefined
            ? { createdAt: opts.createdAt }
            : {}),
        },
      );
    },

    async getSessionAgentTrace(sessionId, rootAgentId) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionAgentTrace,
        rootAgentId === undefined ? {} : { rootAgentId },
      );
    },

    async getSessionLspStatus(sessionId) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionLspStatus,
        {},
      );
    },

    async getGeneratedUiState(sessionId, cardId, context) {
      return requestGeneratedUiState(
        sessionId,
        GENERATED_UI_STATE_GET_METHOD,
        { cardId },
        context.clientId,
      );
    },

    async setGeneratedUiState(sessionId, cardId, write, context) {
      return requestGeneratedUiState(
        sessionId,
        GENERATED_UI_STATE_SET_METHOD,
        { cardId, baseRevision: write.baseRevision, value: write.value },
        context.clientId,
      );
    },

    async callMcpAppTool(sessionId, request, signal, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context.clientId);
      if (!clientId) throw new Error('A session-bound client id is required');
      if (entry.closing) throw new SessionNotFoundError(sessionId);
      assertSessionResetNotPending(sessionId);
      signal.throwIfAborted();
      const callId = `mcp-app-${randomUUID()}`;
      const calls = (entry.mcpAppCalls ??= liveSummary.createCountMap());
      const cancel = () => {
        calls.delete(callId);
        permissionMediator.cancelForPrompt(sessionId, callId);
        void requestChild(entry.connection, MCP_APP_METHODS.cancel, {
          sessionId,
          callId,
        }).catch(() => undefined);
      };
      calls.set(callId, { clientId, cancel });
      signal.addEventListener('abort', cancel, { once: true });
      try {
        return await requestSessionStatus(
          sessionId,
          MCP_APP_METHODS.call,
          { ...request, callId },
          300_000,
        );
      } finally {
        signal.removeEventListener('abort', cancel);
        cancel();
      }
    },

    supportsTurnExtensionStoreLease: true,
    async updateTurnSkillLease(
      sessionId,
      key,
      action,
      expectedExtensionGeneration,
    ) {
      return requestSessionStatus(sessionId, TURN_SKILL_LEASE_METHOD, {
        key,
        action,
        expectedExtensionGeneration,
      });
    },
    async getSessionResourcesStatus(sessionId) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionResources,
        {},
      );
    },

    async getSessionSavedWorkflow(sessionId, name) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow,
        { name },
      );
    },

    async getSessionTranscriptPage(req) {
      return requestSessionTranscriptPage(req);
    },

    async getCommittedSessionArtifacts(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      return entry.artifacts.listRestored();
    },

    async flushSessionTranscript(sessionId) {
      await requestSessionTranscriptPageViaChannel({
        sessionId,
        direction: 'backward',
        limit: 1,
        flushOnly: true,
      });
    },

    async getSessionTurnIndexPage(req) {
      return requestSessionTurnIndexPage(req);
    },

    async cancelSessionTask(sessionId, taskId, taskKind, context, source) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionTaskCancel,
        { taskId, taskKind, ...(source ? { source } : {}) },
      );
    },

    async retryVideoDownload(sessionId, taskId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      assertSessionResetNotPending(sessionId);
      const release = beginSideRequest(entry);
      try {
        return await requestSessionStatus(
          sessionId,
          SERVE_CONTROL_EXT_METHODS.retryVideoDownload,
          { taskId },
        );
      } finally {
        release();
      }
    },

    async controlSessionWorkflowTask(
      sessionId,
      taskId,
      action,
      context,
      input,
    ) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      if ((action === 'preview-run' || action === 'save-run') && !clientId) {
        throw RequestError.invalidParams(
          { errorKind: 'client_id_required' },
          'A session-bound client id is required',
        );
      }

      const budgetError = workflowBudgetError(action, input?.budget);
      if (budgetError) {
        throw RequestError.invalidParams(
          { errorKind: 'workflow_invalid_params' },
          budgetError,
        );
      }

      // A workflow action runs a saved workflow, a script the caller supplied,
      // or restarts a live run, through this session's own tool registry in its
      // cwd — the checkout the transfer is moving — and sets none of the busy
      // flags the barrier or the route's quiescence re-check reads.
      assertSessionResetNotPending(sessionId);
      const endSideRequest = WORKFLOW_ACTIONS_STARTING_WORK.has(action)
        ? beginSideRequest(entry)
        : undefined;
      try {
        return await requestSessionStatus(
          sessionId,
          SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
          {
            taskId,
            action,
            // Forwarded only when present, so a control action's request body
            // stays byte-identical to what it was before start input existed.
            ...(input?.args !== undefined ? { args: input.args } : {}),
            ...(input?.capture !== undefined ? { capture: input.capture } : {}),
            ...(input?.budget !== undefined ? { budget: input.budget } : {}),
            ...(input?.sourceRef !== undefined
              ? { sourceRef: input.sourceRef }
              : {}),
            ...(input?.script !== undefined ? { script: input.script } : {}),
          },
        );
      } finally {
        endSideRequest?.();
      }
    },

    async controlSessionGoal(sessionId, request, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);

      // A goal `resume` promotes a queued user turn and queues a continuation,
      // so it starts work in this session's cwd without ever passing the
      // fenced `sendPrompt` admission.
      assertSessionResetNotPending(sessionId);
      const endSideRequest = GOAL_ACTIONS_STARTING_WORK.has(request.action)
        ? beginSideRequest(entry)
        : undefined;
      try {
        return await requestSessionStatus(
          sessionId,
          SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
          { request },
        );
      } finally {
        endSideRequest?.();
      }
    },

    async clearSessionGoal(sessionId) {
      return requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionGoalClear,
        {},
      );
    },

    async getSessionGoal(sessionId) {
      return requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionGoalGet,
        {},
      );
    },

    async continueSession(sessionId, context) {
      // Validate the originator up-front, mirroring POST /session/:id/prompt, so
      // an unknown client id (or a session that vanished) surfaces as an error
      // to the caller instead of a misleading accepted:true whose continuation
      // is then silently dropped at admission.
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      // Refused before the child classifies the last turn.
      assertChannelAdmitsPrompts(entry);
      const cancelGeneration = entry.cancelGeneration;

      // Accept/reject pre-check: the agent classifies the last turn (and rejects
      // when one is already in flight) without firing anything.
      const decision = await requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionContinue,
        typeof context?.confirmCancellation === 'string'
          ? { confirmCancellation: context.confirmCancellation }
          : {},
      );

      if (!decision.accepted) {
        return decision;
      }
      context?.assertCanContinue?.();
      if (
        context?.expectedInterruption !== undefined &&
        context.expectedInterruption !== decision.interruption
      ) {
        return {
          accepted: false,
          interruption: decision.interruption,
          reason: 'interruption_mismatch',
        };
      }

      // Accepted → drive the real turn through the normal prompt-admission path
      // (so pendingPromptCount / promptActive / originator are tracked and
      // turn-complete is broadcast; the agent's Session.prompt() runs it off the
      // trusted continue meta re-armed by `isContinue`). Capture a replay cursor
      // + correlation id BEFORE dispatch — mirroring POST /session/:id/prompt —
      // so a client attaching the SSE stream afterwards can replay missed events
      // and correlate turn_complete / turn_error with this continuation.
      const liveEntry = byId.get(sessionId);
      if (!liveEntry) throw new SessionNotFoundError(sessionId);
      // Cancellation or session replacement can overtake the async pre-check.
      // Recheck synchronously with sendPrompt so continuation never queues.
      if (
        liveEntry !== entry ||
        liveEntry.cancelGeneration !== cancelGeneration ||
        isClosingOrAuthorizingClose(liveEntry) ||
        liveEntry.pendingPromptCount > 0 ||
        liveEntry.promptActive ||
        liveEntry.goalTurnActive
      ) {
        return { accepted: false, interruption: decision.interruption };
      }
      const lastEventId = liveEntry.events.lastEventId;
      // Epoch token paired with the cursor above, mirroring the prompt 202
      // envelope (DAEMON-001): without it a client that seeds its SSE resume
      // position from this response cannot detect a daemon restart.
      const eventEpoch = liveEntry.events.epoch;
      const promptId = context?.promptId;

      // Admit synchronously: `sendPrompt` throws synchronously for queue-full /
      // pre-aborted, so an admission failure propagates out of here and the
      // caller gets an error instead of a misleading accepted:true whose
      // continuation was never queued. Only failures AFTER the turn is admitted
      // (it then runs async) reach the `.catch` below — those are logged, since
      // the ack already went out and the turn's terminal event covers clients.
      let firstWrite: Promise<void> | undefined;
      let rejectFirstWrite: ((error: unknown) => void) | undefined;
      let onPromptWriteStarted = context?.onPromptWriteStarted;
      if (context?.requireDispatchAck) {
        let resolveFirstWrite!: () => void;
        firstWrite = new Promise<void>((resolve, reject) => {
          resolveFirstWrite = resolve;
          rejectFirstWrite = reject;
        });
        const observer = onPromptWriteStarted;
        onPromptWriteStarted = () => {
          try {
            observer?.();
          } finally {
            resolveFirstWrite();
          }
        };
      }

      // No caller signal: a continuation is cancelled via the cancelSession
      // route (entry.connection.cancel), not a per-dispatch AbortController.
      const promptPromise = bridgeApi.sendPrompt(
        sessionId,
        { sessionId, prompt: [] } as Parameters<
          AcpSessionBridge['sendPrompt']
        >[1],
        undefined,
        {
          ...(context?.clientId !== undefined
            ? { clientId: context.clientId }
            : {}),
          ...(promptId !== undefined ? { promptId } : {}),
          continue: true,
          ...(context?.assertCanDispatch !== undefined
            ? { assertCanDispatch: context.assertCanDispatch }
            : {}),
          ...(onPromptWriteStarted !== undefined
            ? { onPromptWriteStarted }
            : {}),
          ...(typeof context?.confirmCancellation === 'string'
            ? { confirmCancellation: context.confirmCancellation }
            : {}),
        },
      );
      promptPromise.catch((err) => {
        teeServeDebugLine(
          `continueSession: continuation turn failed for ${sessionId}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
        rejectFirstWrite?.(err);
      });
      if (firstWrite !== undefined) {
        await firstWrite;
      }

      return {
        ...decision,
        ...(promptId !== undefined ? { promptId } : {}),
        lastEventId,
        eventEpoch,
      };
    },

    async getSessionStatsStatus(sessionId) {
      return statusCache.read(sessionId, 'stats', () =>
        requestSessionStatus(
          sessionId,
          SERVE_STATUS_EXT_METHODS.sessionStats,
          {},
        ),
      );
    },

    async getWorkspaceHooksStatus(options?: { includeHealth?: boolean }) {
      return requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceHooks,
        () => createIdleWorkspaceHooksStatus(boundWorkspace),
        options,
      );
    },

    async getSessionHooksStatus(
      sessionId,
      options?: { includeHealth?: boolean },
    ) {
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionHooks,
        { ...options },
      );
    },

    async getWorkspaceExtensionsStatus() {
      return requestWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceExtensions,
        () => createIdleWorkspaceExtensionsStatus(boundWorkspace),
      );
    },

    async refreshExtensionsForAllSessions(data, options) {
      const skillsOnly = options?.skillsOnly === true;
      const selectedIds =
        options?.sessionIds === undefined
          ? undefined
          : [...new Set(options.sessionIds)];
      const sessions =
        selectedIds === undefined
          ? Array.from(byId.values())
          : selectedIds.flatMap((id) => {
              const entry = byId.get(id);
              return entry ? [entry] : [];
            });
      const missing = selectedIds ? selectedIds.length - sessions.length : 0;
      const bootstrapRefreshConnections = new Set<
        (typeof sessions)[number]['connection']
      >();
      const refreshSession = async (
        entry: (typeof sessions)[number],
        refreshBootstrap: boolean,
      ) => {
        const refreshKey = `${entry.sessionId}:${skillsOnly ? 'skills' : 'all'}`;
        let inFlight = inFlightExtensionRefreshes.get(refreshKey);
        let created = false;
        if (
          !inFlight ||
          inFlight.connection !== entry.connection ||
          (refreshBootstrap && !inFlight.refreshBootstrap)
        ) {
          const promise = statusCache.withInvalidation(
            entry.events,
            'context',
            async () => {
              await requestChild(
                entry.connection,
                SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
                {
                  sessionId: entry.sessionId,
                  ...(refreshBootstrap ? {} : { refreshBootstrap: false }),
                  ...(skillsOnly ? { skillsOnly: true } : {}),
                },
              );
            },
          );
          let rejectUnavailable!: () => void;
          const unavailable = new Promise<never>((_resolve, reject) => {
            rejectUnavailable = () =>
              reject(
                new BridgeChannelClosedError('refreshExtensionsForAllSessions'),
              );
          });
          inFlight = {
            connection: entry.connection,
            promise,
            wait: Promise.race([
              withTimeout(
                promise,
                30_000,
                SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
              ),
              unavailable,
            ]),
            rejectUnavailable,
            refreshBootstrap,
          };
          inFlightExtensionRefreshes.set(refreshKey, inFlight);
          created = true;
        }
        const clear = () => {
          if (inFlightExtensionRefreshes.get(refreshKey) === inFlight) {
            inFlightExtensionRefreshes.delete(refreshKey);
          }
        };
        if (created) void inFlight.promise.then(clear, clear);
        await inFlight.wait;
      };

      const results = await Promise.all(
        sessions.map(async (entry) => {
          const info = channelInfoForEntry(entry);
          if (!info || info.harness.isDying) {
            return {
              refreshed: 0,
              failed: 0,
              entry,
              refreshBootstrap: false,
            };
          }
          const refreshBootstrap = !bootstrapRefreshConnections.has(
            entry.connection,
          );
          bootstrapRefreshConnections.add(entry.connection);
          try {
            await harness.withWorkspaceControl(info.harness, () =>
              refreshSession(entry, refreshBootstrap),
            );
            return { refreshed: 1, failed: 0, entry, refreshBootstrap };
          } catch (err) {
            writeServeDebugLine(
              `refreshExtensions: session ${entry.sessionId} failed: ` +
                `${err instanceof Error ? err.message : String(err)}`,
            );
            return { refreshed: 0, failed: 1, entry, refreshBootstrap };
          }
        }),
      );

      await Promise.all(
        results
          .filter((result) => result.failed > 0 && result.refreshBootstrap)
          .map(async (failedBootstrap) => {
            const retry = results.find(
              (result) =>
                result.refreshed > 0 &&
                result.entry.connection === failedBootstrap.entry.connection,
            );
            if (!retry) return;
            const info = channelInfoForEntry(retry.entry);
            if (!info || info.harness.isDying) return;
            try {
              await harness.withWorkspaceControl(info.harness, () =>
                refreshSession(retry.entry, true),
              );
            } catch (err) {
              writeServeDebugLine(
                `refreshExtensions: bootstrap retry via session ${retry.entry.sessionId} failed: ` +
                  `${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }),
      );

      const refreshed = results.reduce(
        (sum, result) => sum + result.refreshed,
        0,
      );
      const failed = results.reduce(
        (sum, result) => sum + result.failed,
        missing,
      );

      if (refreshed > 0 || failed > 0 || data?.status !== undefined) {
        broadcastWorkspaceEvent({
          type: 'extensions_changed',
          data: { ...data, refreshed, failed },
        });
      }

      return { refreshed, failed };
    },

    broadcastExtensionsChanged(data) {
      broadcastWorkspaceEvent({
        type: 'extensions_changed',
        data,
      });
    },

    async setSessionModel(sessionId, req, context) {
      const entry = byId.get(sessionId);
      if (!entry) {
        if (modelSwitch.hasModelSwitchGuard(req))
          throw new SessionBusyError(sessionId, 'Session no longer live');
        throw new SessionNotFoundError(sessionId);
      }
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );
      const persistDefault =
        req._meta?.[SESSION_MODEL_PERSIST_DEFAULT_META_KEY] !== false;
      const normalized: SetSessionModelRequest = {
        ...req,
        sessionId,
        _meta: {
          ...(req._meta && typeof req._meta === 'object' ? req._meta : {}),
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: persistDefault,
        },
      };
      // The ACP SDK marks setSessionModel as unstable (not in spec yet); the
      // method on AgentSideConnection is `unstable_setSessionModel`. Cast
      // through the shape we know rather than couple to the prefix in case
      // it's renamed when the spec stabilizes.
      const conn = entry.connection as unknown as {
        unstable_setSessionModel(
          p: SetSessionModelRequest,
        ): Promise<SetSessionModelResponse>;
      };
      // Serialize through `entry.modelChangeQueue` so a `POST /session/:id/model`
      // can't race with `applyModelServiceId` (e.g. an attach-with-different-
      // modelServiceId) and leave the agent connection in an indeterminate
      // model. `applyModelServiceId` already chains on this queue; without
      // mirroring that here, two concurrent model changes interleave and the
      // last `model_switched` event published may not match the actual model
      // the agent is on.
      //
      // Race the agent call against `transportClosedReject` and a
      // `withTimeout` so a wedged child can't block the HTTP handler
      // forever. Matches `sendPrompt` (transport race) and
      // `applyModelServiceId` (timeout) — the absence of either was an
      // attack surface for "POST /session/:id/model never returns".
      // See `getTransportClosedReject` for the single-listener invariant.
      //
      // FIXME(stage-2): we reuse `initTimeoutMs` (default 10s) as the
      // model-switch deadline because the two values happen to share
      // a sensible order of magnitude today. They're conceptually
      // distinct (cold-start handshake vs in-flight model swap) and
      // a Stage 2 split into `modelSwitchTimeoutMs` would let
      // operators tune them independently — also a good time to
      // remove the no-abort behavior of `withTimeout` (it rejects
      // the promise but leaves the underlying ACP call running, so a
      // late-arriving `model_switched` can race a previously-fired
      // `model_switch_failed`). Both depend on ACP exposing a cancel
      // signal for `unstable_setSessionModel`.
      const transportClosed = getTransportClosedReject(entry);
      const apply = async (track: (call: Promise<unknown>) => void) => {
        // A1: suppress the agent's current_model_update notification (this
        // path drives Session.setModel, which emits it) while the bridge
        // owns the change. Publish the authoritative model_switched INSIDE
        // this callback — i.e. while the flag is still true — mirroring
        // `applyModelServiceId`, so the agent notification can never slip
        // through after the flag clears even if transport ordering changes.
        entry.modelRoundtripInFlight = true;
        // Only reconcile after a change that actually landed. If the
        // roundtrip rejects (timeout / transport close) `publishModelSwitched`
        // never ran and the cache is unchanged, so a reconcile would just emit
        // a confusing corrective `model_switched` alongside the
        // `model_switch_failed` the catch block already publishes.
        let succeeded = false;
        statusCache.invalidate(entry.events, 'context');
        try {
          const call = conn.unstable_setSessionModel(normalized);
          track(call);
          const result = await raceLongLived(
            withTimeout(
              call,
              initTimeoutMs,
              modelSwitch.modelSwitchTimeoutLabel(normalized),
            ),
            transportClosed,
          );
          // Cache the advertised selector as received from the caller. Any
          // drift is corrected by `reconcileAfterRoundtrip`, which reads the
          // agent's authoritative selector and re-publishes if it differs.
          publishModelSwitched(entry, req.modelId, originatorClientId);
          if (
            persistDefault &&
            !isReservedStandaloneSessionSourceType(entry.sourceType)
          ) {
            broadcastWorkspaceEvent({
              type: 'settings_changed',
              data: {
                key: 'model.name',
                value: getCanonicalModelId(result, req.modelId),
              },
              ...(originatorClientId ? { originatorClientId } : {}),
            });
          }
          succeeded = true;
          return result;
        } finally {
          statusCache.invalidate(entry.events, 'context');
          entry.modelRoundtripInFlight = false;
          if (succeeded) {
            void reconcileAfterRoundtrip(entry, 'model');
          } else {
            writeStderrLine(
              `[reconcile] session=${entry.sessionId} target=model action=skipped reason=roundtrip_failed`,
            );
          }
        }
      };
      const work = modelSwitch.queueModelChange(entry, normalized, apply, {
        beginSideRequest: (sideEntry) => beginSideRequest(sideEntry, false),
        transportClosed,
        readContext: () =>
          requestSessionStatus(
            sessionId,
            SERVE_STATUS_EXT_METHODS.sessionContext,
            {},
          ),
        assertOwner: () => {
          assertAttachableSessionEntry(sessionId, entry);
          assertSessionResetNotPending(sessionId);
          assertChannelAdmitsPrompts(entry);
          resolveTrustedClientId(entry, context?.clientId);
        },
        busy: () =>
          hasLocalIdleEvictionBlocker(entry, retiringSessions) ||
          !!entry.mcpAppCalls?.size ||
          childWorkIsUnknown(entry) ||
          childReportsHeldWork(entry),
      });
      let response: SetSessionModelResponse;
      try {
        response = await work;
      } catch (err) {
        // Mirror `applyModelServiceId`'s observability contract: surface
        // failed model changes on the SSE bus so subscribers can update
        // their UI / retry. Without this the only signal is the HTTP
        // 5xx, which doesn't reach passive viewers. `publish()` never
        // throws (see `publishModelSwitched`), so no wrapper.
        if (!modelSwitch.isModelSwitchGuardRefusal(err)) {
          entry.events.publish({
            type: 'model_switch_failed',
            data: {
              sessionId: entry.sessionId,
              requestedModelId: req.modelId,
              error: extractErrorMessage(err),
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
        throw err;
      }
      return response;
    },

    async setSessionConfigOption(sessionId, req, context, assertCanCommit) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const assertCurrentOwner = () => {
        assertCanCommit?.();
        assertAttachableSessionEntry(sessionId, entry);
        resolveTrustedClientId(entry, context?.clientId);
      };
      assertCurrentOwner();
      const normalized: SetSessionConfigOptionRequest = { ...req, sessionId };
      const transportClosed = getTransportClosedReject(entry);
      const isModelChange = normalized.configId === 'model';
      const isReasoningEffortChange =
        normalized.configId === 'reasoning_effort';
      const work = entry.modelChangeQueue.then(async () => {
        assertCurrentOwner();
        const previousReasoningEffort = resolveAdvertisedReasoningEffort(entry);
        if (isModelChange) entry.modelRoundtripInFlight = true;
        try {
          const response = await statusCache.withInvalidation(
            entry.events,
            'context',
            () =>
              raceLongLived(
                withTimeout(
                  entry.connection.setSessionConfigOption(normalized),
                  initTimeoutMs,
                  'setSessionConfigOption',
                ),
                transportClosed,
              ),
          );
          assertCurrentOwner();
          rememberAdvertisedSessionState(entry, response);
          if (isModelChange) {
            const currentModel = modelIdFromConfigOptionResponse(response);
            if (currentModel) {
              publishModelSwitched(entry, currentModel, undefined);
            }
          } else if (isReasoningEffortChange) {
            publishReasoningEffortUpdateFromResponse(entry, response, {
              previousEffort: previousReasoningEffort,
              originatorClientId: context?.clientId,
            });
          }
          return response;
        } finally {
          if (isModelChange) entry.modelRoundtripInFlight = false;
        }
      });
      entry.modelChangeQueue = work.then(
        () => undefined,
        () => undefined,
      );
      return (await work) as SetSessionConfigOptionResponse;
    },

    async setSessionLanguage(sessionId, params, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );

      const result = await statusCache.withInvalidation(
        entry.events,
        'context',
        () =>
          raceLongLived(
            withTimeout(
              requestChild(
                entry.connection,
                SERVE_CONTROL_EXT_METHODS.sessionLanguage,
                {
                  sessionId,
                  language: params.language,
                  syncOutputLanguage: params.syncOutputLanguage,
                },
              ),
              initTimeoutMs,
              SERVE_CONTROL_EXT_METHODS.sessionLanguage,
            ),
            getTransportClosedReject(entry),
          ),
      );

      try {
        entry.events.publish({
          type: 'language_changed',
          data: {
            sessionId: entry.sessionId,
            language: result.language,
            outputLanguage: result.outputLanguage ?? null,
            refreshed: result.refreshed ?? false,
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
      } catch (err) {
        writeServeDebugLine(
          `language_changed event publish failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      return {
        language: result.language,
        outputLanguage: result.outputLanguage ?? null,
        refreshed: result.refreshed ?? false,
      };
    },

    async setUserLanguage(params) {
      if (executionEngines && !params.outputOnly) {
        // A user write cannot clear a persisted workspace language override.
        const workspaceOverride =
          params.scope !== 'workspace' &&
          rememberedUserLanguage?.scope === 'workspace'
            ? rememberedUserLanguage
            : undefined;
        const remembersWorkspaceOverride =
          params.scope === 'workspace' && !params.workspaceOverrideRemoved;
        rememberedUserLanguage = {
          language: workspaceOverride?.language ?? params.language,
          syncOutputLanguage: params.syncOutputLanguage,
          ...(remembersWorkspaceOverride || workspaceOverride
            ? { scope: 'workspace' }
            : {}),
        };
      }
      // Sessionless: runs on every channel that is already live — one per
      // engine on a paired Bridge. A runtime without one has no sessions to
      // refresh and re-reads the persisted files when its channel next
      // spawns, so the daemon route treats the SessionNotFoundError as
      // "skipped", not failed.
      const channels = liveChannelInfos();
      const [first] = channels;
      if (!first) throw new SessionNotFoundError('user-language');
      if (channels.length === 1) return await sendUserLanguage(first, params);
      const results = await Promise.allSettled(
        channels.map((info) => sendUserLanguage(info, params)),
      );
      const applied: UserLanguageResult[] = [];
      let rejection: unknown;
      results.forEach((settled, index) => {
        if (settled.status === 'fulfilled') {
          applied.push(settled.value);
          return;
        }
        rejection ??= settled.reason;
        writeStderrLine(
          `qwen serve: user language change failed on ACP channel ${channels[index]?.id}: ${extractErrorMessage(settled.reason)}`,
        );
      });
      // A channel that could not apply the change counts as one failure; the
      // call itself fails only when no channel applied it.
      const [answer] = applied;
      if (!answer) throw rejection;
      return {
        language: answer.language,
        sessions: applied.reduce((sum, value) => sum + value.sessions, 0),
        failed:
          applied.reduce((sum, value) => sum + value.failed, 0) +
          (results.length - applied.length),
      };
    },

    async setSessionLiveConversationActive(sessionId, active) {
      await requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionLiveConversation,
        { active },
      );
    },

    async appendSessionLiveTranscript(sessionId, entries, model) {
      await requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionLiveTranscript,
        { entries, model },
      );
    },

    async recordSessionModelUsage(sessionId, usage) {
      await requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionModelUsage,
        { ...usage },
      );
    },

    async setSessionApprovalMode(sessionId, mode, opts, context) {
      // Forwards through `qwen/control/session/approval_mode` so the
      // change lands inside the ACP child's own `Config` (per-session
      // `setApprovalMode`). The bridge layer adds two things on top:
      // trusted `originatorClientId` resolution and an opt-in persist
      // hook that writes `tools.approvalMode` to the workspace settings
      // file. Persist is OFF by default — see the interface doc.
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (
        opts.persist &&
        isReservedStandaloneSessionSourceType(entry.sourceType)
      ) {
        throw new InvalidSessionMetadataError(
          'persist',
          'Standalone approval mode changes are session-scoped',
        );
      }
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );
      return await applyApprovalMode(
        entry,
        mode,
        opts.persist,
        originatorClientId,
        opts.planMode,
      );
    },

    async askSessionModRow(sessionId, row, _context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      assertAttachableSessionEntry(sessionId, entry);
      const endSideRequest = beginSideRequest(entry, false);
      try {
        return await raceLongLived(
          withTimeout(
            requestChild(
              entry.connection,
              SERVE_CONTROL_EXT_METHODS.sessionModRow,
              { sessionId, component: row.component, props: row.props },
            ),
            SESSION_MOD_ROW_TIMEOUT_MS,
            SERVE_CONTROL_EXT_METHODS.sessionModRow,
          ),
          getTransportClosedReject(entry),
        );
      } finally {
        endSideRequest();
      }
    },

    generateSessionChapterTitle: createSessionChapterTitleHandler({
      sessions: byId,
      resolveTrustedClientId,
      assertSessionResetNotPending,
      beginSideRequest: (entry) => beginSideRequest(entry, false),
      requestSessionStatus: (...args) => requestSessionStatus(...args),
    }),

    async generateSessionRecap(sessionId, context) {
      return await runGenerateSessionRecap(
        titleSuggestionDeps,
        sessionId,
        context?.trigger,
      );
    },

    async suggestSessionTitle(sessionId, options, context) {
      return await runSuggestSessionTitle(
        titleSuggestionDeps,
        sessionId,
        options,
        context,
      );
    },

    async rateSessionTurn(sessionId, req, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return await requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionFeedback,
        { promptId: req.promptId, rating: req.rating },
      );
    },

    generateSessionContent(sessionId, prompt, signal, context) {
      return startSessionGeneration(sessionId, prompt, signal, context);
    },

    generateSessionBtwStream(sessionId, question, signal, context) {
      return startSessionGeneration(
        sessionId,
        question,
        signal,
        context,
        'btw',
      );
    },

    getPendingPrompts(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Authorize the caller against this session — mirrors /prompt.
      resolveTrustedClientId(entry, context?.clientId);
      return entry.pendingPromptList
        .filter((p) => !p.removed && !p.terminalPublished)
        .map((p) => ({
          promptId: p.promptId,
          text: p.text,
          ...(p.content ? { content: p.content } : {}),
          queuedAt: p.queuedAt,
          state: p.state,
          ...(p.originatorClientId !== undefined
            ? { originatorClientId: p.originatorClientId }
            : {}),
        }));
    },

    async getSessionTurnStatus(sessionId, context, promptId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);

      const liveBeforeRead = findLiveTurnStatus(entry, promptId);
      if (liveBeforeRead) return liveBeforeRead;

      // An overlay terminal a previous poll already enriched with the
      // child's persisted record fully answers the query; serving it here
      // spares settled prompts a full child transcript scan on every poll.
      if (
        promptId !== undefined &&
        entry.enrichedTerminalPromptIds.has(promptId)
      ) {
        const enrichedTerminal = entry.terminalTurnStatuses.get(promptId);
        if (enrichedTerminal) return enrichedTerminal;
      }

      const rewindGenerationBeforeRead = entry.rewindGeneration;
      let result: SessionTurnStatusResult;
      try {
        result = await requestSessionStatus(
          sessionId,
          SERVE_CONTROL_EXT_METHODS.sessionTurnStatus,
          { ...(promptId !== undefined ? { promptId } : {}) },
          // Transcript scans of large histories exceed the 10s init default;
          // give the read the same budget as other transcript reads.
          SESSION_TRANSCRIPT_TIMEOUT_MS,
        );
      } catch (error) {
        const liveAfterFailure = findLiveTurnStatus(entry, promptId);
        if (liveAfterFailure) return liveAfterFailure;
        const terminalAfterFailure =
          promptId !== undefined
            ? entry.terminalTurnStatuses.get(promptId)
            : latestTerminalTurnStatus(entry);
        if (terminalAfterFailure) return terminalAfterFailure;
        throw error;
      }
      const liveAfterRead = findLiveTurnStatus(entry, promptId);
      if (liveAfterRead) return liveAfterRead;
      const terminal =
        promptId !== undefined
          ? entry.terminalTurnStatuses.get(promptId)
          : latestTerminalTurnStatus(entry);
      // A rewind that completed while the scan was in flight may have
      // rolled back the scanned outcome; drop it so neither the write-back
      // nor the return below resurrects a rewound-away result. Rewind also
      // cleared the overlay this read falls back to, so the failure path
      // needs no equivalent guard.
      const persisted =
        result.turnResult &&
        entry.rewindGeneration === rewindGenerationBeforeRead
          ? settledTurnStatus(sessionId, result.turnResult)
          : undefined;
      if (promptId !== undefined) {
        if (terminal && persisted) {
          const merged = mergeTerminalWithPersisted(terminal, persisted);
          rememberEnrichedTerminalTurnStatus(entry, promptId, merged);
          return merged;
        }
        if (terminal) return terminal;
        if (persisted) {
          rememberEnrichedTerminalTurnStatus(entry, promptId, persisted);
          return persisted;
        }
      } else {
        if (terminal && persisted && terminal.promptId === persisted.promptId) {
          return mergeTerminalWithPersisted(terminal, persisted);
        }
        if (terminal && persisted) {
          return (terminal.endedAt ?? 0) >= (persisted.endedAt ?? 0)
            ? terminal
            : persisted;
        }
        if (terminal) return terminal;
        if (persisted) return persisted;
      }
      if (promptId !== undefined) {
        return undefined;
      }
      return { sessionId, state: 'idle' as const };
    },

    createSessionAttachmentUpload(sessionId, metadata, context) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      return entry.attachments.createUpload(metadata, clientId);
    },

    appendSessionAttachmentUpload(sessionId, uploadId, offset, data, context) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      return entry.attachments.appendUpload(uploadId, offset, data, clientId);
    },

    async completeSessionAttachmentUpload(
      sessionId,
      uploadId,
      context,
      assertCanCommit,
    ) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      return entry.attachments.completeUpload(uploadId, clientId, () => {
        assertCanCommit?.();
        if (byId.get(sessionId) !== entry)
          throw new SessionNotFoundError(sessionId);
        resolveTrustedClientId(entry, clientId);
      });
    },

    cancelSessionAttachmentUpload(sessionId, uploadId, context) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const clientId = resolveTrustedClientId(entry, context?.clientId);
      entry.attachments.cancelUpload(uploadId, clientId);
    },

    async storeSessionAttachment(sessionId, data, mimeType, context, name) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return await entry.attachments.putAttachment(data, mimeType, name);
    },

    async readSessionAttachment(sessionId, attachmentId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return await entry.attachments.read(attachmentId);
    },

    async listSessionAttachments(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return await entry.attachments.list();
    },

    async hasSessionAttachments(sessionId) {
      const store =
        byId.get(sessionId)?.attachments ??
        new SessionAttachmentStore(
          opts.sessionAttachmentsRoot,
          sessionId,
          opts.sessionAttachmentsFallbackRoot,
        );
      return await store.hasAttachments();
    },

    async removeSessionAttachment(sessionId, attachmentId, context) {
      retirementLedger?.assertOpen(sessionId);
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      return await entry.attachments.remove(attachmentId);
    },

    async deleteSessionAttachments(sessionId, options) {
      retirementLedger?.assertOpen(sessionId);
      const store =
        byId.get(sessionId)?.attachments ??
        new SessionAttachmentStore(
          opts.sessionAttachmentsRoot,
          sessionId,
          opts.sessionAttachmentsFallbackRoot,
        );
      await store.delete(options);
    },

    removePendingPrompt(sessionId, promptId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Authorize the caller BEFORE performing any mutation.
      resolveTrustedClientId(entry, context?.clientId);
      const idx = entry.pendingPromptList.findIndex(
        (p) => p.promptId === promptId,
      );
      if (idx === -1) return { removed: false };
      const target = entry.pendingPromptList[idx];
      // A running prompt already removed once is invisible to the API —
      // repeat removals are no-ops.
      if (target.removed) return { removed: false };
      writeStderrLine(
        `[pending-prompt] session=${sessionId} removing promptId=${promptId} state=${target.state}`,
      );
      // Abort the prompt: for 'queued' prompts the FIFO will skip
      // dispatch on the `signal.aborted` check; for 'running' prompts
      // this triggers the cancel path.
      target.userCancelRequested = true;
      if (
        target.abortController.signal.aborted &&
        target.dispatched === true &&
        entry.activePromptId === target.promptId
      ) {
        void forwardRunningPromptCancel(entry, target, {
          sessionId,
          _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'user' },
        }).catch((err) => {
          writeStderrLine(
            `[pending-prompt] cancel upgrade failed after removePendingPrompt session=${sessionId}: ${extractErrorMessage(err)}`,
          );
        });
      }
      target.abortController.abort(USER_CANCEL_ABORT_REASON);
      if (target.state === 'queued') {
        // A queued prompt never dispatches once aborted — safe to drop
        // from the list immediately.
        entry.pendingPromptList.splice(idx, 1);
      } else {
        // A RUNNING prompt must stay on the list (hidden from
        // `getPendingPrompts` via the `removed` flag) until it settles
        // through `result.finally`. Splicing it here would make it
        // invisible to `flushPromptTerminals`: if the session then closes
        // before the agent cooperates with the cancel, the prompt's
        // terminal would be published into an already-closed bus and
        // silently dropped.
        target.removed = true;
      }
      // Keep the admission slot until this prompt's FIFO node reaches the head
      // and settles through the original result.finally() path. Otherwise a
      // client could enqueue/delete queued prompts repeatedly while one turn is
      // running and bypass maxPendingPromptsPerSession with hidden backlog nodes.
      try {
        entry.events.publish({
          type: 'pending_prompt_completed',
          promptId,
          data: { sessionId, promptId, state: 'removed' },
          ...(target.originatorClientId
            ? { originatorClientId: target.originatorClientId }
            : {}),
        });
      } catch {
        /* bus may be closed during session teardown */
      }
      // DAEMON-004: a deleted QUEUED prompt never dispatches, so nothing
      // downstream would ever emit its formal terminal — publish the
      // `cancelled` turn_complete now. Running prompts keep the existing
      // cooperative cancel path (agent returns cancelled → turn_complete);
      // the FIFO node's later AbortError is deduped by the latch.
      if (target.state === 'queued') {
        publishPromptTerminal(entry, target, { kind: 'cancelled' });
      }
      return { removed: true };
    },

    async reportChannelUserMessageAccepted(sessionId, clientId, keys) {
      const entry = byId.get(sessionId);
      return entry && resolveTrustedClientId(entry, clientId)
        ? reportUserMessageAccepted(entry.connection, sessionId, keys)
        : false;
    },

    enqueueMidTurnMessage(
      sessionId,
      message,
      context,
      requestedMessageId,
      options,
    ) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Authorize the caller against THIS session before doing anything —
      // mirrors `/prompt` and `/btw`. Throws `InvalidClientIdError` when the
      // client-declared id isn't bound to the session, so a token-holding
      // client attached to another session can't push into this turn. Returns
      // the trusted id (or undefined for anonymous callers) for diagnostics.
      // Queue ownership is session-wide.
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );
      const eventDetailMode = options?.eventDetailMode ?? 'full';
      if (eventDetailMode !== 'full' && eventDetailMode !== 'summary') {
        throw RequestError.invalidParams(
          undefined,
          'Invalid eventDetailMode; expected full or summary',
        );
      }
      const trimmed = message.trim();
      // Attachment blocks travel with the message through drain and promotion;
      // text blocks are dropped so the drain never duplicates the message text.
      const mediaBlocks = (options?.content ?? []).filter(
        (block): block is BridgePromptContentBlock =>
          block.type === 'image' || block.type === 'resource',
      );
      if (trimmed.length === 0 && mediaBlocks.length === 0) {
        writeStderrLine(
          `[mid-turn] session=${entry.sessionId} rejected: empty`,
        );
        return { accepted: false };
      }
      if (requestedMessageId !== undefined) {
        const existing = entry.midTurnMessageQueue.find(
          (queued) => queued.messageId === requestedMessageId,
        );
        if (existing) {
          // A retry under the same id is only idempotent when the WHOLE
          // payload matches — accepting different media under an existing id
          // would silently keep the original attachments.
          const sameMedia =
            JSON.stringify(existing.content ?? []) ===
            JSON.stringify(mediaBlocks);
          if (
            existing.text === trimmed &&
            sameMedia &&
            (existing.eventDetailMode ?? 'full') === eventDetailMode
          ) {
            return {
              accepted: true,
              messageId: requestedMessageId,
              duplicate: true,
            };
          }
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} rejected id ${JSON.stringify(requestedMessageId)}: text, content or mode mismatch`,
          );
          return { accepted: false };
        }
        const promoted = entry.pendingPromptList.find(
          (pending) => pending.promptId === requestedMessageId,
        );
        if (promoted) {
          const promotedMedia = (promoted.content ?? []).filter(
            (block) => block.type === 'image' || block.type === 'resource',
          );
          const sameMedia =
            JSON.stringify(promotedMedia) === JSON.stringify(mediaBlocks);
          const promotedText =
            promoted.text === IMAGE_ONLY_PROMPT_TEXT && trimmed.length === 0
              ? ''
              : promoted.text;
          if (
            promotedText === trimmed &&
            sameMedia &&
            (promoted.eventDetailMode ?? 'full') === eventDetailMode
          ) {
            return {
              accepted: true,
              messageId: requestedMessageId,
              duplicate: true,
            };
          }
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} rejected promoted id ${JSON.stringify(requestedMessageId)}: text, content or mode mismatch`,
          );
          return { accepted: false };
        }
        if (entry.settledMidTurnMessageIds.includes(requestedMessageId)) {
          return {
            accepted: true,
            messageId: requestedMessageId,
            duplicate: true,
          };
        }
        if (entry.promotedMidTurnMessageIds.includes(requestedMessageId)) {
          return {
            accepted: true,
            messageId: requestedMessageId,
            duplicate: true,
          };
        }
      }
      // Answer retries for daemon-owned ids before rejecting genuinely new
      // work during conditional close. Existing ownership remains idempotent;
      // only fresh admission can race the teardown.
      if (isClosingOrAuthorizingClose(entry)) {
        writeStderrLine(
          `[mid-turn] session=${JSON.stringify(entry.sessionId)} rejected: session closing`,
        );
        return { accepted: false };
      }
      // New user input, whether a running turn drains it or it becomes the
      // next prompt: a quarantined channel takes neither.
      assertChannelAdmitsPrompts(entry);
      // Validate only genuinely new admissions, AFTER the retry-ack rings:
      // a same-id retry whose media was already removed (delete racing an
      // in-flight POST, or a refresh re-enqueueing from the snapshot) must
      // settle idempotently instead of failing with session_attachment_gone.
      entry.attachments.assertReferences(mediaBlocks);
      const inlineBytes = inlineAttachmentBlockBytes(mediaBlocks);
      if (inlineBytes > 0) {
        const queuedInlineBytes = entry.midTurnMessageQueue.reduce(
          (total, queued) =>
            total + inlineAttachmentBlockBytes(queued.content ?? []),
          0,
        );
        if (
          queuedInlineBytes + inlineBytes >
          MAX_QUEUED_INLINE_ATTACHMENT_BYTES
        ) {
          writeStderrLine(
            `[mid-turn] session=${entry.sessionId} rejected: queued inline attachments exceed the ${MAX_QUEUED_INLINE_ATTACHMENT_BYTES}-byte session budget`,
          );
          return { accepted: false };
        }
      }
      const messageId = requestedMessageId ?? randomUUID();
      // If the turn settled while the POST was in flight, start it through the
      // normal prompt path. A client-supplied id keeps retries idempotent.
      // A child-driven Goal turn never crosses the `session/prompt` RPC
      // boundary, so `pendingPromptCount` stays 0 for its whole duration —
      // but the child drains THIS queue between tool batches from inside that
      // turn, so the session is genuinely busy and the message belongs in the
      // queue. Without `goalTurnActive` here every mid-turn insert during a
      // Goal turn is rejected as idle even though the client enables the
      // affordance (Goal turns are non-idle in `hasActivePrompt` summaries).
      if (
        entry.pendingPromptCount === 0 &&
        entry.goalTurnActive !== true &&
        (!entry.backgroundTurn || options?.queueOnly)
      ) {
        // Both modes refuse new ownership once idle. `queueOnly` callers (live
        // steering) additionally drive the next turn themselves: a promoted
        // message would have no collector forwarding its response or deadline.
        // An automatic background turn has no coordinator collector either, so
        // `queueOnly` steering must still be rejected while one runs; ordinary
        // input belongs in its mid-turn queue.
        if (options?.queueOnly || options?.rejectIfIdle) {
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} rejected id ${JSON.stringify(messageId)}: session idle`,
          );
          return { accepted: false, reason: 'session_idle' };
        }
        const promoted = promoteMidTurnMessage(
          entry,
          messageId,
          trimmed,
          originatorClientId,
          mediaBlocks.length > 0 ? mediaBlocks : undefined,
          eventDetailMode,
        );
        if (promoted)
          void reportUserMessageAccepted(entry.connection, sessionId);
        return promoted ? { accepted: true, messageId } : { accepted: false };
      }
      // Bound the drain queue. Rejected requests remain unowned.
      if (entry.midTurnMessageQueue.length >= MAX_MID_TURN_QUEUE_DEPTH) {
        writeStderrLine(
          `[mid-turn] session=${entry.sessionId} rejected: queue full (depth ${entry.midTurnMessageQueue.length} >= ${MAX_MID_TURN_QUEUE_DEPTH})`,
        );
        return { accepted: false };
      }
      const queuedMessage: MidTurnQueueEntry = {
        eventDetailMode,
        messageId,
        text: trimmed,
        ...(mediaBlocks.length > 0 ? { content: mediaBlocks } : {}),
        originatorClientId,
        ...(options?.queueOnly
          ? {
              queueOnly: true,
              onSettledWithoutDrain: options.onSettledWithoutDrain,
            }
          : {}),
      };
      entry.midTurnMessageQueue.push(queuedMessage);
      if (!queuedMessage.queueOnly) {
        void reportUserMessageAccepted(entry.connection, sessionId);
        entry.wakeUserInputWait?.();
      }
      // UI enqueues only: an anonymous enqueue (live steering) is an internal
      // delegation prompt — publishing it would surface its raw text in every
      // attached client's queue view and reconciliation snapshot.
      if (originatorClientId) {
        try {
          entry.events.publish({
            type: 'pending_prompt_added',
            promptId: messageId,
            data: {
              sessionId,
              promptId: messageId,
              text: trimmed,
              queuedAt: Date.now(),
            },
            originatorClientId,
          });
        } catch {
          /* bus may be closed during session teardown */
        }
      }
      return { accepted: true, messageId };
    },

    sendMidTurnMessagesNow(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      // Only the user's own messages ask for this; queue-only steering keeps
      // its tool-boundary delivery unless user input travels with it.
      const holdsUserInput = () =>
        entry.midTurnMessageQueue.some((message) => !message.queueOnly);
      if (!holdsUserInput()) {
        return { requested: false };
      }
      const turnOwner = () => {
        const { activePromptId, goalTurnId, backgroundTurn } = entry;
        // A guarded RPC claims prompt bookkeeping before the write, while
        // the still-live Goal keeps owning its input queue.
        if (
          goalTurnId !== undefined &&
          !entry.pendingPromptList.some(
            (prompt) => prompt.promptId === activePromptId && prompt.dispatched,
          )
        ) {
          return goalTurnId;
        }
        return activePromptId ?? goalTurnId ?? backgroundTurn?.turnId;
      };
      const owner = turnOwner();
      const request = () => {
        // A drain answered meanwhile may have taken the messages.
        if (
          !holdsUserInput() ||
          byId.get(sessionId) !== entry ||
          turnOwner() !== owner
        ) {
          return;
        }
        // Best-effort: an agent without the method still drains the queue at
        // its next tool boundary.
        void requestChild(entry.connection, MID_TURN_SEND_NOW_METHOD, {
          sessionId: entry.sessionId,
        }).catch((error: unknown) => {
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} send-now request failed: ${JSON.stringify(extractErrorMessage(error))}`,
          );
        });
      };
      // The child takes a request with no drain out as proof that the host
      // still holds the input, so a drain that is still resolving attachments
      // answers first.
      if ((entry.midTurnDrainsAnswering ?? 0) > 0) {
        entry.sendNowAfterDrains = request;
      } else {
        delete entry.sendNowAfterDrains;
        request();
      }
      return { requested: true };
    },

    reorderMidTurnMessages(sessionId, messageId, targetId, position, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      const queue = entry.midTurnMessageQueue;
      const visible = (message: MidTurnQueueEntry) =>
        message.originatorClientId !== undefined && !message.queueOnly;
      const messages = queue.filter(visible);
      const from = messages.findIndex((item) => item.messageId === messageId);
      const to = messages.findIndex((item) => item.messageId === targetId);
      if (from < 0 || to < 0) return { reordered: false };
      if (position === 'before' ? from <= to : from >= to) {
        return { reordered: false };
      }
      const [moved] = messages.splice(from, 1);
      messages.splice(to, 0, moved);
      let next = 0;
      for (const [index, message] of queue.entries()) {
        if (visible(message)) queue[index] = messages[next++];
      }
      entry.events.publish({
        type: MID_TURN_MESSAGES_REORDERED_EVENT,
        data: { sessionId },
      });
      return { reordered: true };
    },

    removeMidTurnMessage(sessionId, messageId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);
      const index = entry.midTurnMessageQueue.findIndex(
        (message) => message.messageId === messageId,
      );
      if (index === -1) {
        const isPromoted = entry.pendingPromptList.some(
          (pending) =>
            pending.promptId === messageId && pending.promotedMidTurn === true,
        );
        if (!isPromoted) {
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} remove missed messageId=${JSON.stringify(messageId)} (already drained or completed)`,
          );
          return { removed: false };
        }
        const promoted = bridgeApi.removePendingPrompt(
          sessionId,
          messageId,
          context,
        );
        if (promoted.removed) {
          rememberMidTurnId(entry.settledMidTurnMessageIds, messageId);
          return promoted;
        }
        writeStderrLine(
          `[mid-turn] session=${JSON.stringify(entry.sessionId)} remove missed messageId=${JSON.stringify(messageId)} (already drained or completed)`,
        );
        return { removed: false };
      }
      const [removed] = entry.midTurnMessageQueue.splice(index, 1);
      rememberMidTurnId(entry.settledMidTurnMessageIds, messageId);
      if (removed) {
        try {
          entry.events.publish({
            type: 'pending_prompt_completed',
            promptId: messageId,
            data: { sessionId, promptId: messageId, state: 'removed' },
            ...(removed.originatorClientId
              ? { originatorClientId: removed.originatorClientId }
              : {}),
          });
        } catch {
          /* bus may be closed during session teardown */
        }
      }
      return { removed: true };
    },

    async enqueueBackgroundNotification(sessionId, notification) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      entry.pendingAgentNotificationCount++;
      try {
        const response = await raceLongLived(
          withTimeout(
            requestChild(
              entry.connection,
              SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification,
              { sessionId, ...notification },
            ),
            initTimeoutMs,
            SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification,
          ),
          getTransportClosedReject(entry),
        );
        return { sessionId, accepted: response.accepted === true };
      } finally {
        entry.pendingAgentNotificationCount = Math.max(
          0,
          entry.pendingAgentNotificationCount - 1,
        );
        void maybeCloseIdleSession(entry, 'agent_notification_settled');
        drainQuarantinedChannelFor(entry);
      }
    },

    async appendExternalRecord(sessionId, request) {
      // Same lookup, timeout, transport-closed race and pending-work hold as
      // `enqueueBackgroundNotification`: the hold keeps a session whose last
      // client detached (user closed the tab while an agent ran) from being
      // idle-closed under the write.
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      entry.pendingAgentNotificationCount++;
      try {
        const response = await raceLongLived(
          withTimeout(
            requestChild(
              entry.connection,
              SERVE_CONTROL_EXT_METHODS.sessionExternalRecord,
              { sessionId, ...request },
            ),
            initTimeoutMs,
            SERVE_CONTROL_EXT_METHODS.sessionExternalRecord,
          ),
          getTransportClosedReject(entry),
        );
        const { recordId } = response;
        if (response.deferred === true) {
          // The child holds the record until its running turn settles.
          return {
            sessionId,
            recordId: typeof recordId === 'string' ? recordId : '',
            created: response.created === true,
            deferred: true,
          };
        }
        if (typeof recordId !== 'string' || recordId.length === 0) {
          throw new Error(
            `${SERVE_CONTROL_EXT_METHODS.sessionExternalRecord} returned no recordId`,
          );
        }
        const created = response.created === true;
        if (created) markSessionCatalogChanged();
        return { sessionId, recordId, created };
      } finally {
        entry.pendingAgentNotificationCount = Math.max(
          0,
          entry.pendingAgentNotificationCount - 1,
        );
        void maybeCloseIdleSession(entry, 'agent_external_record_settled');
        drainQuarantinedChannelFor(entry);
      }
    },

    getMidTurnMessages(sessionId, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Authorize the caller against THIS session — mirrors the sibling
      // mid-turn routes and `getPendingPrompts`. The queue is session-global,
      // so a refreshed client with a newly-issued id can still restore and
      // mutate it.
      resolveTrustedClientId(entry, context?.clientId);
      return {
        // Anonymous enqueues (live steering) stay off the shared surface:
        // their delegation text is not a user message other attached clients
        // should restore into their queue views.
        messages: entry.midTurnMessageQueue
          .filter((message) => message.originatorClientId !== undefined)
          .map((message) => ({
            messageId: message.messageId,
            text: message.text,
            // Carry the media blocks so a refreshed client can rebuild the
            // queued row with its attachments (the snapshot is the only
            // recovery source once the client's in-memory copy is gone).
            ...(message.content ? { content: message.content } : {}),
          })),
        settledMessageIds: [...entry.settledMidTurnMessageIds],
        promotedMessageIds: [...entry.promotedMidTurnMessageIds],
      };
    },

    async generateSessionBtw(sessionId, question, signal, _context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      if (signal?.aborted) return { sessionId, answer: null };
      const endSideRequest = beginSideRequest(entry);
      const races = [
        withTimeout(
          requestChild(entry.connection, SERVE_CONTROL_EXT_METHODS.sessionBtw, {
            sessionId,
            question,
          }),
          SESSION_BTW_TIMEOUT_MS,
          SERVE_CONTROL_EXT_METHODS.sessionBtw,
        ),
      ];
      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        races.push(
          new Promise<never>((_, reject) => {
            const handler = () =>
              reject(new DOMException('Aborted', 'AbortError'));
            signal.addEventListener('abort', handler, { once: true });
            cleanupAbort = () => signal.removeEventListener('abort', handler);
          }),
        );
      }
      let response: { sessionId: string; answer: string | null };
      try {
        response = await raceLongLived(races, getTransportClosedReject(entry));
      } finally {
        cleanupAbort?.();
        endSideRequest();
      }
      return {
        sessionId: entry.sessionId,
        answer: response.answer ?? null,
      };
    },

    async launchSessionForkAgent(sessionId, directive, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      resolveTrustedClientId(entry, context?.clientId);

      const trimmed = directive.trim();
      if (!trimmed) {
        throw new Error('Fork directive is required');
      }
      // The fork agent runs its tools in this session's cwd — the checkout the
      // transfer is moving — and it chains onto the same queue a prompt would.
      assertSessionResetNotPending(sessionId);
      if (
        entry.pendingPromptCount > 0 ||
        entry.promptActive ||
        !!entry.backgroundTurn
      ) {
        throw new SessionBusyError(
          sessionId,
          'Cannot fork while a response or tool call is in progress',
        );
      }
      const launchForkAgent = async () => {
        if (
          entry.pendingPromptCount > 0 ||
          entry.promptActive ||
          !!entry.backgroundTurn
        ) {
          throw new SessionBusyError(
            sessionId,
            'Cannot fork while a response or tool call is in progress',
          );
        }

        opts.onDiagnosticLine?.(
          `qwen serve: launchSessionForkAgent requested for session=${sessionId}`,
          'info',
        );

        let response: Partial<SessionForkAgentResult>;
        try {
          response = await raceLongLived(
            withTimeout(
              requestChild(
                entry.connection,
                SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
                {
                  sessionId,
                  directive: trimmed,
                },
              ),
              initTimeoutMs,
              SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
            ),
            getTransportClosedReject(entry),
          );
        } catch (error) {
          opts.onDiagnosticLine?.(
            `qwen serve: launchSessionForkAgent failed for session=${sessionId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'warn',
          );
          throw error;
        }

        const result = {
          sessionId: entry.sessionId,
          description: response.description ?? trimmed.slice(0, 60),
          launched: response.launched === true,
        };
        opts.onDiagnosticLine?.(
          `qwen serve: launchSessionForkAgent completed for session=${sessionId} launched=${result.launched}`,
          'info',
        );
        return result;
      };
      const endSideRequest = beginSideRequest(entry);
      return entry.promptQueue.then(async () => {
        try {
          assertSessionAdmitsSideRequest(entry);
          return await launchForkAgent();
        } finally {
          endSideRequest();
        }
      });
    },

    async executeShellCommand(
      sessionId,
      command,
      signal,
      context,
    ): Promise<ShellCommandResult> {
      opts.onDiagnosticLine?.(
        `qwen serve: bridge executeShellCommand for session=${sessionId}`,
        'info',
      );
      if (opts.sessionShellCommandEnabled !== true) {
        throw new SessionShellDisabledError();
      }
      if (context?.clientId === undefined) {
        throw new SessionShellClientRequiredError();
      }
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context.clientId,
      );

      // A shell command runs in `entry.effectiveCwd`, which for a worktree
      // session is the checkout itself — the strongest writer vector on the
      // superseded session, not a workspace-cwd one.
      assertSessionResetNotPending(sessionId);
      assertSessionAdmitsSideRequest(entry);

      if (signal?.aborted) {
        return { exitCode: null, output: '', aborted: true, timedOut: false };
      }
      const endSideRequest = beginSideRequest(entry);
      try {
        // Race the cwd queue against the caller's abort signal so a shell
        // command cannot park forever on a changeSessionCwd extMethod that
        // never settles (agent crash / deadlock / partitioned ACP channel).
        let abortResolve: (() => void) | undefined;
        const onAbort = () => abortResolve?.();
        try {
          await Promise.race([
            entry.cwdChangeQueue,
            new Promise<void>((resolve) => {
              abortResolve = resolve;
              if (signal?.aborted) return resolve();
              signal?.addEventListener('abort', onAbort, { once: true });
            }),
          ]);
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
        if (signal?.aborted) {
          return { exitCode: null, output: '', aborted: true, timedOut: false };
        }
        assertSessionAdmitsSideRequest(entry);
        assertSessionResetNotPending(sessionId);
        if (byId.get(sessionId) !== entry)
          throw new SessionNotFoundError(sessionId);
        const cwd = entry.effectiveCwd;
        if (!(await materializeShellCwd(cwd, signal)) || signal?.aborted) {
          return { exitCode: null, output: '', aborted: true, timedOut: false };
        }
        assertSessionAdmitsSideRequest(entry);
        assertSessionResetNotPending(sessionId);
        if (byId.get(sessionId) !== entry)
          throw new SessionNotFoundError(sessionId);
        if (entry.effectiveCwd !== cwd)
          throw new SessionCwdChangedError(sessionId);
        const executionId = context.shellExecutionId?.trim() || randomUUID();

        entry.events.publish({
          type: 'user_shell_command',
          data: { sessionId, command, cwd, executionId },
          ...(originatorClientId ? { originatorClientId } : {}),
        });

        const outputChunks: string[] = [];
        const abort = new AbortController();
        let shellTimedOut = false;
        const onSignalAbort = () => abort.abort();
        signal?.addEventListener('abort', onSignalAbort, { once: true });

        try {
          const handle = await harness.executeShell(
            command,
            cwd,
            (event: ShellOutputEvent) => {
              if (event.type === 'data') {
                const chunk =
                  typeof event.chunk === 'string'
                    ? event.chunk
                    : event.chunk
                        .map((line: Array<{ text: string }>) =>
                          line.map((t) => t.text).join(''),
                        )
                        .join('\n');
                outputChunks.push(chunk);
                entry.events.publish({
                  type: 'session_update',
                  data: {
                    sessionId,
                    update: {
                      sessionUpdate: 'shell_output',
                      output: chunk,
                      _meta: {
                        serverTimestamp: Date.now(),
                        source: 'user-shell',
                        executionId,
                      },
                    },
                  },
                  ...(originatorClientId ? { originatorClientId } : {}),
                });
              }
            },
            abort.signal,
          );

          const timeoutId = setTimeout(() => {
            shellTimedOut = true;
            abort.abort();
          }, SHELL_COMMAND_TIMEOUT_MS);
          timeoutId.unref();

          const result = await handle.result;
          clearTimeout(timeoutId);

          const exitCode = result.exitCode;
          const aborted = result.aborted;
          const output = outputChunks.join('') || result.output;

          entry.events.publish({
            type: 'user_shell_result',
            data: {
              sessionId,
              exitCode,
              signal: result.signal,
              aborted,
              timedOut: shellTimedOut,
              executionId,
              _meta: { serverTimestamp: Date.now() },
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });

          const historyOutput =
            output.length > MAX_SHELL_OUTPUT_FOR_HISTORY
              ? output.substring(0, MAX_SHELL_OUTPUT_FOR_HISTORY) +
                '\n... (truncated)'
              : output;

          try {
            await withTimeout(
              raceLongLived(
                requestChild(
                  entry.connection,
                  SERVE_CONTROL_EXT_METHODS.sessionShellHistory,
                  { sessionId, command, output: historyOutput, exitCode },
                ),
                getTransportClosedReject(entry),
              ),
              initTimeoutMs,
              'sessionShellHistory',
            );
          } catch (err) {
            writeServeDebugLine(
              `shell history injection failed for session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }

          return { exitCode, output, aborted, timedOut: shellTimedOut };
        } catch (err) {
          entry.events.publish({
            type: 'user_shell_result',
            data: {
              sessionId,
              exitCode: null,
              signal: null,
              aborted: false,
              timedOut: shellTimedOut,
              error: err instanceof Error ? err.message : String(err),
              executionId,
              _meta: { serverTimestamp: Date.now() },
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
          throw err;
        } finally {
          signal?.removeEventListener('abort', onSignalAbort);
        }
      } finally {
        endSideRequest();
      }
    },

    async getMessageGroups(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      await entry.rewindTail;
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionMessageGroups,
        {},
      );
    },

    async deleteMessageGroups(sessionId, req, context) {
      const entry = byId.get(sessionId);
      if (!entry || isClosingOrAuthorizingClose(entry))
        throw new SessionNotFoundError(sessionId);
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );
      assertSessionResetNotPending(sessionId);
      if (
        entry.pendingPromptCount > 0 ||
        entry.promptActive ||
        entry.backgroundTurn
      ) {
        throw new SessionBusyError(
          sessionId,
          'Cannot delete messages while a prompt is running',
        );
      }
      const result = entry.promptQueue.then(async () => {
        if (entry.closing) throw new SessionNotFoundError(sessionId);
        let response: DeleteMessageGroupsResponse;
        let contextError: unknown;
        try {
          statusCache.invalidateContextAndStats(entry.events);
          response = await raceLongLived(
            requestChild(
              entry.connection,
              SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete,
              { sessionId, ...req },
            ),
            getTransportClosedReject(entry),
          );
        } catch (error) {
          const { data } = error as {
            data?: { errorKind?: string } & Partial<typeof response>;
          };
          if (data?.errorKind !== 'message_deletion_context_unavailable')
            throw error;
          contextError = error;
          response = {
            deletedGroupIds: data.deletedGroupIds ?? [],
            deletedPromptIds: data.deletedPromptIds ?? [],
          };
        }
        entry.terminalTurnStatuses.clear();
        entry.enrichedTerminalPromptIds.clear();
        entry.rewindGeneration += 1;
        await clearLiveSessionPromptTime(
          entry,
          opts.artifactSnapshotRuntimeBaseDir,
          hostFs,
        );
        entry.turnErrorEvent = undefined;
        // Clear both reconnect replay and compacted content before publishing
        // invalidation. Reloading clients fetch the authoritative transcript.
        entry.events.resetReplay();
        const replayStartEventId = entry.events.lastEventId;
        try {
          const replay = await raceLongLived(
            requestChild(entry.connection, SESSION_LOAD_UPDATES_METHOD, {
              sessionId,
            }),
            getTransportClosedReject(entry),
          );
          if (entry.events.lastEventId !== replayStartEventId)
            throw new Error(
              'Session changed while rebuilding deleted-message replay',
            );
          await info.client.seedSessionUpdates(entry, replay.updates ?? [], {
            ingestArtifacts: false,
          });
          entry.restoreReplayPartial =
            replay.partial === true ? true : undefined;
          entry.restoreReplayError = replay.replayError;
        } catch (error) {
          entry.restoreReplayPartial = true;
          entry.restoreReplayError = extractErrorMessage(error);
        }
        entry.restoreHistoryHasMore = undefined;
        entry.restoreHistoryAnchorRecordId = undefined;
        entry.events.publish({
          type: 'session_messages_deleted',
          data: { sessionId, ...response },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
        if (contextError) throw contextError;
        return response;
      });
      const settled = statusCache.invalidateOnSettle(result, entry.events);
      entry.promptQueue = settled;
      entry.rewindTail = settled;
      return result;
    },

    async getRewindSnapshots(sessionId) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      // Answer after any rewind admitted before this call has run: a caller
      // asking whether a rewind landed must not be told the turn is still
      // there while the bridge is holding that very rewind in its queue.
      await entry.rewindTail;
      return requestSessionStatus(
        sessionId,
        SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
        {},
      );
    },

    async rewindSession(sessionId, req, context) {
      const entry = byId.get(sessionId);
      if (!entry) throw new SessionNotFoundError(sessionId);
      if (isClosingOrAuthorizingClose(entry)) {
        throw new SessionNotFoundError(
          sessionId,
          'The session is closing; retry after close completes',
          'session_closing',
        );
      }
      const info = channelInfoForEntry(entry);
      if (!info || info.harness.isDying)
        throw new SessionNotFoundError(sessionId);
      const originatorClientId = resolveTrustedClientId(
        entry,
        context?.clientId,
      );

      // A rewind restores files relative to the session cwd, so it writes into
      // the checkout the transfer is moving — and it is admitted precisely in
      // the idle state the transfer requires, setting none of the flags the
      // barrier or the route's re-check reads.
      assertSessionResetNotPending(sessionId);

      // Admission-time check: a rewind queued behind an active prompt runs
      // after the prompt's `finally` clears the busy flags, and client-side
      // timeouts cannot cancel queued work — the rewind would truncate
      // history after the caller was told it failed. The agent-side
      // `isTurnIdle()` guard never fires because the queue guarantees the turn
      // is over before the rewind reaches the agent. Reject synchronously,
      // matching branchSession and launchSessionForkAgent.
      if (
        entry.pendingPromptCount > 0 ||
        entry.promptActive ||
        !!entry.backgroundTurn
      ) {
        throw new SessionBusyError(
          sessionId,
          'Cannot rewind while a prompt is running',
        );
      }

      const rewindResult = entry.promptQueue.then(async () => {
        if (entry.closing) {
          throw new SessionNotFoundError(sessionId, 'The session is closing');
        }
        const directory = await requestSessionStatus(
          sessionId,
          SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
          {},
        );
        const snapshots = Array.isArray(directory.snapshots)
          ? directory.snapshots
          : [];
        const targets = snapshots.filter(
          (snapshot) => snapshot.promptId === req.promptId,
        );
        const daemonPromptId = targets[0]?.daemonPromptId;
        const snapshot = entry.events.snapshotReplay('full');
        if (
          targets.length !== 1 ||
          !daemonPromptId ||
          snapshots.filter(
            (candidate) => candidate.daemonPromptId === daemonPromptId,
          ).length !== 1 ||
          !snapshot ||
          snapshot.degraded ||
          entry.restoreReplayPartial ||
          entry.restoreReplayError
        ) {
          throw new InvalidRewindTargetError(
            sessionId,
            'Cannot prove the surviving transcript; reload the session before retrying rewind',
          );
        }
        let replay = [...snapshot.compactedTurns, ...snapshot.liveJournal];
        if (entry.restoreHistoryHasMore) {
          const lastEventId = entry.events.lastEventId;
          const eventEpoch = entry.events.epoch;
          const seenCursors = new Set<string>();
          let cursor: string | undefined;
          let replayBytes = 0;
          let emptyPages = 0;
          replay = [];
          do {
            const page = await requestSessionTranscriptPage({
              sessionId,
              ...(cursor !== undefined ? { cursor } : {}),
              limit: SESSION_TRANSCRIPT_MAX_LIMIT,
            });
            if (
              page.v !== 1 ||
              page.sessionId !== sessionId ||
              !Array.isArray(page.events) ||
              typeof page.hasMore !== 'boolean' ||
              page.partial ||
              page.replayError !== undefined ||
              (page.hasMore &&
                (!page.nextCursor || seenCursors.has(page.nextCursor)))
            ) {
              throw new InvalidRewindTargetError(
                sessionId,
                'Cannot prove a complete persisted transcript for rewind',
              );
            }
            const pageReplay = page.events.map((event) => {
              if (
                event.type !== 'session_update' ||
                !isRecord(event.data) ||
                isRecord(event.data['update'])
              )
                return event;
              return { ...event, data: { sessionId, update: event.data } };
            });
            // Reserve the IDs and timestamps assigned when replay is reseeded.
            replayBytes += Buffer.byteLength(
              JSON.stringify(
                pageReplay.map((event) => ({
                  ...event,
                  id: Number.MAX_SAFE_INTEGER,
                  _meta: {
                    ...event._meta,
                    serverTimestamp: Number.MAX_SAFE_INTEGER,
                  },
                })),
              ),
              'utf8',
            );
            if (
              replayBytes > compactedReplayMaxBytes ||
              (page.events.length === 0 &&
                ++emptyPages >= MAX_EMPTY_TRANSCRIPT_PAGES)
            ) {
              throw new InvalidRewindTargetError(
                sessionId,
                'Persisted rewind replay exceeds the bounded replay budget',
              );
            }
            replay.push(...pageReplay);
            cursor = page.hasMore ? page.nextCursor : undefined;
            if (cursor !== undefined) seenCursors.add(cursor);
          } while (cursor !== undefined);
          if (
            entry.events.lastEventId !== lastEventId ||
            entry.events.epoch !== eventEpoch
          ) {
            throw new InvalidRewindTargetError(
              sessionId,
              'Session changed while recovering the rewind transcript; retry rewind',
            );
          }
        }
        const boundaries: number[] = [];
        let previousTargetChunk = false;
        for (const [index, event] of replay.entries()) {
          if (event.type === 'history_truncated') {
            throw new InvalidRewindTargetError(
              sessionId,
              'Cannot rewind from an incomplete transcript replay',
            );
          }
          const data = isRecord(event.data) ? event.data : undefined;
          const update = isRecord(data?.['update'])
            ? data['update']
            : undefined;
          const meta = isRecord(update?.['_meta'])
            ? update['_meta']
            : undefined;
          const isOrdinaryUserChunk =
            event.type === 'session_update' &&
            update?.['sessionUpdate'] === 'user_message_chunk' &&
            meta?.['source'] !== 'background_notification' &&
            meta?.['source'] !== 'mid_turn_message_injected' &&
            meta?.['backgroundTurn'] === undefined;
          const isTargetChunk =
            isOrdinaryUserChunk &&
            (event.promptId ?? meta?.['promptId']) === daemonPromptId;
          if (isTargetChunk && !previousTargetChunk) boundaries.push(index);
          if (
            isOrdinaryUserChunk ||
            event.type === 'turn_complete' ||
            event.type === 'turn_error' ||
            (event.type === 'session_update' &&
              update?.['sessionUpdate'] !== 'user_message_chunk')
          ) {
            previousTargetChunk = isTargetChunk;
          }
        }
        if (boundaries.length !== 1) {
          throw new InvalidRewindTargetError(
            sessionId,
            'Rewind target does not uniquely match the cached transcript',
          );
        }
        const prefix = replay.slice(0, boundaries[0]);
        let response: SessionRewindResult;
        try {
          // ACP cannot cancel a rewind after dispatch. Keep the queue until
          // its real outcome is known so a caller never sees a timeout
          // followed by an unobserved history truncation + file restores —
          // same hazard the branch path documents.
          statusCache.invalidateContextAndStats(entry.events);
          response = await raceLongLived(
            requestChild(
              entry.connection,
              SERVE_CONTROL_EXT_METHODS.sessionRewind,
              {
                sessionId,
                promptId: req.promptId,
                rewindFiles: req.rewindFiles !== false,
              },
            ),
            getTransportClosedReject(entry),
          );
        } catch (err) {
          const data = (err as { data?: unknown })?.data;
          if (data && typeof data === 'object' && 'errorKind' in data) {
            const kind = (data as { errorKind: string }).errorKind;
            const msg =
              (err as { message?: string })?.message ?? 'Rewind failed';
            if (kind === 'session_busy') {
              throw new SessionBusyError(sessionId, msg);
            }
            if (kind === 'invalid_rewind_target') {
              throw new InvalidRewindTargetError(sessionId, msg);
            }
          }
          throw err;
        }

        await clearLiveSessionPromptTime(
          entry,
          opts.artifactSnapshotRuntimeBaseDir,
          hostFs,
        );
        entry.events.resetReplay();
        const survivingReplay = entry.events.seedReplayEvents(
          prefix.map(({ id: _id, v: _v, ...event }) => event),
        );
        entry.restoreReplayPartial = undefined;
        entry.restoreReplayError = undefined;
        entry.restoreHistoryHasMore = undefined;
        entry.restoreHistoryAnchorRecordId = undefined;
        entry.terminalTurnStatuses.clear();
        entry.enrichedTerminalPromptIds.clear();
        entry.rewindGeneration += 1;

        const targetTurnIndex = response.targetTurnIndex ?? 0;
        const filesChanged = response.filesChanged ?? [];
        const filesFailed = response.filesFailed ?? [];
        const artifactSnapshot = restoredArtifactSnapshotFromState(response);
        const artifactSnapshotUnavailable =
          artifactSnapshotUnavailableReason(response);
        const beforeArtifacts = (await entry.artifacts.list()).artifacts;
        const shouldRestoreArtifactSnapshot =
          artifactSnapshot !== undefined &&
          artifactSnapshotUnavailable === undefined;
        // Rewind restores into a live entry across awaits; mark the
        // session pending so summaries withhold the partial count (the
        // same marker the load path uses) instead of publishing it.
        const rewindChannel = channelInfoForEntry(entry);
        rewindChannel?.pendingRestoreIds.add(entry.sessionId);
        let artifactRestoreWarnings: string[];
        try {
          artifactRestoreWarnings =
            artifactSnapshotUnavailable !== undefined
              ? [
                  `artifact snapshot rebuild unavailable during rewind: ${artifactSnapshotUnavailable}`,
                ]
              : shouldRestoreArtifactSnapshot
                ? await entry.artifacts.restore(artifactSnapshot, {
                    preserveLiveEphemeral: true,
                  })
                : [];
        } finally {
          rewindChannel?.pendingRestoreIds.delete(entry.sessionId);
        }
        const artifactRestoreFailed =
          entry.artifacts.consumeLegacyOnlyRestore() ||
          artifactRestoreWarnings.some(isArtifactRestoreFailureWarning);
        const shouldRecordArtifactSnapshot =
          shouldRestoreArtifactSnapshot && !artifactRestoreFailed;
        const artifactSnapshotWarnings = shouldRecordArtifactSnapshot
          ? await entry.artifacts.recordSnapshot()
          : [];
        const artifactWarnings = [
          ...artifactRestoreWarnings,
          ...artifactSnapshotWarnings,
        ];
        for (const warning of artifactRestoreWarnings) {
          writeStderrLine(
            `[artifacts] session=${entry.sessionId} action=rewind_restore_warning warning=${JSON.stringify(
              warning,
            )}`,
          );
        }
        for (const warning of artifactSnapshotWarnings) {
          writeStderrLine(
            `[artifacts] session=${entry.sessionId} action=rewind_snapshot_warning warning=${JSON.stringify(
              warning,
            )}`,
          );
        }
        const afterArtifacts = (await entry.artifacts.list()).artifacts;
        publishArtifactChanges(
          entry,
          artifactReseedChanges(beforeArtifacts, afterArtifacts),
          originatorClientId,
        );
        try {
          entry.events.publish({
            type: 'session_rewound',
            data: {
              sessionId,
              promptId: req.promptId,
              targetTurnIndex,
              replay: survivingReplay,
              ...(daemonPromptId ? { daemonPromptId } : {}),
              filesChanged,
              filesFailed,
              ...(artifactWarnings.length > 0
                ? { warnings: artifactWarnings }
                : {}),
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        } catch {
          /* bus closed */
        }

        return {
          rewound: filesFailed.length === 0,
          targetTurnIndex,
          filesChanged,
          filesFailed,
          ...(artifactWarnings.length > 0
            ? { warnings: artifactWarnings }
            : {}),
        };
      });
      const rewindSettled = statusCache.invalidateOnSettle(
        rewindResult,
        entry.events,
      );
      entry.promptQueue = rewindSettled;
      entry.rewindTail = rewindSettled;
      return rewindResult;
    },

    async manageMcpServer(serverName, action, originatorClientId) {
      let releaseAuthentication =
        action === 'authenticate'
          ? opts.acquireMcpAuthentication?.(boundWorkspace, serverName)
          : undefined;
      if (
        action === 'authenticate' &&
        opts.acquireMcpAuthentication &&
        !releaseAuthentication
      ) {
        throw new McpAuthenticationInProgressError();
      }
      try {
        return await runtimeMcpShards.serialize(() =>
          withEnsuredWorkspaceControl(async (info) => {
            if (releaseAuthentication) {
              info.workspaceMcpAuthenticationReleases.set(
                serverName,
                releaseAuthentication,
              );
              releaseAuthentication = undefined;
            }
            const timeout =
              action === 'authenticate'
                ? MCP_OAUTH_TIMEOUT_MS
                : MCP_RESTART_TIMEOUT_MS;
            let response: WorkspaceMcpManageResult;
            try {
              response = await statusCache.withAllContextMutation(() =>
                raceLongLived(
                  withTimeout(
                    requestChild(
                      info.connection,
                      SERVE_CONTROL_EXT_METHODS.workspaceMcpManage,
                      { serverName, action, originatorClientId },
                    ),
                    timeout,
                    SERVE_CONTROL_EXT_METHODS.workspaceMcpManage,
                  ),
                  getChannelClosedReject(info),
                ),
              );
            } catch (error) {
              if (
                action === 'authenticate' &&
                !(error instanceof BridgeTimeoutError) &&
                !(error instanceof BridgeChannelClosedError)
              ) {
                info.workspaceMcpAuthenticationReleases.get(serverName)?.();
                info.workspaceMcpAuthenticationReleases.delete(serverName);
              }
              throw error;
            }
            if (action === 'authenticate' && response.pending) {
              info.workspaceMcpAuthenticationServerNames.add(serverName);
              const previousTimer =
                info.workspaceMcpAuthenticationTimers.get(serverName);
              if (previousTimer) clearTimeout(previousTimer);
              const timer = setTimeout(() => {
                void expireWorkspaceMcpAuthentication(info, serverName, timer);
              }, MCP_OAUTH_TIMEOUT_MS);
              timer.unref();
              info.workspaceMcpAuthenticationTimers.set(serverName, timer);
            } else if (action === 'authenticate') {
              info.workspaceMcpAuthenticationReleases.get(serverName)?.();
              info.workspaceMcpAuthenticationReleases.delete(serverName);
            }
            invalidateWorkspaceMcpDetailCache(serverName);
            // Update desired state before fan-out (partial-failure safe).
            if (
              shardingEnabled &&
              (action === 'disable' || action === 'enable')
            ) {
              if (action === 'disable')
                runtimeMcpServerDisabled.add(serverName);
              else runtimeMcpServerDisabled.delete(serverName);
              runtimeMcpServerConfigRevision++;
            }
            await requestWorkspaceStatus(
              SERVE_STATUS_EXT_METHODS.workspaceMcp,
              () => {
                throw new BridgeChannelClosedError(
                  'workspace MCP management status refresh',
                );
              },
              {},
              new Set([serverName]),
            );
            broadcastWorkspaceEvent({
              type: 'mcp_server_changed',
              data: {
                serverName: response.serverName,
                action: response.action,
                originatorClientId,
              },
              ...(originatorClientId ? { originatorClientId } : {}),
            });
            if (shardingEnabled) {
              await fanOutExtMethodToSiblingShards(
                shardBroadcastContext(),
                info,
                SERVE_CONTROL_EXT_METHODS.workspaceChange,
                {
                  v: 1,
                  revision: 0,
                  kind: 'mcpManage',
                  tightening: false,
                  cwd: boundWorkspace,
                  serverName,
                  action,
                } satisfies WorkspaceChangeParams,
                timeout,
                { kind: 'mcpManage', result: response },
              );
            }
            return response;
          }),
        );
      } finally {
        releaseAuthentication?.();
      }
    },

    async initializeWorkspaceMcp() {
      return await statusCache.withAllContextMutation(() =>
        withEnsuredWorkspaceControl(async (info) => {
          info.workspaceMcpDiscoveryRequested = true;
          const result = await raceLongLived(
            withTimeout(
              requestChild(
                info.connection,
                SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize,
                { cwd: boundWorkspace },
              ),
              initTimeoutMs,
              SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize,
            ),
            getChannelClosedReject(info),
          );
          if (result.accepted) {
            beginWorkspaceMcpDiscovery(info);
          }
          return result;
        }),
      );
    },

    async reloadWorkspaceMcp(options) {
      return await statusCache.withAllContextMutation(() =>
        withEnsuredWorkspaceControl(async (info) => {
          info.workspaceMcpDiscoveryRequested = true;
          const params = { cwd: boundWorkspace, ...options };
          const result = await raceLongLived(
            withTimeout(
              requestChild(
                info.connection,
                SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
                params,
              ),
              initTimeoutMs,
              SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
            ),
            getChannelClosedReject(info),
          );
          if (result.accepted) {
            beginWorkspaceMcpDiscovery(info);
          }
          if (shardingEnabled) {
            await fanOutExtMethodToSiblingShards(
              shardBroadcastContext(),
              info,
              SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
              params,
              initTimeoutMs,
            );
          }
          return result;
        }),
      );
    },

    async generateWorkspaceAgent(description, _originatorClientId) {
      const info = liveChannelInfo();
      if (!info) {
        throw new SessionNotFoundError('agents:generate');
      }
      return await harness.withWorkspaceControl(
        info.harness,
        async () =>
          await raceLongLived(
            withTimeout(
              requestChild(
                info.connection,
                SERVE_CONTROL_EXT_METHODS.workspaceAgentGenerate,
                { description },
              ),
              MCP_RESTART_TIMEOUT_MS,
              SERVE_CONTROL_EXT_METHODS.workspaceAgentGenerate,
            ),
            getChannelClosedReject(info),
          ),
      );
    },

    generateWorkspaceContent(prompt, signal, _originatorClientId, options) {
      const requestId = randomUUID();
      const queue =
        new GenerationStreamQueue<BridgeWorkspaceGenerationStreamEvent>(
          GENERATION_STREAM_QUEUE_CAPACITY,
        );
      const request = {
        connection: undefined as ClientSideConnection | undefined,
        queue,
        settled: false,
      };

      const cancel = () => {
        if (request.settled) return;
        request.settled = true;
        workspaceGenerationRequests.delete(requestId);
        queue.close();
        if (request.connection) {
          void requestChild(
            request.connection,
            SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel,
            { requestId },
          ).catch(() => undefined);
        }
      };
      signal.addEventListener('abort', cancel, { once: true });

      if (signal.aborted) {
        cancel();
        return queue;
      }

      harness.reserveRuntimeOperation();
      void (async () => {
        try {
          const channelInfo = getChannelInfo(await harness.ensure());
          request.connection = channelInfo.connection;
          await harness.withWorkspaceControl(channelInfo.harness, async () => {
            if (request.settled) return;
            workspaceGenerationRequests.set(requestId, request);
            const response = await raceLongLived(
              withTimeout(
                requestChild(
                  channelInfo.connection,
                  SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart,
                  {
                    requestId,
                    prompt,
                    purpose: 'text',
                    modelPolicy: options?.modelPolicy,
                    reasoningEffort: options?.reasoningEffort,
                  },
                ),
                SESSION_GENERATION_TIMEOUT_MS,
                SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart,
              ),
              getChannelClosedReject(channelInfo),
            );
            if (request.settled) return;
            if (response.cancelled === true) {
              queue.close();
              return;
            }
            const { model, modelSource, inputTokens, outputTokens } = response;
            if (
              typeof model !== 'string' ||
              (modelSource !== 'fast' && modelSource !== 'main')
            ) {
              throw new Error('Malformed workspace generation completion');
            }
            const accepted = queue.push({
              type: 'done',
              requestId,
              model,
              modelSource,
              ...(typeof inputTokens === 'number' ? { inputTokens } : {}),
              ...(typeof outputTokens === 'number' ? { outputTokens } : {}),
            });
            if (accepted) queue.close();
            else queue.fail(new Error('Generation stream consumer too slow'));
          });
        } catch (error: unknown) {
          if (!request.settled) queue.fail(error);
        } finally {
          request.settled = true;
          signal.removeEventListener('abort', cancel);
          workspaceGenerationRequests.delete(requestId);
          await harness.releaseRuntimeOperationReservation(
            'workspace generation',
          );
        }
      })().catch(() => undefined);

      return queue;
    },

    hasRuntimeMcpServers: () => {
      // The servers live only in the child that recorded them. A replaced or
      // retired channel no longer holds any, so a stale set must not keep
      // every later session on Legacy.
      if (
        !shardingEnabled &&
        runtimeMcpServerNames.size > 0 &&
        liveChannelInfo()?.id !== runtimeMcpServerChannelId
      ) {
        runtimeMcpServerNames.clear();
        runtimeMcpServerChannelId = undefined;
      }
      return runtimeMcpServerNames.size > 0;
    },

    async addRuntimeMcpServer(name, config, originatorClientId) {
      // Round-trip the runtime-add ext-method through the
      // live ACP child and broadcast an `mcp_server_added` event on
      // success. Soft-refuse (`budget_warning_only`) returns the skip
      // shape without emitting — the caller (HTTP route) decides how to
      // surface the skip to the SDK consumer.
      const info = liveChannelInfo();
      if (!info) {
        throw Object.assign(
          new Error(`No live ACP channel for runtime MCP add: ${name}`),
          { data: { errorKind: 'acp_channel_unavailable' } },
        );
      }
      const params = { name, config, originatorClientId };
      return await runtimeMcpShards.serialize(() =>
        statusCache.withAllContextMutation(() =>
          harness.withWorkspaceControl(info.harness, async () => {
            const response = await raceLongLived(
              withTimeout(
                requestChild(
                  info.connection,
                  SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
                  params,
                ),
                MCP_RESTART_SERVER_DEADLINE_MS,
                SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
              ),
              getChannelClosedReject(info),
            );
            if (!('skipped' in response)) {
              const ok = response;
              // Names recorded on a replaced child are gone with it; do not let
              // a later add on the new child inherit them.
              if (runtimeMcpServerChannelId !== info.id) {
                runtimeMcpServerNames.clear();
                runtimeMcpServerChannelId = info.id;
              }
              runtimeMcpServerNames.add(ok.name);
              if (shardingEnabled) {
                runtimeMcpServerConfigs.set(ok.name, config);
                runtimeMcpServerConfigRevision++;
                await fanOutExtMethodToSiblingShards(
                  shardBroadcastContext(),
                  info,
                  SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
                  params,
                  MCP_RESTART_SERVER_DEADLINE_MS,
                );
              }
              broadcastWorkspaceEvent({
                type: 'mcp_server_added',
                data: {
                  name: ok.name,
                  transport: ok.transport,
                  replaced: ok.replaced,
                  shadowedSettings: ok.shadowedSettings,
                  toolCount: ok.toolCount,
                  originatorClientId: ok.originatorClientId,
                },
                ...(originatorClientId ? { originatorClientId } : {}),
              });
            }
            return response;
          }),
        ),
      );
    },

    async removeRuntimeMcpServer(name, originatorClientId) {
      // Round-trip the runtime-remove ext-method through
      // the live ACP child and broadcast `mcp_server_removed` on success.
      // Idempotent skip (`not_present`) returns without emitting.
      const info = liveChannelInfo();
      if (!info) {
        throw Object.assign(
          new Error(`No live ACP channel for runtime MCP remove: ${name}`),
          { data: { errorKind: 'acp_channel_unavailable' } },
        );
      }
      const params = { name, originatorClientId };
      return await runtimeMcpShards.serialize(() =>
        statusCache.withAllContextMutation(() =>
          harness.withWorkspaceControl(info.harness, async () => {
            const response = await raceLongLived(
              withTimeout(
                requestChild(
                  info.connection,
                  SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
                  params,
                ),
                MCP_RESTART_SERVER_DEADLINE_MS,
                SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
              ),
              getChannelClosedReject(info),
            );
            const removed = 'skipped' in response ? undefined : response;
            const hadDesiredConfig = shardingEnabled
              ? runtimeMcpServerConfigs.delete(name)
              : false;
            // Before the throwing fan-out: a retry answers `not_present`.
            if (removed || hadDesiredConfig) {
              runtimeMcpServerDisabled.delete(name);
              runtimeMcpServerNames.delete(name);
              if (runtimeMcpServerNames.size === 0) {
                runtimeMcpServerChannelId = undefined;
              }
            }
            if (removed || hadDesiredConfig) {
              broadcastWorkspaceEvent({
                type: 'mcp_server_removed',
                data: {
                  name: response.name ?? name,
                  wasShadowingSettings: removed?.wasShadowingSettings ?? false,
                  originatorClientId:
                    removed?.originatorClientId ?? originatorClientId,
                },
                ...(originatorClientId ? { originatorClientId } : {}),
              });
            }
            if (shardingEnabled && (removed || hadDesiredConfig)) {
              runtimeMcpServerConfigRevision++;
              await fanOutExtMethodToSiblingShards(
                shardBroadcastContext(),
                info,
                SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
                params,
                MCP_RESTART_SERVER_DEADLINE_MS,
                { kind: 'mcpRuntimeRemove', result: response },
              );
            }
            return response;
          }),
        ),
      );
    },

    async addSessionRuntimeMcpServer(
      sessionId,
      name,
      config,
      originatorClientId,
      options,
    ) {
      return requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
        {
          name,
          config,
          originatorClientId,
          ...(options?.firstParty === true ? { firstParty: true } : {}),
        },
        MCP_RESTART_SERVER_DEADLINE_MS,
      );
    },

    async removeSessionRuntimeMcpServer(
      sessionId,
      name,
      originatorClientId,
      options,
    ) {
      return requestSessionStatus(
        sessionId,
        SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
        {
          name,
          originatorClientId,
          ...(options?.firstParty === true ? { firstParty: true } : {}),
        },
        MCP_RESTART_SERVER_DEADLINE_MS,
      );
    },

    async killSession(sessionId, opts) {
      const entry = byId.get(sessionId);
      if (!entry) return false;
      // BQ9tV race guard: skip the reap if any other client already
      // attached to this entry. The disconnect-reaper in server.ts
      // sets `requireZeroAttaches: true` because it only wants to
      // reap when the spawn-owner that disconnected truly was the
      // sole client. Counter increment + this check both run
      // synchronously, so no microtask boundary lets a race slip
      // through.
      // BkwQP: when bailing because of an attach, set the tombstone
      // so a later `detachClient` (that brings attachCount back to
      // 0) can complete the deferred reap. Without this, both
      // spawn-owner-and-attach disconnecting leaves the session
      // orphaned forever (spawn owner's reap bails here, attach's
      // detach does nothing structural).
      if (opts?.requireZeroAttaches && entry.attachCount > 0) {
        entry.spawnOwnerWantedKill = true;
        return false;
      }
      // Record the intent exactly like the bail above: the stop owns
      // teardown for now, but if it ends incomplete and this session
      // survives, the tombstone lets the next detach/settle complete the
      // deferred reap.
      if (runtimeStop) {
        entry.spawnOwnerWantedKill = true;
        return false;
      }
      if (entry.closing) {
        const closingChannel = channelInfoForEntry(entry);
        if (!closingChannel) return false;
        approvalModeGuards.recordTermination(sessionId);
        await harness.killChannelWithLog(
          closingChannel.harness,
          `force kill closing session ${JSON.stringify(sessionId)}`,
        );
        await entry.attachments.close().catch((releaseError) => {
          writeStderrLine(
            `qwen serve: failed to close attachments for killed session ${JSON.stringify(sessionId)}: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
          );
        });
        return true;
      }
      entry.terminationPending = true;
      entry.closing = true;
      // DAEMON-005: remember the deferred-close stamp before clearing it. If the
      // child refuses the kill, the session is still alive and may need the
      // grace window again once the prompt settles and no subscriber remains.
      const deferredCloseStamp = entry.promptSettledAt;
      clearPromptSettledClose(entry);
      const ci = channelInfoForEntry(entry);
      if (!ci) {
        writeStderrLine(
          `qwen serve: killSession channelInfoForEntry returned undefined ` +
            `for session ${JSON.stringify(sessionId)} — channel cleanup skipped (entry's channel already torn down)`,
        );
      }
      // Resolve permission waits before asking the agent to drain active turns;
      // otherwise a turn blocked in requestPermission can deadlock kill.
      permissionMediator.forgetSession(sessionId);
      entry.pendingPermissionIds.clear();
      entry.pendingInteractions.clear();
      try {
        await notifyAgentSessionClose(entry, ci, 'killSession', {
          throwOnFailure: true,
          timeoutMs: initTimeoutMs,
        });
      } catch (error) {
        // A definitive refusal means the child is alive and kept the session:
        // it already holds its own close gate (a cd or restore in progress —
        // child-side state the daemon cannot see). Escalating that to a
        // channel kill would take every sibling session down for a close
        // that is already proceeding. Leave the kill pending instead; the
        // deferred tombstone completes it on the next settle event.
        if (isDefinitiveAcpRequestError(error)) {
          entry.terminationPending = false;
          entry.closing = false;
          // DAEMON-005: the child refused the kill and the session remains live.
          // Restore the prompt-settled grace stamp so the grace window continues
          // to hold the session open and a reconnecting poll-based client can
          // still cancel the deferred close. Do not re-arm the timer here: the
          // deferred-close path would just call killSession again and be
          // refused again. The idle reaper closes the session once the grace
          // window expires.
          if (deferredCloseStamp !== null) {
            entry.promptSettledAt = deferredCloseStamp;
          }
          return false;
        }
        if (ci) {
          approvalModeGuards.recordTermination(sessionId);
          await harness.killChannelWithLog(
            ci.harness,
            `force kill session ${JSON.stringify(sessionId)}`,
          );
          return true;
        }
        entry.terminationPending = false;
        entry.closing = false;
        throw error;
      }
      if (entry.promptActive) {
        entry.wakeUserInputWait?.();
        entry.promptActive = false;
        activePromptCounter--;
        touchActivity(entry);
      }
      // Remove from the state eagerly so concurrent `spawnOrAttach`
      // can't reattach to a session we're tearing down.
      if (defaultEntry === entry) defaultEntry = undefined;
      byId.delete(sessionId);
      approvalModeGuards.recordTermination(sessionId);
      sessionReaper.start();
      telemetry.metrics?.sessionLifecycle('die');
      emitSessionLifecycle({
        type: 'removed',
        sessionId,
        workspaceCwd: entry.workspaceCwd,
        reason: 'killed',
      });
      // Detach from the channel. The channel dies only when its LAST
      // session leaves — other sessions on the same channel keep
      // running.
      //
      // HAZARD: Same channel-overlap fix as in `closeSession` above.
      // `channelInfoForEntry(entry)` returns the entry's actual
      // channel rather than the module-scoped `channelInfo` (current
      // attach target), preventing the "kill operates on the freshly-
      // spawned channel B instead of the dying channel A" cascade
      // during the overlap window. The regression test is single-channel
      // smoke only and WILL NOT fail if this reverts to module-scoped
      // channelInfo. Keep `channelInfoForEntry(entry)` until a
      // deterministic overlap test lands.
      if (ci && ci.channel === entry.channel) {
        ci.sessionIds.delete(sessionId);
      }
      // Tombstone the killed sessionId so any in-flight
      // `extNotification` from the (about-to-be-killed) child can't
      // seed the early-event buffer for a subsequent load/resume of
      // the same persisted id.
      ci?.client.markSessionClosed(sessionId);
      // Publish `session_died` BEFORE closing the bus. After the eager
      // `byId.delete` above, the channel.exited handler's
      // `byId.get(...)` returns undefined so the automatic publish
      // at crash time wouldn't fire. SSE subscribers need this
      // terminal frame to know the session is gone.
      // DAEMON-002/005: pending prompts owe their formal terminal first.
      flushPromptTerminals(
        entry,
        'session_killed',
        'session killed before the prompt completed',
      );
      try {
        entry.events.publish({
          type: 'session_died',
          data: { sessionId, reason: 'killed' },
        });
      } catch {
        /* bus already closed */
      }
      entry.events.close();
      await entry.attachments.close().catch((error) => {
        writeStderrLine(
          `qwen serve: failed to close attachments for killed session ${JSON.stringify(sessionId)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      // Only kill the channel when no other sessions remain AND no
      // restore is in flight.
      // `pendingRestoreIds` covers in-flight `session/load` and
      // `session/resume` calls that haven't yet registered into
      // `sessionIds`. Killing the channel out from under them would
      // SIGTERM the restore mid-flight and 500 the caller for a
      // failure orthogonal to their request.
      if (ci) {
        await harness.reapPendingEmptyChannel(ci.harness);
        if (!ci.harness.isDying) {
          await harness.startIdleTimer(
            ci.harness,
            `killSession "${sessionId}"`,
          );
        }
      }
      return true;
    },

    suspendClientWorkflowApprovals(sessionId, clientId) {
      if (permissionMediator.policy !== 'designated') return undefined;
      const entry = byId.get(sessionId);
      if (!entry?.clientIds.has(clientId)) return undefined;
      const clients = (entry.suspendedWorkflowApprovalRefs ??= new Map());
      let refs = clients.get(clientId);
      if (!refs) {
        refs = new Set();
        clients.set(clientId, refs);
      }
      const token = Symbol();
      refs.add(token);
      cancelUnavailableWorkflowApprovals(entry, clientId);
      return () => {
        if (refs.delete(token) && refs.size === 0) clients.delete(clientId);
      };
    },

    async releaseDetachedRetainedSessions() {
      await promptSettledClose.reclaimForPressure();
    },

    async detachClient(sessionId, clientId) {
      // The `attachCount` race guard is monotonic — once any attach
      // bumps it, the spawn-owner's disconnect-reaper becomes a
      // permanent no-op even if the attaching client itself
      // disconnected. This is the symmetric rollback the server's
      // `isClientDisconnected(res) && session.attached` path calls into.
      //
      // BkwQP: detachClient decrements attachCount and unregisters the
      // client. Two close paths:
      // 1. spawnOwnerWantedKill tombstone → killSession (deferred reap
      //    from the spawn-handshake disconnect race).
      // 2. clientIds.size === 0 → closeSessionImpl (last registered
      //    client left; session closed immediately, JSONL preserved).
      // The idle reaper serves as a backstop for clients that crash
      // without sending a detach request.
      const entry = byId.get(sessionId);
      if (!entry) return;
      // Only a detach that releases a recorded attach-ref may decrement
      // `attachCount`. Duplicate detaches, unknown/anonymous clientIds
      // and owner-style registrations (spawn owner, restore initiator)
      // carry no ledger ref, so they can no longer steal another
      // attacher's count and trigger a premature kill. The
      // registration ref is still dropped unconditionally below —
      // unregisterClient is idempotent and an owner's explicit goodbye
      // must keep the close-on-last-detach path reachable.
      if (clientId !== undefined && releaseAttachRef(entry, clientId)) {
        if (entry.attachCount > 0) entry.attachCount--;
      }
      unregisterClient(entry, clientId);
      if (clientId !== undefined && !entry.clientIds.has(clientId)) {
        const closed = entry.events.closeClientSubscribers(clientId);
        if (closed > 0 && entry.events.subscriberCount === 0) {
          entry.lastSubscriberLeftAt = Date.now();
        }
      }
      await promptSettledClose.finishIdleDetach(
        entry,
        'last_client_detached',
        entry.clientIds.size === 0,
      );
    },

    killAllSync() {
      // Synchronous best-effort SIGKILL on EVERY alive channel
      // (typically 1, but during a `killSession`-then-`spawnOrAttach`
      // overlap there can be 2). Set `shuttingDown` so any racing
      // async path fails fast.
      //
      // BkUyD: iterate `aliveChannels` (the OS-level "still alive"
      // source of truth) — `channelInfo` only points at the CURRENT
      // attach target, missing any dying channel whose
      // `channel.exited` hasn't fired yet.
      shuttingDown = true;
      promptDispatchWaiter.dispose();
      void isolated.close();
      harness.cancelIdleTimer();
      sessionReaper.stop();
      const channels = Array.from(harness.values());
      const entries = Array.from(byId.values());
      defaultEntry = undefined;
      byId.clear();
      for (const entry of entries) {
        statusCache.delete(entry.events);
        emitSessionLifecycle({
          type: 'removed',
          sessionId: entry.sessionId,
          workspaceCwd: entry.workspaceCwd,
          reason: 'kill_all',
        });
      }
      harness.killAllSync(channels);
    },

    shutdown(options) {
      if (shutdownPromise) return shutdownPromise;
      promptDispatchWaiter.dispose();
      const shutdownReason = options?.reason ?? 'daemon_shutdown';
      const daemonShutdown = shutdownReason === 'daemon_shutdown';
      const promptMessage = {
        daemon_shutdown: 'daemon shut down before the prompt completed',
        workspace_removed: 'workspace was removed before the prompt completed',
        trust_reconfigured:
          'workspace trust was reconfigured before the prompt completed',
      }[shutdownReason];
      let resolveShutdown: (() => void) | undefined;
      let rejectShutdown: ((reason?: unknown) => void) | undefined;
      shutdownPromise = new Promise<void>((resolve, reject) => {
        resolveShutdown = resolve;
        rejectShutdown = reject;
      });
      void (async () => {
        // Set BEFORE the snapshot so any racing `spawnOrAttach` triggered
        // by an in-flight HTTP connection after `runQwenServe.close()`
        // entered the bridge.shutdown() phase fails fast instead of
        // spawning a child this teardown won't see.
        shuttingDown = true;
        if (isolated.closing.size) await isolated.close();
        unregisterJournalGrowthSessionLimits?.();
        harness.cancelIdleTimer();
        sessionReaper.stop();
        const entries = Array.from(byId.values());
        // Snapshot every alive channel (typically 1; up to 2 during a
        // `killSession`-then-`spawnOrAttach` overlap) — entries are
        // intentionally NOT removed from `aliveChannels` here; their
        // `channel.exited` handlers clear them once the OS has reaped
        // each child. That preserves the BkUyD invariant: a
        // double-Ctrl+C arriving mid-SIGTERM-grace can still find every
        // alive channel via `killAllSync`. Marking each `isDying` makes
        // them invisible to any racing `ensureChannel` call — but
        // `shuttingDown` already blocks new `spawnOrAttach` upstream,
        // so this is mostly belt-and-suspenders (a direct internal
        // `ensureChannel` past the gate would still see the dying
        // state and not attach).
        const channels = Array.from(harness.values());
        harness.markDying(channels);
        // Drain mediator pending state before clearing byId so awaiting
        // `requestPermission` callers unwind. Each `forgetSession`
        // settles all matching pending as session_closed; the bridge's
        // per-entry index gets cleared alongside.
        const awaitingInputIds = new Set<string>();
        for (const e of entries) {
          if (e.pendingPermissionIds.size > 0)
            awaitingInputIds.add(e.sessionId);
          permissionMediator.forgetSession(e.sessionId);
          e.pendingPermissionIds.clear();
          e.pendingInteractions.clear();
        }
        defaultEntry = undefined;
        byId.clear();
        // Publish a terminal `session_died` BEFORE closing each bus so SSE
        // subscribers can distinguish "daemon shut down" from a transient
        // network error and don't sit indefinitely retrying. The
        // channel.exited handler also publishes this on a child crash,
        // but at shutdown time the entry has already been removed from
        // `byId` (above), so the handler's `byId.get(...)` is undefined
        // and the automatic publish wouldn't fire.
        for (const e of entries) {
          telemetry.metrics?.sessionLifecycle('die');
          emitSessionLifecycle({
            type: 'removed',
            sessionId: e.sessionId,
            workspaceCwd: e.workspaceCwd,
            reason: shutdownReason,
          });
          // DAEMON-002/005: pending prompts owe their formal terminal
          // before the bus closes.
          flushPromptTerminals(
            e,
            shutdownReason,
            promptMessage,
            awaitingInputIds.has(e.sessionId),
          );
          try {
            e.events.publish({
              type: 'session_died',
              data: { sessionId: e.sessionId, reason: shutdownReason },
            });
          } catch {
            /* bus already closed */
          }
          e.events.close();
        }
        // Wait for in-flight channel + session spawns. The snapshot
        // above only sees what's already registered; a doSpawn past
        // `newSession()` but pre-`byId.set` is missed, as is an
        // `ensureChannel` past `channelFactory()` but pre-`channelInfo
        // = info`. The late-shutdown re-checks at doSpawn/ensureChannel
        // catch both — but without these awaits, `bridge.shutdown()`
        // would resolve before they finish, and the orphan stderr
        // error from a half-built child would fire AFTER the daemon
        // claimed graceful shutdown (log-confusing).
        const inFlightSessionAwaits = Array.from(inFlightSpawns.values()).map(
          (p): Promise<void> =>
            p.then(
              () => undefined,
              () => undefined,
            ),
        );
        const inFlightRestoreAwaits = Array.from(inFlightRestores.values()).map(
          (restore): Promise<void> =>
            restore.settlementPromise.then(
              () => undefined,
              () => undefined,
            ),
        );
        const abandonedNewSessionAwaits = Array.from(
          abandonedNewSessionSettlements,
        );
        const inFlightChannelAwaits = [...harness.startups()].map((starting) =>
          starting.then(
            () => undefined,
            () => undefined,
          ),
        );
        const teardownResults = await Promise.allSettled([
          ...channels.map((ci) => harness.terminate(ci, daemonShutdown)),
          ...entries.map((entry) => entry.attachments.close()),
          ...inFlightSessionAwaits,
          ...inFlightRestoreAwaits,
          ...abandonedNewSessionAwaits,
          ...inFlightChannelAwaits,
          staging.cleanup(),
        ]);
        const teardownFailures = teardownResults.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (teardownFailures.length === 0) return;
        const nonChannel = teardownResults.slice(channels.length);
        // Retry channel teardown only; session cleanup cannot be replayed.
        if (nonChannel.every((result) => result.status === 'fulfilled')) {
          shutdownPromise = undefined;
        }
        if (teardownFailures.length === 1) throw teardownFailures[0];
        throw new AggregateError(
          teardownFailures,
          'ACP bridge shutdown failed',
        );
      })().then(resolveShutdown, rejectShutdown);
      return shutdownPromise;
    },

    preheat: harness.preheat,
  };

  sendTrackedPrompt.fn = bridgeApi.sendPrompt.bind(bridgeApi);

  return bridgeApi;
}
