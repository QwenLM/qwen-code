/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExecutionSandboxSettings } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import type { GlobalSettingsLayersSnapshot } from '@qwen-code/settings/config/settings.js';
import {
  getServeSandboxSessionRequestError,
  sessionModelRequest,
} from '../execution-sandbox/guards.js';
import {
  createsThreadSession,
  isWebShellSessionSource,
  resolveSessionModelPolicy,
} from '../session-model-policy.js';
import { laterActivityTimestamp } from '../server/activity-timestamp.js';
import { forwardSessionTaskRuntimeRead } from './shell-task-runtime-route.js';
import {
  sendSessionStatsConditional,
  sendSessionTasksConditional,
} from '../server/session-status-etag.js';
import {
  isSessionStartupConfigError,
  parseSessionStartupConfig,
} from '@qwen-code/acp-bridge/sessionStartupConfig';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { parseSessionModelMetadata } from '../session-model-options.js';
import {
  hashDaemonWorkspace,
  withDaemonSpan,
  addDaemonRequestAttribute,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import { GENERATED_UI_CARD_ID_PATTERN } from '@qwen-code/qwen-code-core/services/generated-ui-state.js';
import { writeSessionBranchSidecar } from '@qwen-code/qwen-code-core/services/session-branch-sidecar.js';
import { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SESSION_TITLE_MAX_LENGTH } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { APPROVAL_MODES } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { parseGoalControlRequest } from '@qwen-code/qwen-code-core/goals/goal-reducer.js';
import {
  handleAckSessionGoalStage,
  handleGetSessionGoalStages,
} from './session-goal-stages.js';
import { handleGetSessionTeam } from './session-team.js';
import {
  isValidCronTaskRoutingId,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  AGENT_WORKTREE_SLUG_PATTERN,
  CARRIED_PATHS_MAX_BYTES,
  GitWorktreeService,
  createWorktreeSessionMarker,
  createWorktreeSessionMarkerExclusive,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  SessionIdCaseConflictError,
  SessionStorageEntryError,
} from '@qwen-code/qwen-code-core/services/session-errors.js';
import {
  GROUP_COLOR_OPTIONS,
  SessionOrganizationError,
} from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { readSessionPrs } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  SessionTranscriptChangedError,
  SessionTranscriptIdentityUnavailableError,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  clearWorktreeSessionDurable,
  createWorktreeSession,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { readArtifactSnapshot } from '@qwen-code/qwen-code-core/tools/artifact/artifact-snapshots.js';
import { BTW_MAX_INPUT_LENGTH } from '@qwen-code/qwen-code-core/utils/btwUtils.js';
import type {
  SessionSourceInput,
  ApprovalMode,
  SessionGroupColor,
  SessionGroupPresetColor,
  SessionArchiveState,
  WorktreeSession,
} from '@qwen-code/qwen-code-core';
import { MAX_SUB_SESSION_PROMPT_CHARS } from '@qwen-code/acp-bridge/bridgeOptions';
import { sessionSourceSessionsEnabled } from '@qwen-code/qwen-code-core/services/session-sources.js';
import {
  SubSessionLaunchRefusal,
  type SubSessionLauncher,
} from '../create-sub-session.js';
import { DaemonLinkError } from '../daemon-link-client.js';
import {
  ManagedLocalSubSessionClientError,
  pickManagedTaskFields,
} from '../managed-local-sub-session.js';
import {
  normalizeSessionArtifactListFilter,
  type SessionArtifactInput,
} from '@qwen-code/acp-bridge/sessionArtifacts';
import {
  SESSION_ATTACHMENT_CHUNK_BYTES,
  SessionAttachmentUploadError,
} from '@qwen-code/acp-bridge/sessionAttachments';
import * as wtInit from './worktree-initial-cwd.js';
import * as cwdInit from './session/initial-working-dir.js';
import { sendTypedWorktreeCreateError } from './session-worktree-create-error.js';
import { registerSessionExternalRecordsRoute } from './session-external-records.js';
import {
  type BridgeBranchedSession,
  type BridgePersistedBranchedSession,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { parseSessionSource } from '@qwen-code/acp-bridge';
import {
  readServeWorkflowActionInput,
  workflowBudgetError,
} from '@qwen-code/acp-bridge/status';
import {
  resolveSessionModRow,
  sessionStatus,
} from './session-status-fallback.js';
import {
  MAX_WORKSPACE_PATH_LENGTH,
  translateAndCheckAbsoluteWorkspacePath,
} from '@qwen-code/acp-bridge/workspacePaths';
import {
  isReservedStandaloneSessionSource,
  readLoadableConversationSession,
  readLoadableLiveConversationMetadata,
} from '../support/runtime/live-session-source.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import {
  StandaloneSessionServiceError,
  type StandaloneSessionService,
} from '../conversations/standalone-session-service.js';
import express, {
  type Application,
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import {
  isValidSessionId,
  normalizeSessionIdForLookup,
  parseCallerSuppliedSessionId,
} from '../support/config/session-id.js';
import { isChannelDeliveryError } from '../support/runtime/channel-delivery-ipc.js';
import { parseChannelDelivery } from '../support/runtime/channel-delivery.js';
import {
  canonicalizeWorkspaceAsync,
  BranchWhilePromptActiveError,
  BridgeChannelQuarantinedError,
  InvalidClientIdError,
  InvalidSessionMetadataError,
  SessionArtifactValidationError,
  SessionArchivedError,
  SessionConflictError,
  SessionBusyError,
  SessionLimitExceededError,
  SessionNotFoundError,
  SessionResetPendingError,
  SystemOverloadedError,
  SessionShellClientRequiredError,
  SessionShellDisabledError,
  type AcpSessionBridge,
  type BridgePromptContentBlock,
} from '../acp-session-bridge.js';
import {
  MEDIA_CONTENT_MAX_BLOCKS,
  parseMediaContentBlock,
  mediaBlockParseError,
} from './session-media-blocks.js';
import {
  parseChapterTitleRange,
  readClosedChapterTitleInput,
} from './session-chapter-title.js';
import {
  parseOptionalApprovalMode,
  parseOptionalAutomaticMemory,
  parseOptionalPlanMode,
  parseOptionalSessionDisplayName,
  parseReplayMode,
  parseRequestedSessionSource,
  parseSessionRestoreFields,
  parseSubSessionWorkspace,
} from './session-request-parsers.js';
import { applyInitialSessionDisplayName } from './session-initial-display-name.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type { LoadAdmissionSnapshot } from '../load-admission.js';
import type { WorktreeStandbyPoolManager } from '../worktree-standby-pool.js';
import {
  BtwStreamError,
  BtwStreamRequests,
  streamBtwSnapshots,
} from '../btw-stream.js';
import {
  acpMethodNotFoundPayload,
  errorMessage,
  isAcpMethodNotFoundError,
  type SendBridgeError,
} from '../server/error-response.js';
import { isClientDisconnected } from '../server/client-disconnect.js';
import { serializeWorkspaceTranscriptResponse } from './agent-transcript.js';
import {
  assertSessionPrSidecarReadableForUnbind,
  hydrateSessionPrsForStatus,
  parseSessionPrMetadataBody,
  persistSessionPrMetadataMutation,
  reconcileLiveSessionPrs,
} from './session-pr-bindings.js';
import { registerSessionPrRefreshRoute } from './session-pr-refresh-route.js';
import { registerSessionPrActionsRoutes } from './session-pr-actions-route.js';
import { registerSessionPrMergeRoutes } from './session-pr-merge-route.js';
import { registerSessionPrRetargetRoutes } from './session-pr-retarget-route.js';
import { scheduleBoundPrBindRefreshFromLocals as schedulePrBind } from '../server/session-pr-fast-refresh.js';
import {
  HiddenRestartRecoverySessionError,
  mapRestartRecoveryContinueError,
} from './session-restart-recovery-continue-error.js';
import { registerRestartRecoveryDismissRoute } from './session-restart-recovery-dismiss.js';
import {
  RecoveryContinuePermanentFailureCache,
  RESTART_RECOVERY_CONTINUE_CONCURRENCY,
  restoreColdSessionForRecoveryContinue,
  runRestartRecoveryContinueBatch,
} from './session-restart-recovery-continue.js';
import {
  refuseStaleWorkspaceGeneration,
  type ParsedSessionRestoreFields,
} from './restore-request-fields.js';
import {
  parseClientIdHeader,
  isLocalDesktopRequest,
  parseOptionalWorkspaceCwd,
  requireSessionId,
  safeBody,
  safeLogValue,
  withRequestAbortSignal,
} from '../server/request-helpers.js';
import {
  InvalidCursorError,
  getWorkspaceSessionInfoForResponse,
  parseSessionPageSizeQuery,
  type ListWorkspaceSessionsOptions,
} from '../server/session-list.js';
import {
  createLiveStateCatalogReconciler,
  invalidateSessionLists,
  invalidateSessionListsAndMarkCatalog,
  runWithSessionListInvalidation,
} from './session-catalog.js';
import { registerSessionSearchStreamRoutes } from './session-search-stream.js';
import {
  archiveHistorySessions,
  unarchiveHistorySessions,
} from './session/history-archive.js';
import {
  resolveUsePersistedForSessionList,
  sendSessionListWithEtag,
} from '../server/session-list-etag.js';
import {
  archiveDaemonSessions,
  assertSessionLoadable,
  deleteDaemonSessionIfOrphan,
  deleteDaemonSessions,
  logSessionArchiveWarning,
  moveDaemonSession,
  sessionMoveIds,
  type SessionArchiveCoordinator,
  unarchiveDaemonSessions,
} from '../server/session-archive.js';
import {
  ArtifactLibraryRequestError,
  artifactLibraryMemberError,
  removeWorkspaceLibraryArtifacts,
  type ArtifactLibraryRemovalResult,
  type WorkspaceSessionArtifactsEnvelope,
} from '../server/session-artifact-library.js';
import { registerWorkspaceResourceRoutes } from './session/workspace-resources.js';
import {
  InvalidWorktreeRootError,
  type ParsedWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import {
  readRuntimeWorktreeRootForRoute,
  resolveRuntimeWorktreeRootSetting,
} from '../server/worktree-root.js';
import { WorkspaceArtifactCache } from '../server/workspace-artifact-cache.js';
import { sanitizeChildHooksStatus } from '../workspace-hooks-status.js';
import { ArtifactLibraryStream } from '../server/artifact-library-stream.js';
import type { SseAdmissionCaps } from '../daemon-status.js';
import { checkSseAdmission, countSseStream } from '../sse-occupancy.js';
import {
  admitSessionPrompt,
  findPromptReceipt,
  promptReceiptScope,
  classifyPromptRequest,
  type SessionPromptAdmission,
} from './session-prompt-admission.js';
import {
  readPromptIdentity,
  rejectPromptId,
  incompatiblePromptReceipt,
} from './session-prompt-id.js';
import type { PromptLinkStore } from '../prompt-link-store.js';
import { preparePromptLinkSentRecorder } from './prompt-links.js';
import {
  prefetchBridgeTranscriptTailUuid,
  withPrimedTranscriptTailUuid,
} from '../prompt-terminal-ledger.js';
import {
  restoreSessionCore,
  type WorktreeRestoreHandoff,
} from '../server/session-restore.js';
import { hydrateSessionDisplayName } from '../server/session-display-name.js';
import { setDaemonTelemetryWorkspace } from '../server/telemetry.js';
import { createSessionOrganizationService } from '../session-organization-helpers.js';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
  isHiddenCatalogSource,
} from '../support/runtime/agent-session-source.js';
import { redactSdkSurfaceReplay } from '../server/session-replay-redaction.js';
import {
  appendWorkspaceInputHistory,
  extractPromptHistoryText,
  type WorkspaceInputHistoryKind,
} from '../workspace-input-history.js';
import { GENERATION_MAX_PROMPT_BYTES } from '../support/acp-integration/generation.js';
import { REASONING_SELECTION_PERSISTED_META_KEY } from '../support/acp-integration/model-configuration.js';
import {
  parseOptionalPersistReasoningPreference,
  parseReasoningPersistenceMetaKey,
  publishPersistedReasoningEvent,
} from './session-reasoning.js';
import {
  formatGenerationSse,
  GENERATION_HEARTBEAT_MS,
  writeGenerationSseChunk,
} from '../generation-sse.js';
import {
  requirePrimarySessionRuntime,
  requireSessionRuntime,
} from './session-runtime.js';
import {
  sendAmbiguousSessionOwnerResponse,
  sendSessionWorkspaceConflictResponse,
  sendUntrustedSessionOwnerResponse,
} from './session-routing-errors.js';
import { captureRuntimeGenerationAssertion as captureRuntimeGenerationAssertionShared } from './runtime-generation-assertion.js';
import { registerSessionCompactRoutes } from './session-compact.js';
import { registerSessionTitleSuggestionRoutes } from './session-title-suggestion.js';
import {
  branchExists,
  isDirtyTree,
  getHeadCommit,
  createBranch,
  checkoutRef,
  deleteBranch,
} from '../server/git-branch-ops.js';
import {
  MAX_VIRTUAL_SESSION_ID_PART_LENGTH,
  parseVirtualSubagentSessionId,
  type VirtualSubagentSessions,
} from '../virtual-subagent-sessions.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import {
  captureWorkspaceEntryCurrency,
  failedBatchMember,
  isGenerationClosedError,
  MAX_BATCH_WORKSPACES,
  MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES,
  canonicalizeExistingAncestorAsync,
  MAX_MEMBER_BYTES,
  MAX_SELECTOR_CHARS,
  realpathAsync,
  resolveWorkspaceEntryBySelector,
  resolveWorkspaceEntryFromParam,
  resolveWorkspaceRuntimeFromParam,
  resolveWorkspaceRuntimeFromParamAsync,
  resolveWorkspaceRuntimeWithLiveCompatibilityFromParam,
  sendUntrustedWorkspaceResponse,
  sendWorkspaceMismatch as sendWorkspaceMismatchWithoutPaths,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import { isReservedConversationWorkspacePath } from '../serve-option-validation.js';
import {
  redactWorkflowModeFromConfigOptions,
  redactWorkflowModeFromSessionState,
  redactWorkflowsFromSupportedCommands,
} from '../workflow-session-gate.js';
import {
  BRANCH_RESTORE_RELEASE_MESSAGES,
  LEGACY_ADOPTION_RELEASE_MESSAGES,
  LIVE_BRANCH_RELEASE_MESSAGES,
  logDisconnectRelease,
  logReleaseOutcome,
  readClientCount,
  releaseDisconnectedSession,
  releaseDisconnectedSideTask,
} from '../server/disconnect-release.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import { registerReportDraftRoutes } from './session/report-draft-routes.js';
import { sessionMatchesAnyState } from './session/session-any-state.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
  WorkspaceRuntimeGeneration,
} from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { runWithConcurrency } from '../concurrency.js';
import {
  DEFAULT_RESTART_RECOVERY_WINDOW_MS,
  hasIntactRecoverySourceTail,
  MAX_RESTART_RECOVERY_ITEMS,
  MAX_RESTART_RECOVERY_WINDOW_MS,
  readRestartRecoveryState,
} from '../restart-recovery-scan.js';
import type { HostMemorySnapshot } from '../host-memory-monitor.js';
import {
  attachRestartRecoveryAutoContinue,
  createColdRecoverySessionRestorer,
} from '../restart-recovery/auto-continue.js';
import { RestartRecoveryCache } from '../restart-recovery-cache.js';
import { getServeAppLifecycleController } from '../serve-app-lifecycle.js';
import {
  clearBranchWorktreeJournalDurable,
  createBranchWorktreeJournal,
  getBranchWorktreeJournalPath,
  isBranchWorktreeCreationSupported,
  resolveBranchWorktreeBaseCheckout,
  updateBranchWorktreeJournal,
  type BranchWorktreePreparationJournal,
} from '../branch-worktree-preparation.js';
import type { ChannelDeliveryAuthorizationStore } from '../channel-delivery-authorization.js';
import {
  createRequestedSessionIdAdmission,
  RequestedSessionIdAdmissionError,
  type RequestedSessionIdAdmission,
  type RequestedSessionIdReservation,
} from '../session-id-admission.js';
import {
  isSessionNotFoundError,
  isValidGitBranchName,
  sendConversationRuntimeError,
} from './session/shared.js';
import { registerSessionWorktreeOwnershipRoutes } from './session/worktree-ownership-routes.js';
import { registerSessionWorktreeHandoffRoutes } from './session/worktree-handoff-routes.js';
import { parseWorktreeCreateOptions } from './session/worktree-create-options.js';
import { resolveSessionWorktreeBase } from './session/worktree-default-base.js';
import {
  registerSessionTranscriptRoutes,
  workspaceTranscriptCursorExceedsLimit,
} from './session/transcript-routes.js';

import {
  sendHistoryAccessError,
  type ResolveHistory,
} from '../persisted-workspace-history.js';
import {
  isReadOnlyWorkspaceInspection,
  runWorkspaceInspectionWithLogPolicy,
  searchCatalogSessions,
  sendHistorySessionList,
} from './session/catalog-reads.js';

interface RegisterSessionRoutesDeps {
  managedSubSessionBinding?: string;
  resolveHistory?: ResolveHistory;
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  /**
   * Channel label for transcript exports, resolved once per daemon at boot
   * (hosted-harness → managed, desktop shell → desktop, otherwise daemon).
   * Reading the shared process.env marker at request time would let a
   * co-resident daemon relabel this daemon's exports.
   */
  exportChannel?: string;
  requestedSessionIdAdmission?: RequestedSessionIdAdmission;
  /**
   * Fired after a load/resume makes a session live, so the PR watch can deliver
   * its pending transitions now instead of at the next tick (design §2). Never
   * awaited: the watch's per-PR lock is not re-entrant, and a restore the drain
   * itself dispatched must not wait on a drain.
   */
  onSessionRestored?: (input: {
    runtime: WorkspaceRuntime;
    workspaceCwd: string;
    sessionId: string;
  }) => void;
  onFirstTurnSettled?: () => void;
  handleFusedAttemptTurnLookup?: RequestHandler;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  getHostMemorySnapshot?: () => HostMemorySnapshot;
  globalLayersSnapshot?: GlobalSettingsLayersSnapshot;
  daemonEnv?: Readonly<NodeJS.ProcessEnv>;
  worktreeStandbyPools?: WorktreeStandbyPoolManager;
  daemonLog?: DaemonLogger;
  sseAdmissionCaps?: SseAdmissionCaps;
  channelDeliveryAuthorizations?: ChannelDeliveryAuthorizationStore;
  promptLinkStore?: PromptLinkStore;
  promptDeadlineMs?: number;
  sessionShellCommandEnabled: boolean;
  sessionArtifactsPersistenceAvailable?: boolean;
  languageCodes: string[];
  virtualSubagentSessions?: VirtualSubagentSessions;
  materializeLiveConversationDirectory?: (sessionId: string) => Promise<string>;
  isLiveSessionActive?: (sessionId: string) => boolean;
  ensureConversationRuntime?: () => Promise<WorkspaceRuntime>;
  liveConversationRootPath?: string;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
  standaloneSessionService?: Pick<
    StandaloneSessionService,
    'restoreLegacyForCompatibility' | 'dispatchPrompt' | 'continueSession'
  > &
    Partial<Pick<StandaloneSessionService, 'resume'>>;
  executionSandbox?: ExecutionSandboxSettings;
}

const ARTIFACT_LIBRARY_CONCURRENCY = 4;
// Media blocks are resolved into inline bytes at dispatch, so an unbounded
// content array lets one small request fan out into gigabytes of heap (a
// repeated reference resolves to the same 8 MiB image once per occurrence).

const PRIMARY_OR_INTERNAL_LIVE_SESSION_ROUTES = [
  'POST /session/:id/branch',
  'POST /session/:id/fork',
] as const;
type PrimaryOrInternalLiveSessionRoute =
  (typeof PRIMARY_OR_INTERNAL_LIVE_SESSION_ROUTES)[number];
type RestrictedLiveSessionRoute =
  | 'POST /session/:id/cd'
  | PrimaryOrInternalLiveSessionRoute;

function isPrimaryOrInternalLiveSessionRoute(
  route: string,
): route is PrimaryOrInternalLiveSessionRoute {
  return (
    PRIMARY_OR_INTERNAL_LIVE_SESSION_ROUTES as readonly string[]
  ).includes(route);
}

function requireSessionArtifactClientId(
  clientId: string | undefined,
  res: Response,
): clientId is string {
  if (clientId !== undefined) return true;
  res.status(403).json({
    error: 'Session artifact access requires a session-bound client id',
    code: 'client_id_required',
    errorKind: 'client_id_required',
  });
  return false;
}

function sendArtifactValidationError(res: Response, err: unknown): boolean {
  if (!(err instanceof SessionArtifactValidationError)) {
    return false;
  }
  res.status(400).json({
    v: 1,
    error: {
      code: err.code,
      message: err.message,
      ...(err.field ? { field: err.field } : {}),
    },
  });
  return true;
}

function sendSessionOrganizationError(res: Response, err: unknown): boolean {
  if (!(err instanceof SessionOrganizationError)) {
    return false;
  }
  const status =
    err.code === 'group_name_conflict'
      ? 409
      : err.code === 'group_not_found'
        ? 404
        : err.code === 'session_organization_store_unreadable'
          ? 500
          : 400;
  res.status(status).json({
    error: err.message,
    code: err.code,
    ...(err.field !== undefined ? { field: err.field } : {}),
  });
  return true;
}

export const workspaceTranscriptCursorExceedsLimitForTesting =
  workspaceTranscriptCursorExceedsLimit;

export const serializeWorkspaceTranscriptResponseForTesting =
  serializeWorkspaceTranscriptResponse;

function transcriptSnapshotUnavailableError(sessionId: string): Error & {
  data: { errorKind: 'transcript_snapshot_unavailable'; sessionId: string };
} {
  return Object.assign(new Error('Transcript snapshot is unavailable'), {
    data: {
      errorKind: 'transcript_snapshot_unavailable' as const,
      sessionId,
    },
  });
}

function shouldPreserveTranscriptResolutionError(err: unknown): boolean {
  return (
    err instanceof SessionArchivedError ||
    err instanceof SessionConflictError ||
    err instanceof SessionNotFoundError
  );
}

export type ResolveSubagentSessionRuntime = (
  res: Response,
  route: string,
  parentSessionId: string,
) => Promise<WorkspaceRuntime | undefined>;

const SESSION_FILE_ID_PATTERN = /^[0-9a-fA-F-]{32,36}$/;

export function registerSessionRoutes(
  app: Application,
  deps: RegisterSessionRoutesDeps,
): { resolveSubagentSessionRuntime: ResolveSubagentSessionRuntime } {
  const btwStreams = new BtwStreamRequests();
  const promptPreparations = new Map<string, Promise<void>>();
  const restartRecoveryCache = new RestartRecoveryCache();
  const recoveryContinueFailureCache =
    new RecoveryContinuePermanentFailureCache();
  try {
    getServeAppLifecycleController(app).addAppDrain(async () => {
      restartRecoveryCache.close();
      recoveryContinueFailureCache.clear();
    });
  } catch {
    // Bare express() instances in isolated route tests do not install ServeAppLifecycle.
  }
  const {
    boundWorkspace,
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    getLoadAdmissionSnapshot,
    worktreeStandbyPools,
    daemonLog,
    promptDeadlineMs,
    sessionShellCommandEnabled,
    virtualSubagentSessions,
  } = deps;
  const requestedSessionIdAdmission =
    deps.requestedSessionIdAdmission ??
    createRequestedSessionIdAdmission({
      archiveCoordinator,
      getBridges: () =>
        workspaceRegistry.listManaged().map((runtime) => runtime.bridge),
      getPersistenceTargets: () =>
        workspaceRegistry.listManaged().map((runtime) => ({
          workspaceCwd: runtime.workspaceCwd,
          runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        })),
      getBridgeWorkspaceId: (bridge) =>
        workspaceRegistry
          .listAllEntries()
          .find((entry) => entry.current?.runtime.bridge === bridge)
          ?.workspaceId,
    });
  const captureRuntimeGenerationAssertion = (runtime: WorkspaceRuntime) =>
    captureRuntimeGenerationAssertionShared(workspaceRegistry, runtime);
  // Registered here (not in createServeApp) so server.ts stays within its
  // file-size ratchet ceiling; registerSessionRoutes already holds these deps.
  registerSessionTitleSuggestionRoutes(app, {
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    daemonLog,
  });
  registerSessionCompactRoutes(app, {
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    daemonLog,
  });
  const LANGUAGE_CODES = deps.languageCodes;
  const workspaceArtifactCaches = new WeakMap<
    WorkspaceRuntime,
    WorkspaceArtifactCache
  >();
  const artifactCache = (runtime: WorkspaceRuntime): WorkspaceArtifactCache => {
    let cache = workspaceArtifactCaches.get(runtime);
    if (!cache) {
      cache = new WorkspaceArtifactCache(runtime);
      workspaceArtifactCaches.set(runtime, cache);
    }
    return cache;
  };
  // Tracks workspaces with an active branch session (workspaceCwd → sessionId).
  // Prevents concurrent branch sessions that would conflict on HEAD. The
  // POST /session branch block additionally rejects branch creation while any
  // other live (client-attached) non-worktree session shares the workspace, so
  // a concurrent current-branch session is not silently moved onto the new
  // branch. A detached session is not blocked; the dirty-tree check still
  // covers the most common dirty-tree case.
  const activeBranchSessions = new Map<string, string>();
  // Workspaces with a branch creation currently in flight (reserved between
  // the conflict guard and `activeBranchSessions.set`, which only happens
  // after spawn). Closes the TOCTOU where two concurrent requests both pass
  // the guard before either populates `activeBranchSessions`.
  const inFlightBranchWorkspaces = new Set<string>();

  /** Remove the branch-session tracking entry when a session ends. */
  const clearBranchSessionEntry = (sessionId: string): void => {
    for (const [cwd, sid] of activeBranchSessions) {
      if (sid === sessionId) {
        activeBranchSessions.delete(cwd);
      }
    }
  };

  const rejectActiveLiveSessionMutation = (
    res: Response,
    sessionIds: readonly string[],
  ): boolean => {
    const activeSessionId = sessionIds.find((sessionId) =>
      deps.isLiveSessionActive?.(sessionId),
    );
    if (!activeSessionId) return false;
    res.status(409).json({
      error:
        'An active Live Voice session cannot be closed, deleted, or archived. Stop or replace the Live call first.',
      code: 'live_session_active',
      sessionId: activeSessionId,
    });
    return true;
  };

  /** Roll back a branch creation: restore the base ref and delete the branch. */
  const rollbackBranchCreation = async (
    cwd: string,
    meta: { name: string; baseBranch: string },
    baseCommit: string | undefined,
    log: typeof daemonLog,
  ): Promise<void> => {
    activeBranchSessions.delete(cwd);
    inFlightBranchWorkspaces.delete(cwd);
    // Restore the base ref first and only delete the new branch once the
    // workspace is off it: `git branch -D` refuses to delete the checked-out
    // branch, so deleting unconditionally after a failed checkout would just
    // fail and relies on that git-specific protection. An orphaned branch left
    // behind here is harmless and cleanable with `git branch -D`.
    const baseRestored = await checkoutRef(
      cwd,
      meta.baseBranch === 'HEAD' && baseCommit ? baseCommit : meta.baseBranch,
    )
      .then(() => true)
      .catch((rollbackErr) => {
        log?.warn('branch rollback checkout failed', {
          error: rollbackErr,
        });
        return false;
      });
    if (!baseRestored) return;
    await deleteBranch(cwd, meta.name).catch((rollbackErr) => {
      log?.warn('branch rollback delete failed', {
        error: rollbackErr,
      });
    });
  };

  const logSessionRoutingFailure = (
    route: string,
    resolutionKind: string,
    details: Record<string, unknown> = {},
  ): void => {
    daemonLog?.warn('session routing failed', {
      route,
      resolutionKind,
      ...details,
    });
  };

  const sendRequestedSessionIdAdmissionError = (
    res: Response,
    error: RequestedSessionIdAdmissionError,
    route: string,
  ): void => {
    const resolutionKind =
      error.code === 'session_workspace_conflict'
        ? 'workspace_conflict'
        : error.code;
    logSessionRoutingFailure(route, resolutionKind, {
      sessionId: error.sessionId,
      ...error.details,
    });
    const status =
      error.code === 'session_id_admission_unavailable' ? 503 : 409;
    const internalIdentities = new Set(
      workspaceRegistry
        .listAllEntries()
        .filter((entry) => entry.internal)
        .flatMap((entry) => [entry.workspaceCwd, entry.workspaceId]),
    );
    const publicDetails = Object.fromEntries(
      Object.entries(error.details).filter(
        ([, value]) =>
          typeof value !== 'string' || !internalIdentities.has(value),
      ),
    );
    res.status(status).json({
      error: error.message,
      code: error.code,
      sessionId: error.sessionId,
      ...publicDetails,
    });
  };

  const sendWorkspaceMismatch = (
    res: Response,
    requestedWorkspace: string,
  ): void => {
    const runtimes = workspaceRegistry.list();
    if (runtimes.length > 1) {
      res.status(400).json({
        error: `Workspace mismatch: daemon is bound to ${runtimes.length} workspaces; none matched the requested workspace.`,
        code: 'workspace_mismatch',
        boundWorkspace,
        workspaceCount: runtimes.length,
        requestedWorkspace,
      });
      return;
    }
    res.status(400).json({
      error: `Workspace mismatch: daemon is bound to "${boundWorkspace}"`,
      code: 'workspace_mismatch',
      boundWorkspace,
      requestedWorkspace,
    });
  };

  // A workspace with no registry entry at all (removed, or never registered)
  // is a PERMANENT absence, unlike the reversible draining/transitioning
  // states that still have an entry and answer workspace_mismatch /
  // workspace_runtime_unavailable. Callers (e.g. the channel worker's
  // bound-session wake) may classify this 404 as gone without risking the
  // reversible states.
  const sendWorkspaceNotFound = (
    res: Response,
    requestedWorkspace: string,
  ): void => {
    res.status(404).json({
      error: `Workspace not found: "${requestedWorkspace}" is not registered with this daemon.`,
      code: 'workspace_not_found',
      boundWorkspace,
      requestedWorkspace,
    });
  };

  const resolveRuntimeForSessionCreation = async (
    body: Record<string, unknown>,
    res: Response,
  ): Promise<
    { runtime: WorkspaceRuntime; workspaceCwd: string } | undefined
  > => {
    const cwd = parseOptionalWorkspaceCwd(body, boundWorkspace, res);
    if (cwd === undefined) return undefined;
    const rejectReservedConversationRoot = (): undefined => {
      res.status(400).json({
        error:
          'Generic session creation is unavailable in the Conversations workspace.',
        code: 'live_session_creation_reserved',
      });
      return undefined;
    };
    if (
      'cwd' in body &&
      deps.liveConversationRootPath &&
      isWithinRoot(
        path.resolve(cwd),
        path.resolve(deps.liveConversationRootPath),
      )
    ) {
      return rejectReservedConversationRoot();
    }
    let key: string;
    let reservedCheckKey: string;
    try {
      key = await canonicalizeWorkspaceAsync(cwd);
      reservedCheckKey =
        'cwd' in body ? await canonicalizeExistingAncestorAsync(key) : key;
    } catch (err) {
      if (workspaceRegistry.listEntries().length > 1 && 'cwd' in body) {
        logSessionRoutingFailure('POST /session', 'workspace_mismatch', {
          requestedWorkspace: cwd,
        });
        sendWorkspaceMismatch(res, cwd);
        return undefined;
      }
      sendBridgeError(res, err, { route: 'POST /session' });
      return undefined;
    }
    const liveInternalRoots = workspaceRegistry
      .listAllEntries()
      .filter((entry) => entry.internal)
      .map((entry) => entry.workspaceCwd);
    if (
      'cwd' in body &&
      ((deps.liveConversationRootPath !== undefined &&
        isReservedConversationWorkspacePath(
          reservedCheckKey,
          deps.liveConversationRootPath,
        )) ||
        liveInternalRoots.some((root) => isWithinRoot(reservedCheckKey, root)))
    ) {
      return rejectReservedConversationRoot();
    }
    if (workspaceRegistry.listEntries().length === 1) {
      const runtime = requirePrimarySessionRuntime(workspaceRegistry, res);
      if (!runtime) return undefined;
      return {
        runtime,
        workspaceCwd: 'cwd' in body ? key : runtime.workspaceCwd,
      };
    }
    if (!('cwd' in body)) {
      const runtime = requirePrimarySessionRuntime(workspaceRegistry, res);
      return runtime
        ? { runtime, workspaceCwd: runtime.workspaceCwd }
        : undefined;
    }
    const entry = workspaceRegistry.getEntryByWorkspaceCwd(key);
    if (entry && (entry.state !== 'active' || !entry.current)) {
      sendWorkspaceRuntimeUnavailable(res, entry);
      return undefined;
    }
    const runtime = workspaceRegistry.resolveWorkspaceCwd(key);
    if (!runtime) {
      logSessionRoutingFailure('POST /session', 'workspace_mismatch', {
        requestedWorkspace: key,
      });
      sendWorkspaceMismatch(res, key);
      return undefined;
    }
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    if (!runtime.primary && !runtime.trusted) {
      logSessionRoutingFailure('POST /session', 'untrusted_workspace', {
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
      });
      sendUntrustedWorkspaceResponse(res, {
        workspaceCwd: runtime.workspaceCwd,
        workspaceId: runtime.workspaceId,
      });
      return undefined;
    }
    return { runtime, workspaceCwd: runtime.workspaceCwd };
  };

  const resolveRuntimeFromWorkspaceParam = async (
    req: Request,
    res: Response,
    paramName = 'id',
  ): Promise<WorkspaceRuntime | null> => {
    const workspaceParam = req.params[paramName] ?? '';
    const byId = workspaceRegistry.getByWorkspaceId(workspaceParam);
    if (byId) return byId;
    if (!path.isAbsolute(workspaceParam)) {
      res.status(400).json({
        error: `\`:${paramName}\` must decode to a workspace id or absolute path`,
      });
      return null;
    }
    let key: string;
    try {
      key = await canonicalizeWorkspaceAsync(workspaceParam);
    } catch {
      sendWorkspaceMismatch(res, workspaceParam);
      return null;
    }
    const runtime = workspaceRegistry.getByWorkspaceCwd(key);
    if (!runtime) {
      sendWorkspaceMismatch(res, key);
      return null;
    }
    return runtime;
  };

  const resolveRuntimeForCatalogRoute = async (
    req: Request,
    res: Response,
    paramName: 'id' | 'workspace',
    route: string,
  ): Promise<WorkspaceRuntime | null> => {
    const runtime =
      paramName === 'workspace'
        ? await resolveWorkspaceRuntimeFromParamAsync(
            workspaceRegistry,
            req,
            res,
            'workspace',
          )
        : await resolveRuntimeFromWorkspaceParam(req, res, paramName);
    if (runtime === null) return null;
    if (paramName === 'workspace' && runtime.primary && !runtime.trusted) {
      logSessionRoutingFailure(route, 'untrusted_workspace', {
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
      });
      sendUntrustedWorkspaceResponse(res);
      return null;
    }
    return runtime;
  };

  const resolveLiveCatalogRuntime = async (
    req: Request,
    res: Response,
    paramName: 'id' | 'workspace',
  ): Promise<WorkspaceRuntime | null | undefined> => {
    if (
      req.query['sourceType'] !== 'default' ||
      req.query['sourceId'] !== undefined ||
      !deps.ensureConversationRuntime
    ) {
      return undefined;
    }

    const selector = req.params[paramName] ?? '';
    let entry = workspaceRegistry.getManagedEntryByWorkspaceId(selector);
    if (!entry && path.isAbsolute(selector)) {
      entry = workspaceRegistry.getManagedEntryByWorkspaceCwd(selector);
    }
    const configuredRoot = deps.liveConversationRootPath
      ? path.resolve(deps.liveConversationRootPath)
      : undefined;
    const matchesConfiguredRoot =
      configuredRoot !== undefined &&
      selector === configuredRoot &&
      path.resolve(selector) === selector;
    if ((!entry || !entry.internal) && !matchesConfiguredRoot) {
      return undefined;
    }
    if (entry?.internal && entry.state !== 'active') {
      res.status(503).json({
        error: 'The Conversations runtime is temporarily unavailable.',
        code: 'conversation_runtime_unavailable',
        retryable: true,
      });
      return null;
    }

    try {
      const runtime = await deps.ensureConversationRuntime();
      const activeEntry = workspaceRegistry.getManagedEntryByWorkspaceCwd(
        runtime.workspaceCwd,
      );
      const selectorMatchesRuntime =
        matchesConfiguredRoot ||
        selector === runtime.workspaceId ||
        selector === runtime.workspaceCwd;
      if (
        !selectorMatchesRuntime ||
        !activeEntry?.internal ||
        activeEntry.state !== 'active' ||
        activeEntry.current?.runtime !== runtime
      ) {
        return undefined;
      }
      return runtime;
    } catch (error) {
      if (sendConversationRuntimeError(res, error)) return null;
      throw error;
    }
  };

  const resolveQualifiedSessionTarget = (
    req: Request,
    res: Response,
    options: { allowUntrustedSecondary?: boolean } = {},
  ):
    | { kind: 'internal'; entry: WorkspaceEntry }
    | { kind: 'ordinary'; runtime: WorkspaceRuntime }
    | undefined => {
    const selector = req.params['workspace'] ?? '';
    const entry =
      workspaceRegistry.getManagedEntryByWorkspaceId(selector) ??
      (path.isAbsolute(selector)
        ? workspaceRegistry.getManagedEntryByWorkspaceCwd(selector)
        : undefined);
    if (entry?.internal) return { kind: 'internal', entry };
    const runtime = resolveWorkspaceRuntimeFromParam(
      workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return undefined;
    if (
      !runtime.trusted &&
      (!options.allowUntrustedSecondary || runtime.primary)
    ) {
      sendUntrustedWorkspaceResponse(res, {
        workspaceCwd: runtime.workspaceCwd,
        workspaceId: runtime.workspaceId,
      });
      return undefined;
    }
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    return { kind: 'ordinary', runtime };
  };

  const assertCurrentInternalGeneration = (
    entry: WorkspaceEntry,
    generation: WorkspaceRuntimeGeneration,
    res: Response,
  ): boolean => {
    if (
      entry.state !== 'active' ||
      entry.current !== generation ||
      generation.guard.closed
    ) {
      sendWorkspaceRuntimeUnavailable(res);
      return false;
    }
    generation.guard.assertOpen();
    return true;
  };

  const hasLifecycleStorageEvidence = async (
    service: ReturnType<typeof createWorkspaceRuntimeSessionService>,
    sessionId: string,
  ): Promise<boolean> => {
    try {
      return (
        (await service.getMaintainableSessionLocation(sessionId)) !== undefined
      );
    } catch (error) {
      if (error instanceof SessionStorageEntryError) {
        return error.reason !== 'foreign_project';
      }
      if (error instanceof SessionTranscriptIdentityUnavailableError) {
        return true;
      }
      if (error instanceof SessionTranscriptChangedError) {
        return true;
      }
      if (
        error !== null &&
        typeof error === 'object' &&
        typeof (error as NodeJS.ErrnoException).code === 'string'
      ) {
        return true;
      }
      throw error;
    }
  };

  const resolveQualifiedSessionRuntime = async (
    req: Request,
    res: Response,
    route: string,
    sessionIds: readonly string[],
    archiveState: SessionArchiveState | 'any',
    options: { lifecycleMaintenance?: boolean } = {},
  ): Promise<WorkspaceRuntime | undefined> => {
    const target = resolveQualifiedSessionTarget(req, res);
    if (!target) return undefined;
    if (target.kind === 'ordinary') return target.runtime;
    const internalEntry = target.entry;
    const generation =
      internalEntry.state === 'active' ? internalEntry.current : undefined;
    if (!generation) {
      sendWorkspaceRuntimeUnavailable(res);
      return undefined;
    }
    const runtime = generation.runtime;
    const service = createWorkspaceRuntimeSessionService(runtime);
    for (const sessionId of sessionIds) {
      if (options.lifecycleMaintenance) {
        if (!(await hasLifecycleStorageEvidence(service, sessionId))) {
          throw new SessionNotFoundError(sessionId);
        }
        continue;
      }
      const location = await service.getSessionLocation(sessionId);
      if (location === 'conflict') {
        if (archiveState !== 'active') {
          throw new SessionConflictError(sessionId);
        }
      } else if (
        location === undefined ||
        (archiveState !== 'any' && location !== archiveState)
      ) {
        throw new SessionNotFoundError(sessionId);
      }
      const metadata = await readLoadableLiveConversationMetadata(
        sessionId,
        service,
      );
      if (!metadata) throw new SessionNotFoundError(sessionId);
    }
    if (!assertCurrentInternalGeneration(internalEntry, generation, res)) {
      return undefined;
    }
    if (!assertTrustedSessionOwner(res, route, sessionIds[0] ?? '', runtime)) {
      return undefined;
    }
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    return runtime;
  };

  const resolveLegacyPrimaryRuntimeFromParam = (
    req: Request,
    res: Response,
  ): WorkspaceRuntime | null => {
    const entry = resolveWorkspaceEntryFromParam(
      workspaceRegistry,
      req,
      res,
      'id',
    );
    if (!entry) return null;
    if (!entry.primary) {
      sendWorkspaceMismatch(res, entry.workspaceCwd);
      return null;
    }
    const runtime =
      entry.state === 'active' ? entry.current?.runtime : undefined;
    if (!runtime) {
      sendWorkspaceRuntimeUnavailable(res, entry);
      return null;
    }
    return runtime;
  };

  const requireTrustedRuntimeForWorkspaceRoute = (
    req: Request,
    res: Response,
    route: string,
    allowLiveCompatibility = false,
  ): WorkspaceRuntime | null => {
    const resolveRuntime = allowLiveCompatibility
      ? resolveWorkspaceRuntimeWithLiveCompatibilityFromParam
      : resolveWorkspaceRuntimeFromParam;
    const runtime = resolveRuntime(workspaceRegistry, req, res, 'workspace');
    if (runtime === null) return null;
    if (!runtime.trusted) {
      logSessionRoutingFailure(route, 'untrusted_workspace', {
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
      });
      sendUntrustedWorkspaceResponse(res);
      return null;
    }
    return runtime;
  };

  const sendAmbiguousSessionOwner = (
    res: Response,
    route: string,
    sessionId: string,
    runtimes: readonly WorkspaceRuntime[],
  ): void => {
    sendAmbiguousSessionOwnerResponse(
      res,
      route,
      sessionId,
      runtimes,
      daemonLog,
    );
  };

  const sendUntrustedSessionOwner = (
    res: Response,
    route: string,
    sessionId: string,
    runtime: WorkspaceRuntime,
  ): void => {
    sendUntrustedSessionOwnerResponse(
      res,
      route,
      sessionId,
      runtime,
      daemonLog,
    );
  };

  const assertTrustedSessionOwner = (
    res: Response,
    route: string,
    sessionId: string,
    runtime: WorkspaceRuntime,
  ): boolean => {
    if (runtime.primary || runtime.trusted) {
      return true;
    }
    sendUntrustedSessionOwner(res, route, sessionId, runtime);
    return false;
  };
  const sendSessionWorkspaceConflict = (
    res: Response,
    route: string,
    sessionId: string,
    runtime: Pick<
      WorkspaceRuntime,
      'workspaceCwd' | 'workspaceId' | 'provenance'
    >,
    liveRuntime: Pick<
      WorkspaceRuntime,
      'workspaceCwd' | 'workspaceId' | 'provenance'
    >,
  ): void => {
    sendSessionWorkspaceConflictResponse(
      res,
      route,
      sessionId,
      runtime,
      liveRuntime,
      daemonLog,
    );
  };

  const sendUnsupportedSessionMoveWorkspace = (
    res: Response,
    sessionId: string,
  ): void => {
    res.status(400).json({
      error: 'Sessions of this workspace cannot be moved',
      code: 'unsupported_action',
      sessionId,
    });
  };

  const resolveRuntimeForSessionRestore = async (
    body: Record<string, unknown>,
    res: Response,
    route: string,
    sessionId: string,
    options: { forMove?: boolean } = {},
  ): Promise<
    { runtime: WorkspaceRuntime; workspaceCwd: string } | undefined
  > => {
    const cwd = parseOptionalWorkspaceCwd(body, boundWorkspace, res);
    if (cwd === undefined) return undefined;
    const configuredRoot = deps.liveConversationRootPath
      ? path.resolve(deps.liveConversationRootPath)
      : undefined;
    const requestedConversationRoot =
      'cwd' in body &&
      configuredRoot !== undefined &&
      path.isAbsolute(cwd) &&
      path.resolve(cwd) === configuredRoot;
    if (options.forMove && requestedConversationRoot) {
      sendUnsupportedSessionMoveWorkspace(res, sessionId);
      return undefined;
    }
    const bootstrappedRuntime =
      requestedConversationRoot && deps.ensureConversationRuntime
        ? await deps.ensureConversationRuntime()
        : undefined;
    let key: string;
    try {
      key = await canonicalizeWorkspaceAsync(cwd);
    } catch (err) {
      if ('cwd' in body) {
        logSessionRoutingFailure(route, 'workspace_mismatch', {
          requestedWorkspace: cwd,
        });
        sendWorkspaceMismatch(res, cwd);
        return undefined;
      }
      sendBridgeError(res, err, { route, sessionId });
      return undefined;
    }

    const managedEntry =
      'cwd' in body
        ? workspaceRegistry.getManagedEntryByWorkspaceCwd(key)
        : undefined;
    if (
      bootstrappedRuntime &&
      (!managedEntry?.internal ||
        managedEntry.state !== 'active' ||
        managedEntry.current?.runtime !== bootstrappedRuntime)
    ) {
      sendWorkspaceRuntimeUnavailable(res);
      return undefined;
    }
    if (
      managedEntry?.internal &&
      (managedEntry.state !== 'active' || !managedEntry.current)
    ) {
      sendWorkspaceRuntimeUnavailable(res);
      return undefined;
    }
    const runtime = managedEntry?.internal
      ? managedEntry.current?.runtime
      : workspaceRegistry.resolveWorkspaceCwd('cwd' in body ? key : undefined);
    if (!runtime) {
      // Distinguish permanent absence (no registry entry at all) from the
      // reversible non-active states (entry exists but is draining /
      // transitioning / blocked): only the former is a gone workspace.
      const entry =
        'cwd' in body
          ? workspaceRegistry.getEntryByWorkspaceCwd(key)
          : undefined;
      if ('cwd' in body && !entry) {
        logSessionRoutingFailure(route, 'workspace_not_found', {
          requestedWorkspace: key,
        });
        sendWorkspaceNotFound(res, key);
        return undefined;
      }
      logSessionRoutingFailure(route, 'workspace_mismatch', {
        requestedWorkspace: key,
      });
      sendWorkspaceMismatch(res, key);
      return undefined;
    }
    if (!managedEntry?.internal) {
      setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    }
    if (!runtime.primary && !runtime.trusted) {
      logSessionRoutingFailure(route, 'untrusted_workspace', {
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
      });
      sendUntrustedWorkspaceResponse(res, {
        workspaceCwd: runtime.workspaceCwd,
        workspaceId: runtime.workspaceId,
      });
      return undefined;
    }

    if (!matchesLiveOwner(runtime, sessionId, res, route)) return undefined;
    if (refuseStaleWorkspaceGeneration(body, runtime, res)) return undefined;
    return { runtime, workspaceCwd: runtime.workspaceCwd };
  };

  const matchesLiveOwner = (
    runtime: WorkspaceRuntime,
    sessionId: string,
    res: Response,
    route: string,
  ): boolean => {
    const liveOwner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
    if (liveOwner.kind === 'unavailable') {
      sendWorkspaceRuntimeUnavailable(res);
      return false;
    }
    if (liveOwner.kind === 'ambiguous') {
      sendAmbiguousSessionOwner(res, route, sessionId, liveOwner.runtimes);
      return false;
    }
    if (
      liveOwner.kind === 'found' &&
      liveOwner.runtime.workspaceCwd !== runtime.workspaceCwd
    ) {
      sendSessionWorkspaceConflict(
        res,
        route,
        sessionId,
        runtime,
        liveOwner.runtime,
      );
      return false;
    }
    return true;
  };

  const resolveLiveSessionRuntime = (
    sessionId: string,
    res: Response,
    route: string,
  ): WorkspaceRuntime | undefined =>
    requireSessionRuntime({
      sessionId,
      route,
      res,
      workspaceRegistry,
      daemonLog,
    });

  const sendNonPrimarySessionRouteUnsupported = (
    res: Response,
    route: RestrictedLiveSessionRoute,
    sessionId: string,
    runtime: WorkspaceRuntime,
  ): void => {
    res.status(400).json({
      error: `Route "${route}" is only available for primary workspace sessions.`,
      code: 'non_primary_session_route_not_supported',
      sessionId,
      ...(!isInternalWorkspaceRuntime(runtime)
        ? {
            workspaceId: runtime.workspaceId,
            workspaceCwd: runtime.workspaceCwd,
          }
        : {}),
      route,
    });
  };

  const sendStandaloneActionUnsupported = (
    res: Response,
    route: string,
    sessionId: string,
  ): void => {
    res.status(400).json({
      error: 'This action is not supported in a standalone session.',
      code: 'unsupported_action',
      sessionId,
      route,
    });
  };

  const isStandaloneOwner = (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): boolean =>
    isInternalWorkspaceRuntime(runtime) &&
    isReservedStandaloneSessionSource(
      runtime.bridge.getSessionSummary(sessionId),
    );

  const resolveOwnerSessionRuntime = async (
    sessionId: string,
    res: Response,
    route: string,
  ): Promise<
    { runtime: WorkspaceRuntime; standalone: boolean } | undefined
  > => {
    const runtime = resolveLiveSessionRuntime(sessionId, res, route);
    if (!runtime) return undefined;
    if (!isInternalWorkspaceRuntime(runtime)) {
      return { runtime, standalone: false };
    }
    if (!deps.conversationRuntimeActivity) {
      throw new Error('Conversations runtime activity gate is unavailable.');
    }
    const standalone = await deps.conversationRuntimeActivity.run(async () =>
      isStandaloneOwner(runtime, sessionId),
    );
    return { runtime, standalone };
  };

  const runOwnerRuntimeActivity = <T>(
    runtime: WorkspaceRuntime,
    operation: () => Promise<T>,
  ): Promise<T> => {
    if (!isInternalWorkspaceRuntime(runtime)) return operation();
    if (!deps.conversationRuntimeActivity) {
      throw new Error('Conversations runtime activity gate is unavailable.');
    }
    return deps.conversationRuntimeActivity.run(operation);
  };

  const withOwnerMutableSession = (
    route: string,
    handler: (
      req: Request,
      res: Response,
      sessionId: string,
      runtime: WorkspaceRuntime,
      onPromptAdmitted?: () => void,
    ) => Promise<void> | void,
    options: {
      cwdBound?: 'always' | 'rewind-files' | 'sync-output-language';
      promptAdmission?: boolean;
      rejectStandalone?: boolean;
    } = {},
  ): RequestHandler =>
    // Named so the route-table guard can tell the two owner scopes apart:
    // both return same-arity handlers, so an accidental swap is otherwise
    // invisible to a (method, path, count, mutate) tuple.
    async function ownerMutableHandler(req: Request, res: Response) {
      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      try {
        const owner = await resolveOwnerSessionRuntime(sessionId, res, route);
        if (!owner) return;
        const { runtime, standalone } = owner;
        if (options.rejectStandalone && standalone) {
          sendStandaloneActionUnsupported(res, route, sessionId);
          return;
        }
        const cwdBound =
          options.cwdBound === 'always' ||
          (options.cwdBound === 'rewind-files' &&
            safeBody(req)['rewindFiles'] !== false) ||
          (options.cwdBound === 'sync-output-language' &&
            safeBody(req)['syncOutputLanguage'] === true);
        if (
          runtime.routeFileSystemFactory.sshWorkspace &&
          cwdBound &&
          route !== 'POST /session/:id/continue'
        ) {
          res.status(501).json({
            code: 'ssh_workspace_operation_unsupported',
            error: 'This operation is not supported for SSH workspaces.',
          });
          return;
        }
        if (standalone && (options.promptAdmission || cwdBound)) {
          const service = deps.standaloneSessionService;
          if (!service) {
            throw new Error('Standalone session service is unavailable.');
          }
          if (options.promptAdmission) {
            await service.dispatchPrompt(
              sessionId,
              (ownerRuntime, canonicalSessionId, onPromptAdmitted) =>
                Promise.resolve(
                  handler(
                    req,
                    res,
                    canonicalSessionId,
                    ownerRuntime,
                    onPromptAdmitted,
                  ),
                ),
              true,
            );
          } else {
            await service.continueSession(
              sessionId,
              (ownerRuntime, canonicalSessionId) =>
                Promise.resolve(
                  handler(req, res, canonicalSessionId, ownerRuntime),
                ),
              route === 'POST /session/:id/continue',
            );
          }
          return;
        }
        await runOwnerRuntimeActivity(runtime, () =>
          archiveCoordinator.runSharedMany([sessionId], async () => {
            runtime.generationGuard?.assertOpen();
            await handler(req, res, sessionId, runtime);
          }),
        );
      } catch (err) {
        if (!res.headersSent) {
          sendBridgeError(res, err, { route, sessionId });
        }
      }
    };

  const withOwnerReadSession = (
    route: string,
    handler: (
      req: Request,
      res: Response,
      sessionId: string,
      runtime: WorkspaceRuntime,
    ) => Promise<void> | void,
    options: { cwdBound?: boolean } = {},
  ): RequestHandler =>
    // Named for the same reason as ownerMutableHandler: this scope skips
    // archive coordination and the generation guard, so the guard must be
    // able to see which of the two a route registered.
    async function ownerReadHandler(req: Request, res: Response) {
      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      try {
        const owner = await resolveOwnerSessionRuntime(sessionId, res, route);
        if (!owner) return;
        const { runtime, standalone } = owner;
        if (options.cwdBound && standalone) {
          const service = deps.standaloneSessionService;
          if (!service) {
            throw new Error('Standalone session service is unavailable.');
          }
          await service.continueSession(
            sessionId,
            (ownerRuntime, canonicalSessionId) =>
              Promise.resolve(
                handler(req, res, canonicalSessionId, ownerRuntime),
              ),
          );
          return;
        }
        await runOwnerRuntimeActivity(runtime, () =>
          Promise.resolve(handler(req, res, sessionId, runtime)),
        );
      } catch (err) {
        if (!res.headersSent) {
          sendBridgeError(res, err, { route, sessionId });
        }
      }
    };

  const resolveTranscriptSessionRuntime = async (
    res: Response,
    route: string,
    sessionId: string,
    hasCursor: boolean,
    legacyPrimaryFallback = false,
  ): Promise<WorkspaceRuntime | undefined> => {
    const activeInRuntime = async (
      runtime: WorkspaceRuntime,
      allowActiveConflict = false,
    ): Promise<boolean> => {
      const location = await assertSessionLoadable(
        runtime.workspaceCwd,
        sessionId,
        runtime.sessionRuntimeBaseDir,
        {
          allowActiveConflict,
          worktreeRoot: resolveRuntimeWorktreeRootSetting(runtime),
        },
      );
      if (location !== 'active') return false;
      if (!isInternalWorkspaceRuntime(runtime)) return true;
      const service = createWorkspaceRuntimeSessionService(runtime);
      const session = await readLoadableConversationSession(sessionId, service);
      if (session === undefined) return false;
      // Beyond what the Live-only compatibility adapter admitted, only a
      // top-level explicit standalone session is in scope here: the dedicated
      // standalone surface refuses child sessions, so they stay unreachable
      // from the generic transcript routes.
      if (session.metadata.parentSessionId === undefined) return true;
      return (
        session.kind === 'live' ||
        (session.kind === 'standalone' &&
          session.persistence === 'legacy' &&
          session.parentSource?.persistence === 'legacy')
      );
    };
    const throwMissingActiveTranscript = (): never => {
      if (hasCursor) {
        throw transcriptSnapshotUnavailableError(sessionId);
      }
      throw new SessionNotFoundError(sessionId);
    };
    let loadError: unknown;
    const recordLoadError = (err: unknown): void => {
      if (
        loadError !== undefined &&
        shouldPreserveTranscriptResolutionError(loadError) &&
        shouldPreserveTranscriptResolutionError(err)
      ) {
        // Rare (a session id usually resolves to one workspace): two
        // workspaces each raised a structured error. We keep the later one
        // but log the superseded error so it is not lost silently.
        logSessionRoutingFailure(
          route,
          'transcript_resolution_error_superseded',
          {
            sessionId,
            supersededError:
              loadError instanceof Error ? loadError.name : String(loadError),
            newError: err instanceof Error ? err.name : String(err),
          },
        );
      }
      if (
        loadError === undefined ||
        shouldPreserveTranscriptResolutionError(err)
      ) {
        loadError = err;
      }
    };

    for (const entry of workspaceRegistry.listAllEntries()) {
      const generation = entry.current;
      if (!entry.internal || !generation) continue;
      if (!assertCurrentInternalGeneration(entry, generation, res)) {
        return undefined;
      }
      const runtime = generation.runtime;
      let active: boolean;
      try {
        active = await activeInRuntime(runtime);
      } catch (err) {
        if (!assertCurrentInternalGeneration(entry, generation, res)) {
          return undefined;
        }
        recordLoadError(err);
        continue;
      }
      if (!assertCurrentInternalGeneration(entry, generation, res)) {
        return undefined;
      }
      if (!active) continue;
      const ordinaryCollisions: WorkspaceRuntime[] = [];
      for (const ordinaryRuntime of workspaceRegistry.list()) {
        const ordinaryService =
          createWorkspaceRuntimeSessionService(ordinaryRuntime);
        if (await ordinaryService.sessionExistsInAnyState(sessionId)) {
          ordinaryCollisions.push(ordinaryRuntime);
        }
      }
      if (ordinaryCollisions.length > 0) {
        sendAmbiguousSessionOwner(res, route, sessionId, [
          runtime,
          ...ordinaryCollisions,
        ]);
        return undefined;
      }
      if (!assertTrustedSessionOwner(res, route, sessionId, runtime)) {
        return undefined;
      }
      setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
      return runtime;
    }

    if (legacyPrimaryFallback) {
      const runtime = workspaceRegistry.primary;
      if (loadError === undefined) return runtime;
      try {
        if (await activeInRuntime(runtime, true)) return runtime;
      } catch (err) {
        recordLoadError(err);
      }
      throw loadError;
    }

    const liveOwner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
    if (liveOwner.kind === 'unavailable') {
      sendWorkspaceRuntimeUnavailable(res);
      return undefined;
    }
    if (liveOwner.kind === 'ambiguous') {
      sendAmbiguousSessionOwner(res, route, sessionId, liveOwner.runtimes);
      return undefined;
    }
    if (liveOwner.kind === 'found') {
      const internalEntry = isInternalWorkspaceRuntime(liveOwner.runtime)
        ? workspaceRegistry.getManagedEntryByWorkspaceCwd(
            liveOwner.runtime.workspaceCwd,
          )
        : undefined;
      const internalGeneration = internalEntry?.current;
      if (
        isInternalWorkspaceRuntime(liveOwner.runtime) &&
        (!internalEntry?.internal ||
          !internalGeneration ||
          internalGeneration.runtime !== liveOwner.runtime)
      ) {
        sendWorkspaceRuntimeUnavailable(res);
        return undefined;
      }
      if (
        internalEntry &&
        internalGeneration &&
        !assertCurrentInternalGeneration(internalEntry, internalGeneration, res)
      ) {
        return undefined;
      }
      if (
        !assertTrustedSessionOwner(res, route, sessionId, liveOwner.runtime)
      ) {
        return undefined;
      }
      let active = false;
      try {
        active = await activeInRuntime(liveOwner.runtime, true);
      } catch (err) {
        recordLoadError(err);
      }
      if (
        internalEntry &&
        internalGeneration &&
        !assertCurrentInternalGeneration(internalEntry, internalGeneration, res)
      ) {
        return undefined;
      }
      if (active) {
        if (isInternalWorkspaceRuntime(liveOwner.runtime)) {
          const ordinaryCollisions: WorkspaceRuntime[] = [];
          for (const ordinaryRuntime of workspaceRegistry.list()) {
            const ordinaryService =
              createWorkspaceRuntimeSessionService(ordinaryRuntime);
            if (await ordinaryService.sessionExistsInAnyState(sessionId)) {
              ordinaryCollisions.push(ordinaryRuntime);
            }
          }
          if (
            internalEntry &&
            internalGeneration &&
            !assertCurrentInternalGeneration(
              internalEntry,
              internalGeneration,
              res,
            )
          ) {
            return undefined;
          }
          if (ordinaryCollisions.length > 0) {
            sendAmbiguousSessionOwner(res, route, sessionId, [
              liveOwner.runtime,
              ...ordinaryCollisions,
            ]);
            return undefined;
          }
        }
        setDaemonTelemetryWorkspace(res, liveOwner.runtime.workspaceCwd);
        return liveOwner.runtime;
      }
      if (loadError !== undefined) throw loadError;
      return throwMissingActiveTranscript();
    }

    if (workspaceRegistry.listEntries().length === 1) {
      const runtime = requirePrimarySessionRuntime(workspaceRegistry, res);
      if (!runtime) return undefined;
      try {
        if (await activeInRuntime(runtime, true)) {
          return runtime;
        }
      } catch (err) {
        recordLoadError(err);
      }
      if (loadError !== undefined) throw loadError;
      return throwMissingActiveTranscript();
    }

    const activeRuntimes: WorkspaceRuntime[] = [];
    for (const runtime of workspaceRegistry.list()) {
      try {
        if (await activeInRuntime(runtime)) {
          activeRuntimes.push(runtime);
        }
      } catch (err) {
        recordLoadError(err);
      }
    }
    if (activeRuntimes.length === 1) {
      const runtime = activeRuntimes[0]!;
      setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
      if (!assertTrustedSessionOwner(res, route, sessionId, runtime)) {
        return undefined;
      }
      return runtime;
    }
    if (activeRuntimes.length > 1) {
      sendAmbiguousSessionOwner(res, route, sessionId, activeRuntimes);
      return undefined;
    }
    if (loadError !== undefined) {
      if (shouldPreserveTranscriptResolutionError(loadError)) {
        throw loadError;
      }
      const runtimes = workspaceRegistry.list();
      const firstError =
        loadError instanceof Error ? loadError.message : String(loadError);
      daemonLog?.warn('transcript session resolution failed', {
        route,
        sessionId,
        workspaceCount: runtimes.length,
        error: firstError,
      });
      throw new Error(
        `Transcript session resolution failed across ${runtimes.length} workspace(s)`,
      );
    }
    return throwMissingActiveTranscript();
  };

  const resolveSubagentSessionRuntime: ResolveSubagentSessionRuntime = async (
    res,
    route,
    parentSessionId,
  ) => {
    const owner = workspaceRegistry.resolveLiveSessionOwner(parentSessionId);
    if (owner.kind !== 'not_found') {
      return requireSessionRuntime({
        sessionId: parentSessionId,
        route,
        res,
        workspaceRegistry,
        daemonLog,
      });
    }
    try {
      return await resolveTranscriptSessionRuntime(
        res,
        route,
        parentSessionId,
        false,
      );
    } catch (error) {
      if (
        error instanceof SessionNotFoundError &&
        error.code === 'session_not_found' &&
        (workspaceRegistry.primaryEntry.state !== 'active' ||
          !workspaceRegistry.primaryEntry.current)
      ) {
        logSessionRoutingFailure(route, 'workspace_runtime_unavailable', {
          sessionId: parentSessionId,
        });
        return requirePrimarySessionRuntime(workspaceRegistry, res);
      }
      throw error;
    }
  };

  const resolveSessionAnyStateRuntime = async (
    res: Response,
    route: string,
    sessionId: string,
    ignoreCase = false,
  ): Promise<WorkspaceRuntime | undefined> => {
    const owner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
    if (owner.kind === 'unavailable') {
      sendWorkspaceRuntimeUnavailable(res);
      return undefined;
    }
    if (owner.kind === 'ambiguous') {
      sendAmbiguousSessionOwner(res, route, sessionId, owner.runtimes);
      return undefined;
    }
    const matches = new Set<WorkspaceRuntime>();
    if (owner.kind === 'found') matches.add(owner.runtime);
    for (const entry of workspaceRegistry.listAllEntries()) {
      const generation = entry.current;
      if (!entry.internal || !generation) continue;
      if (!assertCurrentInternalGeneration(entry, generation, res)) {
        return undefined;
      }
      const runtime = generation.runtime;
      const service = createWorkspaceRuntimeSessionService(runtime);
      const matchedId = await sessionMatchesAnyState(
        service,
        sessionId,
        ignoreCase,
      );
      if (!assertCurrentInternalGeneration(entry, generation, res)) {
        return undefined;
      }
      if (!matchedId) continue;
      const metadata = await readLoadableLiveConversationMetadata(
        matchedId,
        service,
      );
      if (!assertCurrentInternalGeneration(entry, generation, res)) {
        return undefined;
      }
      if (metadata === undefined) continue;
      matches.add(runtime);
    }
    if (owner.kind !== 'found' || isInternalWorkspaceRuntime(owner.runtime)) {
      for (const runtime of workspaceRegistry.list()) {
        const service = createWorkspaceRuntimeSessionService(runtime);
        if (await sessionMatchesAnyState(service, sessionId, ignoreCase)) {
          matches.add(runtime);
        }
      }
    }
    if (matches.size > 1) {
      sendAmbiguousSessionOwner(res, route, sessionId, [...matches]);
      return undefined;
    }
    const runtime = [...matches][0];
    if (!runtime) {
      res.status(404).json({
        error: `No session with id "${sessionId}"`,
        code: 'session_not_found',
        sessionId,
      });
      return undefined;
    }
    if (!assertTrustedSessionOwner(res, route, sessionId, runtime)) {
      return undefined;
    }
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    return runtime;
  };

  const resolveSessionBatchRuntime = async (
    req: Request | undefined,
    res: Response,
    route: string,
    sessionIds: readonly string[],
  ): Promise<WorkspaceRuntime | undefined> => {
    if (req) {
      return resolveQualifiedSessionRuntime(
        req,
        res,
        route,
        sessionIds,
        'any',
        { lifecycleMaintenance: true },
      );
    }

    let internalRuntime: WorkspaceRuntime | undefined;
    let hasInternalSession = false;
    let hasOrdinaryLiveSession = false;
    const findOrdinarySessions = async (
      sessionId: string,
    ): Promise<Set<WorkspaceRuntime> | undefined> => {
      const runtimes = new Set<WorkspaceRuntime>();
      for (const entry of workspaceRegistry.listAllEntries()) {
        const generation = entry.current;
        if (entry.internal || !generation) continue;
        if (
          entry.state !== 'active' ||
          entry.current !== generation ||
          generation.guard.closed
        ) {
          sendWorkspaceRuntimeUnavailable(res);
          return undefined;
        }
        generation.guard.assertOpen();
        const exists = await hasLifecycleStorageEvidence(
          createWorkspaceRuntimeSessionService(generation.runtime),
          sessionId,
        );
        if (
          entry.state !== 'active' ||
          entry.current !== generation ||
          generation.guard.closed
        ) {
          sendWorkspaceRuntimeUnavailable(res);
          return undefined;
        }
        if (!exists) continue;
        generation.guard.assertOpen();
        runtimes.add(generation.runtime);
      }
      return runtimes;
    };
    const sendBatchWorkspaceConflict = (): void => {
      res.status(409).json({
        error: 'All sessions in this operation must share one workspace.',
        code: 'session_workspace_conflict',
      });
    };
    for (const sessionId of sessionIds) {
      const candidates = new Set<WorkspaceRuntime>();
      const ordinaryLiveCandidates = new Set<WorkspaceRuntime>();
      const owner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
      if (owner.kind === 'unavailable') {
        sendWorkspaceRuntimeUnavailable(res);
        return undefined;
      }
      if (owner.kind === 'found') {
        if (isInternalWorkspaceRuntime(owner.runtime)) {
          candidates.add(owner.runtime);
        } else {
          ordinaryLiveCandidates.add(owner.runtime);
          hasOrdinaryLiveSession = true;
        }
      }
      if (owner.kind === 'ambiguous') {
        for (const runtime of owner.runtimes) {
          if (isInternalWorkspaceRuntime(runtime)) {
            candidates.add(runtime);
          } else {
            ordinaryLiveCandidates.add(runtime);
            hasOrdinaryLiveSession = true;
          }
        }
      }
      for (const entry of workspaceRegistry.listAllEntries()) {
        const generation = entry.current;
        if (!entry.internal || !generation) continue;
        if (!assertCurrentInternalGeneration(entry, generation, res)) {
          return undefined;
        }
        const runtime = generation.runtime;
        const service = createWorkspaceRuntimeSessionService(runtime);
        const exists = await hasLifecycleStorageEvidence(service, sessionId);
        if (!assertCurrentInternalGeneration(entry, generation, res)) {
          return undefined;
        }
        if (!exists) continue;
        candidates.add(runtime);
      }
      if (candidates.size > 0 || hasInternalSession) {
        if (hasOrdinaryLiveSession && ordinaryLiveCandidates.size === 0) {
          sendBatchWorkspaceConflict();
          return undefined;
        }
        for (const runtime of ordinaryLiveCandidates) {
          candidates.add(runtime);
        }
        const ordinarySessions = await findOrdinarySessions(sessionId);
        if (!ordinarySessions) return undefined;
        for (const runtime of ordinarySessions) {
          candidates.add(runtime);
        }
      }
      if (candidates.size === 0) {
        if (hasInternalSession) {
          const ordinarySessions = await findOrdinarySessions(sessionId);
          if (!ordinarySessions) return undefined;
          if (ordinarySessions.size > 0) {
            sendBatchWorkspaceConflict();
            return undefined;
          }
          throw new SessionNotFoundError(sessionId);
        }
        continue;
      }
      if (candidates.size !== 1) {
        sendAmbiguousSessionOwner(res, route, sessionId, [...candidates]);
        return undefined;
      }
      const candidate = [...candidates][0]!;
      if (internalRuntime && internalRuntime !== candidate) {
        sendBatchWorkspaceConflict();
        return undefined;
      }
      internalRuntime = candidate;
      hasInternalSession = true;
    }
    if (!internalRuntime) {
      const runtime = workspaceRegistry.primary;
      setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
      return runtime;
    }

    for (const sessionId of sessionIds) {
      const service = createWorkspaceRuntimeSessionService(internalRuntime);
      if (!(await hasLifecycleStorageEvidence(service, sessionId))) {
        const ordinarySessions = await findOrdinarySessions(sessionId);
        if (!ordinarySessions) return undefined;
        if (ordinarySessions.size > 0) {
          sendBatchWorkspaceConflict();
          return undefined;
        }
        throw new SessionNotFoundError(sessionId);
      }
    }
    const internalEntry = workspaceRegistry.getManagedEntryByWorkspaceCwd(
      internalRuntime.workspaceCwd,
    );
    const generation = internalEntry?.current;
    if (
      !internalEntry?.internal ||
      !generation ||
      generation.runtime !== internalRuntime ||
      !assertCurrentInternalGeneration(internalEntry, generation, res)
    ) {
      if (!res.headersSent) sendWorkspaceRuntimeUnavailable(res);
      return undefined;
    }
    if (
      !assertTrustedSessionOwner(
        res,
        route,
        sessionIds[0] ?? '',
        internalRuntime,
      )
    ) {
      return undefined;
    }
    setDaemonTelemetryWorkspace(res, internalRuntime.workspaceCwd);
    return internalRuntime;
  };

  const parseSessionIdsBody = (
    req: Request,
    res: Response,
  ): string[] | undefined => {
    const body = safeBody(req);
    const sessionIds: unknown = body['sessionIds'];
    if (
      !Array.isArray(sessionIds) ||
      sessionIds.length === 0 ||
      sessionIds.length > 100 ||
      !sessionIds.every((id) => typeof id === 'string')
    ) {
      res.status(400).json({
        error: '`sessionIds` must be a non-empty string array (max 100)',
        code: 'invalid_request',
      });
      return undefined;
    }
    return [
      ...new Set((sessionIds as string[]).map(normalizeSessionIdForLookup)),
    ];
  };

  const parseResolveConflicts = (
    req: Request,
    res: Response,
  ): boolean | undefined => {
    const value: unknown = safeBody(req)['resolveConflicts'];
    if (value === undefined) return false;
    if (typeof value === 'boolean') return value;
    res.status(400).json({
      error: '`resolveConflicts` must be a boolean',
      code: 'invalid_request',
    });
    return undefined;
  };

  const parseOptionalBooleanBody = (
    req: Request,
    res: Response,
    field: 'requireIdle' | 'includeChildren',
  ): boolean | undefined => {
    const value: unknown = safeBody(req)[field];
    if (value === undefined) return false;
    if (typeof value === 'boolean') return value;
    res.status(400).json({
      error: `\`${field}\` must be a boolean`,
      code: 'invalid_request',
    });
    return undefined;
  };

  const parseRequireIdle = (req: Request, res: Response): boolean | undefined =>
    parseOptionalBooleanBody(req, res, 'requireIdle');

  const parseIncludeChildren = (
    req: Request,
    res: Response,
  ): boolean | undefined =>
    parseOptionalBooleanBody(req, res, 'includeChildren');

  const serializeSessionErrors = (
    errors: Array<{ sessionId: string; error: unknown }>,
    redactDetails = false,
  ): Array<{ sessionId: string; error: string }> =>
    errors.map((e) => ({
      sessionId: e.sessionId,
      error:
        redactDetails && !(e.error instanceof SessionConflictError)
          ? 'Session operation failed.'
          : e.error instanceof Error
            ? e.error.message
            : String(e.error),
    }));

  const runResolvedSessionBatch = async <T>(params: {
    req: Request | undefined;
    res: Response;
    route: string;
    sessionIds: string[];
    run: (
      runtime: WorkspaceRuntime,
      coordinatorLockHeld: boolean,
    ) => Promise<T>;
  }): Promise<{ result: T; internal: boolean } | undefined> => {
    const { req, res, route, sessionIds, run } = params;
    const runtime = await resolveSessionBatchRuntime(
      req,
      res,
      route,
      sessionIds,
    );
    if (!runtime) return undefined;
    if (!isInternalWorkspaceRuntime(runtime)) {
      return { result: await run(runtime, false), internal: false };
    }
    return archiveCoordinator.runExclusiveMany(sessionIds, async () => {
      const verifiedRuntime = await resolveSessionBatchRuntime(
        req,
        res,
        route,
        sessionIds,
      );
      if (!verifiedRuntime) return undefined;
      if (verifiedRuntime !== runtime) {
        sendWorkspaceRuntimeUnavailable(res);
        return undefined;
      }
      return {
        result: await run(verifiedRuntime, true),
        internal: isInternalWorkspaceRuntime(verifiedRuntime),
      };
    });
  };

  const deleteSessions = (
    req: Request | undefined,
    res: Response,
    route: string,
    sessionIds: string[],
    requireIdle = false,
    includeChildren = false,
  ) => {
    const run = async (
      runtime: WorkspaceRuntime,
      coordinatorLockHeld: boolean,
    ) => {
      const assertCanMutate = captureRuntimeGenerationAssertion(runtime);
      assertCanMutate?.();
      const service = createWorkspaceRuntimeSessionService(runtime, {
        onWarning: logSessionArchiveWarning,
      });
      const result = await runWithSessionListInvalidation(
        runtime,
        ['active', 'archived'],
        () =>
          runWithWorkspaceRuntimeStorage(runtime, () =>
            deleteDaemonSessions({
              sessionIds,
              service,
              bridge: runtime.bridge,
              coordinator: archiveCoordinator,
              coordinatorLockHeld,
              requireIdle,
              includeChildren,
              isProtectedLiveSession: deps.isLiveSessionActive,
              assertCanMutate,
              runtimeWorkspaceCwd: runtime.workspaceCwd,
              isClaimWorkspaceActive: (cwd) =>
                workspaceRegistry.getByWorkspaceCwd(cwd) !== undefined,
              workspaceRegistry,
              onError: ({ phase, sessionId, error }) => {
                writeStderrLine(
                  `qwen serve: ${phase}Session failed for ${safeLogValue(sessionId)}: ${safeLogValue(error)}`,
                );
              },
            }),
          ),
      );
      assertCanMutate?.();
      return result;
    };
    return runResolvedSessionBatch({ req, res, route, sessionIds, run });
  };

  const archiveSessions = async (
    req: Request | undefined,
    res: Response,
    route: string,
    sessionIds: string[],
    resolveConflicts = false,
    requireIdle = false,
  ) => {
    const history =
      req && (await deps.resolveHistory?.(req.params['workspace'] ?? '', res));
    if (history === null) return undefined;
    if (history) {
      return archiveHistorySessions(history, sessionIds, deps);
    }
    const run = async (
      runtime: WorkspaceRuntime,
      coordinatorLockHeld: boolean,
    ) => {
      const assertCanMutate = captureRuntimeGenerationAssertion(runtime);
      assertCanMutate?.();
      const service = createWorkspaceRuntimeSessionService(runtime, {
        onWarning: logSessionArchiveWarning,
      });
      const result = await runWithSessionListInvalidation(
        runtime,
        ['active', 'archived'],
        () =>
          runWithWorkspaceRuntimeStorage(runtime, () =>
            archiveDaemonSessions({
              sessionIds,
              service,
              bridge: runtime.bridge,
              coordinator: archiveCoordinator,
              coordinatorLockHeld,
              resolveConflicts,
              requireIdle,
              isProtectedLiveSession: deps.isLiveSessionActive,
              assertCanMutate,
            }),
          ),
      );
      assertCanMutate?.();
      return result;
    };
    return runResolvedSessionBatch({ req, res, route, sessionIds, run });
  };

  const unarchiveSessions = async (
    req: Request | undefined,
    res: Response,
    route: string,
    sessionIds: string[],
    resolveConflicts = false,
  ) => {
    const history =
      req && (await deps.resolveHistory?.(req.params['workspace'] ?? '', res));
    if (history === null) return undefined;
    if (history) {
      return unarchiveHistorySessions(history, sessionIds, deps);
    }
    const run = async (
      runtime: WorkspaceRuntime,
      coordinatorLockHeld: boolean,
    ) => {
      const assertCanMutate = captureRuntimeGenerationAssertion(runtime);
      assertCanMutate?.();
      const service = createWorkspaceRuntimeSessionService(runtime, {
        onWarning: logSessionArchiveWarning,
      });
      const result = await runWithSessionListInvalidation(
        runtime,
        ['active', 'archived'],
        () =>
          runWithWorkspaceRuntimeStorage(runtime, () =>
            unarchiveDaemonSessions({
              sessionIds,
              service,
              coordinator: archiveCoordinator,
              coordinatorLockHeld,
              resolveConflicts,
              assertCanMutate,
            }),
          ),
      );
      assertCanMutate?.();
      return result;
    };
    return runResolvedSessionBatch({ req, res, route, sessionIds, run });
  };

  const withRestrictedMutableSession = (
    route: string,
    handler: (
      req: Request,
      res: Response,
      sessionId: string,
      runtime: WorkspaceRuntime,
    ) => Promise<void> | void,
    options: { cwdBound?: boolean; rejectStandalone?: boolean } = {},
  ): RequestHandler => {
    if (!isPrimaryOrInternalLiveSessionRoute(route)) {
      throw new Error(`Unregistered restricted session route: ${route}`);
    }
    return async (req, res) => {
      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      try {
        const owner = await resolveOwnerSessionRuntime(sessionId, res, route);
        if (!owner) return;
        const { runtime, standalone } = owner;
        if (options.rejectStandalone && standalone) {
          sendStandaloneActionUnsupported(res, route, sessionId);
          return;
        }
        if (!runtime.primary && !isInternalWorkspaceRuntime(runtime)) {
          logSessionRoutingFailure(
            route,
            'non_primary_session_route_not_supported',
            {
              sessionId,
              workspaceId: runtime.workspaceId,
              workspaceCwd: runtime.workspaceCwd,
            },
          );
          sendNonPrimarySessionRouteUnsupported(res, route, sessionId, runtime);
          return;
        }
        if (options.cwdBound && standalone) {
          const service = deps.standaloneSessionService;
          if (!service) {
            throw new Error('Standalone session service is unavailable.');
          }
          await service.continueSession(
            sessionId,
            (ownerRuntime, canonicalSessionId) =>
              Promise.resolve(
                handler(req, res, canonicalSessionId, ownerRuntime),
              ),
          );
          return;
        }
        await runOwnerRuntimeActivity(runtime, () =>
          archiveCoordinator.runSharedMany([sessionId], async () => {
            runtime.generationGuard?.assertOpen();
            await handler(req, res, sessionId, runtime);
          }),
        );
      } catch (err) {
        if (!res.headersSent) {
          sendBridgeError(res, err, { route, sessionId });
        }
      }
    };
  };

  app.post('/session', mutate(), async (req, res) => {
    const body = safeBody(req);
    const resolvedRuntime = await resolveRuntimeForSessionCreation(body, res);
    if (resolvedRuntime === undefined) return;
    const { runtime, workspaceCwd } = resolvedRuntime;
    if (deps.executionSandbox) {
      const sandboxError = getServeSandboxSessionRequestError(body);
      if (sandboxError) {
        res.status(400).json({
          error: sandboxError,
          code: 'unsupported_operation',
        });
        return;
      }
    }
    if (
      runtime.routeFileSystemFactory.sshWorkspace &&
      (body['branch'] != null || body['worktree'] != null)
    ) {
      res.status(501).json({
        code: 'ssh_workspace_operation_unsupported',
        error:
          'Create branches and worktrees through the remote agent or SSH terminal.',
      });
      return;
    }
    if (runtime.provenance === 'live-conversation') {
      res.status(400).json({
        error:
          'Sessions in the Conversations workspace can only be created by Live Voice.',
        code: 'live_session_creation_reserved',
      });
      return;
    }
    const assertRuntimeGenerationOpen =
      captureRuntimeGenerationAssertion(runtime);
    let startupConfig;
    try {
      startupConfig = parseSessionStartupConfig(body['startupConfig'], body);
    } catch (error) {
      sendBridgeError(res, error, { route: 'POST /session' });
      return;
    }
    const callerReasoningEffort = startupConfig?.reasoningEffort;
    const persistReasoningPreference = parseOptionalPersistReasoningPreference(
      body,
      runtime,
      res,
    );
    if (persistReasoningPreference === null) return;
    let modelServiceId =
      typeof body['modelServiceId'] === 'string'
        ? (body['modelServiceId'] as string)
        : undefined;
    const explicitModelServiceId = modelServiceId?.trim()
      ? modelServiceId
      : undefined;
    if (!explicitModelServiceId) modelServiceId = undefined;
    // Per-request `sessionScope` override. Validate at the route
    // boundary so a 400 surfaces before touching the bridge.
    const rawSessionScope = body['sessionScope'];
    let sessionScope: 'single' | 'thread' | undefined;
    if (rawSessionScope !== undefined) {
      if (rawSessionScope !== 'single' && rawSessionScope !== 'thread') {
        res.status(400).json({
          error: '`sessionScope` must be "single" or "thread" when provided',
          code: 'invalid_session_scope',
        });
        return;
      }
      sessionScope = rawSessionScope;
    }
    const approvalMode = parseOptionalApprovalMode(body, res);
    if (approvalMode === null) return;
    const planMode = parseOptionalPlanMode(
      body,
      approvalMode,
      sessionScope,
      res,
    );
    if (planMode === null) return;
    const automaticMemory = parseOptionalAutomaticMemory(
      body,
      sessionScope,
      res,
    );
    if (automaticMemory === null) return;
    const source = parseRequestedSessionSource(body, res);
    if (source === null) return;
    const initialDisplayName = parseOptionalSessionDisplayName(body, res);
    if (initialDisplayName === null) return;
    const clientId = parseClientIdHeader(req, res);
    if (clientId === null) return;
    const wd = cwdInit.parseInitialWorkingDir(body, workspaceCwd, runtime, res);
    if (wd === null) return;
    if (wd) sessionScope = 'thread';

    const parsedSessionId = parseCallerSuppliedSessionId(body['sessionId']);
    if (parsedSessionId.kind === 'invalid') {
      res.status(400).json({
        error:
          '`sessionId` must be an RFC UUID v1-v5 (e.g. "550e8400-e29b-41d4-a716-446655440000")',
        code: 'invalid_session_id',
      });
      return;
    }
    const requestedSessionId =
      parsedSessionId.kind === 'valid' ? parsedSessionId.sessionId : undefined;
    let sessionIdReservation: RequestedSessionIdReservation | undefined;
    if (requestedSessionId !== undefined) {
      try {
        sessionIdReservation = await requestedSessionIdAdmission.reserveCreate(
          requestedSessionId,
          {
            bridge: runtime.bridge,
            workspaceCwd,
            workspaceId: runtime.workspaceId,
          },
        );
      } catch (error) {
        if (error instanceof RequestedSessionIdAdmissionError) {
          sendRequestedSessionIdAdmissionError(res, error, 'POST /session');
          return;
        }
        throw error;
      }
    }

    let branchMeta:
      | { name: string; baseBranch: string; baseCommit?: string }
      | undefined;
    let branchBaseCommit: string | undefined;
    let worktreeMeta:
      | {
          slug: string;
          path: string;
          branch: string;
          baseCommit?: string;
          baseBranch?: string;
        }
      | undefined;
    let checkoutDecision: string | undefined;
    let originalBranch: string | undefined;
    let originalHeadCommit: string | undefined;
    let worktreeBaseCommit: string | undefined;
    let worktreeRootParsed: ParsedWorktreeRoot | undefined;
    let worktreeAllowedRoots: string[] | undefined;
    let worktreeCarriedEntries: WorktreeSession['carriedEntries'];
    let worktreeDurablyAttached = false;
    let spawnAttempted = false;
    let spawnCompleted = false;
    let coldPreheatHandle: wtInit.ColdWorktreePreheatHandle | undefined;
    const failedSpawnTeardowns: Array<Promise<boolean>> = [];
    const logSetupFailure = (message: string, error: unknown) =>
      daemonLog?.warn(message, {
        route: 'POST /session',
        workspaceCwd,
        error: errorMessage(error),
      });
    const removeCreatedWorktree = (meta: { slug: string; branch: string }) =>
      new GitWorktreeService(workspaceCwd, {
        worktreeRoot: worktreeRootParsed?.normalized,
      }).removeUserWorktree(meta.slug, {
        deleteBranch: true,
        baseCommit: worktreeBaseCommit,
        ...(meta.branch ? { branchName: meta.branch } : {}),
      });
    const deleteCreatedSession = (sessionId: string) =>
      runWithWorkspaceRuntimeStorage(runtime, () =>
        deleteDaemonSessionIfOrphan({
          sessionId,
          service: createWorkspaceRuntimeSessionService(runtime),
          bridge: runtime.bridge,
          coordinator: archiveCoordinator,
          runtimeWorkspaceCwd: workspaceCwd,
        }),
      );
    const rollbackBranch = () =>
      branchMeta
        ? rollbackBranchCreation(
            workspaceCwd,
            branchMeta,
            branchBaseCommit,
            daemonLog,
          )
        : Promise.resolve();

    try {
      // ── Branch creation ────────────────────────────────────────────
      // When `branch` is present, create and checkout a new git branch
      // before spawning. The session runs in the same working directory
      // but on the new branch. Mutually exclusive with `worktree`.
      // Caller-supplied IDs perform an asynchronous persistence scan before
      // this block. Re-check the captured runtime before any branch, worktree,
      // or bridge side effect in case its generation changed during the scan.
      assertRuntimeGenerationOpen?.();
      const modelPolicyEnv = runtime.env?.effectiveEnv;
      if (
        !startupConfig &&
        !explicitModelServiceId &&
        createsThreadSession(sessionScope, body, requestedSessionId) &&
        isWebShellSessionSource(source.sourceType) &&
        !runtime.routeFileSystemFactory.sshWorkspace &&
        modelPolicyEnv
      ) {
        startupConfig = await resolveSessionModelPolicy(
          workspaceCwd,
          modelPolicyEnv,
          undefined,
          { workspaceTrusted: runtime.trusted },
        );
        if (startupConfig) modelServiceId = undefined;
        assertRuntimeGenerationOpen?.();
      }
      const rawBranch = body['branch'];
      if (rawBranch !== undefined && rawBranch !== null) {
        if (body['worktree'] !== undefined && body['worktree'] !== null) {
          res.status(400).json({
            error: '`branch` and `worktree` are mutually exclusive',
            code: 'branch_and_worktree_conflict',
          });
          return;
        }
        if (typeof rawBranch !== 'object' || Array.isArray(rawBranch)) {
          res.status(400).json({
            error:
              '`branch` must be an object (e.g. `{"name":"feat/my-feature"}`)',
            code: 'invalid_branch',
          });
          return;
        }
        const branchReq = rawBranch as Record<string, unknown>;
        const branchName = branchReq['name'];
        if (typeof branchName !== 'string' || branchName.length === 0) {
          res.status(400).json({
            error: '`branch.name` must be a non-empty string',
            code: 'branch_invalid_name',
          });
          return;
        }
        // Validate git branch name characters and reserved names.
        if (!isValidGitBranchName(branchName)) {
          res.status(400).json({
            error: `Invalid branch name: ${branchName}`,
            code: 'branch_invalid_name',
          });
          return;
        }
        // Reject when another branch session is already active for this
        // workspace — concurrent branch sessions conflict on HEAD. Runs after
        // shape/name validation so a malformed body gets 400, not 409.
        const existingBranchSession = activeBranchSessions.get(workspaceCwd);
        if (existingBranchSession) {
          try {
            // Throws if the session is gone, letting us clean up the stale entry.
            runtime.bridge.getSessionSummary(existingBranchSession);
            res.status(409).json({
              error: 'A branch session is already active for this workspace',
              code: 'branch_session_conflict',
              existingSessionId: existingBranchSession,
            });
            return;
          } catch {
            activeBranchSessions.delete(workspaceCwd);
          }
        }
        // Reject when any other live (client-attached) non-worktree session
        // already runs in this workspace. `git checkout -b` moves the shared
        // HEAD, so a concurrent current-branch session with a clean tree would
        // be silently relocated onto the new branch and commit to the wrong
        // ref. Worktree sessions are exempt (they run in their own cwd). Scoped
        // to sessions with an attached client so a detached session left behind
        // by a "new chat" does not block a fresh branch session.
        const sharedCheckoutSession = runtime.bridge
          .listWorkspaceSessions(workspaceCwd)
          .find(
            (session) =>
              session.sourceType !== AGENT_HOST_SESSION_SOURCE_TYPE &&
              // Mesh agent bodies hold no user edits and are driven by the
              // daemon, not by a person at a checkout — they must not block
              // branch creation in the workspace they happen to share.
              session.sourceType !== AGENT_SESSION_SOURCE_TYPE &&
              !session.worktree &&
              session.clientCount > 0,
          );
        if (sharedCheckoutSession) {
          res.status(409).json({
            error:
              'Another session is already active in this workspace; creating a branch would move its shared checkout',
            code: 'branch_session_conflict',
            existingSessionId: sharedCheckoutSession.sessionId,
          });
          return;
        }
        let wtService: GitWorktreeService;
        try {
          wtService = new GitWorktreeService(workspaceCwd);
        } catch (error) {
          logSetupFailure('branch service initialization failed', error);
          res.status(500).json({
            error: 'Failed to initialize git service',
            code: 'branch_init_failed',
          });
          return;
        }
        if (!(await wtService.isGitRepository())) {
          res.status(400).json({
            error: 'Branch creation requires a git repository',
            code: 'branch_not_git_repo',
          });
          return;
        }
        // Check the branch doesn't already exist.
        if (await branchExists(workspaceCwd, branchName)) {
          res.status(409).json({
            error: `Branch "${branchName}" already exists`,
            code: 'branch_already_exists',
          });
          return;
        }
        // Gate on a dirty tree as surprise-prevention: `git checkout -b` carries
        // uncommitted tracked changes onto the new branch, which would silently
        // mix the user's WIP with a fresh branch. Untracked files are excluded
        // (`--untracked-files=no`) because they survive any checkout unchanged.
        let dirty: boolean;
        try {
          dirty = await isDirtyTree(workspaceCwd);
        } catch (error) {
          logSetupFailure('branch status check failed', error);
          res.status(500).json({
            error: 'Failed to check working tree status',
            code: 'branch_status_failed',
          });
          return;
        }
        if (dirty) {
          res.status(409).json({
            error: 'Uncommitted changes detected. Commit or stash first.',
            code: 'branch_dirty_tree',
          });
          return;
        }
        const baseCommit = await getHeadCommit(workspaceCwd);
        const baseBranch = await wtService
          .getCurrentBranch()
          .catch(() => 'HEAD');
        // Reserve the workspace before mutating HEAD. The conflict guard above
        // runs before several awaits (rev-parse, status, checkout), so two
        // concurrent `POST /session { branch }` can both pass it and race on
        // `git checkout -b`. This synchronous check-and-add (no await between)
        // serializes the checkout; every exit path below clears the reservation
        // (transferred to `activeBranchSessions` on success). Re-check
        // `activeBranchSessions` here too: a request that passed the early guard
        // before a concurrent request registered can still be in flight while
        // the first request has already completed and populated the map.
        if (
          inFlightBranchWorkspaces.has(workspaceCwd) ||
          activeBranchSessions.has(workspaceCwd)
        ) {
          res.status(409).json({
            error:
              'A branch session is already being created for this workspace',
            code: 'branch_session_conflict',
          });
          return;
        }
        assertRuntimeGenerationOpen?.();
        // This request must allocate a fresh child. Avoid mutating git only
        // to roll it back when overload admission is closed.
        const load = getLoadAdmissionSnapshot?.();
        if (load?.overloaded) {
          throw new SystemOverloadedError(
            load.reason ?? 'cpu_load',
            load.loadRatio,
            load.eventLoopLagP99Ms,
          );
        }
        inFlightBranchWorkspaces.add(workspaceCwd);
        try {
          await createBranch(workspaceCwd, branchName);
        } catch (checkoutErr) {
          // `git checkout -b` can reject AFTER git already created the ref and
          // moved HEAD — a failing post-checkout hook or a timeout past the ref
          // update both leave the workspace on the new branch while the command
          // exits nonzero. Roll back transactionally (restore the base ref, then
          // delete the partial branch) so the shared workspace is never silently
          // left on the new branch; when nothing was created the rollback is a
          // harmless no-op. Log the full git error but return a generic detail —
          // git stderr can embed the absolute workspace path, which must not
          // reach the caller in the 500 body.
          daemonLog?.warn('branch checkout failed', {
            error:
              checkoutErr instanceof Error
                ? checkoutErr.message
                : String(checkoutErr),
          });
          await rollbackBranchCreation(
            workspaceCwd,
            { name: branchName, baseBranch },
            baseCommit,
            daemonLog,
          );
          res.status(500).json({
            error: 'Failed to create branch',
            code: 'branch_checkout_failed',
          });
          return;
        }
        branchMeta = { name: branchName, baseBranch, baseCommit };
        branchBaseCommit = baseCommit;
        sessionScope = 'thread';
      }

      // ── Worktree isolation ──────────────────────────────────────────
      // When `worktree` is present, create a git worktree before spawning
      // and relocate the session into it immediately after. The workspace
      // runtime resolution still uses the main workspace cwd; only the
      // child process's effective working directory changes.
      const rawWorktree = body['worktree'];
      if (rawWorktree !== undefined && rawWorktree !== null) {
        if (typeof rawWorktree !== 'object' || Array.isArray(rawWorktree)) {
          res.status(400).json({
            error:
              '`worktree` must be an object (e.g. `{}` or `{"slug":"my-task"}`)',
            code: 'invalid_worktree',
          });
          return;
        }
        const wtReq = rawWorktree as Record<string, unknown>;
        try {
          worktreeRootParsed = readRuntimeWorktreeRootForRoute(runtime);
        } catch (error) {
          res.status(400).json({
            error:
              error instanceof Error
                ? error.message
                : 'Invalid worktree.root setting',
            code: 'invalid_worktree_root',
          });
          return;
        }
        let wtService: GitWorktreeService;
        try {
          wtService = new GitWorktreeService(workspaceCwd, {
            worktreeRoot: worktreeRootParsed.normalized,
          });
        } catch (error) {
          if (error instanceof InvalidWorktreeRootError) {
            res.status(400).json({
              error: error.message,
              code: 'invalid_worktree_root',
            });
            return;
          }
          logSetupFailure('worktree service initialization failed', error);
          res.status(500).json({
            error: 'Failed to initialize worktree service',
            code: 'worktree_init_failed',
          });
          return;
        }
        if (!(await wtService.isGitRepository())) {
          res.status(400).json({
            error: 'Worktree isolation requires a git repository',
            code: 'worktree_not_git_repo',
          });
          return;
        }
        const rawSlug = wtReq['slug'];
        let slug: string;
        if (rawSlug === undefined || rawSlug === null) {
          slug = GitWorktreeService.generateAutoSlug();
        } else if (typeof rawSlug !== 'string' || rawSlug.length === 0) {
          res.status(400).json({
            error: '`worktree.slug` must be a non-empty string when provided',
            code: 'worktree_invalid_slug',
          });
          return;
        } else {
          slug = rawSlug;
        }
        const slugError = AGENT_WORKTREE_SLUG_PATTERN.test(slug)
          ? 'Worktree name is reserved for ephemeral agent worktrees.'
          : GitWorktreeService.validateUserWorktreeSlug(slug);
        if (slugError) {
          res
            .status(400)
            .json({ error: slugError, code: 'worktree_invalid_slug' });
          return;
        }
        await runtime.waitForBranchWorktreeRecovery?.();
        assertRuntimeGenerationOpen?.();
        const createOptions = await parseWorktreeCreateOptions({
          wtReq,
          workspaceCwd,
          worktreeRoot: worktreeRootParsed.normalized,
          localBranchExists: (name) => wtService.localBranchExists(name),
        });
        if (!createOptions.ok) {
          res.status(createOptions.status).json({
            error: createOptions.error,
            code: createOptions.code,
          });
          return;
        }
        [originalBranch, originalHeadCommit] = await Promise.all([
          wtService.getCurrentBranch().catch(() => undefined),
          getHeadCommit(workspaceCwd),
        ]);
        const resolvedBase = await resolveSessionWorktreeBase({
          workspaceCwd,
          headCommit: originalHeadCommit,
          baseBranch: originalBranch,
          explicitBaseRef: createOptions.baseRef,
          resolvedBaseCommit: createOptions.resolvedBaseCommit,
          explicitBranch: createOptions.branch,
          env: runtime.env?.effectiveEnv,
          daemonLog,
        });
        // Record the base the worktree starts from: the handoff back to
        // local promotes a branch only when HEAD moved past this commit.
        worktreeBaseCommit = resolvedBase.worktreeBaseCommit;
        const { carryDirtyState, createBaseRef, worktreeBaseBranch } =
          resolvedBase;
        if (!worktreeBaseCommit) {
          // An unborn HEAD (no commits yet) has no base to detach from;
          // git worktree add would fail with a generic error.
          res.status(409).json({
            error: 'The workspace has no commits to base a worktree on',
            code: 'worktree_base_unavailable',
          });
          return;
        }
        assertRuntimeGenerationOpen?.();
        const load = getLoadAdmissionSnapshot?.();
        if (load?.overloaded) {
          throw new SystemOverloadedError(
            load.reason ?? 'cpu_load',
            load.loadRatio,
            load.eventLoopLagP99Ms,
          );
        }
        coldPreheatHandle = wtInit.startColdWorktreePreheat(runtime.bridge);
        // Standby worktrees only serve the default detached-at-HEAD flow:
        // an explicit baseRef must not carry dirty state, and an explicit
        // branch name cannot come from the pool's slug-derived branch.
        const { lazy, refusal: lazyRefusal } = wtInit.resolveLazyRequest(
          wtReq,
          runtime,
          worktreeRootParsed.isDefault,
          source,
        );
        const canUseStandby =
          !lazy &&
          worktreeStandbyPools !== undefined &&
          worktreeStandbyPools.size > 0 &&
          runtime.trusted &&
          createOptions.baseRef === undefined &&
          createOptions.branch === undefined;
        const claimed = canUseStandby
          ? await worktreeStandbyPools.claimForWorkspace(workspaceCwd, {
              worktreeRoot: worktreeRootParsed.normalized,
              slug,
              baseBranch: worktreeBaseBranch,
              baseCommit: worktreeBaseCommit,
              detached: true,
              carryDirtyState,
            })
          : null;
        const wtResult = claimed
          ? { success: true as const, ...claimed }
          : await wtService.createUserWorktree(
              slug,
              lazy ? worktreeBaseCommit : createBaseRef,
              {
                ...(lazy ? { lazy: true } : {}),
                carryDirtyState,
                detached: createOptions.branch === undefined,
                ...(createOptions.branch !== undefined
                  ? { branchName: createOptions.branch }
                  : {}),
              },
            );
        if (!wtResult.success || !wtResult.worktree) {
          wtInit.retireUnusedWorktreePreheat(runtime.bridge, coldPreheatHandle);
          if (
            sendTypedWorktreeCreateError(res, wtResult, {
              daemonLog,
              route: 'POST /session',
              workspaceCwd,
              slug,
            })
          ) {
            return;
          }
          const error = wtResult.error ?? 'Failed to create worktree';
          daemonLog?.warn('worktree creation failed', {
            route: 'POST /session',
            workspaceCwd,
            slug,
            error,
          });
          res.status(500).json({ error, code: 'worktree_create_failed' });
          return;
        }
        checkoutDecision = wtInit.readWorktreeCheckoutDecision(
          wtReq['lazy'] === true,
          wtResult,
          lazyRefusal,
        );
        worktreeMeta = {
          slug,
          path: wtResult.worktree.path,
          branch: wtResult.worktree.branch,
          baseCommit: worktreeBaseCommit,
          baseBranch: worktreeBaseBranch,
        };
        assertRuntimeGenerationOpen?.();
        if (canUseStandby && !claimed) {
          void worktreeStandbyPools.warmForWorkspace(workspaceCwd, {
            worktreeRoot: worktreeRootParsed.normalized,
            env: runtime.env?.effectiveEnv,
            baseCommit: worktreeBaseCommit,
          });
        }
        worktreeAllowedRoots = await wtInit.resolveWorktreeCreateAllowedRoots(
          workspaceCwd,
          worktreeRootParsed.segments,
          () => wtService.getRepoTopLevel(),
        );
        worktreeCarriedEntries = wtResult.carriedEntries;
        // Worktree sessions must be independent — never coalesce onto an
        // existing single-scope session that lives in the main checkout.
        sessionScope = 'thread';
      }
      // A caller-supplied sessionId or automaticMemory opt-out implies a new,
      // distinct session — never coalesce onto an existing single-scope session.
      if (requestedSessionId !== undefined || automaticMemory === 'off') {
        sessionScope = 'thread';
      }

      // A plain session (no branch/worktree) still has a start commit: the
      // HEAD it was created from. Capture it so the change overview's commit
      // fallback can scope to <baseCommit>..HEAD instead of suppressing for
      // lack of a boundary. A failed read stays undefined (no boundary).
      const plainBaseCommit =
        !branchMeta && !worktreeMeta
          ? await cwdInit.resolvePlainBaseCommit(workspaceCwd, getHeadCommit)
          : undefined;

      assertRuntimeGenerationOpen?.();
      spawnAttempted = true;
      const session = await runtime.bridge.spawnOrAttach({
        workspaceCwd,
        modelServiceId,
        ...(startupConfig ? { startupConfig } : {}),
        ...(persistReasoningPreference && callerReasoningEffort !== undefined
          ? { persistReasoningPreference: true }
          : {}),
        ...(clientId !== undefined ? { clientId } : {}),
        ...(sessionScope !== undefined ? { sessionScope } : {}),
        ...(approvalMode !== undefined ? { approvalMode } : {}),
        ...(planMode !== undefined ? { planMode } : {}),
        ...(automaticMemory !== undefined ? { automaticMemory } : {}),
        ...(source.sourceType !== undefined
          ? { sourceType: source.sourceType }
          : {}),
        ...(source.sourceId !== undefined ? { sourceId: source.sourceId } : {}),
        ...wtInit.buildWorktreeSpawnFields(
          worktreeMeta,
          worktreeAllowedRoots,
          failedSpawnTeardowns,
        ),
        ...cwdInit.buildSpawnFields(wd, plainBaseCommit),
        ...(branchMeta ? { branch: branchMeta } : {}),
        ...(requestedSessionId !== undefined
          ? { sessionId: requestedSessionId }
          : {}),
      });
      spawnCompleted = true;
      const enteredWorktreeDuringSpawn = Boolean(
        worktreeMeta &&
          wtInit.didEnterWorktreeDuringSpawn(session, workspaceCwd),
      );
      // Defensive: the bridge/agent must honor a caller-supplied id. If it was
      // dropped anywhere in the chain (older agent binary, coalesced attach),
      // never return a surprise id — fail the request instead.
      if (
        requestedSessionId !== undefined &&
        session.sessionId !== requestedSessionId
      ) {
        if (daemonLog) {
          daemonLog.warn('session id not honored by agent', {
            requested: requestedSessionId,
            actual: session.sessionId,
          });
        }
        let removedSession = false;
        if (!session.attached) {
          removedSession = await deleteCreatedSession(session.sessionId).catch(
            () => false,
          );
        } else {
          await runtime.bridge
            .detachClient(session.sessionId, session.clientId)
            .catch(() => {});
        }
        await wtInit.cleanupOrPreservePostSpawnWorktree({
          worktreeMeta: worktreeMeta
            ? { ...worktreeMeta, sessionId: session.sessionId }
            : undefined,
          enteredWorktreeDuringSpawn,
          removedSession,
          removeWorktree: () => removeCreatedWorktree(worktreeMeta!),
          preserveMessage:
            'preserving worktree after session_id_not_honored because session cleanup was inconclusive',
          removalFailureMessage:
            'worktree removal failed during session_id_not_honored rollback',
          daemonLog,
        });
        await rollbackBranch();
        res.status(500).json({
          error: 'Agent did not honor the requested session id',
          code: 'session_id_not_honored',
        });
        return;
      }
      try {
        assertRuntimeGenerationOpen?.();
      } catch (error) {
        let removedSession = false;
        if (!session.attached) {
          try {
            removedSession = await deleteCreatedSession(session.sessionId);
          } catch {
            // Runtime disposal remains responsible for final containment.
          }
        } else {
          await runtime.bridge
            .detachClient(session.sessionId, session.clientId)
            .catch(() => {});
        }
        await wtInit.cleanupOrPreservePostSpawnWorktree({
          worktreeMeta: worktreeMeta
            ? { ...worktreeMeta, sessionId: session.sessionId }
            : undefined,
          enteredWorktreeDuringSpawn,
          removedSession,
          removeWorktree: () => removeCreatedWorktree(worktreeMeta!),
          preserveMessage:
            'preserving worktree during generation-closed rollback because session cleanup was inconclusive',
          removalFailureMessage:
            'worktree removal failed during generation-closed rollback',
          daemonLog,
        });
        throw error;
      }
      // Client may have disconnected during the 1–3s spawn window. If
      // so, the response can't be delivered. The session is otherwise
      // orphaned (in `byId` / `defaultEntry` with no client knowing the
      // id), and under churn this leaks one child per aborted request.
      //
      // Detect "can we still write the response?" with `isClientDisconnected`,
      // the same predicate the ownership flip below uses. Do NOT test
      // `res.writable` — it is an own data property that stays `true` after a
      // disconnect (measured on Node 22.23.4, 24.22.1 and 26.12.1:
      // `destroyed: true` while `writable: true`), so the reap below never ran
      // for a disconnected caller. The legacy `req.aborted` only flips while
      // the request body is still being received, so a client that completed
      // the POST and then closed during the spawn would slip past it.
      // `req.destroyed` is too eager: clients close their writable end after
      // sending the body while still waiting for the response.
      //
      // Combined with `!session.attached` we only reap when WE spawned
      // a fresh child for this request — if another client legitimately
      // attached, killing it would tear out their work mid-flight.
      // The disconnect-without-reap branch also needs to skip
      // `res.json` — writing to a closed socket would throw EPIPE
      // through Express's default error handler.
      // The marker and the sidecar are the ownership evidence the orphan
      // reaper and a restart rebind read, so every path that keeps the
      // session must write them — not just the one that answers the caller.
      // Does not assert generation-open: a drain closing the runtime is one of
      // the reasons the kept arm runs, and the sidecar still needs to land.
      const persistWorktreeOwnership = async (
        meta: NonNullable<typeof worktreeMeta>,
      ): Promise<void> => {
        await createWorktreeSessionMarkerExclusive(
          meta.path,
          session.sessionId,
        );
        await writeWorktreeSession(
          createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
            session.sessionId,
          ),
          {
            slug: meta.slug,
            worktreePath: meta.path,
            worktreeBranch: meta.branch,
            originalCwd: workspaceCwd,
            workspaceCwd,
            originalBranch: originalBranch ?? '',
            originalHeadCommit: originalHeadCommit ?? '',
            worktreeBase: worktreeBaseCommit,
            // Record the carried overlay so the orphan reaper can exempt it
            // (R9-6). Absent when the creation carried nothing.
            carriedEntries: worktreeCarriedEntries,
          },
        );
      };
      if (daemonLog) {
        wtInit.logLazyCheckout(daemonLog, checkoutDecision, session.sessionId);
        daemonLog.info(
          session.attached ? 'session attached' : 'session spawned',
          { sessionId: session.sessionId, clientId: session.clientId },
        );
      }
      if (isClientDisconnected(res)) {
        if (!session.attached) {
          // `requireZeroAttaches: true` closes a race: if
          // a second client called `spawnOrAttach` for the same
          // workspace between our `await` resolving and this reap
          // dispatching, the bridge will see `attachCount > 0` and
          // skip the kill. Without the flag, that second client's
          // session would die mid-prompt.
          try {
            const removed = await runWithWorkspaceRuntimeStorage(runtime, () =>
              deleteDaemonSessionIfOrphan({
                sessionId: session.sessionId,
                service: createWorkspaceRuntimeSessionService(runtime),
                bridge: runtime.bridge,
                coordinator: archiveCoordinator,
                runtimeWorkspaceCwd: runtime.workspaceCwd,
              }),
            );
            if (removed) {
              // Clean up the worktree if one was created for this session.
              if (worktreeMeta) {
                await wtInit.removeWorktreeOrLog({
                  worktreeMeta: {
                    ...worktreeMeta,
                    sessionId: session.sessionId,
                  },
                  removeWorktree: () => removeCreatedWorktree(worktreeMeta!),
                  removalFailureMessage:
                    'worktree removal failed during early-return rollback',
                  daemonLog,
                });
              }
              // Roll back the branch if one was created for this session.
              await rollbackBranch();
              logReleaseOutcome(
                daemonLog,
                'session reaped (client disconnected before response)',
                { sessionId: session.sessionId, outcome: 'removed' },
                'removed',
              );
            } else {
              // The kill was refused. `killSession` resolves false for an
              // attach, a draining runtime and a closing entry with no
              // channel alike, so the observed client count — not an
              // assumed second client — is what the record carries.
              const clientCount = readClientCount(runtime, session.sessionId);
              if (worktreeMeta) {
                worktreeMeta = await wtInit.registerKeptWorktreeAfterDisconnect(
                  {
                    bridge: runtime.bridge,
                    session,
                    workspaceCwd,
                    worktreeMeta,
                    allowedRoots: worktreeAllowedRoots,
                    persist: async (meta) => {
                      await persistWorktreeOwnership(meta);
                      session.worktreeState = 'persisted-v1';
                      worktreeDurablyAttached = true;
                    },
                    daemonLog,
                  },
                );
              }
              daemonLog?.warn('session kept (client disconnected)', {
                sessionId: session.sessionId,
                outcome: 'kept',
                clientCount,
              });
              if (branchMeta) {
                // Transfer the in-flight reservation to the active map so the
                // workspace is tracked, not permanently blocked.
                activeBranchSessions.set(workspaceCwd, session.sessionId);
                inFlightBranchWorkspaces.delete(workspaceCwd);
              }
              applyInitialSessionDisplayName(
                runtime,
                session,
                initialDisplayName,
                daemonLog,
              );
            }
          } catch (reapError) {
            daemonLog?.warn(
              'session reap inconclusive (client disconnected before response)',
              {
                sessionId: session.sessionId,
                outcome: 'inconclusive',
                error:
                  reapError instanceof Error
                    ? reapError.message
                    : String(reapError),
              },
            );
            if (worktreeMeta) {
              wtInit.logPreservedWorktreeWarning(
                daemonLog,
                'preserving worktree because the disconnected session cleanup was inconclusive',
                { ...worktreeMeta, sessionId: session.sessionId },
              );
            }
            // Best-effort cleanup; channel.exited will eventually reap the
            // session, but it has no awareness of this route-local in-flight
            // reservation. Pessimistically track the session so the workspace
            // stays blocked until the stale-entry detection self-heals.
            if (branchMeta) {
              activeBranchSessions.set(workspaceCwd, session.sessionId);
              inFlightBranchWorkspaces.delete(workspaceCwd);
            }
            applyInitialSessionDisplayName(
              runtime,
              session,
              initialDisplayName,
              daemonLog,
            );
          }
        } else {
          // When an attaching client disconnects
          // before its 200 response can be written, the
          // `attachCount` bump we did inside `spawnOrAttach` is
          // fictitious — there's no live attaching client. Roll the
          // counter back and let the bridge decide whether to reap
          // (it does if attachCount returns to 0 AND no live SSE
          // subscribers). Without this, both-coalesced-callers-
          // disconnect leaves an orphan agent child no client knows
          // the id of.
          void runtime.bridge
            .detachClient(session.sessionId, session.clientId)
            .then(() => {
              // A resolved detach only drops this caller's reference; the
              // bridge closes the child only when it is idle and unattached,
              // so this is not a reap.
              logReleaseOutcome(
                daemonLog,
                'session detached (client disconnected before response)',
                { sessionId: session.sessionId, outcome: 'detached' },
                'detached',
              );
            })
            .catch((detachError: unknown) => {
              // Best-effort cleanup; channel.exited will eventually reap.
              daemonLog?.warn('disconnect detach failed', {
                sessionId: session.sessionId,
                error:
                  detachError instanceof Error
                    ? detachError.message
                    : String(detachError),
              });
            });
          // Unreachable for branch sessions (sessionScope='thread' forces a
          // fresh spawn, never attach), but kept as a safety net: release the
          // in-flight reservation so the workspace is not permanently blocked.
          if (branchMeta) {
            inFlightBranchWorkspaces.delete(workspaceCwd);
          }
        }
        return;
      }

      // Verify the session landed in its worktree. Modern ACP children honor
      // `initialCwd` during `session/new`; older children and test stubs fall
      // back to post-spawn `changeSessionCwd`.
      if (worktreeMeta) {
        const canonicalMeta = await wtInit.finalizeWorktreeEntryAfterSpawn({
          bridge: runtime.bridge,
          session,
          workspaceCwd,
          worktreeMeta,
          allowedRoots: worktreeAllowedRoots,
          deleteOrphanSession: () => deleteCreatedSession(session.sessionId),
          removeWorktree: () => removeCreatedWorktree(worktreeMeta!),
          res,
          daemonLog,
        });
        if (!canonicalMeta) return;
        worktreeMeta = canonicalMeta;

        try {
          await persistWorktreeOwnership(worktreeMeta);
          assertRuntimeGenerationOpen?.();
          session.worktreeState = 'persisted-v1';
          worktreeDurablyAttached = true;
        } catch (persistErr) {
          daemonLog?.warn('worktree persistence failed after relocation', {
            sessionId: session.sessionId,
            error:
              persistErr instanceof Error
                ? persistErr.message
                : String(persistErr),
          });
          let removed = false;
          try {
            removed = await runWithWorkspaceRuntimeStorage(runtime, () =>
              deleteDaemonSessionIfOrphan({
                sessionId: session.sessionId,
                service: createWorkspaceRuntimeSessionService(runtime),
                bridge: runtime.bridge,
                coordinator: archiveCoordinator,
                runtimeWorkspaceCwd: runtime.workspaceCwd,
              }),
            );
          } catch {
            // Preserve the live session and its worktree when ownership is uncertain.
          }
          if (removed) {
            await wtInit.removeWorktreeOrLog({
              worktreeMeta: { ...worktreeMeta, sessionId: session.sessionId },
              removeWorktree: () => removeCreatedWorktree(worktreeMeta!),
              removalFailureMessage:
                'worktree removal failed during persistence rollback',
              daemonLog,
            });
          } else {
            daemonLog?.warn(
              'worktree preserved after persistence cleanup was inconclusive',
              {
                sessionId: session.sessionId,
                slug: worktreeMeta.slug,
                worktreePath: worktreeMeta.path,
                branch: worktreeMeta.branch,
              },
            );
            applyInitialSessionDisplayName(
              runtime,
              session,
              initialDisplayName,
              daemonLog,
            );
          }
          res.status(500).json({
            error: 'Failed to persist worktree session ownership',
            code: 'worktree_persistence_failed',
          });
          return;
        }
      }

      if (
        wd &&
        !(await cwdInit.finalizeAfterSpawn(
          runtime.bridge,
          session,
          wd,
          async () => {
            const removed = await deleteCreatedSession(session.sessionId).catch(
              () => false,
            );
            if (!removed) {
              if (branchMeta) {
                activeBranchSessions.set(workspaceCwd, session.sessionId);
                inFlightBranchWorkspaces.delete(workspaceCwd);
                daemonLog?.warn(
                  'preserving branch after workingDir relocation failure',
                  { sessionId: session.sessionId },
                );
              }
              return;
            }
            await rollbackBranch();
          },
          res,
          daemonLog,
        ))
      )
        return;

      if (branchMeta) {
        activeBranchSessions.set(workspaceCwd, session.sessionId);
        inFlightBranchWorkspaces.delete(workspaceCwd);
      }

      applyInitialSessionDisplayName(
        runtime,
        session,
        initialDisplayName,
        daemonLog,
      );

      res.status(200).json(session);
    } catch (err) {
      // Retire the speculative preheat whenever the request failed without
      // consuming a channel: before dispatch, and also when `spawnOrAttach`
      // rejected at pre-dispatch admission (`assertFreshSessionAdmissionOpen`)
      // so no teardown settlement was registered.
      if (
        !spawnAttempted ||
        (!spawnCompleted && failedSpawnTeardowns.length === 0)
      ) {
        wtInit.retireUnusedWorktreePreheat(runtime.bridge, coldPreheatHandle);
      }
      // Roll back the branch if spawn failed — switch back to the base
      // branch and delete the newly created one.
      await rollbackBranch();
      // A definite startup-config rejection already closed the live
      // session in the bridge, but the recording the spawn persisted
      // survives — and reserveCreate would answer every retry of the
      // caller-supplied id with 409 session_id_conflict, while a
      // daemon-generated id leaves a listed, resumable phantom. Roll the
      // recording back the way the other spawn-failure paths do, naming
      // the session the rejection was actually applied to. Uncertain
      // outcomes keep it: the close result is unknown.
      let startupConfigRemoved: boolean | undefined;
      const rejectedSessionId =
        (isSessionStartupConfigError(err) ? err.sessionId : undefined) ??
        requestedSessionId;
      if (
        rejectedSessionId !== undefined &&
        isSessionStartupConfigError(err) &&
        err.code === 'startup_config_rejected'
      ) {
        let rollbackError: unknown;
        startupConfigRemoved = await runWithWorkspaceRuntimeStorage(
          runtime,
          () =>
            deleteDaemonSessionIfOrphan({
              sessionId: rejectedSessionId,
              service: createWorkspaceRuntimeSessionService(runtime),
              bridge: runtime.bridge,
              coordinator: archiveCoordinator,
              runtimeWorkspaceCwd: runtime.workspaceCwd,
            }),
        ).catch((cleanupError: unknown) => {
          rollbackError = cleanupError;
          return false;
        });
        if (!startupConfigRemoved) {
          // The definite rejection still owes the caller its 422, so an
          // inconclusive rollback — refused because the session stayed
          // live, or failed outright — is a daemon-log line, not a throw.
          daemonLog?.warn(
            'startup rejection recording rollback was inconclusive; the session id may stay occupied',
            {
              sessionId: rejectedSessionId,
              ...(rollbackError === undefined
                ? {}
                : {
                    error:
                      rollbackError instanceof Error
                        ? rollbackError.message
                        : String(rollbackError),
                  }),
            },
          );
        }
      }
      if (worktreeMeta && !worktreeDurablyAttached && !spawnCompleted) {
        const metaToRemove = worktreeMeta;
        await wtInit.cleanupWorktreeAfterFailedSpawn({
          err,
          worktreeMeta,
          failedSpawnTeardowns,
          startupConfigRemoved,
          daemonLog,
          removeWorktree: () => removeCreatedWorktree(metaToRemove),
          removalFailureMessage:
            'worktree removal failed during failed-spawn rollback',
        });
      }
      if (
        !spawnCompleted &&
        cwdInit.handleSpawnInitialCwdRejection(
          res,
          err,
          worktreeMeta,
          wd,
          daemonLog,
        )
      )
        return;
      // Only the plain creation path can promise that the initialize
      // handshake preceded every durable mutation: `branch`/`worktree`
      // bodies mutate git BEFORE spawn, and their rollback above is
      // best-effort (a failed checkout rollback leaves the workspace on
      // the new branch while the error response goes out).
      sendBridgeError(res, err, {
        route: 'POST /session',
        ...(branchMeta || worktreeMeta ? {} : { initPrecedesMutations: true }),
      });
    } finally {
      sessionIdReservation?.release();
    }
  });

  const restoreSessionHandler =
    (
      action: 'load' | 'resume',
      parsedFields?: ParsedSessionRestoreFields,
      worktreeRestoreHandoff?: WorktreeRestoreHandoff,
    ) =>
    async (req: Request, res: Response) => {
      const sessionId = requireSessionId(req, res);
      if (!sessionId) return;
      const virtualKey = parseVirtualSubagentSessionId(sessionId);
      if (virtualKey) {
        const route = `POST /session/:id/${action}`;
        if (action !== 'load') {
          res.status(400).json({
            error: `Virtual subagent sessions do not support ${action}`,
            code: 'unsupported_action',
            sessionId,
          });
          return;
        }
        if (!virtualSubagentSessions) {
          res.status(404).json({
            error: `No session with id "${sessionId}"`,
            code: 'session_not_found',
            sessionId,
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        try {
          const runtime = await resolveSubagentSessionRuntime(
            res,
            route,
            virtualKey.parentSessionId,
          );
          if (!runtime) return;
          const session = await runOwnerRuntimeActivity(runtime, () =>
            virtualSubagentSessions.load(runtime, sessionId, clientId),
          );
          if (!session) {
            res.status(404).json({
              error: 'Subagent session not found',
              code: 'session_not_found',
              sessionId,
            });
            return;
          }
          // Same replay-array shape as the load response; redact skill
          // bodies for the browser surface (#9234).
          res
            .status(200)
            .json(redactSdkSurfaceReplay(session, runtime.trusted));
        } catch (err) {
          sendBridgeError(res, err, { route, sessionId });
        }
        return;
      }
      const body = safeBody(req);
      const route = `POST /session/:id/${action}`;
      let resolvedRuntime:
        | { runtime: WorkspaceRuntime; workspaceCwd: string }
        | undefined;
      try {
        resolvedRuntime = await resolveRuntimeForSessionRestore(
          body,
          res,
          route,
          sessionId,
        );
      } catch (err) {
        if (sendConversationRuntimeError(res, err)) return;
        sendBridgeError(res, err, { route, sessionId });
        return;
      }
      if (resolvedRuntime === undefined) return;
      const { runtime, workspaceCwd } = resolvedRuntime;
      const assertRuntimeGenerationOpen =
        captureRuntimeGenerationAssertion(runtime);
      const fields =
        parsedFields ?? parseSessionRestoreFields(req, res, body, action);
      if (fields === null) return;
      const {
        approvalMode,
        historyPageSize,
        liveReplayMode,
        compactedReplayMode,
        restoreSource,
        clientId,
      } = fields;
      if (
        isInternalWorkspaceRuntime(runtime) &&
        deps.standaloneSessionService &&
        parseCallerSuppliedSessionId(sessionId).kind === 'valid'
      ) {
        try {
          const legacyStandalone = await runWithWorkspaceRuntimeStorage(
            runtime,
            async () => {
              const service = createWorkspaceRuntimeSessionService(runtime);
              let storageSessionId: string | undefined;
              try {
                storageSessionId =
                  await service.findSessionIdIgnoringCase(sessionId);
              } catch (error) {
                if (
                  error instanceof SessionIdCaseConflictError &&
                  error.candidateSessionId === sessionId
                ) {
                  return false;
                }
                throw error;
              }
              if (storageSessionId === undefined) return false;
              const source = await readLoadableConversationSession(
                storageSessionId,
                service,
              );
              return (
                source?.kind === 'standalone' && source.persistence === 'legacy'
              );
            },
          );
          if (legacyStandalone) {
            const session =
              await deps.standaloneSessionService.restoreLegacyForCompatibility(
                action,
                sessionId,
                {
                  ...(clientId !== undefined ? { clientId } : {}),
                  ...(historyPageSize !== undefined ? { historyPageSize } : {}),
                  ...(liveReplayMode !== undefined ? { liveReplayMode } : {}),
                  ...(compactedReplayMode !== undefined
                    ? { compactedReplayMode }
                    : {}),
                  ...(approvalMode !== undefined ? { approvalMode } : {}),
                },
              );
            try {
              assertRuntimeGenerationOpen?.();
            } catch (error) {
              if (session.attached) {
                await runtime.bridge
                  .detachClient(session.sessionId, session.clientId)
                  .catch(() => {});
              } else {
                await runtime.bridge
                  .killSession(session.sessionId, {
                    requireZeroAttaches: true,
                  })
                  .catch(() => {});
              }
              throw error;
            }
            setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
            daemonLog?.info(`session ${action} (legacy standalone adoption)`, {
              sessionId: session.sessionId,
              clientId: session.clientId,
            });
            if (isClientDisconnected(res)) {
              void releaseDisconnectedSession(runtime, session).then(
                (outcome) => {
                  logDisconnectRelease(
                    daemonLog,
                    runtime,
                    LEGACY_ADOPTION_RELEASE_MESSAGES,
                    session.sessionId,
                    outcome,
                  );
                },
              );
              return;
            }
            res
              .status(200)
              .json(redactSdkSurfaceReplay(session, runtime.trusted));
            return;
          }
        } catch (error) {
          if (
            !(
              error instanceof StandaloneSessionServiceError &&
              error.code === 'standalone_session_not_found'
            )
          ) {
            sendBridgeError(res, error, { route, sessionId });
            return;
          }
        }
      }
      try {
        if (deps.executionSandbox) {
          const sandboxError = getServeSandboxSessionRequestError(body);
          if (sandboxError) {
            res.status(400).json({
              error: sandboxError,
              code: 'unsupported_operation',
            });
            return;
          }
        }
        const outcome = await restoreSessionCore({
          action,
          runtime,
          workspaceCwd,
          sessionId,
          ...(worktreeRestoreHandoff ? { worktreeRestoreHandoff } : {}),
          ...(deps.executionSandbox
            ? { executionSandbox: deps.executionSandbox }
            : {}),
          archiveCoordinator,
          requestedSessionIdAdmission,
          assertRuntimeGenerationOpen,
          daemonLog,
          materializeLiveConversationDirectory:
            deps.materializeLiveConversationDirectory,
          historyPageSize,
          liveReplayMode,
          compactedReplayMode,
          clientId,
          approvalMode,
          restoreSource,
          isCancelled: () => isClientDisconnected(res),
          onWorkspaceResolved: (cwd) => setDaemonTelemetryWorkspace(res, cwd),
        });
        if (outcome.kind === 'cancelled') return;
        if (action === 'load') {
          res.once('finish', () => {
            const ack = runtime.bridge.ackRecoveredShells?.(
              outcome.session.sessionId,
            );
            if (ack) void ack.catch(() => undefined);
          });
        }
        res
          .status(200)
          .json(redactSdkSurfaceReplay(outcome.session, runtime.trusted));
        // The core's finally has already released the reservation and the
        // worktree lock by the time it returns. Never awaited: the watch's
        // per-PR lock is not re-entrant, and a restore the drain dispatched
        // must not wait on a drain.
        try {
          deps.onSessionRestored?.({ runtime, workspaceCwd, sessionId });
        } catch (err) {
          daemonLog?.warn(
            `session restored hook failed for ${sessionId}: ${String(err)}`,
          );
        }
      } catch (err) {
        if (err instanceof RequestedSessionIdAdmissionError) {
          sendRequestedSessionIdAdmissionError(res, err, route);
          return;
        }
        sendBridgeError(res, err, {
          route,
          sessionId,
        });
      }
    };

  app.post('/session/:id/load', mutate(), restoreSessionHandler('load'));
  app.post('/session/:id/resume', mutate(), restoreSessionHandler('resume'));

  registerSessionWorktreeOwnershipRoutes(app, {
    archiveCoordinator,
    mutate,
    sendBridgeError,
    getLoadAdmissionSnapshot,
    daemonLog,
    captureRuntimeGenerationAssertion,
    resolveRuntimeForSessionRestore,
    runOwnerRuntimeActivity,
    restoreSessionHandler,
  });

  registerSessionWorktreeHandoffRoutes(app, {
    archiveCoordinator,
    mutate,
    sendBridgeError,
    daemonLog,
    captureRuntimeGenerationAssertion,
    resolveRuntimeForSessionRestore,
    runOwnerRuntimeActivity,
  });

  // Spans two persisted-workspace scopes: the source owner's storage and the
  // target workspace's storage. Both generations must stay open throughout.
  app.post('/session/:id/move', mutate(), async (req, res) => {
    const route = 'POST /session/:id/move';
    const sessionId = requireSessionId(req, res);
    if (!sessionId) return;
    if (parseVirtualSubagentSessionId(sessionId)) {
      res.status(400).json({
        error: 'Virtual subagent sessions cannot be moved',
        code: 'unsupported_action',
        sessionId,
      });
      return;
    }
    if (rejectActiveLiveSessionMutation(res, [sessionId])) return;
    const body = safeBody(req);
    const rawTargetCwd = body['targetCwd'];
    const targetCwd =
      typeof rawTargetCwd === 'string' &&
      rawTargetCwd.length <= MAX_WORKSPACE_PATH_LENGTH
        ? translateAndCheckAbsoluteWorkspacePath(rawTargetCwd)
        : null;
    if (targetCwd === null) {
      res.status(400).json({
        error: `targetCwd is required and must be an absolute path of at most ${MAX_WORKSPACE_PATH_LENGTH} characters`,
        code: 'invalid_target',
      });
      return;
    }
    try {
      const resolvedSource = await resolveRuntimeForSessionRestore(
        body,
        res,
        route,
        sessionId,
        { forMove: true },
      );
      if (!resolvedSource) return;
      const source = resolvedSource.runtime;
      const targetKey = await canonicalizeWorkspaceAsync(targetCwd);
      const targetEntry =
        workspaceRegistry.getManagedEntryByWorkspaceCwd(targetKey);
      if (!targetEntry || targetEntry.state === 'removed') {
        logSessionRoutingFailure(route, 'workspace_mismatch', {
          requestedWorkspace: targetKey,
        });
        sendWorkspaceMismatch(res, targetKey);
        return;
      }
      if (
        isInternalWorkspaceRuntime(source) ||
        targetEntry.internal ||
        source.routeFileSystemFactory.sshWorkspace ||
        targetEntry.current?.runtime.routeFileSystemFactory.sshWorkspace
      ) {
        sendUnsupportedSessionMoveWorkspace(res, sessionId);
        return;
      }
      const target =
        targetEntry.state === 'active'
          ? targetEntry.current?.runtime
          : undefined;
      if (!target) {
        sendWorkspaceRuntimeUnavailable(res, targetEntry);
        return;
      }
      if (!target.trusted) {
        sendUntrustedSessionOwner(res, route, sessionId, target);
        return;
      }
      if (target === source) {
        res.status(400).json({
          error: 'The session already belongs to the target workspace',
          code: 'invalid_target',
          sessionId,
        });
        return;
      }
      setDaemonTelemetryWorkspace(res, target.workspaceCwd);
      const assertSourceOpen = captureRuntimeGenerationAssertion(source);
      const assertTargetOpen = captureRuntimeGenerationAssertion(target);
      const assertCanMutate = () => {
        assertSourceOpen?.();
        assertTargetOpen?.();
      };
      const service = createWorkspaceRuntimeSessionService(source, {
        onWarning: logSessionArchiveWarning,
      });
      const sessionIds = await runWithWorkspaceRuntimeStorage(source, () =>
        sessionMoveIds(sessionId, service, source.bridge),
      );
      if (rejectActiveLiveSessionMutation(res, sessionIds)) return;
      if (!sessionIds.every((id) => matchesLiveOwner(source, id, res, route)))
        return;
      const moveResult = await runWithSessionListInvalidation(
        target,
        ['active'],
        () =>
          runWithSessionListInvalidation(source, ['active'], () =>
            archiveCoordinator.runExclusiveMany(sessionIds, () =>
              runWithWorkspaceRuntimeStorage(source, () =>
                moveDaemonSession({
                  sessionIds,
                  source: service,
                  target: createWorkspaceRuntimeSessionService(target),
                  sourceRuntime: source,
                  targetRuntime: target,
                  bridge: source.bridge,
                  assertCanMutate,
                  protectedWorkspaceCwds: workspaceRegistry
                    .listEntries()
                    .map((entry) => entry.workspaceCwd),
                  onWarning: logSessionArchiveWarning,
                }),
              ),
            ),
          ),
      );
      for (const id of sessionIds) clearBranchSessionEntry(id);
      res.status(200).json({
        sessionId,
        workspaceCwd: target.workspaceCwd,
        ...(sessionIds.length > 1 && { movedSessionIds: sessionIds }),
        ...(moveResult.worktree ? { worktree: moveResult.worktree } : {}),
        ...(moveResult.worktreeOutcome
          ? { worktreeOutcome: moveResult.worktreeOutcome }
          : {}),
        ...(moveResult.preservedWorktreePath
          ? { preservedWorktreePath: moveResult.preservedWorktreePath }
          : {}),
      });
    } catch (err) {
      if (!res.headersSent) {
        sendBridgeError(res, err, { route, sessionId });
      }
    }
  });

  app.get('/session/:id/subagents/:subagentRef', async (req, res) => {
    const route = 'GET /session/:id/subagents/:subagentRef';
    const sessionId = requireSessionId(req, res);
    if (!sessionId) return;
    if (!virtualSubagentSessions) {
      res.status(404).json({
        error: `No session with id "${sessionId}"`,
        code: 'session_not_found',
        sessionId,
      });
      return;
    }
    const subagentRef = req.params['subagentRef'];
    if (
      !subagentRef ||
      subagentRef.length > MAX_VIRTUAL_SESSION_ID_PART_LENGTH
    ) {
      res.status(400).json({
        error: '`subagentRef` must be a non-empty subagent reference',
        code: 'invalid_subagent_ref',
      });
      return;
    }
    try {
      const runtime = await resolveSubagentSessionRuntime(
        res,
        route,
        sessionId,
      );
      if (!runtime) return;
      await runOwnerRuntimeActivity(runtime, async () => {
        const resolved = await virtualSubagentSessions.resolve(
          runtime,
          sessionId,
          subagentRef,
        );
        if (!resolved) {
          res.status(404).json({
            error: 'Subagent session not found',
            code: 'session_not_found',
            sessionId,
            subagentRef,
          });
          return;
        }
        res.status(200).set('Cache-Control', 'no-store').json(resolved);
      });
    } catch (err) {
      sendBridgeError(res, err, { route, sessionId });
    }
  });

  app.post(
    '/session/:id/subagents/:subagentRef/cancel',
    mutate(),
    async (req, res) => {
      const route = 'POST /session/:id/subagents/:subagentRef/cancel';
      const sessionId = requireSessionId(req, res);
      if (!sessionId) return;
      if (!virtualSubagentSessions) {
        res.status(404).json({
          error: `No session with id "${sessionId}"`,
          code: 'session_not_found',
          sessionId,
        });
        return;
      }
      const subagentRef = req.params['subagentRef'];
      if (
        !subagentRef ||
        subagentRef.length > MAX_VIRTUAL_SESSION_ID_PART_LENGTH
      ) {
        res.status(400).json({
          error: '`subagentRef` must be a non-empty subagent reference',
          code: 'invalid_subagent_ref',
        });
        return;
      }
      const runtime = requireSessionRuntime({
        sessionId,
        route,
        res,
        workspaceRegistry,
        daemonLog,
      });
      if (!runtime) return;
      try {
        await runOwnerRuntimeActivity(runtime, async () => {
          const resolved = await virtualSubagentSessions.resolve(
            runtime,
            sessionId,
            subagentRef,
          );
          if (!resolved) {
            res.status(404).json({
              error: 'Subagent session not found',
              code: 'session_not_found',
              sessionId,
              subagentRef,
            });
            return;
          }
          res
            .status(200)
            .json(
              await runtime.bridge.cancelSessionTask(
                sessionId,
                resolved.taskId,
                'agent',
              ),
            );
        });
      } catch (err) {
        sendBridgeError(res, err, { route, sessionId });
      }
    },
  );

  app.post(
    '/session/:id/branch',
    mutate(),
    withRestrictedMutableSession(
      'POST /session/:id/branch',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        let name =
          typeof body?.['name'] === 'string' ? body['name'] : undefined;
        if (name) {
          // eslint-disable-next-line no-control-regex
          name = name.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
          if (name.length > 200) {
            name = name.slice(0, 200);
          }
        }
        const atRecordId = body?.['atRecordId'];
        if (atRecordId !== undefined && typeof atRecordId !== 'string') {
          res.status(400).json({
            error: '`atRecordId` must be a string',
            code: 'branch_point_invalid',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const rawWorktree = body?.['worktree'];
        if (rawWorktree !== undefined) {
          if (!runtime.trusted) {
            res.status(403).json({
              error: 'Worktree creation requires a trusted workspace',
              code: 'untrusted_workspace',
            });
            return;
          }
          if (
            rawWorktree === null ||
            typeof rawWorktree !== 'object' ||
            Array.isArray(rawWorktree)
          ) {
            res.status(400).json({
              error: '`worktree` must be an object',
              code: 'invalid_worktree',
            });
            return;
          }
          const worktreeRequest = rawWorktree as Record<string, unknown>;
          const rawSlug = worktreeRequest['slug'];
          const slug =
            rawSlug === undefined
              ? GitWorktreeService.generateAutoSlug()
              : rawSlug;
          if (typeof slug !== 'string' || slug.length === 0) {
            res.status(400).json({
              error: '`worktree.slug` must be a non-empty string',
              code: 'worktree_invalid_slug',
            });
            return;
          }
          const slugError = AGENT_WORKTREE_SLUG_PATTERN.test(slug)
            ? 'Worktree name is reserved for ephemeral agent worktrees.'
            : GitWorktreeService.validateUserWorktreeSlug(slug);
          if (slugError) {
            res.status(400).json({
              error: slugError,
              code: 'worktree_invalid_slug',
            });
            return;
          }

          let branchWorktreeRoot: ParsedWorktreeRoot;
          try {
            branchWorktreeRoot = readRuntimeWorktreeRootForRoute(runtime);
          } catch (error) {
            res.status(400).json({
              error:
                error instanceof Error
                  ? error.message
                  : 'Invalid worktree.root setting',
              code: 'invalid_worktree_root',
            });
            return;
          }
          const sessionService = createWorkspaceRuntimeSessionService(runtime);
          await runtime.waitForBranchWorktreeRecovery?.();
          runtime.generationGuard?.assertOpen();
          wtInit.assertSessionBranchIdle(runtime.bridge, sessionId);
          const snapshot =
            runtime.bridge.getSessionExecutionSnapshot(sessionId);
          const base = await resolveBranchWorktreeBaseCheckout({
            workspaceCwd: runtime.workspaceCwd,
            sessionId,
            snapshot,
            sidecarPath: sessionService.getWorktreeSessionPath(sessionId),
            worktreeRoot: branchWorktreeRoot.normalized,
          });
          if (!base) {
            res.status(409).json({
              error:
                'The current session cwd cannot be used as a worktree base',
              code: 'worktree_base_checkout_unsupported',
            });
            return;
          }
          const sendWorktreeFailure = (error: string, cause?: unknown) => {
            daemonLog?.warn('worktree creation failed', {
              route: 'POST /session/:id/branch',
              workspaceCwd: runtime.workspaceCwd,
              slug,
              error,
              ...(cause !== undefined && { cause: errorMessage(cause) }),
            });
            res.status(500).json({ error, code: 'worktree_create_failed' });
          };
          if (
            !(await isBranchWorktreeCreationSupported(
              base,
              branchWorktreeRoot.normalized,
            ))
          ) {
            sendWorktreeFailure(
              'Worktree creation is not available for this checkout',
            );
            return;
          }

          const targetSessionId = crypto.randomUUID();
          await archiveCoordinator.runSharedMany(
            [targetSessionId],
            async () => {
              let reservation: RequestedSessionIdReservation | undefined;
              let worktreeCreated = false;
              let markerCreated = false;
              let mutationDispatched = false;
              let branchFence: wtInit.BranchRouteFence | undefined;
              let published: BridgePersistedBranchedSession | undefined;
              let restored: BridgeBranchedSession | undefined;
              const worktreeService = new GitWorktreeService(base.repoTop, {
                worktreeRoot: branchWorktreeRoot.normalized,
              });
              const sidecarPath =
                sessionService.getWorktreeSessionPath(targetSessionId);
              const journalPath = getBranchWorktreeJournalPath(
                sidecarPath,
                targetSessionId,
              );
              let journal: BranchWorktreePreparationJournal | undefined;
              const cleanupPrepared = async (): Promise<void> => {
                if (!journal) return;
                if (
                  await sessionService.sessionExistsInAnyState(targetSessionId)
                ) {
                  await clearBranchWorktreeJournalDurable(journalPath);
                  return;
                }
                if (!worktreeCreated) {
                  const pathExists = await fs.promises
                    .lstat(journal.worktreePath)
                    .then(() => true)
                    .catch((error: NodeJS.ErrnoException) => {
                      if (error.code === 'ENOENT') return false;
                      throw error;
                    });
                  if (!pathExists) {
                    await clearBranchWorktreeJournalDurable(journalPath);
                  } else {
                    daemonLog?.warn(
                      'planned branch worktree residue preserved',
                      { targetSessionId },
                    );
                  }
                  return;
                }
                if (!journal.sidecarCreated) {
                  const sidecarExists = await fs.promises
                    .lstat(sidecarPath)
                    .then(() => true)
                    .catch((error: NodeJS.ErrnoException) => {
                      if (error.code === 'ENOENT') return false;
                      throw error;
                    });
                  if (sidecarExists) {
                    daemonLog?.warn(
                      'branch worktree sidecar ownership is unknown',
                      { targetSessionId },
                    );
                    return;
                  }
                }
                journal = await updateBranchWorktreeJournal(
                  journalPath,
                  journal,
                  'cleanup-intent',
                );
                const removed =
                  await worktreeService.removePreparedUserWorktree(
                    slug,
                    markerCreated ? targetSessionId : null,
                    base.headCommit,
                    async () => {
                      journal = await updateBranchWorktreeJournal(
                        journalPath,
                        journal!,
                        'worktree-removed',
                      );
                      runtime.generationGuard?.assertOpen();
                    },
                    journal!.worktreeBranch !== '',
                    journal!.carriedPaths,
                  );
                if (!removed.success) {
                  daemonLog?.warn('branch worktree cleanup refused', {
                    targetSessionId,
                    error: removed.error,
                  });
                  return;
                }
                journal = await updateBranchWorktreeJournal(
                  journalPath,
                  journal,
                  removed.branchPreserved
                    ? 'branch-preserved'
                    : 'branch-deleted',
                );
                if (removed.branchPreserved) {
                  daemonLog?.warn('branch worktree cleanup preserved branch', {
                    targetSessionId,
                    branch: journal.worktreeBranch,
                  });
                }
                if (journal.sidecarCreated) {
                  await clearWorktreeSessionDurable(sidecarPath);
                } else {
                  const lateSidecarExists = await fs.promises
                    .lstat(sidecarPath)
                    .then(() => true)
                    .catch((error: NodeJS.ErrnoException) => {
                      if (error.code === 'ENOENT') return false;
                      throw error;
                    });
                  if (lateSidecarExists) {
                    daemonLog?.warn(
                      'branch worktree sidecar ownership is unknown',
                      { targetSessionId },
                    );
                    return;
                  }
                }
                await clearBranchWorktreeJournalDurable(journalPath);
              };
              const releaseRestored = (): Promise<unknown> =>
                restored
                  ? releaseDisconnectedSession(runtime, restored)
                  : Promise.resolve();

              try {
                // Pre-commit load check: a worktree branch always runs a cold
                // loadSession after persistOnly branchSession, so refuse before
                // creating the worktree or committing the branch.
                const load = getLoadAdmissionSnapshot?.();
                if (load?.overloaded) {
                  throw Object.assign(
                    new SystemOverloadedError(
                      load.reason ?? 'cpu_load',
                      load.loadRatio,
                      load.eventLoopLagP99Ms,
                    ),
                    {
                      operation: 'branch',
                      workspaceCwd: runtime.workspaceCwd,
                      sessionId: targetSessionId,
                      sourceSessionId: sessionId,
                    },
                  );
                }
                reservation = await requestedSessionIdAdmission.reserveCreate(
                  targetSessionId,
                  {
                    bridge: runtime.bridge,
                    workspaceCwd: runtime.workspaceCwd,
                    workspaceId: runtime.workspaceId,
                  },
                );
                runtime.generationGuard?.assertOpen();
                const worktreePath = worktreeService.getUserWorktreePath(slug);
                const pathExists = await fs.promises
                  .lstat(worktreePath)
                  .then(() => true)
                  .catch((error: NodeJS.ErrnoException) => {
                    if (error.code === 'ENOENT') return false;
                    throw error;
                  });
                if (pathExists) {
                  sendWorktreeFailure(
                    'Failed to create worktree',
                    'Worktree path already exists',
                  );
                  return;
                }
                branchFence = await wtInit.armBranchWorktreeBaseFence({
                  runtime,
                  sessionId,
                  sessionService,
                  base,
                  worktreeRoot: branchWorktreeRoot.normalized,
                  res,
                });
                if (!branchFence) return;
                journal = await createBranchWorktreeJournal({
                  journalPath,
                  targetSessionId,
                  slug,
                  worktreePath,
                  worktreeRoot: branchWorktreeRoot.normalized,
                  // Detached managed worktree: no branch ref exists.
                  worktreeBranch: '',
                  repoTop: base.repoTop,
                  baseCommit: base.headCommit,
                  sidecarPath,
                });
                runtime.generationGuard?.assertOpen();
                const worktreeResult = await worktreeService.createUserWorktree(
                  slug,
                  base.headCommit,
                  {
                    carryDirtyState: true,
                    detached: true,
                    // The worktree sits at the source checkout's HEAD,
                    // which may differ from the main checkout's: capture
                    // the session's own dirty state, not the main's.
                    dirtyStateSource: base.checkoutCwd,
                    // This route persists carriedPaths in the preparation
                    // journal, whose reader refuses oversized records;
                    // bound the carry so the journal stays readable. The
                    // handoff and POST /session write no journal and carry
                    // any size.
                    maxCarriedPathsBytes: CARRIED_PATHS_MAX_BYTES,
                  },
                );
                if (!worktreeResult.success || !worktreeResult.worktree) {
                  await cleanupPrepared();
                  if (
                    sendTypedWorktreeCreateError(res, worktreeResult, {
                      daemonLog,
                      route: 'POST /session/:id/branch',
                      workspaceCwd: runtime.workspaceCwd,
                      slug,
                    })
                  ) {
                    return;
                  }
                  sendWorktreeFailure(
                    worktreeResult.error ?? 'Failed to create worktree',
                  );
                  return;
                }
                worktreeCreated = true;
                // Record the carried overlay in the in-memory journal BEFORE
                // the persist that can throw: if the journal write fails,
                // cleanupPrepared still reads carriedPaths from this variable
                // and can reap the worktree the carry just dirtied. Assigning
                // only from the await's result would leave it undefined on a
                // write failure, handing cleanup an empty exemption set that
                // refuses the dirty checkout forever.
                journal = {
                  ...journal,
                  carriedPaths: worktreeResult.carriedPaths,
                };
                journal = await updateBranchWorktreeJournal(
                  journalPath,
                  journal,
                  'worktree-created',
                );
                runtime.generationGuard?.assertOpen();
                const worktree = {
                  slug,
                  path: worktreeResult.worktree.path,
                  branch: worktreeResult.worktree.branch,
                  baseCommit: base.headCommit,
                  // Carry the base branch so the live summary has the same
                  // base-branch exclusion the sidecar restores after restart
                  // (R9-1); without it, integrating upstream re-lists foreign
                  // commits as this session's loose work.
                  baseBranch: base.branch || undefined,
                };
                await createWorktreeSessionMarker(
                  worktree.path,
                  targetSessionId,
                );
                markerCreated = true;
                journal = await updateBranchWorktreeJournal(
                  journalPath,
                  journal,
                  'marker-created',
                );
                runtime.generationGuard?.assertOpen();
                // originalHeadCommit must describe originalCwd's checkout
                // (the repo top) for the handoff's local_head_moved gate;
                // an unreadable HEAD fails closed rather than disabling the
                // gate with an empty base.
                const repoTopHead = await getHeadCommit(base.repoTop);
                if (!repoTopHead) {
                  await cleanupPrepared();
                  sendWorktreeFailure(
                    'Cannot read the workspace HEAD to record the handoff base',
                  );
                  return;
                }
                await createWorktreeSession(sidecarPath, {
                  slug,
                  worktreePath: worktree.path,
                  worktreeBranch: worktree.branch,
                  originalCwd: base.repoTop,
                  workspaceCwd: runtime.workspaceCwd,
                  originalBranch: base.branch,
                  originalHeadCommit: repoTopHead,
                  // The worktree was created at the source checkout's HEAD,
                  // which may differ from the repo top's HEAD (a session
                  // living in a sibling managed worktree). The promotion
                  // test, exit_worktree and the orphan reaper read this.
                  worktreeBase: base.headCommit,
                  // Record the carried overlay so the orphan reaper can exempt
                  // it (R9-6); the journal already carries the paths for the
                  // prepared cleanup.
                  carriedEntries: worktreeResult.carriedEntries,
                  // The carry came from the session's checkout, which may be
                  // a sibling of the repo top: the reaper's source-side check
                  // must verify THAT checkout, not originalCwd (R5-14).
                  carriedFrom: base.checkoutCwd,
                });
                journal = await updateBranchWorktreeJournal(
                  journalPath,
                  journal,
                  'sidecar-ready',
                );

                runtime.generationGuard?.assertOpen();
                journal = await updateBranchWorktreeJournal(
                  journalPath,
                  journal,
                  'mutation-dispatched',
                );
                runtime.generationGuard?.assertOpen();
                mutationDispatched = true;
                branchFence?.releaseBarrier();
                published = (await runtime.bridge.branchSession(
                  sessionId,
                  {
                    name,
                    ...(atRecordId !== undefined ? { atRecordId } : {}),
                    targetSessionId,
                    persistOnly: true,
                  },
                  { clientId },
                )) as BridgePersistedBranchedSession;
                await clearBranchWorktreeJournalDurable(journalPath);

                runtime.generationGuard?.assertOpen();
                const loaded = await runtime.bridge.loadSession({
                  sessionId: targetSessionId,
                  workspaceCwd: runtime.workspaceCwd,
                  historyReplay: 'response',
                  deferShellAck: true,
                  ...(clientId !== undefined ? { clientId } : {}),
                });
                restored = {
                  ...loaded,
                  displayName: published.displayName,
                  forkedFrom: published.forkedFrom,
                  ...(published.sourceWarnings?.length
                    ? { sourceWarnings: published.sourceWarnings }
                    : {}),
                };
                runtime.generationGuard?.assertOpen();
                const branchAllowedRoot = path.join(
                  base.repoTop,
                  ...branchWorktreeRoot.segments,
                );
                const resolvedBranchAllowedRoot = await realpathAsync(
                  branchAllowedRoot,
                ).catch(() => path.resolve(branchAllowedRoot));
                const changed = await runtime.bridge.changeSessionCwd(
                  targetSessionId,
                  {
                    path: worktree.path,
                    allowedRoots: [resolvedBranchAllowedRoot],
                  },
                );
                runtime.generationGuard?.assertOpen();
                runtime.bridge.setSessionWorktree(targetSessionId, worktree);
                restored.currentCwd = changed.newCwd;
                restored.worktree = worktree;
                if (isClientDisconnected(res)) {
                  const outcome = await releaseDisconnectedSession(
                    runtime,
                    restored,
                  );
                  logDisconnectRelease(
                    daemonLog,
                    runtime,
                    BRANCH_RESTORE_RELEASE_MESSAGES,
                    targetSessionId,
                    outcome,
                  );
                  return;
                }
                res.once('finish', () => {
                  const ack =
                    runtime.bridge.ackRecoveredShells?.(targetSessionId);
                  if (ack) void ack.catch(() => undefined);
                });
                res.status(201).json(redactSdkSurfaceReplay(restored, true));
                return;
              } catch (error) {
                if (published) {
                  await releaseRestored();
                  // If the load monitor latched between branchSession and the
                  // subsequent cold loadSession, preserve the documented 503
                  // retryable contract instead of a 500 activation failure.
                  // The branch + worktree are already committed, so the body
                  // must carry targetSessionId to let the caller rehydrate the
                  // branched child once load subsides — the generic
                  // sendBridgeError load shape omits it for routes that have
                  // not allocated a session yet.
                  if (error instanceof SystemOverloadedError) {
                    const loggedSessionId = targetSessionId;
                    daemonLog?.warn('load admission rejected', {
                      route: 'POST /session/:id/branch',
                      sessionId: loggedSessionId,
                      reason: error.reason,
                      loadRatio: error.loadRatio,
                      eventLoopLagP99Ms: error.eventLoopLagP99Ms,
                      operation: 'branch',
                      workspaceCwd: runtime.workspaceCwd,
                      sourceSessionId: sessionId,
                    });
                    if (res.writable) {
                      res.set('Retry-After', '15');
                      res.status(503).json({
                        error: error.message,
                        code: 'system_overloaded',
                        reason: error.reason,
                        loadRatio: error.loadRatio,
                        eventLoopLagP99Ms: error.eventLoopLagP99Ms,
                        sessionId: targetSessionId,
                      });
                    }
                    return;
                  }
                  if (res.writable) {
                    res.status(500).json({
                      error: 'Branch created but failed to open its worktree',
                      code: 'branch_worktree_activation_failed',
                      sessionId: targetSessionId,
                    });
                  }
                  return;
                }
                const errorKind = (error as { data?: { errorKind?: unknown } })
                  .data?.errorKind;
                const settledPrecommitFailure =
                  isAcpMethodNotFoundError(error) ||
                  error instanceof BranchWhilePromptActiveError ||
                  error instanceof BridgeChannelQuarantinedError ||
                  error instanceof InvalidClientIdError ||
                  error instanceof SessionBusyError ||
                  error instanceof SessionLimitExceededError ||
                  error instanceof SessionNotFoundError ||
                  error instanceof SessionResetPendingError ||
                  errorKind === 'branch_point_invalid' ||
                  errorKind === 'session_not_found' ||
                  errorKind === 'session_busy';
                if (!mutationDispatched || settledPrecommitFailure) {
                  try {
                    await cleanupPrepared();
                  } catch (cleanupError) {
                    daemonLog?.warn('branch worktree cleanup failed', {
                      targetSessionId,
                      error:
                        cleanupError instanceof Error
                          ? cleanupError.message
                          : String(cleanupError),
                    });
                    if (res.writable) {
                      sendWorktreeFailure(
                        'Failed to prepare worktree branch',
                        error,
                      );
                    }
                    return;
                  }
                  if (error instanceof RequestedSessionIdAdmissionError) {
                    sendRequestedSessionIdAdmissionError(
                      res,
                      error,
                      'POST /session/:id/branch',
                    );
                    return;
                  }
                  const fileSystemError = error as NodeJS.ErrnoException;
                  if (
                    typeof fileSystemError.path === 'string' ||
                    typeof fileSystemError.syscall === 'string'
                  ) {
                    if (res.writable) {
                      sendWorktreeFailure(
                        'Failed to prepare worktree branch',
                        error,
                      );
                    }
                    return;
                  }
                  throw error;
                }
                if (res.writable) {
                  res.status(500).json({
                    error:
                      'Branch outcome is unknown; prepared resources were preserved',
                    code: 'branch_worktree_outcome_unknown',
                    sessionId: targetSessionId,
                  });
                }
                return;
              } finally {
                branchFence?.release();
                reservation?.release();
              }
            },
          );
          return;
        }
        // Record the branch point so the change overview's commit fallback can
        // scope this session's window to <baseCommit>..HEAD. A current-checkout
        // branch session has no worktree sidecar to restore it from, so without
        // this capture the fallback would be suppressed permanently (R5-1).
        const branchBaseCommit = await getHeadCommit(runtime.workspaceCwd);
        const result = await runtime.bridge.branchSession(
          sessionId,
          {
            name,
            ...(atRecordId !== undefined ? { atRecordId } : {}),
          },
          { clientId },
        );
        // Persist the branch point next to the new transcript. A checkpoint
        // branch (atRecordId) is persist-only — no live entry exists at branch
        // time, so the in-memory setter below cannot reach it; the restore flow
        // re-applies this sidecar as the start commit (R8-2). Writing it for the
        // live arm too heals that arm's start commit across a daemon restart.
        // Best-effort: a durably committed fork must not fail on a sidecar write.
        if (branchBaseCommit) {
          // Best-effort: writeSessionBranchSidecar never throws (returns false
          // on failure), so a failed persist degrades to the pre-sidecar
          // behavior and the fork stays committed; surface it in the log.
          const persisted = writeSessionBranchSidecar(
            createWorkspaceRuntimeSessionService(
              runtime,
            ).getBranchSessionPathForArchiveState(result.sessionId, 'active'),
            branchBaseCommit,
          );
          if (!persisted) {
            daemonLog?.warn('branch point sidecar write failed', {
              sessionId: result.sessionId,
            });
          }
        }
        if (atRecordId === undefined) {
          const restored = result as BridgeBranchedSession;
          if (branchBaseCommit) {
            runtime.bridge.setSessionBaseCommit?.(
              restored.sessionId,
              branchBaseCommit,
            );
          }
          if (isClientDisconnected(res)) {
            void releaseDisconnectedSession(runtime, restored).then(
              (outcome) => {
                logDisconnectRelease(
                  daemonLog,
                  runtime,
                  LIVE_BRANCH_RELEASE_MESSAGES,
                  restored.sessionId,
                  outcome,
                );
              },
            );
            return;
          }
        }
        if (isClientDisconnected(res)) return;
        // Branch/side-task responses carry the same replay snapshot shape as
        // load; apply the same redaction (#9234). The helper returns its
        // input unchanged when no replay arrays are present (checkpoint
        // branches), so apply it unconditionally rather than re-deriving the
        // bridge's variant discrimination here.
        res
          .status(201)
          .json(
            redactSdkSurfaceReplay(
              result as BridgeBranchedSession,
              runtime.trusted,
            ),
          );
      },
      { rejectStandalone: true },
    ),
  );

  app.post(
    '/session/:id/side-task',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/side-task',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        let name =
          typeof body?.['name'] === 'string' ? body['name'] : undefined;
        if (name) {
          // eslint-disable-next-line no-control-regex
          name = Array.from(name.replace(/[\x00-\x1F\x7F-\x9F]/g, ''))
            .slice(0, 200)
            .join('');
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const result = await runtime.bridge.createSideTaskSession(
          sessionId,
          { name },
          { clientId },
        );
        try {
          runtime.generationGuard?.assertOpen();
        } catch (error) {
          if (!result.attached) {
            const killed = await runtime.bridge
              .killSession(result.sessionId, { requireZeroAttaches: true })
              .catch(() => false);
            if (killed) {
              const removed = await createWorkspaceRuntimeSessionService(
                runtime,
              )
                .removeSession(result.sessionId)
                .catch(() => false);
              if (removed) runtime.bridge.markSessionCatalogChanged();
            }
          } else {
            await runtime.bridge
              .detachClient(result.sessionId, result.clientId)
              .catch(() => {});
          }
          throw error;
        }
        if (isClientDisconnected(res)) {
          // Side tasks take only `name`, so there is no worktree or branch
          // reservation to roll back here.
          releaseDisconnectedSideTask(runtime, result, daemonLog);
          return;
        }
        res.status(201).json(redactSdkSurfaceReplay(result, runtime.trusted));
      },
      { rejectStandalone: true },
    ),
  );

  app.post(
    '/session/:id/fork',
    mutate(),
    withRestrictedMutableSession(
      'POST /session/:id/fork',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const directive = body['directive'];
        if (typeof directive !== 'string' || directive.trim().length === 0) {
          res.status(400).json({
            error: '`directive` is required and must be a non-empty string',
            code: 'missing_directive',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const result = await runtime.bridge.launchSessionForkAgent(
          sessionId,
          directive,
          clientId !== undefined ? { clientId } : undefined,
        );
        try {
          runtime.generationGuard?.assertOpen();
        } catch (error) {
          if (result.launched) {
            await runtime.bridge
              .killSession(result.sessionId, { requireZeroAttaches: true })
              .catch(() => {});
          }
          throw error;
        }
        res.status(202).json(result);
      },
      { cwdBound: true },
    ),
  );

  // A person's "send to another session" from Web Shell: the open session
  // is the caller, and the launcher of its workspace runs the launch.
  app.post(
    '/session/:id/sub-sessions',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/sub-sessions',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const prompt = body['prompt'];
        if (
          typeof prompt !== 'string' ||
          prompt.trim().length === 0 ||
          prompt.length > MAX_SUB_SESSION_PROMPT_CHARS
        ) {
          res.status(400).json({
            code: 'invalid_sub_session_prompt',
            error: `\`prompt\` must be a non-empty string of at most ${MAX_SUB_SESSION_PROMPT_CHARS} characters`,
          });
          return;
        }
        const destination = parseSubSessionWorkspace(
          body,
          res,
          deps.managedSubSessionBinding,
        );
        if (destination === null) return;
        const targetSessionId = body['targetSessionId'];
        if (
          targetSessionId !== undefined &&
          (destination.daemon !== undefined
            ? parseCallerSuppliedSessionId(targetSessionId).kind !== 'valid'
            : !isValidCronTaskRoutingId(targetSessionId))
        ) {
          res.status(400).json({
            code: 'invalid_sub_session_target',
            error:
              destination.daemon !== undefined
                ? '`targetSessionId` must be the full remote session UUID'
                : `\`targetSessionId\` must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters`,
          });
          return;
        }
        const launcher = (
          req.app.locals as {
            subSessionLauncherFor?: (
              runtime: WorkspaceRuntime,
            ) => SubSessionLauncher | undefined;
          }
        ).subSessionLauncherFor?.(runtime);
        if (!launcher) {
          res.status(501).json({
            code: 'sub_session_send_unavailable',
            error: 'This session cannot start sub-sessions.',
          });
          return;
        }
        let result: Awaited<ReturnType<SubSessionLauncher['launchForPerson']>>;
        try {
          result = await launcher.launchForPerson({
            callerSessionId: sessionId,
            prompt: prompt.trim(),
            ...destination,
            ...(typeof targetSessionId === 'string'
              ? { sessionId: targetSessionId }
              : {}),
          });
        } catch (error) {
          if (error instanceof ManagedLocalSubSessionClientError) {
            res
              .status(error.status ?? 502)
              .json({ code: error.code, error: error.message });
            return;
          }
          if (
            !(error instanceof DaemonLinkError) &&
            !(error instanceof SubSessionLaunchRefusal) &&
            (!(error instanceof Error) || error.constructor !== Error)
          ) {
            throw error;
          }
          res.status(409).json({
            code: 'sub_session_send_refused',
            error: error.message,
          });
          return;
        }
        res.status(202).json({
          sessionId: result.sessionId,
          ...(result.daemonLink !== undefined
            ? {
                daemonLink: result.daemonLink,
                workspaceId: result.workspaceId,
                workspaceGeneration: result.workspaceGeneration,
              }
            : {}),
          ...pickManagedTaskFields(result),
          ...(result.workspaceCwd !== undefined
            ? { workspaceCwd: result.workspaceCwd }
            : {}),
          ...(result.taskId !== undefined ? { taskId: result.taskId } : {}),
        });
      },
      { rejectStandalone: true },
    ),
  );

  app.post(
    '/session/:id/cd',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/cd',
      async (req, res, sessionId, runtime) => {
        if (isInternalWorkspaceRuntime(runtime)) {
          logSessionRoutingFailure(
            'POST /session/:id/cd',
            'non_primary_session_route_not_supported',
            {
              sessionId,
              workspaceId: runtime.workspaceId,
              workspaceCwd: runtime.workspaceCwd,
            },
          );
          sendNonPrimarySessionRouteUnsupported(
            res,
            'POST /session/:id/cd',
            sessionId,
            runtime,
          );
          return;
        }
        const body = safeBody(req);
        const targetPath = body['path'];
        if (
          typeof targetPath !== 'string' ||
          targetPath.length === 0 ||
          !path.isAbsolute(targetPath)
        ) {
          res.status(400).json({
            error: '`path` is required and must be an absolute path',
            code: 'invalid_path',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        await runtime.waitForBranchWorktreeRecovery?.();
        runtime.generationGuard?.assertOpen();
        const result = await runtime.bridge.changeSessionCwd(
          sessionId,
          {
            path: targetPath,
            ...(!runtime.primary
              ? { allowedRoots: [runtime.workspaceCwd] }
              : {}),
          },
          clientId !== undefined ? { clientId } : undefined,
        );
        runtime.generationGuard?.assertOpen();
        res.status(200).json(result);
      },
      { cwdBound: 'always', rejectStandalone: true },
    ),
  );

  const retirementPath = '/session/:id/retirements/:operationId';
  const retirementId = z.string().uuid();
  const retirementRuntimes = () =>
    workspaceRegistry
      .listAll()
      .filter(
        (runtime) =>
          runtime.trusted &&
          !isInternalWorkspaceRuntime(runtime) &&
          !runtime.routeFileSystemFactory.sshWorkspace &&
          runtime.bridge.getSessionRetirement !== undefined,
      );
  const sendRetirement = (
    res: Response,
    receipt: NonNullable<
      ReturnType<NonNullable<AcpSessionBridge['getSessionRetirement']>>
    >,
  ) =>
    res
      .set('Cache-Control', 'no-store')
      .status(receipt.state === 'retired' ? 200 : 202)
      .json(receipt);
  app.get(retirementPath, (req, res) => {
    const sessionId = requireSessionId(req, res);
    if (sessionId === null) return;
    const operation = retirementId.safeParse(req.params['operationId']);
    if (!operation.success) {
      res.status(400).json({ code: 'invalid_session_retirement' });
      return;
    }
    const route = 'GET /session/:id/retirements/:operationId';
    try {
      const receipts = retirementRuntimes().flatMap(({ bridge }) => {
        const receipt = bridge.getSessionRetirement?.(
          sessionId,
          operation.data,
        );
        return receipt ? [receipt] : [];
      });
      if (receipts.length === 1 && receipts[0])
        sendRetirement(res, receipts[0]);
      else if (receipts.length > 1)
        res.status(409).json({ code: 'session_retire_identity_conflict' });
      else res.status(404).json({ code: 'session_retire_receipt_unavailable' });
    } catch (error) {
      sendBridgeError(res, error, { route, sessionId });
    }
  });

  app.put(retirementPath, mutate(), async (req, res) => {
    const sessionId = requireSessionId(req, res);
    if (sessionId === null) return;
    const operation = retirementId.safeParse(req.params['operationId']);
    const expected = retirementId.safeParse(
      safeBody(req)['expectedEventEpoch'],
    );
    if (!operation.success || !expected.success) {
      res.status(400).json({ code: 'invalid_session_retirement' });
      return;
    }
    const identity = {
      sessionId,
      eventEpoch: expected.data,
      operationId: operation.data,
    };
    const route = 'PUT /session/:id/retirements/:operationId';
    try {
      const existing = retirementRuntimes().flatMap((runtime) => {
        const receipt = runtime.bridge.getSessionRetirement?.(sessionId);
        return receipt ? [{ runtime, receipt }] : [];
      });
      const recorded = existing[0];
      if (recorded) {
        if (
          existing.length !== 1 ||
          recorded.receipt.operationId !== identity.operationId ||
          recorded.receipt.eventEpoch !== identity.eventEpoch
        ) {
          res
            .status(409)
            .json({ ...identity, code: 'session_retire_identity_conflict' });
          return;
        }
        if (!recorded.receipt.awaitingFenceSync) {
          sendRetirement(res, recorded.receipt);
          return;
        }
      }
      const runtime =
        recorded?.runtime ??
        (await resolveOwnerSessionRuntime(sessionId, res, route))?.runtime;
      if (!runtime) return;
      setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
      if (
        !retirementRuntimes().includes(runtime) ||
        !runtime.bridge.retireSessionIfIdle
      ) {
        res
          .status(409)
          .json({ ...identity, code: 'session_retire_unavailable' });
        return;
      }
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;
      runtime.generationGuard?.assertOpen();
      const receipt = await runtime.bridge.retireSessionIfIdle(
        identity,
        clientId === undefined ? undefined : { clientId },
      );
      invalidateSessionListsAndMarkCatalog(runtime, ['active', 'archived']);
      sendRetirement(res, receipt);
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? error.code
          : undefined;
      if (
        code === 'session_retire_busy' ||
        code === 'session_retire_unavailable' ||
        code === 'session_retire_epoch_mismatch' ||
        code === 'session_retire_identity_conflict'
      ) {
        res.status(409).json({
          ...identity,
          code,
          ...(code === 'session_retire_busy'
            ? { definitivelyNotStarted: true }
            : {}),
        });
      } else sendBridgeError(res, error, { route, sessionId });
    }
  });

  app.get(
    '/session/:id/status',
    withOwnerReadSession(
      'GET /session/:id/status',
      async (_req, res, sessionId, runtime) => {
        const service = createWorkspaceRuntimeSessionService(runtime);
        // Bridge entries re-created on restart/reload carry no prs; reconcile
        // the persisted sidecar before reading so fresher snapshots and empty
        // tombstones update live state without regressing newer in-memory
        // writes. Best-effort: an unreadable sidecar omits bindings.
        const prsUnreadable = await hydrateSessionPrsForStatus(
          service.getPrSessionPathForArchiveState(sessionId, 'active'),
          sessionId,
          runtime.bridge,
          daemonLog,
        );
        const summary = { ...runtime.bridge.getSessionSummary(sessionId) };
        if (!summary.displayName?.trim()) {
          const persistedDisplayName = await hydrateSessionDisplayName({
            storageSessionId: sessionId,
            sessionService: service,
          });
          if (persistedDisplayName) {
            summary.displayName = persistedDisplayName;
          }
        }
        try {
          summary.lastUserPromptAt =
            runtime.trusted === false
              ? await service.getLastUserPromptAt(sessionId, 'active', {
                  allowSidecarWrite: false,
                })
              : await service.getLastUserPromptAt(sessionId);
        } catch {
          // An unreadable transcript omits the optional field, not the summary.
          summary.lastUserPromptAt = undefined;
        }
        try {
          summary.recencyAt = laterActivityTimestamp(
            summary.recencyAt,
            await service.getSessionRecencyAt(sessionId, 'active', {
              allowSidecarWrite: runtime.trusted !== false,
            }),
          );
        } catch {
          // Keep a live value when persisted metadata cannot be read.
        }
        runtime.generationGuard?.assertOpen();
        const hasLivePrs = Boolean(summary.prs && summary.prs.length > 0);
        res.status(200).json({
          ...summary,
          ...(prsUnreadable && !hasLivePrs ? { prsUnreadable: true } : {}),
          ...(runtime.bridge.retireSessionIfIdle
            ? {
                sessionId,
                eventEpoch: runtime.bridge.getSessionEventEpoch(sessionId),
              }
            : {}),
        });
      },
    ),
  );

  registerSessionTranscriptRoutes(app, {
    resolveHistory: deps.resolveHistory,
    workspaceRegistry,
    archiveCoordinator,
    exportChannel: deps.exportChannel,
    mutate,
    sendBridgeError,
    captureRuntimeGenerationAssertion,
    resolveQualifiedSessionTarget,
    resolveQualifiedSessionRuntime,
    resolveTranscriptSessionRuntime,
  });

  app.get(
    '/session/:id/context',
    async (req, res, next) => {
      const sessionId = req.params['id'];
      const key = sessionId
        ? parseVirtualSubagentSessionId(sessionId)
        : undefined;
      if (!sessionId || !key) {
        next();
        return;
      }
      try {
        const runtime = await resolveSubagentSessionRuntime(
          res,
          'GET /session/:id/context',
          key.parentSessionId,
        );
        if (!runtime) return;
        await runOwnerRuntimeActivity(runtime, async () => {
          res.status(200).json({
            v: 1,
            sessionId,
            workspaceCwd: runtime.workspaceCwd,
            state: {},
          });
        });
      } catch (err) {
        sendBridgeError(res, err, {
          route: 'GET /session/:id/context',
          sessionId,
        });
      }
    },
    withOwnerReadSession(
      'GET /session/:id/context',
      async (_req, res, sessionId, runtime) => {
        const status = await sessionStatus(runtime).context(sessionId);
        res
          .status(200)
          .json(
            runtime.trusted
              ? status
              : redactWorkflowModeFromSessionState(status),
          );
      },
    ),
  );

  app.get(
    '/session/:id/context-usage',
    withOwnerReadSession(
      'GET /session/:id/context-usage',
      async (req, res, sessionId, runtime) => {
        res.status(200).json(
          await sessionStatus(runtime).contextUsage(sessionId, {
            detail: req.query['detail'] === 'true',
          }),
        );
      },
    ),
  );

  app.get(
    '/session/:id/stats',
    withOwnerReadSession(
      'GET /session/:id/stats',
      async (req, res, sessionId, runtime) => {
        sendSessionStatsConditional(
          req,
          res,
          await sessionStatus(runtime).stats(sessionId),
        );
      },
    ),
  );

  app.get(
    '/session/:id/supported-commands',
    async (req, res, next) => {
      const sessionId = req.params['id'];
      const key = sessionId
        ? parseVirtualSubagentSessionId(sessionId)
        : undefined;
      if (!sessionId || !key) {
        next();
        return;
      }
      try {
        const runtime = await resolveSubagentSessionRuntime(
          res,
          'GET /session/:id/supported-commands',
          key.parentSessionId,
        );
        if (!runtime) return;
        await runOwnerRuntimeActivity(runtime, async () => {
          res.status(200).json({
            v: 1,
            sessionId,
            availableCommands: [],
            availableSkills: [],
          });
        });
      } catch (err) {
        sendBridgeError(res, err, {
          route: 'GET /session/:id/supported-commands',
          sessionId,
        });
      }
    },
    withOwnerReadSession(
      'GET /session/:id/supported-commands',
      async (_req, res, sessionId, runtime) => {
        const status =
          await sessionStatus(runtime).supportedCommands(sessionId);
        res
          .status(200)
          .json(
            runtime.trusted
              ? status
              : redactWorkflowsFromSupportedCommands(status),
          );
      },
    ),
  );

  app.get(
    '/session/:id/tasks',
    withOwnerReadSession(
      'GET /session/:id/tasks',
      async (req, res, sessionId, runtime) => {
        const status = await sessionStatus(runtime).tasks(sessionId, {
          // Same fail-closed shape as the workflow control surfaces:
          // opting in here leaks strictly more than the redacted
          // supported-commands surface on an untrusted workspace.
          includeWorkflows:
            runtime.trusted && req.query['includeWorkflows'] === 'true',
          ...(req.query['includeMonitorEvents'] === 'true'
            ? { includeMonitorEvents: true }
            : {}),
        });
        if (req.query['includeSubSessions'] !== 'true') {
          sendSessionTasksConditional(req, res, status);
          return;
        }
        // The daemon, not the child, follows these launches, so it lists
        // them here beside the child's own tasks.
        const launcher = (
          req.app.locals as {
            subSessionLauncherFor?: (
              runtime: WorkspaceRuntime,
            ) => SubSessionLauncher | undefined;
          }
        ).subSessionLauncherFor?.(runtime);
        // A client that cannot tell a session on a linked daemon from one
        // here would open the wrong session, so those rows are opt-in.
        const includeRemote = req.query['includeRemoteSubSessions'] === 'true';
        const includeManaged =
          req.query['includeManagedSubSessions'] === 'true';
        sendSessionTasksConditional(req, res, {
          ...status,
          subSessions: (launcher?.listOutgoing(sessionId) ?? [])
            .filter(
              (task) =>
                (includeRemote || task.daemonLink === undefined) &&
                (includeManaged || task.managedWorkspaceId === undefined),
            )
            .map((task) => ({
              kind: 'session',
              ...task,
              runtimeMs: Math.max(
                0,
                (task.endTime ?? status.now) - task.startTime,
              ),
            })),
        });
      },
    ),
  );

  app.get(
    '/session/:id/tasks/:taskId/runtime',
    withOwnerReadSession(
      'GET /session/:id/tasks/:taskId/runtime',
      async (req, res, sessionId, runtime) => {
        const taskId = req.params['taskId'];
        if (!taskId) {
          res.status(400).json({
            error: '`taskId` route parameter is required',
          });
          return;
        }
        const result = await forwardSessionTaskRuntimeRead(
          runtime.bridge,
          sessionId,
          taskId,
          req.query['tailBytes'],
        );
        if (!result.ok) {
          res.status(400).json({ error: result.error });
          return;
        }
        res.status(200).json(result.data);
      },
    ),
  );

  app.get(
    '/session/:id/agents',
    withOwnerReadSession(
      'GET /session/:id/agents',
      async (_req, res, sessionId, runtime) => {
        res.status(200).json(await sessionStatus(runtime).agents(sessionId));
      },
    ),
  );

  app.get(
    '/session/:id/agent-trace',
    withOwnerReadSession(
      'GET /session/:id/agent-trace',
      async (req, res, sessionId, runtime) => {
        const rootAgentId = req.query['rootAgentId'];
        if (
          rootAgentId !== undefined &&
          (typeof rootAgentId !== 'string' ||
            rootAgentId.length === 0 ||
            rootAgentId.length > MAX_VIRTUAL_SESSION_ID_PART_LENGTH)
        ) {
          res.status(400).json({
            error: '`rootAgentId` must be a non-empty agent id',
            code: 'invalid_root_agent_id',
          });
          return;
        }
        res
          .status(200)
          .json(
            await sessionStatus(runtime).agentTrace(sessionId, rootAgentId),
          );
      },
    ),
  );

  app.get(
    '/session/:id/saved-workflows/:name',
    withOwnerReadSession(
      'GET /session/:id/saved-workflows/:name',
      async (req, res, sessionId, runtime) => {
        const name = req.params['name'];
        if (!name) {
          res.status(400).json({
            error: '`name` route parameter is required',
          });
          return;
        }
        // An untrusted workspace fails closed with the same envelope the
        // child returns for an unknown name, mirroring the supported-commands
        // redaction rather than leaking a distinguishable error.
        res
          .status(200)
          .json(
            runtime.trusted
              ? await sessionStatus(runtime).savedWorkflow(sessionId, name)
              : { v: 1, sessionId, name, workflow: null },
          );
      },
    ),
  );

  app.get(
    '/session/:id/lsp',
    withOwnerReadSession(
      'GET /session/:id/lsp',
      async (_req, res, sessionId, runtime) => {
        res.status(200).json(await sessionStatus(runtime).lsp(sessionId));
      },
    ),
  );

  app.post(
    '/session/:id/mcp-app/tools/call',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/mcp-app/tools/call',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        if (!clientId) {
          res
            .status(403)
            .json({ error: 'MCP App calls require a session-bound client id' });
          return;
        }
        const body = safeBody(req);
        const { serverName, resourceUri, name, arguments: args } = body;
        if (
          typeof serverName !== 'string' ||
          !serverName ||
          typeof resourceUri !== 'string' ||
          !resourceUri.startsWith('ui://') ||
          typeof name !== 'string' ||
          !name ||
          !args ||
          typeof args !== 'object' ||
          Array.isArray(args)
        ) {
          res.status(400).json({ error: 'Invalid MCP App tool call' });
          return;
        }
        const abort = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) abort.abort();
        };
        res.once('close', onClose);
        try {
          res.json(
            await runtime.bridge.callMcpAppTool(
              sessionId,
              {
                serverName,
                resourceUri,
                name,
                arguments: args as Record<string, unknown>,
              },
              abort.signal,
              { clientId },
            ),
          );
        } finally {
          res.off('close', onClose);
        }
      },
      { cwdBound: 'always' },
    ),
  );

  // Generated UI view state. Reads and writes go to the session's live owner
  // and never fall back to another runtime; a card id outside the minted
  // grammar is rejected before it reaches the agent.
  const generatedUiStateRequest = (
    req: Request,
    res: Response,
  ): { clientId: string; cardId: string } | undefined => {
    const clientId = parseClientIdHeader(req, res);
    if (clientId === null) return undefined;
    if (!clientId) {
      res
        .status(403)
        .json({ error: 'View state requires a session-bound client id' });
      return undefined;
    }
    const cardId = req.params['cardId'];
    if (!cardId || !GENERATED_UI_CARD_ID_PATTERN.test(cardId)) {
      res
        .status(400)
        .json({ error: 'Invalid card id', code: 'invalid_card_id' });
      return undefined;
    }
    return { clientId, cardId };
  };

  app.get(
    '/session/:id/generated-ui/state/:cardId',
    withOwnerReadSession(
      'GET /session/:id/generated-ui/state/:cardId',
      async (req, res, sessionId, runtime) => {
        const request = generatedUiStateRequest(req, res);
        if (!request) return;
        try {
          res
            .status(200)
            .json(
              await runtime.bridge.getGeneratedUiState(
                sessionId,
                request.cardId,
                { clientId: request.clientId },
              ),
            );
        } catch (err) {
          sendBridgeError(res, err, {
            route: 'GET /session/:id/generated-ui/state/:cardId',
            sessionId,
          });
        }
      },
      { cwdBound: true },
    ),
  );

  app.put(
    '/session/:id/generated-ui/state/:cardId',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'PUT /session/:id/generated-ui/state/:cardId',
      async (req, res, sessionId, runtime) => {
        const request = generatedUiStateRequest(req, res);
        if (!request) return;
        const body = safeBody(req);
        const baseRevision = body['baseRevision'];
        if (
          !Number.isSafeInteger(baseRevision) ||
          (baseRevision as number) < 0 ||
          !Object.hasOwn(body, 'value')
        ) {
          res.status(400).json({
            error: 'Expected a non-negative baseRevision and a value',
            code: 'invalid_state',
          });
          return;
        }
        try {
          const result = await runtime.bridge.setGeneratedUiState(
            sessionId,
            request.cardId,
            { baseRevision: baseRevision as number, value: body['value'] },
            { clientId: request.clientId },
          );
          const status =
            result.outcome === 'saved'
              ? 200
              : result.outcome === 'stale'
                ? 409
                : 413;
          res.status(status).json(result);
        } catch (err) {
          sendBridgeError(res, err, {
            route: 'PUT /session/:id/generated-ui/state/:cardId',
            sessionId,
          });
        }
      },
      { cwdBound: 'always' },
    ),
  );

  app.get(
    '/session/:id/resources',
    withOwnerReadSession(
      'GET /session/:id/resources',
      async (_req, res, sessionId, runtime) => {
        res.status(200).json(await sessionStatus(runtime).resources(sessionId));
      },
    ),
  );

  // GET /session/:id/hooks — read-only session-scoped hook status.
  app.get(
    '/session/:id/hooks',
    withOwnerReadSession(
      'GET /session/:id/hooks',
      async (req, res, sessionId, runtime) => {
        const status = await sessionStatus(runtime).hooks(sessionId, {
          includeHealth: req.query['includeHealth'] === 'true',
        });
        res.status(200).json(sanitizeChildHooksStatus(status));
      },
    ),
  );

  app.get(
    '/session/:id/sources',
    withOwnerReadSession(
      'GET /session/:id/sources',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const result = await sessionStatus(runtime).sources(
          sessionId,
          clientId !== undefined ? { clientId } : undefined,
        );
        // Older clients reject the entire list on an unknown locator.
        const includeSessions =
          req.query['includeSessions'] === 'true' &&
          sessionSourceSessionsEnabled();
        res.status(200).json(
          includeSessions
            ? result
            : {
                revision: result.revision,
                sources: result.sources.filter(
                  (source) => source.locator.type !== 'session',
                ),
              },
        );
      },
    ),
  );

  app.post(
    '/session/:id/sources',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/sources',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        if (clientId === undefined) {
          res.status(403).json({
            error: 'Source mutations require a session-bound client id',
            code: 'client_id_required',
          });
          return;
        }
        const input = req.body as SessionSourceInput;
        if (
          input?.locator?.type === 'session' &&
          (input.locator.scope !== 'external' ||
            !sessionSourceSessionsEnabled())
        ) {
          res.status(400).json({
            code: 'invalid_source',
            error: 'Unsupported session source',
          });
          return;
        }
        const result = await runtime.bridge.upsertSessionSource(
          sessionId,
          input,
          { clientId },
        );
        res.status(200).json(result);
      },
    ),
  );

  app.delete(
    '/session/:id/sources/:sourceId',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'DELETE /session/:id/sources/:sourceId',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        if (clientId === undefined) {
          res.status(403).json({
            error: 'Source mutations require a session-bound client id',
            code: 'client_id_required',
          });
          return;
        }
        const result = await runtime.bridge.removeSessionSource(
          sessionId,
          req.params['sourceId']!,
          { clientId },
        );
        res.status(200).json(result);
      },
    ),
  );

  const artifactSessionId = z
    .string()
    .min(1)
    .max(256)
    .refine((id) => id.trim().length > 0)
    .transform(normalizeSessionIdForLookup);
  const artifactQuery = z
    .object({
      sessionIds: z.array(artifactSessionId).min(1).max(100),
    })
    .strict();
  const artifactDeletion = z
    .object({
      artifacts: z
        .array(
          z
            .object({
              sessionId: artifactSessionId,
              artifactId: z
                .string()
                .min(1)
                .max(200)
                .refine((id) => id.trim().length > 0),
            })
            .strict(),
        )
        .min(1)
        .max(100),
    })
    .strict();

  for (const operation of ['all', 'query', 'delete'] as const) {
    const route =
      '/workspaces/:workspace/artifact-library' +
      (operation === 'all' ? '' : `/${operation}`);
    const handler: RequestHandler = async (req, res) => {
      const selected = new Map<string, Set<string>>();
      if (operation === 'query') {
        const parsed = artifactQuery.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({
            code: 'invalid_artifact_library_request',
            error: 'Expected 1–100 sessionIds.',
          });
          return;
        }
        for (const id of parsed.data.sessionIds) selected.set(id, new Set());
      } else if (operation === 'delete') {
        const parsed = artifactDeletion.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({
            code: 'invalid_artifact_library_request',
            error: 'Expected 1–100 artifacts with sessionId and artifactId.',
          });
          return;
        }
        for (const { sessionId, artifactId } of parsed.data.artifacts) {
          const ids = selected.get(sessionId) ?? new Set<string>();
          ids.add(artifactId);
          selected.set(sessionId, ids);
        }
      }
      if (deps.sessionArtifactsPersistenceAvailable === false) {
        res.status(409).json({
          code: 'artifact_library_unavailable',
          error: 'Artifact persistence is unavailable',
        });
        return;
      }
      let stream: ArtifactLibraryStream | undefined;
      try {
        const runtime = await resolveQualifiedSessionRuntime(
          req,
          res,
          route,
          [],
          'any',
        );
        if (!runtime) return;
        const assertOpen = captureRuntimeGenerationAssertion(runtime);
        const cache = artifactCache(runtime);
        const response = await runOwnerRuntimeActivity(runtime, () =>
          runWithWorkspaceRuntimeStorage(runtime, async () => {
            assertOpen?.();
            if (operation === 'all') {
              for (const id of await cache.sessionIds())
                selected.set(id, new Set());
            }
            const readResults: WorkspaceSessionArtifactsEnvelope[] = [];
            const errors: Array<
              ReturnType<typeof artifactLibraryMemberError> & {
                sessionId: string;
              }
            > = [];
            const removed: ArtifactLibraryRemovalResult[] = [];
            const groups = [...selected];
            const processGroup = async ([sessionId, artifactIds]: [
              string,
              Set<string>,
            ]) => {
              const run = async () => {
                assertOpen?.();
                const owner =
                  workspaceRegistry.resolveLiveSessionOwner(sessionId);
                if (owner.kind === 'unavailable')
                  throw new ArtifactLibraryRequestError(
                    503,
                    'workspace_runtime_unavailable',
                    'Session owner is unavailable.',
                  );
                if (owner.kind === 'ambiguous')
                  throw new ArtifactLibraryRequestError(
                    500,
                    'ambiguous_session_owner',
                    'Session has multiple live owners.',
                  );
                if (owner.kind === 'found' && owner.runtime !== runtime)
                  throw new ArtifactLibraryRequestError(
                    409,
                    'session_workspace_conflict',
                    'Session belongs to another workspace.',
                  );
                if (isInternalWorkspaceRuntime(runtime)) {
                  const service = createWorkspaceRuntimeSessionService(runtime);
                  const location = await service.getSessionLocation(sessionId);
                  if (location === 'conflict')
                    throw new SessionConflictError(sessionId);
                  if (
                    !location ||
                    !(await readLoadableLiveConversationMetadata(
                      sessionId,
                      service,
                    ))
                  )
                    throw new SessionNotFoundError(sessionId);
                }
                assertOpen?.();
                if (operation !== 'delete')
                  return { session: await cache.read(sessionId) };
                cache.invalidate(sessionId);
                try {
                  return {
                    removed: await removeWorkspaceLibraryArtifacts(
                      runtime,
                      sessionId,
                      [...artifactIds],
                      () => assertOpen?.(),
                    ),
                  };
                } finally {
                  cache.invalidate(sessionId);
                }
              };
              try {
                const result =
                  operation === 'delete'
                    ? await archiveCoordinator.runExclusiveMany(
                        [sessionId],
                        run,
                      )
                    : await archiveCoordinator.runSharedMany([sessionId], run);
                return { sessionId, artifactIds, result };
              } catch (error) {
                return {
                  sessionId,
                  artifactIds,
                  error: artifactLibraryMemberError(error),
                };
              }
            };
            let succeeded = 0;
            let failed = 0;
            let skipped = 0;
            const consume = async (
              item: Awaited<ReturnType<typeof processGroup>>,
            ) => {
              if (item.error) {
                if (operation === 'delete') {
                  for (const artifactId of item.artifactIds)
                    removed.push({
                      sessionId: item.sessionId,
                      artifactId,
                      error: item.error,
                    });
                } else if (
                  operation !== 'all' ||
                  item.error.code !== 'session_not_found'
                ) {
                  failed++;
                  const error = { sessionId: item.sessionId, ...item.error };
                  if (stream) await stream.send('session_error', error);
                  else errors.push(error);
                } else skipped++;
              } else if (item.result?.session) {
                succeeded++;
                if (stream)
                  await stream.send('session', { ...item.result.session });
                else readResults.push(item.result.session);
              } else if (item.result?.removed) {
                removed.push(...item.result.removed);
              }
            };
            if (operation === 'delete') {
              for (
                let offset = 0;
                offset < groups.length;
                offset += ARTIFACT_LIBRARY_CONCURRENCY
              ) {
                const batch = await Promise.all(
                  groups
                    .slice(offset, offset + ARTIFACT_LIBRARY_CONCURRENCY)
                    .map(processGroup),
                );
                assertOpen?.();
                for (const item of batch) await consume(item);
              }
            } else {
              if (res.destroyed) return;
              res.vary('Accept');
              if (
                req.accepts(['application/json', 'text/event-stream']) ===
                'text/event-stream'
              ) {
                if (
                  !checkSseAdmission({
                    surface: 'artifactLibrary',
                    req,
                    res,
                    caps: deps.sseAdmissionCaps,
                    daemonLog: deps.daemonLog,
                  })
                ) {
                  return;
                }
                countSseStream('artifactLibrary', req, res);
                stream = new ArtifactLibraryStream(res);
                await stream.send('start', { total: groups.length });
              }
              const results: Array<Awaited<ReturnType<typeof processGroup>>> =
                [];
              let next = 0;
              let stopped = false;
              const worker = async () => {
                try {
                  while (
                    !stopped &&
                    !res.destroyed &&
                    !stream?.closed &&
                    next < groups.length
                  ) {
                    assertOpen?.();
                    const index = next++;
                    const item = await processGroup(groups[index]!);
                    assertOpen?.();
                    if (res.destroyed || stream?.closed) return;
                    if (stream) await consume(item);
                    else results[index] = item;
                  }
                } catch (error) {
                  stopped = true;
                  throw error;
                }
              };
              await cache.runBatchRead(
                groups.map(([sessionId]) => sessionId),
                async () => {
                  const workers = await Promise.allSettled(
                    Array.from(
                      {
                        length: Math.min(
                          ARTIFACT_LIBRARY_CONCURRENCY,
                          groups.length,
                        ),
                      },
                      worker,
                    ),
                  );
                  const rejected = workers.find(
                    (result) => result.status === 'rejected',
                  );
                  if (rejected?.status === 'rejected') throw rejected.reason;
                },
                {
                  cancelOnClose: res,
                  canPrefetchSession: (sessionId) =>
                    !isInternalWorkspaceRuntime(runtime) &&
                    workspaceRegistry.resolveLiveSessionOwner(sessionId)
                      .kind === 'not_found',
                },
              );
              if (res.destroyed || stream?.closed) return;
              assertOpen?.();
              if (stream) {
                await stream.send('complete', {
                  total: groups.length,
                  succeeded,
                  failed,
                  skipped,
                });
                return;
              }
              for (const item of results) await consume(item);
            }
            assertOpen?.();
            return operation === 'delete'
              ? { v: 1, results: removed }
              : { v: 1, sessions: readResults, errors };
          }),
        );
        // headersSent: an SSE admission refusal inside the closure already
        // answered 503; the JSON fallback must not double-send.
        if (!stream && !res.destroyed && !res.headersSent)
          res.status(200).set('Cache-Control', 'no-store').json(response);
      } catch (error) {
        if (stream) {
          if (!stream.closed)
            await stream
              .send(
                'error',
                error instanceof WorkspaceGenerationClosedError
                  ? {
                      status: 503,
                      code: 'workspace_runtime_unavailable',
                      message: 'Workspace runtime is not active.',
                    }
                  : { ...artifactLibraryMemberError(error) },
              )
              .catch(() => undefined);
        } else if (!res.destroyed) sendBridgeError(res, error, { route });
      } finally {
        stream?.end();
      }
    };
    if (operation === 'all') app.get(route, handler);
    else if (operation === 'delete')
      app.post(route, mutate({ strict: true }), handler);
    else app.post(route, handler);
  }

  registerWorkspaceResourceRoutes(app, {
    resolveHistory: deps.resolveHistory,
    sessionArtifactsPersistenceAvailable:
      deps.sessionArtifactsPersistenceAvailable,
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    daemonLog,
    sendBridgeError,
    sendArtifactValidationError,
    captureRuntimeGenerationAssertion,
    resolveQualifiedSessionRuntime,
    runOwnerRuntimeActivity,
    artifactCache,
    invalidateArtifactCache: (runtime, id) =>
      workspaceArtifactCaches.get(runtime)?.invalidate(id),
  });

  app.get(
    '/session/:id/artifacts',
    withOwnerReadSession(
      'GET /session/:id/artifacts',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        try {
          const filter = normalizeSessionArtifactListFilter({
            turnId: req.query['turnId'],
            turnIds: req.query['turnIds'],
          });
          res
            .status(200)
            .json(
              await runtime.bridge.getSessionArtifacts(
                sessionId,
                clientId !== undefined ? { clientId } : undefined,
                filter,
              ),
            );
        } catch (err) {
          if (sendArtifactValidationError(res, err)) return;
          sendBridgeError(res, err, {
            route: 'GET /session/:id/artifacts',
            sessionId,
          });
        }
      },
      { cwdBound: true },
    ),
  );

  app.get(
    '/session/:id/artifacts/:artifactId/content',
    withOwnerReadSession(
      'GET /session/:id/artifacts/:artifactId/content',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const { artifacts } = await runtime.bridge.getSessionArtifacts(
          sessionId,
          clientId !== undefined ? { clientId } : undefined,
        );
        const artifact = artifacts.find(
          (item) => item.id === req.params['artifactId'],
        );
        let content: string;
        try {
          if (!artifact) throw new Error('Snapshot not registered');
          content = await readArtifactSnapshot(
            artifact,
            runtime.sessionRuntimeBaseDir,
          );
        } catch {
          res.status(404).json({
            error: 'artifact_snapshot_unavailable',
            message: 'Saved webpage version is missing or has changed.',
          });
          return;
        }
        res
          .status(200)
          .set({
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Disposition': 'attachment; filename="saved-webpage.html"',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, no-store',
          })
          .send(content);
      },
      { cwdBound: true },
    ),
  );

  app.post(
    '/session/:id/artifacts',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/artifacts',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        if (!requireSessionArtifactClientId(clientId, res)) return;
        try {
          const body = safeBody(req);
          const artifact: SessionArtifactInput = {
            title: body['title'] as SessionArtifactInput['title'],
            kind: body['kind'] as SessionArtifactInput['kind'],
            storage: body['storage'] as SessionArtifactInput['storage'],
            description: body[
              'description'
            ] as SessionArtifactInput['description'],
            workspacePath: body[
              'workspacePath'
            ] as SessionArtifactInput['workspacePath'],
            managedId: body['managedId'] as SessionArtifactInput['managedId'],
            url: body['url'] as SessionArtifactInput['url'],
            mimeType: body['mimeType'] as SessionArtifactInput['mimeType'],
            sizeBytes: body['sizeBytes'] as SessionArtifactInput['sizeBytes'],
            metadata: body['metadata'] as SessionArtifactInput['metadata'],
            retention: body['retention'] as SessionArtifactInput['retention'],
            clientRetained: body[
              'clientRetained'
            ] as SessionArtifactInput['clientRetained'],
            turnId: body['turnId'] as SessionArtifactInput['turnId'],
          };
          const result = await runtime.bridge.addSessionArtifact(
            sessionId,
            artifact,
            { clientId },
          );
          res.status(200).json(result);
        } catch (err) {
          if (sendArtifactValidationError(res, err)) return;
          sendBridgeError(res, err, {
            route: 'POST /session/:id/artifacts',
            sessionId,
          });
        }
      },
      { cwdBound: 'always' },
    ),
  );

  app.delete(
    '/session/:id/artifacts/:artifactId',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'DELETE /session/:id/artifacts/:artifactId',
      async (req, res, sessionId, runtime) => {
        const artifactId = req.params['artifactId'];
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        if (!requireSessionArtifactClientId(clientId, res)) return;
        if (!artifactId) {
          res.status(400).json({
            v: 1,
            error: {
              code: 'VALIDATION_FAILED',
              message: '`artifactId` route parameter is required',
              field: 'artifactId',
            },
          });
          return;
        }
        try {
          const result = await runtime.bridge.removeSessionArtifact(
            sessionId,
            artifactId,
            { clientId },
          );
          res.status(200).json(result);
        } catch (err) {
          if (sendArtifactValidationError(res, err)) return;
          sendBridgeError(res, err, {
            route: 'DELETE /session/:id/artifacts/:artifactId',
            sessionId,
          });
        }
      },
    ),
  );

  app.post(
    '/session/:id/tasks/:taskId/cancel',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/tasks/:taskId/cancel',
      async (req, res, sessionId, runtime) => {
        const taskId = req.params['taskId'];
        if (!taskId) {
          res.status(400).json({
            error: '`taskId` route parameter is required',
          });
          return;
        }
        const body = safeBody(req);
        const kind = body['kind'];
        const sourceValue = body['source'];
        const source =
          sourceValue === 'cron' || sourceValue === 'wakeup'
            ? sourceValue
            : undefined;
        if (
          sourceValue !== undefined &&
          ((kind === 'cron' &&
            sourceValue !== 'cron' &&
            sourceValue !== 'wakeup') ||
            (kind !== 'cron' && sourceValue !== undefined))
        ) {
          res.status(400).json({
            error: '`source` must be "cron" or "wakeup" for a cron task',
          });
          return;
        }
        if (
          kind !== 'agent' &&
          kind !== 'shell' &&
          kind !== 'monitor' &&
          kind !== 'workflow' &&
          kind !== 'cron'
        ) {
          res.status(400).json({
            error:
              '`kind` must be "agent", "shell", "monitor", "workflow", or "cron"',
          });
          return;
        }
        if (kind === 'workflow' && !runtime.trusted) {
          res.status(200).json({ cancelled: false, reason: 'disabled' });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        res
          .status(200)
          .json(
            await runtime.bridge.cancelSessionTask(
              sessionId,
              taskId,
              kind,
              clientId !== undefined ? { clientId } : undefined,
              source,
            ),
          );
      },
    ),
  );

  app.post(
    '/session/:id/tasks/:taskId/retry-download',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/tasks/:taskId/retry-download',
      async (req, res, sessionId, runtime) => {
        const taskId = req.params['taskId'];
        if (!taskId || !runtime.trusted || !runtime.bridge.retryVideoDownload) {
          res.status(200).json({ retried: false });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        res
          .status(200)
          .json(
            await runtime.bridge.retryVideoDownload(
              sessionId,
              taskId,
              clientId !== undefined ? { clientId } : undefined,
            ),
          );
      },
    ),
  );

  app.post(
    '/session/:id/tasks/:taskId/workflow-action',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/tasks/:taskId/workflow-action',
      async (req, res, sessionId, runtime) => {
        const taskId = req.params['taskId'];
        if (!taskId) {
          res.status(400).json({
            error: '`taskId` route parameter is required',
          });
          return;
        }
        const body = safeBody(req);
        const action = body['action'];
        if (
          action !== 'pause' &&
          action !== 'resume' &&
          action !== 'retry' &&
          action !== 'rerun' &&
          action !== 'delete-history' &&
          action !== 'run-saved' &&
          action !== 'preview-run' &&
          action !== 'save-run' &&
          action !== 'run-saved-with-budget' &&
          action !== 'save-copy' &&
          action !== 'run-script'
        ) {
          res.status(400).json({
            error:
              '`action` must be "pause", "resume", "retry", "rerun", "delete-history", "preview-run", "save-run", "run-saved", "run-saved-with-budget", "save-copy", or "run-script"',
          });
          return;
        }
        const budgetError = workflowBudgetError(action, body['budget']);
        if (budgetError) {
          res.status(400).json({
            error: budgetError,
            code: 'workflow_invalid_params',
          });
          return;
        }
        if (!runtime.trusted) {
          res.status(200).json({ changed: false });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        res
          .status(200)
          .json(
            await runtime.bridge.controlSessionWorkflowTask(
              sessionId,
              taskId,
              action,
              clientId !== undefined ? { clientId } : undefined,
              readServeWorkflowActionInput(body),
            ),
          );
      },
    ),
  );

  app.post(
    '/session/:id/goal',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/goal',
      async (req, res, sessionId, runtime) => {
        const request = parseGoalControlRequest(safeBody(req));
        if (!request) {
          res.status(400).json({
            error: 'Invalid Goal control request',
            code: 'invalid_goal_control_request',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        res
          .status(200)
          .json(
            await runtime.bridge.controlSessionGoal(
              sessionId,
              request,
              clientId === undefined ? undefined : { clientId },
            ),
          );
      },
    ),
  );

  app.get(
    '/session/:id/goal',
    withOwnerReadSession(
      'GET /session/:id/goal',
      async (_req, res, sessionId, runtime) => {
        const goal = await sessionStatus(runtime).goal(sessionId);
        res.status(200).json({
          snapshot: goal.snapshot,
          ...(goal.readOnly ? { readOnly: true as const } : {}),
        });
      },
    ),
  );

  app.get(
    '/session/:id/goal-stages',
    withOwnerReadSession(
      'GET /session/:id/goal-stages',
      handleGetSessionGoalStages,
    ),
  );

  app.get(
    '/session/:id/team',
    withOwnerReadSession('GET /session/:id/team', handleGetSessionTeam),
  );

  app.post(
    '/session/:id/goal-stages/ack',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/goal-stages/ack',
      handleAckSessionGoalStage,
    ),
  );

  app.post(
    '/session/:id/goal/clear',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/goal/clear',
      async (_req, res, sessionId, runtime) => {
        res.status(200).json(await runtime.bridge.clearSessionGoal(sessionId));
      },
    ),
  );

  app.post(
    '/session/:id/continue',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/continue',
      async (req, res, sessionId, runtime) => {
        // Forward the originator and a generated promptId so the bridge can
        // attribute and correlate the continuation turn (it now runs through the
        // prompt-admission path, same as POST /session/:id/prompt). The accepted
        // response echoes promptId + lastEventId as the replay/correlation anchor.
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const promptId = crypto.randomUUID();
        const result = await runtime.bridge.continueSession(sessionId, {
          ...(clientId !== undefined ? { clientId } : {}),
          ...(typeof req.body?.confirmCancellation === 'string'
            ? { confirmCancellation: req.body.confirmCancellation }
            : {}),
          promptId,
        });
        if (daemonLog && result.accepted) {
          daemonLog.info('continuation enqueued', {
            sessionId,
            promptId,
            clientId,
          });
        }
        res.status(200).json(result);
      },
      { cwdBound: 'always' },
    ),
  );

  const attachmentUploadBodyError: ErrorRequestHandler = (
    error,
    _req,
    res,
    next,
  ) => {
    const status =
      error && typeof error === 'object' && 'status' in error
        ? error.status
        : undefined;
    if (status === 400 || status === 413 || status === 415) {
      res.status(status).json({
        error:
          status === 413
            ? 'Attachment upload request body exceeds its limit'
            : 'Invalid attachment upload request body',
        code:
          status === 413
            ? 'attachment_upload_too_large'
            : status === 415
              ? error.type === 'encoding.unsupported'
                ? 'invalid_attachment_upload_encoding'
                : 'invalid_attachment_upload_content_type'
              : 'invalid_attachment_upload_body',
      });
      return;
    }
    next(error);
  };

  app.post(
    '/session/:id/attachment-uploads',
    mutate(),
    express.json({ limit: '4kb', inflate: false }),
    attachmentUploadBodyError,
    withOwnerMutableSession(
      'POST /session/:id/attachment-uploads',
      (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        if (
          typeof body['name'] !== 'string' ||
          typeof body['mimeType'] !== 'string' ||
          !body['mimeType'].trim() ||
          typeof body['size'] !== 'number'
        ) {
          throw new SessionAttachmentUploadError(
            400,
            'invalid_attachment_upload_metadata',
            'name, mimeType, and size are required',
          );
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        try {
          const upload = runtime.bridge.createSessionAttachmentUpload(
            sessionId,
            {
              name: body['name'],
              mimeType: body['mimeType'].trim().toLowerCase(),
              size: body['size'],
            },
            clientId === undefined ? undefined : { clientId },
          );
          res.set('Cache-Control', 'no-store').status(201).json(upload);
        } catch (error) {
          if (error instanceof TypeError || error instanceof RangeError) {
            throw new SessionAttachmentUploadError(
              error instanceof RangeError ? 413 : 400,
              'invalid_attachment_upload_metadata',
              error.message,
            );
          }
          throw error;
        }
      },
    ),
  );

  app.post(
    '/session/:id/attachment-uploads/:uploadId/chunks',
    mutate(),
    express.raw({
      type: '*/*',
      limit: SESSION_ATTACHMENT_CHUNK_BYTES,
      inflate: false,
    }),
    attachmentUploadBodyError,
    withOwnerMutableSession(
      'POST /session/:id/attachment-uploads/:uploadId/chunks',
      (req, res, sessionId, runtime) => {
        if (
          req.headers['content-type']
            ?.split(';', 1)[0]
            ?.trim()
            .toLowerCase() !== 'application/octet-stream'
        ) {
          throw new SessionAttachmentUploadError(
            415,
            'invalid_attachment_upload_content_type',
            'Chunks require application/octet-stream',
          );
        }
        const offset = req.query['offset'];
        if (
          typeof offset !== 'string' ||
          !/^\d+$/.test(offset) ||
          !Number.isSafeInteger(Number(offset)) ||
          !Buffer.isBuffer(req.body)
        ) {
          throw new SessionAttachmentUploadError(
            400,
            'invalid_attachment_upload_chunk',
            'A raw chunk and a non-negative integer offset are required',
          );
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const result = runtime.bridge.appendSessionAttachmentUpload(
          sessionId,
          req.params['uploadId']!,
          Number(offset),
          req.body,
          clientId === undefined ? undefined : { clientId },
        );
        res.set('Cache-Control', 'no-store').status(200).json(result);
      },
    ),
  );

  app.post(
    '/session/:id/attachment-uploads/:uploadId/complete',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/attachment-uploads/:uploadId/complete',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const reference = await runtime.bridge.completeSessionAttachmentUpload(
          sessionId,
          req.params['uploadId']!,
          clientId === undefined ? undefined : { clientId },
          captureRuntimeGenerationAssertion(runtime),
        );
        res.set('Cache-Control', 'no-store').status(200).json(reference);
      },
    ),
  );

  app.delete(
    '/session/:id/attachment-uploads/:uploadId',
    mutate(),
    withOwnerMutableSession(
      'DELETE /session/:id/attachment-uploads/:uploadId',
      (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        runtime.bridge.cancelSessionAttachmentUpload(
          sessionId,
          req.params['uploadId']!,
          clientId === undefined ? undefined : { clientId },
        );
        res.status(204).end();
      },
    ),
  );

  app.post(
    '/session/:id/attachments',
    mutate(),
    express.raw({ type: '*/*', limit: '8mb' }),
    ((error, _req, res, next) => {
      if (
        error &&
        typeof error === 'object' &&
        'status' in error &&
        error.status === 413
      ) {
        res.status(413).json({ error: 'Request body too large (max 8 MiB)' });
        return;
      }
      next(error);
    }) satisfies ErrorRequestHandler,
    withOwnerMutableSession(
      'POST /session/:id/attachments',
      async (req, res, sessionId, runtime) => {
        const name = req.query['name'];
        const contentType = req.headers['content-type']
          ?.split(';', 1)[0]
          ?.trim()
          .toLowerCase();
        if (
          typeof name !== 'string' ||
          !contentType ||
          !Buffer.isBuffer(req.body)
        ) {
          res.status(400).json({
            error:
              'request body, Content-Type, and name query parameter are required',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        if (
          req.body.length === 0 &&
          [
            'image/bmp',
            'image/gif',
            'image/jpeg',
            'image/png',
            'image/webp',
          ].includes(contentType)
        ) {
          res.status(400).json({ error: 'Image attachments cannot be empty' });
          return;
        }
        try {
          const reference = await runtime.bridge.storeSessionAttachment(
            sessionId,
            req.body,
            contentType,
            clientId !== undefined ? { clientId } : undefined,
            name,
          );
          res.status(201).json(reference);
        } catch (error) {
          if (error instanceof RangeError) {
            res.status(413).json({ error: error.message });
            return;
          }
          if (error instanceof TypeError) {
            res.status(400).json({ error: error.message });
            return;
          }
          throw error;
        }
      },
    ),
  );

  app.get(
    '/session/:id/attachments',
    withOwnerReadSession(
      'GET /session/:id/attachments',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const attachments = await runtime.bridge.listSessionAttachments(
          sessionId,
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json({ attachments });
      },
    ),
  );

  app.get(
    '/session/:id/attachments/:attachmentId',
    withOwnerReadSession(
      'GET /session/:id/attachments/:attachmentId',
      async (req, res, sessionId, runtime) => {
        const attachmentId = req.params['attachmentId'];
        if (!attachmentId) {
          res.status(400).json({ error: '`attachmentId` is required' });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const attachment = await runtime.bridge.readSessionAttachment(
          sessionId,
          attachmentId,
          clientId !== undefined ? { clientId } : undefined,
        );
        if (!attachment) {
          res.status(404).json({ error: 'session attachment not found' });
          return;
        }
        res.setHeader('Content-Type', attachment.mimeType);
        res.setHeader('Content-Length', String(attachment.data.byteLength));
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.setHeader('Content-Disposition', 'attachment');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.status(200).send(attachment.data);
      },
    ),
  );

  app.delete(
    '/session/:id/attachments/:attachmentId',
    mutate(),
    withOwnerMutableSession(
      'DELETE /session/:id/attachments/:attachmentId',
      async (req, res, sessionId, runtime) => {
        const attachmentId = req.params['attachmentId'];
        if (!attachmentId) {
          res.status(400).json({ error: '`attachmentId` is required' });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const removed = await runtime.bridge.removeSessionAttachment(
          sessionId,
          attachmentId,
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json({ removed });
      },
    ),
  );

  app.post(
    '/session/:id/prompt',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/prompt',
      async (req, res, sessionId, runtime, onPromptAdmitted) => {
        const body = safeBody(req);
        const eventDetailMode = parseReplayMode(body, res, 'eventDetailMode');
        if (eventDetailMode === null) return;
        const prompt = body['prompt'];
        if (!Array.isArray(prompt) || prompt.length === 0) {
          res.status(400).json({
            error:
              '`prompt` is required and must be a non-empty array of content blocks',
          });
          return;
        }
        if (
          !prompt.every(
            (item: unknown) =>
              typeof item === 'object' && item !== null && !Array.isArray(item),
          )
        ) {
          res.status(400).json({
            error: 'each `prompt` element must be an object (content block)',
          });
          return;
        }
        const mediaBlockCount = prompt.filter(
          (item: unknown) =>
            (item as Record<string, unknown>)['type'] !== 'text',
        ).length;
        if (mediaBlockCount > MEDIA_CONTENT_MAX_BLOCKS) {
          res.status(400).json({
            error: `\`prompt\` must carry at most ${MEDIA_CONTENT_MAX_BLOCKS} media blocks`,
          });
          return;
        }
        // Same per-block validation as the mid-turn route, scoped to image
        // blocks: a malformed image admitted here only fails the ACP child's
        // schema parse later, surfacing an async turn error instead of a
        // synchronous 400. Other non-text blocks (legacy inline audio,
        // embedded resources) keep their pre-existing child-side validation.
        for (const item of prompt) {
          if ((item as Record<string, unknown>)['type'] !== 'image') continue;
          const parsed = parseMediaContentBlock(item);
          if (!parsed.valid) {
            res.status(400).json({
              error: mediaBlockParseError(parsed.code, '`prompt` image block'),
            });
            return;
          }
        }
        const rawRequestDeadline = body['deadlineMs'];
        let requestDeadlineMs: number | undefined;
        if (rawRequestDeadline !== undefined && rawRequestDeadline !== null) {
          if (
            typeof rawRequestDeadline !== 'number' ||
            !Number.isFinite(rawRequestDeadline) ||
            !Number.isInteger(rawRequestDeadline) ||
            rawRequestDeadline <= 0
          ) {
            res.status(400).json({
              error: '`deadlineMs` must be a positive integer (milliseconds)',
              code: 'invalid_deadline_ms',
            });
            return;
          }
          requestDeadlineMs = rawRequestDeadline;
        }
        const identity = readPromptIdentity(body, res);
        if (!identity) return;
        const { promptId, idempotencyKey } = identity;
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;

        let delivery: ReturnType<typeof parseChannelDelivery> | undefined;
        if (body['delivery'] !== undefined) {
          try {
            delivery = parseChannelDelivery(body['delivery']);
          } catch (err) {
            if (!isChannelDeliveryError(err)) throw err;
            res.status(400).json({ error: err.message, code: err.code });
            return;
          }
        }

        const { forwardedBody, classification } = classifyPromptRequest(
          body,
          runtime,
        );
        const recordPromptLinkSent = preparePromptLinkSentRecorder(
          deps.promptLinkStore,
          req,
          res,
          body,
          sessionId,
          runtime,
          (msg, detail) => daemonLog?.warn(msg, detail),
        );
        if (recordPromptLinkSent === null) return;

        const abort = new AbortController();
        let responseFinished = false;
        const onResClose = () => {
          if (!responseFinished) abort.abort();
        };
        const onResFinish = () => {
          responseFinished = true;
          res.off('close', onResClose);
        };
        res.once('close', onResClose);
        res.once('finish', onResFinish);

        let admission: SessionPromptAdmission;
        let historyRecorded = false;
        const recordInputHistory = () => {
          if (
            historyRecorded ||
            body['suppressInputHistory'] === true ||
            classification.channelPrompt ||
            classification.requestedChannelPrompt
          ) {
            return;
          }
          const historyText = extractPromptHistoryText(
            prompt,
            classification.submittedPrompt,
          );
          if (!historyText) return;
          historyRecorded = true;
          void runWithWorkspaceRuntimeStorage(runtime, () =>
            appendWorkspaceInputHistory(
              runtime.workspaceCwd,
              'prompt',
              historyText,
            ),
          ).catch((err) => {
            daemonLog?.warn('failed to record workspace input history', {
              sessionId,
              kind: 'prompt' satisfies WorkspaceInputHistoryKind,
              workspaceCwd: runtime.workspaceCwd,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        };
        let turnSkillLease: string | undefined;
        let releasePreparation: (() => void) | undefined;
        const releaseLease = async () => {
          if (turnSkillLease)
            await runtime.bridge.updateTurnSkillLease?.(
              sessionId,
              turnSkillLease,
              'release',
            );
        };
        try {
          const pinSkills = body['pinSkills'];
          const requireSessionSkillEffects = body['requireSessionSkillEffects'];
          const expectedDigest = body['expectedSkillDigest'];
          const pinExtensions = body['pinExtensions'];
          const generation = body['expectedExtensionGeneration'];
          if (
            (pinExtensions !== undefined &&
              typeof pinExtensions !== 'boolean') ||
            (pinExtensions === true
              ? typeof generation !== 'number' ||
                !Number.isSafeInteger(generation) ||
                generation < 0
              : generation !== undefined)
          ) {
            res.status(400).json({
              code: 'invalid_turn_extension_options',
              error:
                'pinExtensions requires a nonnegative safe expectedExtensionGeneration',
            });
            return;
          }
          const extensionGeneration =
            typeof generation === 'number' ? generation : undefined;
          delete forwardedBody['pinExtensions'];
          delete forwardedBody['expectedExtensionGeneration'];
          if (
            (pinSkills !== undefined && pinSkills !== false) ||
            (requireSessionSkillEffects !== undefined &&
              requireSessionSkillEffects !== false) ||
            expectedDigest !== undefined
          ) {
            res.status(400).json({
              error:
                'Skill snapshots are no longer supported. Remove pinSkills, expectedSkillDigest and requireSessionSkillEffects.',
              code: 'invalid_turn_skill_options',
            });
            return;
          }
          delete forwardedBody['pinSkills'];
          delete forwardedBody['requireSessionSkillEffects'];
          delete forwardedBody['expectedSkillDigest'];
          const reserveResources = pinExtensions === true;
          const promptHash =
            (reserveResources || promptId !== undefined) &&
            idempotencyKey !== undefined
              ? crypto
                  .createHash('sha256')
                  .update(JSON.stringify(prompt))
                  .digest('hex')
              : undefined;
          const receiptScope = promptReceiptScope({
            runtime,
            sessionId,
            classification,
            delivery,
            idempotencyKey,
          });
          const key =
            idempotencyKey === undefined
              ? undefined
              : JSON.stringify([receiptScope, idempotencyKey]);
          // Serialize only same-key preparations. A synchronous admit below
          // publishes its receipt before waiting retries can capture again.
          if (key && !findPromptReceipt(receiptScope, idempotencyKey)) {
            for (
              let pending = promptPreparations.get(key);
              pending;
              pending = promptPreparations.get(key)
            ) {
              await pending;
              abort.signal.throwIfAborted();
            }
            if (
              (reserveResources || promptId !== undefined) &&
              !findPromptReceipt(receiptScope, idempotencyKey)
            ) {
              const pending = new Promise<void>((resolve) => {
                releasePreparation = () => {
                  promptPreparations.delete(key);
                  resolve();
                };
              });
              promptPreparations.set(key, pending);
            }
          }
          const hasIncompatibleReceipt = () =>
            incompatiblePromptReceipt(res, {
              previous: findPromptReceipt(receiptScope, idempotencyKey),
              promptId,
              promptHash,
              extensionGeneration,
              eventEpoch: () => runtime.bridge.getSessionEventEpoch(sessionId),
            });
          if (hasIncompatibleReceipt()) return;
          // A receipt can be evicted or lost on restart. Never enqueue over
          // a known turn, and do not guess that a failed lookup means absent.
          const replayingCallerId =
            promptId !== undefined &&
            !!findPromptReceipt(receiptScope, idempotencyKey);
          if (promptId !== undefined && !replayingCallerId) {
            const existing = await runtime.bridge.getSessionTurnStatus(
              sessionId,
              clientId !== undefined ? { clientId } : undefined,
              promptId,
            );
            abort.signal.throwIfAborted();
            runtime.generationGuard?.assertOpen();
            if (existing) {
              rejectPromptId(res);
              return;
            }
          }
          // An accepted retry uses its original receipt even after an update.
          if (
            reserveResources &&
            !findPromptReceipt(receiptScope, idempotencyKey)
          ) {
            if (
              !runtime.trusted ||
              runtime.routeFileSystemFactory.sshWorkspace ||
              runtime.bridge.supportsTurnExtensionStoreLease !== true ||
              !runtime.bridge.updateTurnSkillLease
            ) {
              res.status(409).json({
                code: 'turn_extension_lease_unavailable',
                error:
                  'The session runtime cannot reserve an extension generation',
              });
              return;
            }
            turnSkillLease = crypto.randomUUID();
            const receipt = await runtime.bridge.updateTurnSkillLease(
              sessionId,
              turnSkillLease,
              'prepareExtensions',
              extensionGeneration,
            );
            if (receipt.extensionGeneration !== extensionGeneration) {
              await releaseLease().catch(() => {});
              res.status(409).json({
                code: receipt.unsupportedExtensionComponent
                  ? 'turn_extension_component_unsupported'
                  : 'turn_extension_generation_unavailable',
                sessionId,
                definitivelyNotStarted: true,
                error:
                  'The session could not reserve the requested extension generation',
              });
              return;
            }
          }
          abort.signal.throwIfAborted();
          runtime.generationGuard?.assertOpen();
          const primedTailUuid = await cwdInit.resolvePromptPrimedTailUuid(
            runtime.bridge,
            sessionId,
            idempotencyKey !== undefined &&
              findPromptReceipt(receiptScope, idempotencyKey) !== undefined,
            prefetchBridgeTranscriptTailUuid,
          );
          abort.signal.throwIfAborted();
          runtime.generationGuard?.assertOpen();
          if (hasIncompatibleReceipt()) {
            await releaseLease().catch(() => {});
            return;
          }
          // A cached replay must not turn into a fresh enqueue after an await.
          if (
            replayingCallerId &&
            !findPromptReceipt(receiptScope, idempotencyKey)
          ) {
            rejectPromptId(res);
            return;
          }
          admission = withPrimedTranscriptTailUuid(
            runtime.bridge,
            sessionId,
            primedTailUuid,
            () =>
              admitSessionPrompt(
                {
                  archiveCoordinator: deps.archiveCoordinator,
                  channelDeliveryAuthorizations:
                    deps.channelDeliveryAuthorizations,
                  daemonLog,
                  promptDeadlineMs,
                },
                {
                  runtime,
                  sessionId,
                  prompt,
                  request: forwardedBody,
                  promptId,
                  turnSkillLease,
                  promptHash,
                  extensionGeneration,
                  classification,
                  idempotencyKey,
                  requestDeadlineMs,
                  clientId,
                  localDesktopRequest: isLocalDesktopRequest(req),
                  delivery,
                  signal: abort.signal,
                  onPromptId: (promptId) =>
                    addDaemonRequestAttribute('qwen-code.prompt_id', promptId),
                  onPromptAdmitted: (promptId) => {
                    onPromptAdmitted?.();
                    recordInputHistory();
                    recordPromptLinkSent(promptId);
                  },
                },
              ),
          );
        } catch (err) {
          await releaseLease().catch(() => {});
          res.off('close', onResClose);
          res.off('finish', onResFinish);
          sendBridgeError(res, err, {
            route: 'POST /session/:id/prompt',
            sessionId,
          });
          return;
        } finally {
          releasePreparation?.();
        }
        res.off('close', onResClose);
        if (turnSkillLease) {
          if (admission.deduplicated) await releaseLease().catch(() => {});
          else void admission.settled.then(releaseLease).catch(() => {});
        }
        if (admission.deduplicated) {
          res.off('finish', onResFinish);
          res.status(202).json({
            promptId: admission.promptId,
            lastEventId: admission.lastEventId,
            eventEpoch: admission.eventEpoch,
            deduplicated: true,
            extensionGeneration: admission.extensionGeneration,
          });
          return;
        }
        cwdInit.notifyFirstTurnSettled(
          admission.settled,
          deps.onFirstTurnSettled,
        );
        recordInputHistory();
        recordPromptLinkSent(admission.promptId);
        res.status(202).json({
          extensionGeneration: admission.extensionGeneration,
          promptId: admission.promptId,
          lastEventId: admission.lastEventId,
          eventEpoch: admission.eventEpoch,
        });
      },
      { promptAdmission: true },
    ),
  );

  app.post(
    '/session/:id/turn-chapter-title',
    mutate(),
    withOwnerReadSession(
      'POST /session/:id/turn-chapter-title',
      async (req, res, sessionId, runtime) => {
        const range = parseChapterTitleRange(safeBody(req), res);
        if (!range) return;
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const generateTitle = runtime.bridge.generateSessionChapterTitle;
        if (!runtime.trusted || !generateTitle) {
          res.json({ title: null });
          return;
        }
        const assertOpen = captureRuntimeGenerationAssertion(runtime);
        assertOpen?.();
        runtime.bridge.getSessionSummary(sessionId);
        const title = await withRequestAbortSignal(req, res, async (signal) => {
          const chapter = await runWithWorkspaceRuntimeStorage(runtime, () =>
            archiveCoordinator.runSharedMany([sessionId], async () => {
              assertOpen?.();
              return readClosedChapterTitleInput(
                new SessionTranscriptReader(runtime.workspaceCwd),
                sessionId,
                range,
                signal,
              );
            }),
          );
          if (!chapter) return null;
          signal.throwIfAborted();
          assertOpen?.();
          const generated = await generateTitle.call(
            runtime.bridge,
            sessionId,
            chapter,
            clientId ? { clientId } : undefined,
          );
          assertOpen?.();
          return generated;
        });
        if (title !== undefined && !res.destroyed)
          res.set('Cache-Control', 'no-store').json({ title });
      },
    ),
  );

  app.post(
    '/session/:id/generate',
    mutate(),
    withOwnerReadSession(
      'POST /session/:id/generate',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const prompt = body['prompt'];
        if (
          typeof prompt !== 'string' ||
          prompt.trim().length === 0 ||
          Buffer.byteLength(prompt, 'utf8') > GENERATION_MAX_PROMPT_BYTES
        ) {
          res.status(400).json({
            error: `\`prompt\` must be a non-empty string no larger than ${GENERATION_MAX_PROMPT_BYTES} UTF-8 bytes`,
            code: 'invalid_prompt',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        if (!runtime.bridge.generateSessionContent) {
          res.status(501).json({
            error: 'Stateless generation is not supported by this bridge',
            code: 'generation_not_supported',
          });
          return;
        }
        if (
          !checkSseAdmission({
            surface: 'generation',
            req,
            res,
            caps: deps.sseAdmissionCaps,
            daemonLog: deps.daemonLog,
            logContext: { sessionId },
          })
        ) {
          return;
        }

        const abort = new AbortController();
        let completed = false;
        const onClose = () => {
          if (!completed) abort.abort();
        };
        res.once('close', onClose);

        const stream = runtime.bridge.generateSessionContent(
          sessionId,
          prompt,
          abort.signal,
          clientId !== undefined ? { clientId } : undefined,
        );

        countSseStream('generation', req, res);
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        let writeChain = Promise.resolve();
        const write = (chunk: string): Promise<void> => {
          writeChain = writeChain.then(() =>
            writeGenerationSseChunk(res, chunk),
          );
          return writeChain;
        };
        await write(': connected\n\n');
        const heartbeat = setInterval(() => {
          void write(': heartbeat\n\n').catch(() => abort.abort());
        }, GENERATION_HEARTBEAT_MS);
        heartbeat.unref();

        try {
          for await (const event of stream) {
            await write(formatGenerationSse(event.type, event));
          }
        } catch (err) {
          if (!abort.signal.aborted && !res.destroyed) {
            if (isAcpMethodNotFoundError(err)) {
              await write(
                formatGenerationSse('error', {
                  type: 'error',
                  code: 'not_implemented',
                  message: acpMethodNotFoundPayload(err).error,
                }),
              ).catch(() => undefined);
              return;
            }
            daemonLog?.error(
              'session generation failed',
              err instanceof Error ? err : new Error(String(err)),
              { sessionId, clientId },
            );
            await write(
              formatGenerationSse('error', {
                type: 'error',
                code: 'generation_failed',
                message: 'Generation failed',
              }),
            ).catch(() => undefined);
          }
        } finally {
          completed = true;
          clearInterval(heartbeat);
          res.off('close', onClose);
          if (!res.destroyed) res.end();
        }
      },
    ),
  );

  app.post(
    '/session/:id/heartbeat',
    mutate(),
    async (req, res, next) => {
      const sessionId = req.params['id'];
      const key = sessionId
        ? parseVirtualSubagentSessionId(sessionId)
        : undefined;
      if (!sessionId || !key) {
        next();
        return;
      }
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;
      try {
        const runtime = await resolveSubagentSessionRuntime(
          res,
          'POST /session/:id/heartbeat',
          key.parentSessionId,
        );
        if (!runtime) return;
        await runOwnerRuntimeActivity(runtime, async () => {
          res.status(200).json({
            sessionId,
            ...(clientId ? { clientId } : {}),
            lastSeenAt: Date.now(),
          });
        });
      } catch (err) {
        sendBridgeError(res, err, {
          route: 'POST /session/:id/heartbeat',
          sessionId,
        });
      }
    },
    withOwnerMutableSession(
      'POST /session/:id/heartbeat',
      (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const result = runtime.bridge.recordHeartbeat(
          sessionId,
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(result);
      },
    ),
  );

  app.post(
    '/session/:id/detach',
    mutate(),
    async (req, res, next) => {
      const sessionId = req.params['id'];
      const key = sessionId
        ? parseVirtualSubagentSessionId(sessionId)
        : undefined;
      if (!sessionId || !key) return next();
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;
      try {
        const runtime = await resolveSubagentSessionRuntime(
          res,
          'POST /session/:id/detach',
          key.parentSessionId,
        );
        if (!runtime) return;
        await runOwnerRuntimeActivity(runtime, async () => {
          virtualSubagentSessions?.detachClient(runtime, sessionId, clientId);
          res.status(204).end();
        });
      } catch (err) {
        sendBridgeError(res, err, {
          route: 'POST /session/:id/detach',
          sessionId,
        });
      }
    },
    withOwnerMutableSession(
      'POST /session/:id/detach',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        await runtime.bridge.detachClient(sessionId, clientId);
        res.status(204).end();
      },
    ),
  );

  app.post(
    '/session/:id/cancel',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/cancel',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        await runtime.bridge.cancelSession(
          sessionId,
          {
            ...(body as object),
            sessionId,
          } as Parameters<AcpSessionBridge['cancelSession']>[1],
          clientId !== undefined ? { clientId } : undefined,
        );
        if (daemonLog) {
          daemonLog.info('cancel sent', { sessionId, clientId });
        }
        res.status(204).end();
      },
    ),
  );

  app.post(
    '/session/:id/retry-now',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/retry-now',
      async (_req, res, sessionId, runtime) => {
        const result = await runtime.bridge.skipRetryDelay(sessionId);
        res.status(200).json(result);
      },
    ),
  );

  app.delete('/session/:id', async (req, res) => {
    const sessionId = req.params['id'];
    if (rejectActiveLiveSessionMutation(res, [sessionId])) return;
    const clientId = parseClientIdHeader(req, res);
    if (clientId === null) return;
    const rawRequireIdle = req.query['requireIdle'];
    let requireIdle = false;
    if (rawRequireIdle !== undefined) {
      if (rawRequireIdle !== 'true' && rawRequireIdle !== 'false') {
        res.status(400).json({
          error: '`requireIdle` must be true or false',
          code: 'invalid_request',
        });
        return;
      }
      requireIdle = rawRequireIdle === 'true';
    }
    try {
      const owner = await resolveOwnerSessionRuntime(
        sessionId,
        res,
        'DELETE /session/:id',
      );
      if (!owner) return;
      const { runtime } = owner;
      // ACP session/close can fall back to a shared gate because it has
      // connection-local promptAbort state; REST close does not.
      await runOwnerRuntimeActivity(runtime, () =>
        runWithSessionListInvalidation(
          runtime,
          ['active'],
          () =>
            archiveCoordinator.runExclusiveMany([sessionId], async () =>
              runtime.bridge.closeSession(
                sessionId,
                clientId !== undefined ? { clientId } : undefined,
                {
                  cancelReason: 'user',
                  ...(requireIdle ? { requireIdle } : {}),
                },
              ),
            ),
          { sessionIds: [sessionId] },
        ),
      );
      clearBranchSessionEntry(sessionId);
      res.status(204).end();
    } catch (err) {
      sendBridgeError(res, err, {
        route: 'DELETE /session/:id',
        sessionId,
      });
    }
  });

  app.post('/sessions/delete', mutate(), async (req, res) => {
    const clientId = parseClientIdHeader(req, res);
    if (clientId === null) return;
    const uniqueIds = parseSessionIdsBody(req, res);
    if (uniqueIds === undefined) return;
    const requireIdle = parseRequireIdle(req, res);
    if (requireIdle === undefined) return;
    const includeChildren = parseIncludeChildren(req, res);
    if (includeChildren === undefined) return;
    if (rejectActiveLiveSessionMutation(res, uniqueIds)) return;
    try {
      const operation = await deleteSessions(
        undefined,
        res,
        'POST /sessions/delete',
        uniqueIds,
        requireIdle,
        includeChildren,
      );
      if (!operation) return;
      const result = operation.internal
        ? {
            ...operation.result,
            errors: serializeSessionErrors(operation.result.errors, true),
          }
        : operation.result;
      for (const removedId of result.removed) {
        clearBranchSessionEntry(removedId);
      }
      res.status(200).json(result);
    } catch (err) {
      sendBridgeError(res, err, { route: 'POST /sessions/delete' });
    }
  });

  app.post('/sessions/archive', mutate(), async (req, res) => {
    const uniqueIds = parseSessionIdsBody(req, res);
    if (uniqueIds === undefined) return;
    const resolveConflicts = parseResolveConflicts(req, res);
    if (resolveConflicts === undefined) return;
    const requireIdle = parseRequireIdle(req, res);
    if (requireIdle === undefined) return;
    if (rejectActiveLiveSessionMutation(res, uniqueIds)) return;

    try {
      const operation = await archiveSessions(
        undefined,
        res,
        'POST /sessions/archive',
        uniqueIds,
        resolveConflicts,
        requireIdle,
      );
      if (!operation) return;
      const { result } = operation;
      res.status(200).json({
        archived: result.archived,
        alreadyArchived: result.alreadyArchived,
        resolvedConflicts: result.resolvedConflicts,
        notFound: result.notFound,
        errors: serializeSessionErrors(result.errors, operation.internal),
      });
    } catch (err) {
      sendBridgeError(res, err, { route: 'POST /sessions/archive' });
    }
  });

  app.post('/sessions/unarchive', mutate(), async (req, res) => {
    const uniqueIds = parseSessionIdsBody(req, res);
    if (uniqueIds === undefined) return;
    const resolveConflicts = parseResolveConflicts(req, res);
    if (resolveConflicts === undefined) return;

    try {
      const operation = await unarchiveSessions(
        undefined,
        res,
        'POST /sessions/unarchive',
        uniqueIds,
        resolveConflicts,
      );
      if (!operation) return;
      const { result } = operation;
      res.status(200).json({
        unarchived: result.unarchived,
        alreadyActive: result.alreadyActive,
        resolvedConflicts: result.resolvedConflicts,
        notFound: result.notFound,
        errors: serializeSessionErrors(result.errors, operation.internal),
      });
    } catch (err) {
      sendBridgeError(res, err, { route: 'POST /sessions/unarchive' });
    }
  });

  app.post(
    '/workspaces/:workspace/sessions/delete',
    mutate(),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/sessions/delete';
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;
      const uniqueIds = parseSessionIdsBody(req, res);
      if (uniqueIds === undefined) return;
      const requireIdle = parseRequireIdle(req, res);
      if (requireIdle === undefined) return;
      const includeChildren = parseIncludeChildren(req, res);
      if (includeChildren === undefined) return;
      if (rejectActiveLiveSessionMutation(res, uniqueIds)) return;
      try {
        const operation = await deleteSessions(
          req,
          res,
          route,
          uniqueIds,
          requireIdle,
          includeChildren,
        );
        if (!operation) return;
        const result = operation.internal
          ? {
              ...operation.result,
              errors: serializeSessionErrors(operation.result.errors, true),
            }
          : operation.result;
        for (const removedId of result.removed) {
          clearBranchSessionEntry(removedId);
        }
        res.status(200).json(result);
      } catch (err) {
        sendBridgeError(res, err, { route });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/sessions/archive',
    mutate(),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/sessions/archive';
      const uniqueIds = parseSessionIdsBody(req, res);
      if (uniqueIds === undefined) return;
      const resolveConflicts = parseResolveConflicts(req, res);
      if (resolveConflicts === undefined) return;
      const requireIdle = parseRequireIdle(req, res);
      if (requireIdle === undefined) return;
      if (rejectActiveLiveSessionMutation(res, uniqueIds)) return;
      try {
        const operation = await archiveSessions(
          req,
          res,
          route,
          uniqueIds,
          resolveConflicts,
          requireIdle,
        );
        if (!operation) return;
        const { result } = operation;
        res.status(200).json({
          archived: result.archived,
          alreadyArchived: result.alreadyArchived,
          resolvedConflicts: result.resolvedConflicts,
          notFound: result.notFound,
          errors: serializeSessionErrors(result.errors, operation.internal),
        });
      } catch (err) {
        sendBridgeError(res, err, { route });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/sessions/unarchive',
    mutate(),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/sessions/unarchive';
      const uniqueIds = parseSessionIdsBody(req, res);
      if (uniqueIds === undefined) return;
      const resolveConflicts = parseResolveConflicts(req, res);
      if (resolveConflicts === undefined) return;
      try {
        const operation = await unarchiveSessions(
          req,
          res,
          route,
          uniqueIds,
          resolveConflicts,
        );
        if (!operation) return;
        const { result } = operation;
        res.status(200).json({
          unarchived: result.unarchived,
          alreadyActive: result.alreadyActive,
          resolvedConflicts: result.resolvedConflicts,
          notFound: result.notFound,
          errors: serializeSessionErrors(result.errors, operation.internal),
        });
      } catch (err) {
        sendBridgeError(res, err, { route });
      }
    },
  );

  app.patch(
    '/session/:id/metadata',
    mutate({ strict: true }),
    // Gate BEFORE runtime resolution (withOwnerMutableSession): a
    // traversal id must be rejected identically on single- and
    // multi-workspace daemons — runtime resolution would 404 it first on a
    // multi-entry registry, making the error contract
    // configuration-dependent.
    (req, res, next) => {
      const raw = req.params['id'];
      if (raw && !isValidSessionId(normalizeSessionIdForLookup(raw))) {
        res.status(400).json({
          error: '`sessionId` must be a valid session id',
          code: 'invalid_session_id',
        });
        return;
      }
      next();
    },
    withOwnerMutableSession(
      'PATCH /session/:id/metadata',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const rawDisplayName = body['displayName'];
        if (
          rawDisplayName !== undefined &&
          typeof rawDisplayName !== 'string'
        ) {
          res.status(400).json({
            error: '`displayName` must be a string',
            code: 'invalid_metadata',
            field: 'displayName',
          });
          return;
        }
        const prMutation = parseSessionPrMetadataBody(req, res);
        if (prMutation === null) return;
        const { pr, bridgePr, unbindPr } = prMutation;
        const initialDisplayName = body['initialDisplayName'];
        if (
          initialDisplayName !== undefined &&
          rawDisplayName === undefined &&
          pr === undefined &&
          unbindPr === undefined
        ) {
          if (typeof initialDisplayName !== 'string') {
            res.status(400).json({
              error: '`initialDisplayName` must be a string',
              code: 'invalid_metadata',
              field: 'initialDisplayName',
            });
            return;
          }
          const effective = runtime.bridge.initializeSessionTitle?.(
            sessionId,
            initialDisplayName.slice(0, SESSION_TITLE_MAX_LENGTH),
            clientId !== undefined ? { clientId } : undefined,
          );
          invalidateSessionLists(runtime, ['active'], {
            sessionIds: [sessionId],
          });
          res.status(200).json({ sessionId, ...effective });
          return;
        }
        const displayName =
          typeof rawDisplayName === 'string'
            ? rawDisplayName.slice(0, SESSION_TITLE_MAX_LENGTH)
            : undefined;
        let effective: ReturnType<AcpSessionBridge['updateSessionMetadata']>;
        try {
          const service = createWorkspaceRuntimeSessionService(runtime);
          // Bridge entries are re-created without prs on daemon restart,
          // close/reload, and archive/restore. Hydrate the persisted
          // binding history before the mutation so the
          // `session_metadata_updated` event the bridge publishes carries
          // the full list, not just this daemon lifetime's bindings. The
          // read is best-effort: readSessionPrs rethrows non-ENOENT I/O
          // errors (EISDIR/EACCES/EIO), and an unreadable sidecar must
          // degrade the event's history, not block a pr-less rename.
          let hydratedPrs: Awaited<ReturnType<typeof readSessionPrs>>;
          try {
            hydratedPrs = await readSessionPrs(
              service.getPrSessionPathForArchiveState(sessionId, 'active'),
            );
          } catch {
            hydratedPrs = null;
          }
          if (hydratedPrs && hydratedPrs.length > 0) {
            runtime.bridge.seedSessionPrs?.(sessionId, hydratedPrs);
          }
          // Bridge first: it resolves session liveness, client trust, and
          // metadata content. Persisting the sidecar only after it succeeds
          // keeps a rejected request from leaving a durable binding behind.
          const prSidecarPath = service.getPrSessionPathForArchiveState(
            sessionId,
            'active',
          );
          if (unbindPr) {
            await assertSessionPrSidecarReadableForUnbind(prSidecarPath);
          }
          effective = runtime.bridge.updateSessionMetadata(
            sessionId,
            {
              displayName,
              ...(bridgePr ? { pr: bridgePr } : {}),
              ...(unbindPr ? { unbindPr } : {}),
            },
            clientId !== undefined ? { clientId } : undefined,
          );
          const persisted = await persistSessionPrMetadataMutation(
            prSidecarPath,
            prMutation,
          );
          if (persisted !== undefined) {
            reconcileLiveSessionPrs(
              runtime.bridge,
              sessionId,
              persisted,
              Boolean(effective.unboundPr),
            );
            const unboundPr = persisted.removedPr ?? effective.unboundPr;
            effective = {
              ...effective,
              prs: persisted.prs,
              ...(unboundPr ? { unboundPr } : {}),
            };
            if (pr) schedulePrBind(app.locals, runtime, sessionId, pr.number);
          }
        } finally {
          invalidateSessionLists(runtime, ['active'], {
            sessionIds: [sessionId],
          });
        }
        res.status(200).json({ sessionId, ...effective });
      },
    ),
  );

  registerSessionPrRefreshRoute(app, {
    mutate,
    requireTrustedRuntimeForWorkspaceRoute,
    sendBridgeError,
  });

  registerSessionPrActionsRoutes(app, {
    mutate,
    requireTrustedRuntimeForWorkspaceRoute,
    sendBridgeError,
  });

  registerSessionPrMergeRoutes(app, {
    mutate,
    requireTrustedRuntimeForWorkspaceRoute,
    sendBridgeError,
  });

  registerSessionPrRetargetRoutes(app, {
    mutate,
    requireTrustedRuntimeForWorkspaceRoute,
    sendBridgeError,
  });

  app.patch(
    '/workspaces/:workspace/session/:id/metadata',
    mutate({ strict: true }),
    async (req, res) => {
      const route = 'PATCH /workspaces/:workspace/session/:id/metadata';
      const runtime = requireTrustedRuntimeForWorkspaceRoute(req, res, route);
      if (!runtime) return;
      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      // The session id is embedded in the sidecar filesystem path; reject
      // anything that is not a session id before it can reach the chats
      // directory.
      if (!isValidSessionId(sessionId)) {
        res.status(400).json({
          error: '`sessionId` must be a valid session id',
          code: 'invalid_session_id',
        });
        return;
      }
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;
      const rawDisplayName = safeBody(req)['displayName'];
      if (rawDisplayName !== undefined && typeof rawDisplayName !== 'string') {
        res.status(400).json({
          error: '`displayName` must be a string',
          code: 'invalid_metadata',
          field: 'displayName',
        });
        return;
      }
      const prMutation = parseSessionPrMetadataBody(req, res);
      if (prMutation === null) return;
      const { pr, bridgePr, unbindPr } = prMutation;
      if (
        rawDisplayName === undefined &&
        pr === undefined &&
        unbindPr === undefined
      ) {
        res.status(400).json({
          error:
            'at least one of `displayName`, `pr`, or `unbindPr` is required',
          code: 'invalid_metadata',
          field: 'displayName',
        });
        return;
      }
      try {
        const displayName =
          typeof rawDisplayName === 'string'
            ? rawDisplayName.slice(0, SESSION_TITLE_MAX_LENGTH)
            : undefined;
        if (displayName !== undefined) {
          if (displayName.trim() === '') {
            // An empty name would append an empty custom_title record to
            // persisted sessions, which the title readers disagree on.
            throw new InvalidSessionMetadataError(
              'displayName',
              'must not be empty',
            );
          }
          if (
            Array.from(displayName).some((character) => {
              const code = character.charCodeAt(0);
              return code <= 31 || code === 127;
            })
          ) {
            throw new InvalidSessionMetadataError(
              'displayName',
              'must not contain control characters',
            );
          }
        }
        // Metadata/PR edits never move session files between active and
        // archived directories, so take the shared lane (matching
        // `PATCH /session/:id/metadata`, `PATCH .../organization`, and ACP
        // `_qwen/session/update_metadata`). Archive/unarchive/delete take the
        // exclusive lane and stay mutually excluded, while concurrent live
        // readers/prompts/PR-refreshes no longer cause spurious 409 conflicts.
        await archiveCoordinator.runSharedMany([sessionId], async () => {
          const assertRuntimeGenerationOpen =
            captureRuntimeGenerationAssertion(runtime);
          assertRuntimeGenerationOpen?.();
          const liveOwner =
            workspaceRegistry.resolveLiveSessionOwner(sessionId);
          if (liveOwner.kind === 'unavailable') {
            sendWorkspaceRuntimeUnavailable(res);
            return;
          }
          if (liveOwner.kind === 'ambiguous') {
            sendAmbiguousSessionOwner(
              res,
              route,
              sessionId,
              liveOwner.runtimes,
            );
            return;
          }
          if (
            liveOwner.kind === 'found' &&
            liveOwner.runtime.workspaceCwd !== runtime.workspaceCwd
          ) {
            sendSessionWorkspaceConflict(
              res,
              route,
              sessionId,
              runtime,
              liveOwner.runtime,
            );
            return;
          }
          await runWithWorkspaceRuntimeStorage(runtime, async () => {
            let effective: ReturnType<
              AcpSessionBridge['updateSessionMetadata']
            >;
            let boundPr: number | undefined;
            const service = createWorkspaceRuntimeSessionService(runtime);
            try {
              // Bridge entries are re-created without prs on daemon
              // restart, close/reload, and archive/restore. Hydrate the
              // persisted binding history before the mutation so the
              // `session_metadata_updated` event the bridge publishes
              // carries the full list, not just this daemon lifetime's
              // bindings. The read is best-effort: readSessionPrs rethrows
              // non-ENOENT I/O errors (EISDIR/EACCES/EIO), and an
              // unreadable sidecar must degrade the event's history, not
              // block a pr-less rename.
              let hydratedPrs: Awaited<ReturnType<typeof readSessionPrs>>;
              try {
                hydratedPrs = await readSessionPrs(
                  service.getPrSessionPathForArchiveState(sessionId, 'active'),
                );
              } catch {
                hydratedPrs = null;
              }
              if (hydratedPrs && hydratedPrs.length > 0) {
                runtime.bridge.seedSessionPrs?.(sessionId, hydratedPrs);
              }
              // Bridge first: it resolves client trust and metadata
              // content, and reports non-live sessions. Persisting the
              // sidecar only after it succeeds keeps a rejected request
              // from leaving a durable binding behind — and a live
              // session's sidecar always lives in the active chats dir, so
              // 'active' is known-correct here. Non-live sessions are
              // handled by the fallback below, which persists at the
              // located archive state.
              const prSidecarPath = service.getPrSessionPathForArchiveState(
                sessionId,
                'active',
              );
              if (unbindPr) {
                await assertSessionPrSidecarReadableForUnbind(prSidecarPath);
              }
              effective = runtime.bridge.updateSessionMetadata(
                sessionId,
                {
                  displayName,
                  ...(bridgePr ? { pr: bridgePr } : {}),
                  ...(unbindPr ? { unbindPr } : {}),
                },
                clientId !== undefined ? { clientId } : undefined,
              );
              assertRuntimeGenerationOpen?.();
              const persisted = await persistSessionPrMetadataMutation(
                prSidecarPath,
                prMutation,
              );
              if (persisted !== undefined) {
                assertRuntimeGenerationOpen?.();
                reconcileLiveSessionPrs(
                  runtime.bridge,
                  sessionId,
                  persisted,
                  Boolean(effective.unboundPr),
                );
                const unboundPr = persisted.removedPr ?? effective.unboundPr;
                effective = {
                  ...effective,
                  prs: persisted.prs,
                  ...(unboundPr ? { unboundPr } : {}),
                };
                if (pr) boundPr = pr.number;
              }
            } catch (err) {
              if (!(err instanceof SessionNotFoundError)) throw err;
              const location = await service.getSessionLocation(sessionId);
              assertRuntimeGenerationOpen?.();
              if (location === 'conflict') {
                throw new SessionConflictError(sessionId);
              }
              if (!location) {
                throw new SessionNotFoundError(sessionId);
              }
              effective = {};
              // Persist the PR sidecar BEFORE the rename: the catalog bump
              // below only runs when every write succeeds, so the write most
              // likely to fail (the newer sidecar path) must run first — a
              // failed sidecar write may not strand an already-persisted
              // rename that the error response never announces.
              const persisted = await persistSessionPrMetadataMutation(
                service.getPrSessionPathForArchiveState(sessionId, location),
                prMutation,
                { fallbackEmptyOnAbsent: true },
              );
              if (persisted !== undefined) {
                assertRuntimeGenerationOpen?.();
                effective.prs = persisted.prs;
                if (persisted.removedPr) {
                  effective.unboundPr = persisted.removedPr;
                }
                if (pr) boundPr = pr.number;
              }
              if (displayName !== undefined) {
                const renamed = await service.renameSession(
                  sessionId,
                  displayName,
                  'manual',
                  location,
                );
                assertRuntimeGenerationOpen?.();
                if (!renamed) {
                  throw new SessionNotFoundError(sessionId);
                }
                effective.displayName = displayName;
              }
              // The persisted mutation is picked up by the next catalog
              // scan, so this fallback must advance the same catalog
              // revision the live update marks — otherwise version-watching
              // clients keep the stale metadata.
              runtime.bridge.markSessionCatalogChanged();
            }
            invalidateSessionLists(runtime, ['active', 'archived'], {
              sessionIds: [sessionId],
            });
            if (boundPr)
              schedulePrBind(app.locals, runtime, sessionId, boundPr);
            res.status(200).json({ sessionId, ...effective });
          });
        });
      } catch (err) {
        sendBridgeError(res, err, {
          route,
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
        });
      }
    },
  );

  type SessionOrganizationTarget = {
    runtime?: WorkspaceRuntime;
    resolveRuntime?: (
      sessionId: string,
    ) => Promise<WorkspaceRuntime | undefined>;
    route: string;
  };

  const handleSessionOrganizationUpdate = async (
    req: Request,
    res: Response,
    target: SessionOrganizationTarget,
  ): Promise<void> => {
    const sessionId = requireSessionId(req, res);
    if (sessionId === null) return;
    try {
      await archiveCoordinator.runSharedMany([sessionId], () =>
        (async () => {
          const runtime =
            target.runtime ?? (await target.resolveRuntime?.(sessionId));
          if (!runtime) return;
          const assertRuntimeGenerationOpen =
            captureRuntimeGenerationAssertion(runtime);
          assertRuntimeGenerationOpen?.();
          return runWithWorkspaceRuntimeStorage(runtime, async () => {
            // Organization is workspace-scoped sidecar state, not live-session
            // metadata. It intentionally applies to persisted and archived sessions.
            const sessionService =
              createWorkspaceRuntimeSessionService(runtime);
            let exists =
              await sessionService.sessionExistsInAnyState(sessionId);
            if (!exists) {
              try {
                const summary = runtime.bridge.getSessionSummary(sessionId);
                exists = summary.workspaceCwd === runtime.workspaceCwd;
              } catch {
                exists = false;
              }
            }
            if (!exists) {
              res.status(404).json({
                error: `No session with id "${sessionId}"`,
                sessionId,
              });
              return;
            }
            assertRuntimeGenerationOpen?.();

            const body = safeBody(req);
            const rawIsPinned = body['isPinned'];
            if (rawIsPinned !== undefined && typeof rawIsPinned !== 'boolean') {
              res.status(400).json({
                error: '`isPinned` must be a boolean',
                code: 'invalid_session_organization',
                field: 'isPinned',
              });
              return;
            }
            const rawGroupId = body['groupId'];
            if (
              rawGroupId !== undefined &&
              rawGroupId !== null &&
              typeof rawGroupId !== 'string'
            ) {
              res.status(400).json({
                error: '`groupId` must be a string or null',
                code: 'invalid_session_organization',
                field: 'groupId',
              });
              return;
            }
            const rawColor = body['color'];
            if (
              rawColor !== undefined &&
              rawColor !== null &&
              (typeof rawColor !== 'string' ||
                !GROUP_COLOR_OPTIONS.includes(
                  rawColor as SessionGroupPresetColor,
                ))
            ) {
              res.status(400).json({
                error: '`color` must be a supported color or null',
                code: 'invalid_session_organization',
                field: 'color',
              });
              return;
            }

            const organization = await createSessionOrganizationService(
              runtime.workspaceCwd,
            ).updateSessionOrganization(sessionId, {
              ...(rawIsPinned !== undefined ? { isPinned: rawIsPinned } : {}),
              ...(rawGroupId !== undefined
                ? { groupId: rawGroupId as string | null }
                : {}),
              ...(rawColor !== undefined
                ? { color: rawColor as SessionGroupPresetColor | null }
                : {}),
            });
            invalidateSessionListsAndMarkCatalog(
              runtime,
              ['active', 'archived'],
              {},
            );
            res.status(200).json({ sessionId, ...organization });
          });
        })(),
      );
    } catch (err) {
      if (sendSessionOrganizationError(res, err)) return;
      sendBridgeError(res, err, {
        route: target.route,
        sessionId,
        ...(target.runtime
          ? { workspaceCwd: target.runtime.workspaceCwd }
          : {}),
      });
    }
  };

  app.patch('/session/:id/organization', mutate(), async (req, res) => {
    await handleSessionOrganizationUpdate(req, res, {
      route: 'PATCH /session/:id/organization',
      resolveRuntime: (sessionId) =>
        resolveSessionAnyStateRuntime(
          res,
          'PATCH /session/:id/organization',
          sessionId,
        ),
    });
  });

  app.patch(
    '/workspaces/:workspace/session/:id/organization',
    mutate(),
    async (req, res) => {
      const route = 'PATCH /workspaces/:workspace/session/:id/organization';
      await handleSessionOrganizationUpdate(req, res, {
        route,
        resolveRuntime: (sessionId) =>
          resolveQualifiedSessionRuntime(req, res, route, [sessionId], 'any'),
      });
    },
  );

  app.get('/workspace/:id/session-groups', async (req, res) => {
    // Preserve the legacy singular-route behavior for an untrusted primary;
    // plural catalog routes intentionally retain their trust gate.
    const runtime = await resolveRuntimeFromWorkspaceParam(req, res);
    if (runtime === null) return;
    try {
      res
        .status(200)
        .json(
          await runWorkspaceInspectionWithLogPolicy(runtime, () =>
            createSessionOrganizationService(runtime.workspaceCwd).listGroups(),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, {
        route: 'GET /workspace/:id/session-groups',
      });
    }
  });

  app.post('/workspace/:id/session-groups', mutate(), async (req, res) => {
    const runtime = resolveLegacyPrimaryRuntimeFromParam(req, res);
    if (runtime === null) return;
    const body = safeBody(req);
    try {
      const group = await runWithWorkspaceRuntimeStorage(runtime, () =>
        createSessionOrganizationService(runtime.workspaceCwd).createGroup({
          name: body['name'] as string,
          color: body['color'] as SessionGroupColor,
        }),
      );
      invalidateSessionListsAndMarkCatalog(runtime, ['active', 'archived'], {});
      res.status(201).json({ group });
    } catch (err) {
      if (sendSessionOrganizationError(res, err)) return;
      sendBridgeError(res, err, {
        route: 'POST /workspace/:id/session-groups',
      });
    }
  });

  app.patch(
    '/workspace/:id/session-groups/:groupId',
    mutate(),
    async (req, res) => {
      const runtime = resolveLegacyPrimaryRuntimeFromParam(req, res);
      if (runtime === null) return;
      const body = safeBody(req);
      try {
        const group = await runWithWorkspaceRuntimeStorage(runtime, () =>
          createSessionOrganizationService(runtime.workspaceCwd).updateGroup(
            req.params['groupId'] ?? '',
            {
              ...(Object.prototype.hasOwnProperty.call(body, 'name')
                ? { name: body['name'] as string }
                : {}),
              ...(Object.prototype.hasOwnProperty.call(body, 'color')
                ? { color: body['color'] as SessionGroupColor }
                : {}),
              ...(Object.prototype.hasOwnProperty.call(body, 'order')
                ? { order: body['order'] as number }
                : {}),
            },
          ),
        );
        invalidateSessionListsAndMarkCatalog(
          runtime,
          ['active', 'archived'],
          {},
        );
        res.status(200).json({ group });
      } catch (err) {
        if (sendSessionOrganizationError(res, err)) return;
        sendBridgeError(res, err, {
          route: 'PATCH /workspace/:id/session-groups/:groupId',
        });
      }
    },
  );

  app.delete(
    '/workspace/:id/session-groups/:groupId',
    mutate(),
    async (req, res) => {
      const runtime = resolveLegacyPrimaryRuntimeFromParam(req, res);
      if (runtime === null) return;
      try {
        const deleted = await runWithWorkspaceRuntimeStorage(runtime, () =>
          createSessionOrganizationService(runtime.workspaceCwd).deleteGroup(
            req.params['groupId'] ?? '',
          ),
        );
        // A delete that reports `deleted: false` changed nothing and must
        // not advance the catalog version.
        if (deleted) {
          invalidateSessionListsAndMarkCatalog(
            runtime,
            ['active', 'archived'],
            {},
          );
        }
        res.status(200).json({ deleted });
      } catch (err) {
        if (sendSessionOrganizationError(res, err)) return;
        sendBridgeError(res, err, {
          route: 'DELETE /workspace/:id/session-groups/:groupId',
        });
      }
    },
  );

  app.get('/workspaces/:workspace/session-groups', async (req, res) => {
    const route = 'GET /workspaces/:workspace/session-groups';
    const runtime = await resolveRuntimeForCatalogRoute(
      req,
      res,
      'workspace',
      route,
    );
    if (!runtime) return;
    try {
      res
        .status(200)
        .json(
          await runWorkspaceInspectionWithLogPolicy(runtime, () =>
            createSessionOrganizationService(runtime.workspaceCwd).listGroups(),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.post(
    '/workspaces/:workspace/session-groups',
    mutate(),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/session-groups';
      const runtime = requireTrustedRuntimeForWorkspaceRoute(req, res, route);
      if (!runtime) return;
      const body = safeBody(req);
      try {
        const group = await runWithWorkspaceRuntimeStorage(runtime, () =>
          createSessionOrganizationService(runtime.workspaceCwd).createGroup({
            name: body['name'] as string,
            color: body['color'] as SessionGroupColor,
          }),
        );
        invalidateSessionListsAndMarkCatalog(
          runtime,
          ['active', 'archived'],
          {},
        );
        res.status(201).json({ group });
      } catch (err) {
        if (sendSessionOrganizationError(res, err)) return;
        sendBridgeError(res, err, { route });
      }
    },
  );

  app.patch(
    '/workspaces/:workspace/session-groups/:groupId',
    mutate(),
    async (req, res) => {
      const route = 'PATCH /workspaces/:workspace/session-groups/:groupId';
      const runtime = requireTrustedRuntimeForWorkspaceRoute(req, res, route);
      if (!runtime) return;
      const body = safeBody(req);
      try {
        const group = await runWithWorkspaceRuntimeStorage(runtime, () =>
          createSessionOrganizationService(runtime.workspaceCwd).updateGroup(
            req.params['groupId'] ?? '',
            {
              ...(Object.prototype.hasOwnProperty.call(body, 'name')
                ? { name: body['name'] as string }
                : {}),
              ...(Object.prototype.hasOwnProperty.call(body, 'color')
                ? { color: body['color'] as SessionGroupColor }
                : {}),
              ...(Object.prototype.hasOwnProperty.call(body, 'order')
                ? { order: body['order'] as number }
                : {}),
            },
          ),
        );
        invalidateSessionListsAndMarkCatalog(
          runtime,
          ['active', 'archived'],
          {},
        );
        res.status(200).json({ group });
      } catch (err) {
        if (sendSessionOrganizationError(res, err)) return;
        sendBridgeError(res, err, { route });
      }
    },
  );

  app.delete(
    '/workspaces/:workspace/session-groups/:groupId',
    mutate(),
    async (req, res) => {
      const route = 'DELETE /workspaces/:workspace/session-groups/:groupId';
      const runtime = requireTrustedRuntimeForWorkspaceRoute(req, res, route);
      if (!runtime) return;
      try {
        const deleted = await runWithWorkspaceRuntimeStorage(runtime, () =>
          createSessionOrganizationService(runtime.workspaceCwd).deleteGroup(
            req.params['groupId'] ?? '',
          ),
        );
        // A delete that reports `deleted: false` changed nothing and must
        // not advance the catalog version.
        if (deleted) {
          invalidateSessionListsAndMarkCatalog(
            runtime,
            ['active', 'archived'],
            {},
          );
        }
        res.status(200).json({ deleted });
      } catch (err) {
        if (sendSessionOrganizationError(res, err)) return;
        sendBridgeError(res, err, { route });
      }
    },
  );

  const resolveCatalogSource = async (
    req: Request,
    res: Response,
    paramName: 'id' | 'workspace',
    route: string,
  ) => {
    const history = await deps.resolveHistory?.(
      req.params[paramName] ?? '',
      res,
    );
    if (history !== undefined) return history;
    return resolveRuntimeForCatalogRoute(req, res, paramName, route);
  };

  const listWorkspaceSessionsHandler =
    (paramName: 'id' | 'workspace'): RequestHandler =>
    async (req, res) => {
      const route =
        paramName === 'workspace'
          ? 'GET /workspaces/:workspace/sessions'
          : 'GET /workspace/:id/sessions';
      // Express decodes URL-encoded path params automatically; clients pass
      // the absolute workspace cwd encoded (e.g.
      // GET /workspace/%2Fwork%2Fa/sessions).
      const liveRuntime = await resolveLiveCatalogRuntime(req, res, paramName);
      if (liveRuntime === null) return;
      const runtime =
        liveRuntime ?? (await resolveCatalogSource(req, res, paramName, route));
      if (runtime === null) return;
      const key = runtime.workspaceCwd;
      try {
        const cursor =
          typeof req.query['cursor'] === 'string'
            ? req.query['cursor']
            : undefined;
        const size = parseSessionPageSizeQuery(req.query['size']);
        const sortBy = req.query['sortBy'];
        if (
          sortBy !== undefined &&
          sortBy !== 'updatedAt' &&
          sortBy !== 'createdAt' &&
          sortBy !== 'lastUserPromptAt' &&
          sortBy !== 'recencyAt' &&
          sortBy !== 'archivedAt' &&
          sortBy !== 'alphabetical'
        ) {
          res.status(400).json({
            error:
              '`sortBy` must be "updatedAt", "createdAt", "lastUserPromptAt", "recencyAt", "archivedAt", or "alphabetical"',
            code: 'invalid_session_sort',
          });
          return;
        }
        const rawView = req.query['view'];
        let view: 'organized' | undefined;
        if (rawView !== undefined) {
          if (rawView !== 'organized') {
            res.status(400).json({
              error: '`view` must be "organized"',
              code: 'invalid_session_view',
            });
            return;
          }
          view = 'organized';
        }
        const group =
          typeof req.query['group'] === 'string'
            ? req.query['group']
            : undefined;
        if (group !== undefined && view !== 'organized') {
          res.status(400).json({
            error: '`group` requires `view=organized`',
            code: 'invalid_session_group_filter',
          });
          return;
        }
        const rawArchiveState = req.query['archiveState'];
        let archiveState: SessionArchiveState | undefined;
        if (rawArchiveState !== undefined) {
          if (
            typeof rawArchiveState !== 'string' ||
            (rawArchiveState !== 'active' && rawArchiveState !== 'archived')
          ) {
            res.status(400).json({
              error: '`archiveState` must be "active" or "archived"',
              code: 'invalid_archive_state',
            });
            return;
          }
          archiveState = rawArchiveState;
        }
        if (sortBy === 'archivedAt' && archiveState !== 'archived') {
          res.status(400).json({
            error: '`sortBy="archivedAt"` requires `archiveState="archived"`',
            code: 'invalid_session_sort',
          });
          return;
        }
        const rawParentSessionId = req.query['parentSessionId'];
        let parentSessionId: string | undefined;
        if (rawParentSessionId !== undefined) {
          if (
            typeof rawParentSessionId !== 'string' ||
            rawParentSessionId.length === 0
          ) {
            res.status(400).json({
              error: '`parentSessionId` must be a non-empty string',
              code: 'invalid_parent_session_id',
            });
            return;
          }
          if (view === 'organized') {
            res.status(400).json({
              error: '`parentSessionId` is not supported with `view=organized`',
              code: 'invalid_parent_session_filter',
            });
            return;
          }
          parentSessionId = rawParentSessionId;
        }
        const parsedSource = parseSessionSource(
          req.query['sourceType'],
          req.query['sourceId'],
        );
        if ('error' in parsedSource) {
          res.status(400).json({
            error: parsedSource.error,
            code: 'invalid_session_source',
          });
          return;
        }
        const grouping = req.query['groupByParent'];
        if (
          grouping !== undefined &&
          grouping !== 'true' &&
          grouping !== 'false'
        ) {
          res.status(400).json({
            error: '`groupByParent` must be "true" or "false"',
            code: 'invalid_group_by_parent',
          });
          return;
        }
        const rawLiveOnly = req.query['liveOnly'];
        let liveOnly = false;
        if (rawLiveOnly !== undefined) {
          if (rawLiveOnly !== '1') {
            res.status(400).json({
              error: '`liveOnly` must be "1"',
              code: 'invalid_session_live_only',
            });
            return;
          }
          if (
            view !== undefined ||
            grouping === 'true' ||
            archiveState === 'archived' ||
            parentSessionId !== undefined ||
            parsedSource.sourceType !== undefined ||
            sortBy === 'lastUserPromptAt' ||
            sortBy === 'recencyAt' ||
            sortBy === 'archivedAt' ||
            sortBy === 'alphabetical'
          ) {
            res.status(400).json({
              error:
                '`liveOnly` cannot be combined with organized view, archived state, groupByParent, parent, source filters, or question/recency/archived/alphabetical sorting',
              code: 'invalid_session_live_only_filter',
            });
            return;
          }
          liveOnly = true;
        }
        const options: ListWorkspaceSessionsOptions = {
          ...(grouping === 'true' ? { groupByParent: true } : {}),
          ...(sortBy !== undefined ? { sortBy } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(archiveState !== undefined ? { archiveState } : {}),
          ...(view !== undefined ? { view } : {}),
          ...(group !== undefined ? { group } : {}),
          ...(parentSessionId !== undefined ? { parentSessionId } : {}),
          ...parsedSource,
        };
        const controller = new AbortController();
        const onRequestAborted = () => {
          controller.abort(new DOMException('Request aborted', 'AbortError'));
        };
        const onResponseClosed = () => {
          if (!res.writableEnded) {
            controller.abort(new DOMException('Response closed', 'AbortError'));
          }
        };
        req.once('aborted', onRequestAborted);
        res.once('close', onResponseClosed);
        if (req.aborted || res.destroyed) onRequestAborted();
        try {
          if (!('bridge' in runtime)) {
            if (liveOnly) {
              sendWorkspaceMismatchWithoutPaths(res, workspaceRegistry);
              return;
            }
            await sendHistorySessionList(
              req,
              res,
              runtime,
              options,
              controller.signal,
            );
            return;
          }
          const readOnlySecondary = isReadOnlyWorkspaceInspection(runtime);
          if (liveOnly && !runtime.trusted) {
            res.status(403).json({
              error: '`liveOnly` requires a trusted workspace',
              code: 'untrusted_workspace',
            });
            return;
          }
          const worktreeRoot = resolveRuntimeWorktreeRootSetting(runtime);
          const usePersisted = await resolveUsePersistedForSessionList({
            readOnlySecondary,
            liveOnly,
            isPrimary: runtime.primary,
            workspaceCwd: runtime.workspaceCwd,
            runtimeBaseDir: runtime.sessionRuntimeBaseDir,
            worktreeRoot,
            options,
            signal: controller.signal,
          });
          const respond = () =>
            sendSessionListWithEtag(
              req,
              res,
              {
                bridge: runtime.bridge,
                workspaceCwd: key,
                runtimeBaseDir: runtime.sessionRuntimeBaseDir,
                worktreeRoot,
                usePersisted,
                liveOnly,
                mergeLive: !readOnlySecondary,
                allowSidecarWrite: runtime.trusted,
                options,
                signal: controller.signal,
              },
              (fn) => runWorkspaceInspectionWithLogPolicy(runtime, fn),
            );
          if (liveRuntime && deps.conversationRuntimeActivity) {
            await deps.conversationRuntimeActivity.run(respond);
          } else {
            await respond();
          }
        } catch (err) {
          if (controller.signal.aborted || res.destroyed) {
            return;
          }
          throw err;
        } finally {
          req.off('aborted', onRequestAborted);
          res.off('close', onResponseClosed);
        }
      } catch (err) {
        if (sendHistoryAccessError(res, err, workspaceRegistry)) return;
        if (err instanceof InvalidCursorError) {
          res.status(400).json({
            error: err.message,
            code: 'invalid_cursor',
          });
          return;
        }
        if (sendSessionOrganizationError(res, err)) return;
        writeStderrLine(
          `qwen serve: failed to list sessions for workspace ${safeLogValue(
            key,
          )} (options=${safeLogValue(
            JSON.stringify({
              view: req.query['view'],
              archiveState: req.query['archiveState'],
              group: req.query['group'],
            }),
          )}): ${safeLogValue(
            err instanceof Error ? err.message : String(err),
          )}`,
        );
        res.status(500).json({
          error: 'Failed to list sessions',
          code: 'session_list_failed',
        });
      }
    };

  app.get('/workspace/:id/sessions', listWorkspaceSessionsHandler('id'));
  app.get(
    '/workspaces/:workspace/sessions',
    listWorkspaceSessionsHandler('workspace'),
  );

  const SESSION_SEARCH_QUERY_MAX_LENGTH = 200;
  const SESSION_SEARCH_MAX_RESULTS_LIMIT = 50;

  // Content search over persisted session transcripts. Workspace-scoped like
  // the sessions list route above: resolved-runtime only, read-only
  // secondaries search their persisted store, never falls back to primary.
  const searchWorkspaceSessionsHandler =
    (paramName: 'id' | 'workspace'): RequestHandler =>
    async (req, res) => {
      const route =
        paramName === 'workspace'
          ? 'GET /workspaces/:workspace/sessions/search'
          : 'GET /workspace/:id/sessions/search';
      const liveRuntime = await resolveLiveCatalogRuntime(req, res, paramName);
      if (liveRuntime === null) return;
      const runtime =
        liveRuntime ?? (await resolveCatalogSource(req, res, paramName, route));
      if (runtime === null) return;
      const key = runtime.workspaceCwd;
      try {
        const rawQuery = req.query['q'];
        // Cap the trimmed query, consistent with the emptiness check and
        // the matcher — whitespace padding the scan would discard must not
        // count against the limit.
        const trimmedQuery =
          typeof rawQuery === 'string' ? rawQuery.trim() : '';
        if (
          trimmedQuery.length === 0 ||
          trimmedQuery.length > SESSION_SEARCH_QUERY_MAX_LENGTH
        ) {
          res.status(400).json({
            error: `\`q\` must be a non-empty string of at most ${SESSION_SEARCH_QUERY_MAX_LENGTH} characters`,
            code: 'invalid_search_query',
          });
          return;
        }
        let maxResults: number | undefined;
        const rawMaxResults = req.query['maxResults'];
        if (rawMaxResults !== undefined) {
          const parsed =
            typeof rawMaxResults === 'string' && /^\d+$/.test(rawMaxResults)
              ? Number.parseInt(rawMaxResults, 10)
              : Number.NaN;
          if (
            !Number.isSafeInteger(parsed) ||
            parsed < 1 ||
            parsed > SESSION_SEARCH_MAX_RESULTS_LIMIT
          ) {
            res.status(400).json({
              error: `\`maxResults\` must be an integer between 1 and ${SESSION_SEARCH_MAX_RESULTS_LIMIT}`,
              code: 'invalid_search_max_results',
            });
            return;
          }
          maxResults = parsed;
        }
        const controller = new AbortController();
        const onRequestAborted = () => {
          controller.abort(new DOMException('Request aborted', 'AbortError'));
        };
        const onResponseClosed = () => {
          if (!res.writableEnded) {
            controller.abort(new DOMException('Response closed', 'AbortError'));
          }
        };
        req.once('aborted', onRequestAborted);
        res.once('close', onResponseClosed);
        if (req.aborted || res.destroyed) onRequestAborted();
        try {
          const search = () =>
            searchCatalogSessions(
              runtime,
              trimmedQuery,
              maxResults,
              controller.signal,
            );
          const result =
            liveRuntime && deps.conversationRuntimeActivity
              ? await deps.conversationRuntimeActivity.run(search)
              : await search();
          controller.signal.throwIfAborted();
          if (res.destroyed) return;
          res.status(200).json({
            results: result.results,
            ...(result.timedOut ? { timedOut: true } : {}),
            ...(result.truncated ? { truncated: true } : {}),
          });
        } catch (err) {
          if (controller.signal.aborted || res.destroyed) {
            return;
          }
          throw err;
        } finally {
          req.off('aborted', onRequestAborted);
          res.off('close', onResponseClosed);
        }
      } catch (err) {
        if (sendHistoryAccessError(res, err, workspaceRegistry)) return;
        writeStderrLine(
          `qwen serve: failed to search sessions for workspace ${safeLogValue(
            key,
          )}: ${safeLogValue(err instanceof Error ? err.message : String(err))}`,
        );
        res.status(500).json({
          error: 'Failed to search sessions',
          code: 'session_search_failed',
        });
      }
    };

  app.get(
    '/workspace/:id/sessions/search',
    searchWorkspaceSessionsHandler('id'),
  );
  app.get(
    '/workspaces/:workspace/sessions/search',
    searchWorkspaceSessionsHandler('workspace'),
  );

  registerSessionSearchStreamRoutes(app, {
    workspaceRegistry,
    ...(daemonLog ? { daemonLog } : {}),
    ...(deps.sseAdmissionCaps
      ? { sseAdmissionCaps: deps.sseAdmissionCaps }
      : {}),
  });

  const prepareLiveStateCatalogReconcile = createLiveStateCatalogReconciler();

  const readWorkspaceLiveState = (runtime: WorkspaceRuntime) => {
    const assertRuntimeOpen = captureRuntimeGenerationAssertion(runtime);
    const bridge = runtime.bridge;
    assertRuntimeOpen?.();
    const catalogVersion = bridge.getSessionCatalogVersion();
    const liveSessions = bridge.listWorkspaceSessions(runtime.workspaceCwd);
    const commitLiveState = prepareLiveStateCatalogReconcile(
      runtime,
      catalogVersion,
      liveSessions,
    );
    const sessions = liveSessions
      .filter(
        (session) => session.sourceType !== AGENT_HOST_SESSION_SOURCE_TYPE,
      )
      .map((session) => ({
        sessionId: session.sessionId,
        clientCount: session.clientCount,
        hasActivePrompt: session.hasActivePrompt,
        ...(session.activeWorkState !== undefined
          ? { activeWorkState: session.activeWorkState }
          : {}),
        hasRunningBackgroundTasks: session.hasRunningBackgroundTasks,
        ...(session.backgroundTurn
          ? { backgroundTurn: session.backgroundTurn }
          : {}),
        ...(session.retryStatus ? { retryStatus: session.retryStatus } : {}),
        isWaitingForPermission: session.isWaitingForPermission ?? false,
        isWaitingForUserQuestion: session.isWaitingForUserQuestion ?? false,
        hasTurnError: session.hasTurnError ?? false,
        // Bridge-local activity watermark, absent until a running prompt in
        // this bridge publishes its first terminal. Reading it costs nothing
        // extra: the summary is already in memory.
        ...(session.updatedAt !== undefined
          ? { updatedAt: session.updatedAt }
          : {}),
        ...(session.recencyAt !== undefined
          ? { recencyAt: session.recencyAt }
          : {}),
      }));
    assertRuntimeOpen?.();
    commitLiveState();
    return { v: 1 as const, catalogVersion, sessions };
  };

  app.get('/workspaces/:workspace/sessions/live-state', async (req, res) => {
    const route = 'GET /workspaces/:workspace/sessions/live-state';
    // Strict trust gate: live state is never read from an untrusted
    // runtime, and an unknown selector never falls back to primary. Exact
    // live-conversation selectors are allowed so Live workspaces can report
    // their background-task state.
    const runtime = requireTrustedRuntimeForWorkspaceRoute(
      req,
      res,
      route,
      true,
    );
    if (runtime === null) return;
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(readWorkspaceLiveState(runtime));
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  const liveStateBatchRequest = z
    .object({
      workspaces: z
        .array(z.string().min(1).max(MAX_SELECTOR_CHARS))
        .min(1)
        .max(MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES),
    })
    .strict();

  app.post('/sessions/live-state', async (req, res) => {
    const parsed = liveStateBatchRequest.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: 'invalid_session_live_state_batch_request',
        error: 'Invalid session live-state batch request.',
      });
      return;
    }

    const readMember = async (workspace: string) => {
      const entry =
        resolveWorkspaceEntryBySelector(workspaceRegistry, workspace) ??
        workspaceRegistry.getManagedEntryByWorkspaceId(workspace) ??
        workspaceRegistry.getManagedEntryByWorkspaceCwd(workspace);
      if (!entry) {
        return failedBatchMember(
          workspace,
          undefined,
          404,
          'workspace_not_found',
          'Workspace is not registered with this daemon.',
        );
      }
      const unavailable = () =>
        failedBatchMember(
          workspace,
          entry,
          503,
          'workspace_runtime_unavailable',
          'Workspace runtime is not active.',
        );
      const { generation, isCurrent } = captureWorkspaceEntryCurrency(
        workspaceRegistry,
        entry,
      );
      if (!generation || !isCurrent()) return unavailable();
      const runtime = generation.runtime;
      if (!runtime.trusted) {
        logSessionRoutingFailure(
          'POST /sessions/live-state',
          'untrusted_workspace',
          {
            workspaceId: runtime.workspaceId,
            workspaceCwd: runtime.workspaceCwd,
          },
        );
        return failedBatchMember(
          workspace,
          entry,
          403,
          'untrusted_workspace',
          'Workspace is not trusted.',
        );
      }
      try {
        const snapshot = await withDaemonSpan(
          'qwen-code.daemon.session_live_state_batch.member',
          {
            'qwen-code.workspace.hash': hashDaemonWorkspace(
              runtime.workspaceCwd,
            ),
          },
          async () => readWorkspaceLiveState(runtime),
        );
        if (!isCurrent()) return unavailable();
        const member = {
          workspace,
          workspaceId: runtime.workspaceId,
          cwd: runtime.workspaceCwd,
          ...snapshot,
        };
        if (Buffer.byteLength(JSON.stringify(member)) > MAX_MEMBER_BYTES) {
          return failedBatchMember(
            workspace,
            entry,
            413,
            'live_state_response_too_large',
            `Live-state snapshot exceeds ${MAX_MEMBER_BYTES / 1024} KiB.`,
          );
        }
        return member;
      } catch (error) {
        if (isGenerationClosedError(error) || !isCurrent()) {
          return unavailable();
        }
        // The member body stays generic by contract; the raw error exists
        // only here, so losing it would leave a polling client with no
        // server-side trace of which workspace is failing.
        daemonLog?.error(
          error instanceof Error ? error.message : String(error),
          error instanceof Error ? error : undefined,
          {
            route: 'POST /sessions/live-state',
            workspaceId: entry.workspaceId,
          },
        );
        return failedBatchMember(
          workspace,
          entry,
          500,
          'session_live_state_failed',
          'Failed to read workspace session live state.',
        );
      }
    };

    const controller = new AbortController();
    const abort = () => controller.abort();
    const onClose = () => {
      if (!res.writableEnded) abort();
    };
    req.once('aborted', abort);
    res.once('close', onClose);
    if (req.aborted || res.destroyed) abort();

    const workspaces = [];
    try {
      for (const workspace of parsed.data.workspaces) {
        if (controller.signal.aborted) return;
        workspaces.push(await readMember(workspace));
        // Member reads are synchronous bridge-memory reads chained through
        // microtasks, so without this yield the loop cannot observe a
        // disconnect until every member has been read.
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (controller.signal.aborted) return;
      addDaemonRequestAttribute(
        'qwen-code.daemon.session_live_state_batch.members',
        workspaces.length,
      );
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ workspaces });
    } finally {
      req.off('aborted', abort);
      res.off('close', onClose);
    }
  });

  const restartRecoveryBatchRequest = z
    .object({
      workspaces: z
        .array(z.string().min(1).max(MAX_SELECTOR_CHARS))
        .min(1)
        .max(MAX_BATCH_WORKSPACES),
      sinceMs: z.number().int().positive().optional(),
    })
    .strict();

  const inspectRestartRecoverySession = async (
    runtime: WorkspaceRuntime,
    sessionService: ReturnType<typeof createWorkspaceRuntimeSessionService>,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{
    loaded: boolean;
    sourceTypes: string[];
    sourceUnknown: boolean;
  }> => {
    const metadata = await sessionService.readCreationMetadataIfReadable(
      sessionId,
      'active',
    );
    const sourceTypes =
      metadata?.sourceType === undefined ? [] : [metadata.sourceType];
    let sourceUnknown = metadata === undefined;
    if (!sourceUnknown && metadata?.sourceType === undefined) {
      const item = await sessionService.getSessionListItem(sessionId, 'active');
      sourceUnknown ||= item === undefined;
      if (item !== undefined) {
        if (item.sourceType !== undefined) {
          sourceTypes.push(item.sourceType);
        }
        sourceUnknown ||= !(await hasIntactRecoverySourceTail(
          item.filePath,
          signal,
        ));
      }
    }
    try {
      const liveSource = runtime.bridge.getSessionSummary(sessionId).sourceType;
      if (liveSource !== undefined) sourceTypes.push(liveSource);
      return { loaded: true, sourceTypes, sourceUnknown };
    } catch (error) {
      if (!isSessionNotFoundError(error)) throw error;
      return { loaded: false, sourceTypes, sourceUnknown };
    }
  };

  app.post('/sessions/recovery', async (req, res) => {
    const route = 'POST /sessions/recovery';
    const parsed = restartRecoveryBatchRequest.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: 'invalid_restart_recovery_batch_request',
        error: 'Invalid restart recovery batch request.',
      });
      return;
    }

    const now = Date.now();
    const windowMs = Math.min(
      parsed.data.sinceMs ?? DEFAULT_RESTART_RECOVERY_WINDOW_MS,
      MAX_RESTART_RECOVERY_WINDOW_MS,
    );
    const sinceMs = now - windowMs;

    const readMember = async (workspace: string) => {
      const entry = resolveWorkspaceEntryBySelector(
        workspaceRegistry,
        workspace,
      );
      if (!entry) {
        return failedBatchMember(
          workspace,
          undefined,
          404,
          'workspace_not_found',
          'Workspace is not registered with this daemon.',
        );
      }
      const unavailable = () =>
        failedBatchMember(
          workspace,
          entry,
          503,
          'workspace_runtime_unavailable',
          'Workspace runtime is not active.',
        );
      const { generation, isCurrent } = captureWorkspaceEntryCurrency(
        workspaceRegistry,
        entry,
      );
      if (!generation || !isCurrent()) return unavailable();
      const runtime = generation.runtime;
      if (!runtime.trusted) {
        logSessionRoutingFailure(route, 'untrusted_workspace', {
          workspaceId: runtime.workspaceId,
          workspaceCwd: runtime.workspaceCwd,
        });
        return failedBatchMember(
          workspace,
          entry,
          403,
          'untrusted_workspace',
          'Workspace is not trusted.',
        );
      }
      try {
        const sessionService = createWorkspaceRuntimeSessionService(runtime);
        const ledgerCandidates = await restartRecoveryCache.scan({
          sessionService,
          sinceMs,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const inactiveCandidates = ledgerCandidates.filter((item) => {
          try {
            const summary = runtime.bridge.getSessionSummary(item.sessionId);
            return !(
              summary.hasActivePrompt || (summary.pendingPromptCount ?? 0) > 0
            );
          } catch {
            return true;
          }
        });
        const visibleItems = [];
        for (
          let index = 0;
          index < inactiveCandidates.length &&
          visibleItems.length <= MAX_RESTART_RECOVERY_ITEMS;
          index += 4
        ) {
          if (controller.signal.aborted) return;
          const candidates = await Promise.all(
            inactiveCandidates.slice(index, index + 4).map(async (item) => ({
              item,
              ...(await inspectRestartRecoverySession(
                runtime,
                sessionService,
                item.sessionId,
                controller.signal,
              )),
            })),
          );
          if (controller.signal.aborted) return;
          for (const candidate of candidates) {
            if (
              !candidate.sourceUnknown &&
              !candidate.sourceTypes.some(isHiddenCatalogSource)
            ) {
              visibleItems.push(candidate.item);
            }
          }
        }
        if (!isCurrent()) return unavailable();
        const truncated = visibleItems.length > MAX_RESTART_RECOVERY_ITEMS;
        return {
          workspace,
          workspaceId: runtime.workspaceId,
          cwd: runtime.workspaceCwd,
          v: 1 as const,
          items: visibleItems.slice(0, MAX_RESTART_RECOVERY_ITEMS),
          truncated,
        };
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isGenerationClosedError(error) || !isCurrent()) {
          return unavailable();
        }
        daemonLog?.error(
          error instanceof Error ? error.message : String(error),
          error instanceof Error ? error : undefined,
          {
            route,
            workspaceId: entry.workspaceId,
          },
        );
        return failedBatchMember(
          workspace,
          entry,
          500,
          'restart_recovery_failed',
          'Failed to read restart recovery state.',
        );
      }
    };

    const controller = new AbortController();
    const abort = () => controller.abort();
    const onClose = () => {
      if (!res.writableEnded) abort();
    };
    req.once('aborted', abort);
    res.once('close', onClose);
    if (req.aborted || res.destroyed) abort();

    const workspaces = new Array<
      NonNullable<Awaited<ReturnType<typeof readMember>>>
    >(parsed.data.workspaces.length);
    try {
      await runWithConcurrency(
        parsed.data.workspaces,
        4,
        async (workspace, index) => {
          const member = await readMember(workspace);
          if (member !== undefined) {
            workspaces[index] = member;
          }
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      addDaemonRequestAttribute(
        'qwen-code.daemon.restart_recovery_batch.members',
        workspaces.length,
      );
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ workspaces });
    } catch (error) {
      if (controller.signal.aborted) return;
      throw error;
    } finally {
      req.off('aborted', abort);
      res.off('close', onClose);
    }
  });

  const restartRecoveryContinueRequest = z
    .object({
      sessions: z
        .array(
          z
            .object({
              workspace: z.string().min(1).max(MAX_SELECTOR_CHARS),
              sessionId: z.string().min(1).max(256),
            })
            .strict(),
        )
        .min(1)
        .max(10),
      confirmToolTurn: z.boolean().optional(),
    })
    .strict();

  const restoreColdRecoverySession = createColdRecoverySessionRestorer({
    archiveCoordinator,
    requestedSessionIdAdmission,
    captureRuntimeGenerationAssertion,
    daemonLog,
    materializeLiveConversationDirectory:
      deps.materializeLiveConversationDirectory,
  });

  app.post(
    '/sessions/recovery/continue',
    mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /sessions/recovery/continue';
      const parsed = restartRecoveryContinueRequest.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          code: 'invalid_restart_recovery_continue_request',
          error: 'Invalid restart recovery continue request.',
        });
        return;
      }

      const confirmToolTurn = parsed.data.confirmToolTurn === true;
      const controller = new AbortController();
      const abort = () => controller.abort();
      const onClose = () => {
        if (!res.writableEnded) abort();
      };
      req.once('aborted', abort);
      res.once('close', onClose);
      if (req.aborted || res.destroyed) abort();

      const continueOne = async (requested: {
        workspace: string;
        sessionId: string;
      }): Promise<Record<string, unknown>> => {
        const base = {
          workspace: requested.workspace,
          sessionId: requested.sessionId,
        };
        const entry = resolveWorkspaceEntryBySelector(
          workspaceRegistry,
          requested.workspace,
        );
        if (!entry) {
          return { ...base, status: 'error', code: 'workspace_not_found' };
        }
        const { generation, isCurrent } = captureWorkspaceEntryCurrency(
          workspaceRegistry,
          entry,
        );
        if (!generation || !isCurrent()) {
          return {
            ...base,
            status: 'error',
            code: 'workspace_runtime_unavailable',
          };
        }
        const runtime = generation.runtime;
        if (!runtime.trusted) {
          logSessionRoutingFailure(route, 'untrusted_workspace', {
            workspaceId: runtime.workspaceId,
            workspaceCwd: runtime.workspaceCwd,
          });
          return { ...base, status: 'error', code: 'untrusted_workspace' };
        }
        if (parseVirtualSubagentSessionId(requested.sessionId)) {
          return {
            ...base,
            status: 'not_continuable',
            code: 'virtual_subagent',
          };
        }
        // The ledger path is derived from this value; reject anything that is
        // not a persisted session id before touching the filesystem.
        if (!SESSION_FILE_ID_PATTERN.test(requested.sessionId)) {
          return {
            ...base,
            status: 'not_continuable',
            code: 'invalid_session_id',
          };
        }

        const continueLocked = async (): Promise<Record<string, unknown>> => {
          if (!isCurrent()) {
            return {
              ...base,
              status: 'error',
              code: 'workspace_runtime_unavailable',
            };
          }
          const sessionService = createWorkspaceRuntimeSessionService(runtime);
          const state = await readRestartRecoveryState(
            sessionService.getPromptLedgerPath(requested.sessionId),
          );
          if (state.kind !== 'interrupted') {
            return {
              ...base,
              status: 'not_continuable',
              code: state.kind === 'settled' ? 'already_moved' : 'no_evidence',
            };
          }

          const { sourceTypes, loaded, sourceUnknown } =
            await inspectRestartRecoverySession(
              runtime,
              sessionService,
              requested.sessionId,
              controller.signal,
            );
          if (!isCurrent()) {
            return {
              ...base,
              status: 'error',
              code: 'workspace_runtime_unavailable',
            };
          }
          if (sourceTypes.some(isHiddenCatalogSource)) {
            return {
              ...base,
              status: 'not_continuable',
              code: 'hidden_session',
            };
          }
          if (sourceUnknown) {
            return {
              ...base,
              status: 'not_continuable',
              code: 'metadata_unreadable',
            };
          }

          let restoreAttachment:
            | { sessionId: string; clientId: string }
            | undefined;
          let restoredSessionId: string | undefined;
          if (!loaded) {
            const isCancelled = () =>
              controller.signal.aborted || isClientDisconnected(res);
            const outcome = await restoreColdSessionForRecoveryContinue({
              sessionId: requested.sessionId,
              activeChatsDir:
                sessionService.getChatsDirForArchiveState('active'),
              route,
              workspaceId: entry.workspaceId,
              daemonLog,
              failureCache: recoveryContinueFailureCache,
              isCancelled,
              restoreFor: (historyPageSize) =>
                restoreColdRecoverySession({
                  runtime,
                  sessionId: requested.sessionId,
                  historyPageSize,
                  isCancelled,
                }),
            });
            if (outcome.kind === 'short_circuited') {
              return { ...base, status: 'error', code: 'continue_failed' };
            }
            if (outcome.kind === 'cancelled') {
              return { ...base, status: 'error', code: 'cancelled' };
            }
            restoredSessionId = outcome.session.sessionId;
            if (outcome.session.sourceType !== undefined) {
              sourceTypes.push(outcome.session.sourceType);
            }
            // The restore attaches a generated client id even when the caller
            // supplied none. A batch owns no client, so the attachment is
            // released when the continuation request returns (accepted or
            // rejected). Dispatch admits the prompt first, so an accepted
            // continuation keeps the session open; detaching before dispatch
            // would let the idle-close path tear down the just-loaded session.
            if (outcome.session.clientId !== undefined) {
              restoreAttachment = {
                sessionId: outcome.session.sessionId,
                clientId: outcome.session.clientId,
              };
            }
          }

          try {
            if (!isCurrent()) {
              return {
                ...base,
                status: 'error',
                code: 'workspace_runtime_unavailable',
              };
            }
            if (sourceTypes.some(isHiddenCatalogSource)) {
              return {
                ...base,
                status: 'not_continuable',
                code: 'hidden_session',
              };
            }
            const context = await runtime.bridge.getSessionContextStatus(
              requested.sessionId,
            );
            const recovery = context.recovery;
            if (!recovery || !recovery.canContinue) {
              return {
                ...base,
                status: 'not_continuable',
                ...(recovery ? { kind: recovery.kind } : {}),
              };
            }
            if (recovery.cancellationConfirmationId) {
              return {
                ...base,
                status: 'confirmation_required',
                kind: recovery.kind,
                code: 'cancellation_confirmation',
              };
            }
            if (recovery.kind === 'interrupted_turn' && !confirmToolTurn) {
              return {
                ...base,
                status: 'confirmation_required',
                kind: recovery.kind,
                code: 'tool_turn',
              };
            }

            const promptId = crypto.randomUUID();
            const assertCanContinue = () => {
              if (!isCurrent()) {
                throw new WorkspaceGenerationClosedError();
              }
              const summary = runtime.bridge.getSessionSummary(
                requested.sessionId,
              );
              if (isHiddenCatalogSource(summary.sourceType)) {
                throw new HiddenRestartRecoverySessionError();
              }
            };
            const result = await runtime.bridge.continueSession(
              requested.sessionId,
              {
                promptId,
                ...(recovery.kind === 'interrupted_prompt' ||
                recovery.kind === 'interrupted_turn'
                  ? { expectedInterruption: recovery.kind }
                  : {}),
                assertCanContinue,
                assertCanDispatch: assertCanContinue,
                requireDispatchAck: true,
              },
            );
            if (!result.accepted) {
              if (
                result.reason === 'interruption_mismatch' &&
                result.interruption === 'interrupted_turn' &&
                !confirmToolTurn
              ) {
                return {
                  ...base,
                  status: 'confirmation_required',
                  kind: result.interruption,
                  code: 'tool_turn',
                };
              }
              return {
                ...base,
                status: 'rejected',
                kind: recovery.kind,
                interruption: result.interruption,
              };
            }
            if (restoredSessionId !== undefined) {
              try {
                // A waking drain can admit its own prompt, so the requested
                // continuation must already be admitted before we notify it.
                deps.onSessionRestored?.({
                  runtime,
                  workspaceCwd: runtime.workspaceCwd,
                  sessionId: restoredSessionId,
                });
              } catch (err) {
                daemonLog?.warn(
                  `session restored hook failed for ${restoredSessionId}: ${String(err)}`,
                );
              }
            }
            return {
              ...base,
              status: 'accepted',
              kind: result.interruption,
              promptId: result.promptId ?? promptId,
              ...(result.lastEventId !== undefined
                ? { lastEventId: result.lastEventId }
                : {}),
              ...(result.eventEpoch !== undefined
                ? { eventEpoch: result.eventEpoch }
                : {}),
            };
          } finally {
            if (restoreAttachment !== undefined) {
              await runtime.bridge
                .detachClient(
                  restoreAttachment.sessionId,
                  restoreAttachment.clientId,
                )
                .catch(() => {});
            }
          }
        };
        try {
          return await archiveCoordinator.runSharedMany(
            [requested.sessionId],
            continueLocked,
          );
        } catch (error) {
          if (isSessionNotFoundError(error)) {
            return { ...base, status: 'error', code: 'session_not_found' };
          }
          return mapRestartRecoveryContinueError(error, {
            base,
            workspaceId: entry.workspaceId,
            sessionId: requested.sessionId,
            route,
            runtimeUnavailable: isGenerationClosedError(error) || !isCurrent(),
            daemonLog,
          });
        }
      };

      try {
        const results = await runRestartRecoveryContinueBatch(
          parsed.data.sessions,
          continueOne,
          {
            concurrency: RESTART_RECOVERY_CONTINUE_CONCURRENCY,
            signal: controller.signal,
          },
        );
        if (!results || controller.signal.aborted) return;
        addDaemonRequestAttribute(
          'qwen-code.daemon.restart_recovery_continue_batch.members',
          results.length,
        );
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({ results });
      } finally {
        req.off('aborted', abort);
        res.off('close', onClose);
      }
    },
  );

  registerRestartRecoveryDismissRoute(app, {
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    daemonLog,
    isSessionNotFoundError,
    logSessionRoutingFailure,
    inspectRestartRecoverySession,
  });

  attachRestartRecoveryAutoContinue(app, {
    workspaceRegistry,
    restartRecoveryCache,
    archiveCoordinator,
    failureCache: recoveryContinueFailureCache,
    createSessionService: createWorkspaceRuntimeSessionService,
    inspectSession: inspectRestartRecoverySession,
    restoreSession: restoreColdRecoverySession,
    onSessionRestored: deps.onSessionRestored,
    getLoadAdmissionSnapshot,
    getHostMemorySnapshot: deps.getHostMemorySnapshot,
    ...(deps.globalLayersSnapshot !== undefined
      ? { globalLayersSnapshot: deps.globalLayersSnapshot }
      : {}),
    ...(deps.daemonEnv !== undefined ? { environment: deps.daemonEnv } : {}),
    daemonLog,
  });

  const workspaceSessionInfoHandler =
    (paramName: 'id' | 'workspace'): RequestHandler =>
    async (req, res) => {
      const route =
        paramName === 'workspace'
          ? 'GET /workspaces/:workspace/session-info'
          : 'GET /workspace/:id/session-info';
      const runtime = await resolveRuntimeForCatalogRoute(
        req,
        res,
        paramName,
        route,
      );
      if (runtime === null) return;
      const key = runtime.workspaceCwd;
      try {
        // Disk-scan aggregate: do not call this from hot paths / UI polls.
        const info = await runWorkspaceInspectionWithLogPolicy(runtime, () =>
          getWorkspaceSessionInfoForResponse(runtime.bridge, key, {
            includeLive: !isReadOnlyWorkspaceInspection(runtime),
            worktreeRoot: resolveRuntimeWorktreeRootSetting(runtime),
          }),
        );
        res.status(200).json(info);
      } catch (err) {
        writeStderrLine(
          `qwen serve: failed to read session-info for workspace ${safeLogValue(
            key,
          )}: ${safeLogValue(err instanceof Error ? err.message : String(err))}`,
        );
        res.status(500).json({
          error: 'Failed to read session info',
          code: 'session_info_failed',
        });
      }
    };

  app.get('/workspace/:id/session-info', workspaceSessionInfoHandler('id'));
  app.get(
    '/workspaces/:workspace/session-info',
    workspaceSessionInfoHandler('workspace'),
  );

  app.post(
    '/session/:id/model',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/model',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const modelId = body['modelId'];
        if (typeof modelId !== 'string' || !modelId) {
          res.status(400).json({
            error: '`modelId` is required and must be a non-empty string',
          });
          return;
        }
        const modelOptions = parseSessionModelMetadata(body);
        if (modelOptions.error) {
          res.status(400).json({ error: modelOptions.error });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const modelRequest = { ...body };
        delete modelRequest['persistDefault'];
        if (modelOptions.metadata)
          modelRequest['_meta'] = modelOptions.metadata;
        const response = await runtime.bridge.setSessionModel(
          sessionId,
          sessionModelRequest(
            deps.executionSandbox,
            sessionId,
            modelId,
            modelRequest,
          ),
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(response);
      },
    ),
  );

  app.post(
    '/session/:id/feedback',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/feedback',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const promptId = body['promptId'];
        if (typeof promptId !== 'string' || !promptId) {
          res.status(400).json({
            error: '`promptId` is required and must be a non-empty string',
          });
          return;
        }
        const rating = body['rating'];
        if (rating !== 'up' && rating !== 'down') {
          res.status(400).json({ error: "`rating` must be 'up' or 'down'" });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const response = await runtime.bridge.rateSessionTurn(
          sessionId,
          { promptId, rating },
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(response);
      },
    ),
  );

  app.post(
    '/session/:id/config-option',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/config-option',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const configId = body['configId'];
        const value = body['value'];
        if (configId !== 'reasoning_effort' && configId !== 'workflow_mode') {
          res.status(400).json({
            error: '`configId` must be reasoning_effort or workflow_mode',
          });
          return;
        }
        if (typeof value !== 'string' || !value) {
          res.status(400).json({
            error: '`value` is required and must be a non-empty string',
          });
          return;
        }
        if (configId === 'workflow_mode') {
          if (
            (value !== 'on' && value !== 'off') ||
            body['persist'] !== undefined ||
            body['persistIfUnset'] !== undefined ||
            body['persistModelPreference'] !== undefined
          ) {
            res.status(400).json({
              error:
                'Workflow mode requires on/off and does not accept persist',
            });
            return;
          }
          if (!runtime.trusted) {
            sendUntrustedSessionOwner(
              res,
              'POST /session/:id/config-option',
              sessionId,
              runtime,
            );
            return;
          }
          if (runtime.routeFileSystemFactory.sshWorkspace) {
            res.status(501).json({
              code: 'ssh_workspace_operation_unsupported',
              error: 'Workflow mode is unsupported for SSH workspaces',
            });
            return;
          }
        }
        const persistenceKey = parseReasoningPersistenceMetaKey(
          body,
          runtime,
          res,
        );
        if (persistenceKey === null) return;
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const assertOpen = captureRuntimeGenerationAssertion(runtime);
        const response = await runtime.bridge.setSessionConfigOption(
          sessionId,
          {
            sessionId,
            configId,
            value,
            ...(persistenceKey ? { _meta: { [persistenceKey]: true } } : {}),
          },
          clientId !== undefined ? { clientId } : undefined,
          assertOpen,
        );
        assertOpen?.();
        const persisted =
          configId === 'workflow_mode' ||
          response._meta?.[REASONING_SELECTION_PERSISTED_META_KEY] === true;
        if (configId === 'reasoning_effort' && persisted) {
          await publishPersistedReasoningEvent(
            runtime,
            response._meta,
            clientId,
          );
          assertOpen?.();
        }
        res.status(200).json({
          configOptions: runtime.trusted
            ? response.configOptions
            : redactWorkflowModeFromConfigOptions(response).configOptions,
          persisted,
        });
      },
    ),
  );

  registerReportDraftRoutes(app, {
    mutate,
    archiveCoordinator,
    workspaceRegistry,
    resolveSessionAnyStateRuntime,
    runOwnerRuntimeActivity,
    isStandaloneOwner,
    sendStandaloneActionUnsupported,
    sendUntrustedSessionOwner,
    sendBridgeError,
  });

  app.post(
    '/session/:id/recap',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/recap',
      async (req, res, sessionId, runtime) => {
        // Wraps `SessionRecapGenerator` so daemon clients can fetch a
        // one-sentence "where did I leave off" summary without a full
        // prompt turn. Best-effort — `recap: null` on short history or
        // transient model failure is a normal 200, not an error.
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const context = clientId !== undefined ? { clientId } : undefined;
        const response = await runtime.bridge.generateSessionRecap(
          sessionId,
          req.body?.trigger === 'automatic'
            ? { ...context, trigger: 'automatic' }
            : context,
        );
        if (daemonLog) {
          const recap = response.recap;
          daemonLog.info(
            recap
              ? `recap generated len=${recap.length}`
              : 'recap returned null',
            { sessionId, clientId },
          );
        }
        res.status(200).json(response);
      },
    ),
  );

  // A transcript row the client draws, for the session's Mods to rewrite. The
  // child checks the props against the site and builds the row's envelope.
  const modRowInput = z.object({
    component: z.string().min(1).max(64),
    props: z.record(z.string(), z.unknown()),
  });
  app.post(
    '/session/:id/mod-row',
    mutate(),
    withOwnerReadSession(
      'POST /session/:id/mod-row',
      async (req, res, sessionId, runtime) => {
        const parsed = modRowInput.safeParse(safeBody(req));
        if (!parsed.success) {
          res.status(400).json({
            code: 'invalid_mod_row',
            error: 'A row component and its props are required',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        // Guard admission without making an explicit close wait for a render.
        const { answer } = await archiveCoordinator.runSharedMany(
          [sessionId],
          async () => {
            runtime.generationGuard?.assertOpen();
            return {
              answer: runtime.bridge.askSessionModRow(
                sessionId,
                parsed.data,
                clientId !== undefined ? { clientId } : undefined,
              ),
            };
          },
        );
        res.status(200).json(await resolveSessionModRow(answer));
      },
    ),
  );

  const btwRequestId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
  const btwStreamInput = z.object({
    question: z.string().max(BTW_MAX_INPUT_LENGTH).trim().min(1),
    requestId: btwRequestId,
    resume: z.boolean().optional(),
  });
  const btwStreamHandler = (method: 'post' | 'delete') =>
    withOwnerMutableSession(
      method === 'post'
        ? 'POST /session/:id/btw/stream'
        : 'DELETE /session/:id/btw/stream/:requestId',
      (req, res, sessionId, runtime) => {
        const parsed =
          method === 'post'
            ? btwStreamInput.safeParse(safeBody(req))
            : btwRequestId.safeParse(req.params['requestId']);
        if (!parsed.success) {
          res.status(400).json({
            code: 'invalid_btw_request',
            error:
              method === 'post'
                ? 'A valid requestId and non-empty question are required'
                : 'A valid requestId is required',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const bridge = runtime.bridge;
        // Session detach can win the race with cancelling its own cached request.
        if (
          typeof parsed.data !== 'string' ||
          !btwStreams.has(bridge, sessionId, clientId, parsed.data)
        ) {
          // Authorize this live-session client without starting model work.
          bridge.getPendingPrompts(
            sessionId,
            clientId !== undefined ? { clientId } : undefined,
          );
        }
        try {
          if (typeof parsed.data === 'string') {
            btwStreams.cancel(bridge, sessionId, clientId, parsed.data);
            res.status(204).end();
            return;
          }
          if (!bridge.generateSessionBtwStream) {
            res.status(501).json({
              code: 'btw_stream_not_supported',
              error: 'Streaming side questions are not supported',
            });
            return;
          }
          const { requestId, question, resume } = parsed.data;
          // Terminal outcomes (409 conflict / 410 expired) must survive
          // saturation: decide them BEFORE the admission gate, which stays
          // immediately before open() so a refusal never starts the bridge
          // side request (issue #17554 review R1-5).
          btwStreams.precheck(
            bridge,
            sessionId,
            clientId,
            requestId,
            question,
            resume === true,
          );
          if (
            !checkSseAdmission({
              surface: 'artifactLibrary',
              req,
              res,
              caps: deps.sseAdmissionCaps,
              daemonLog: deps.daemonLog,
              logContext: { sessionId },
            })
          ) {
            return;
          }
          const request = btwStreams.open(
            bridge,
            sessionId,
            clientId,
            requestId,
            question,
            resume === true,
          );
          countSseStream('artifactLibrary', req, res);
          // The bridge's side request holds generation alive independently of HTTP.
          void streamBtwSnapshots(res, request);
        } catch (error) {
          if (!(error instanceof BtwStreamError)) throw error;
          res
            .status(error.status)
            .json({ code: error.code, error: error.message });
        }
      },
    );
  app.post('/session/:id/btw/stream', mutate(), btwStreamHandler('post'));
  app.delete(
    '/session/:id/btw/stream/:requestId',
    mutate(),
    btwStreamHandler('delete'),
  );

  app.post(
    '/session/:id/btw',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/btw',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const question = body['question'];
        if (
          typeof question !== 'string' ||
          question.trim().length === 0 ||
          question.length > BTW_MAX_INPUT_LENGTH
        ) {
          res.status(400).json({
            error: `\`question\` is required, must be a non-empty string, and at most ${BTW_MAX_INPUT_LENGTH} characters`,
          });
          return;
        }
        const abort = new AbortController();
        const onResClose = () => {
          if (!res.writableEnded) abort.abort();
        };
        res.once('close', onResClose);
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) {
          res.off('close', onResClose);
          return;
        }
        try {
          const result = await runtime.bridge.generateSessionBtw(
            sessionId,
            question.trim(),
            abort.signal,
            clientId !== undefined ? { clientId } : undefined,
          );
          res.status(200).json(result);
        } catch (err) {
          if (
            err instanceof DOMException &&
            err.name === 'AbortError' &&
            abort.signal.aborted
          ) {
            return;
          }
          sendBridgeError(res, err, {
            route: 'POST /session/:id/btw',
            sessionId,
          });
        } finally {
          res.off('close', onResClose);
        }
      },
    ),
  );

  // Queue a user message typed while the session's turn is still running. The
  // ACP child drains it between tool batches (`craft/drainMidTurnQueue`) so the
  // model sees it before the turn ends, instead of waiting for the next turn.
  // Returns `{ accepted, messageId?, reason? }`; `reason` is `'session_idle'`
  // when an open session has no prompt admitted to its prompt FIFO and no
  // active Goal turn, which lets a client resubmit as an ordinary prompt
  // instead of reporting a failure. The verdict describes only what can drain
  // a mid-turn message, not everything the session may hold (a session
  // snapshot can still report `hasActivePrompt: true`). Every other rejection
  // cause — closing, attachment budget, mismatched `messageId`, full queue —
  // omits it, and a kept mismatched payload is not a delivery promise: a
  // removed promoted message disappears from snapshots at once — one that had
  // not started is dropped where it stands, one already running is hidden
  // until its aborted turn settles — so the removal response is the only
  // `removed = true` a client ever observes.
  // For a new admission, a `content` reference the session no longer holds
  // (or an invalid one) is declined before the idle/queue verdicts: the
  // bridge throws and the error mapping answers 410/400 with an
  // `{ error, code }` body — no `accepted`, no `reason`. A same-`messageId`
  // retry whose payload matches acks idempotently first, and a closing
  // session is refused reasonless first. Accepted requests are owned by the
  // daemon; rejected requests were not admitted. Synchronous — the bridge
  // only mutates its in-memory session queues.
  //
  // Per-message abuse guard. The sibling `/btw` caps its field; without this
  // only the global 10 MB body limit applies. It bounds how much a single
  // mid-turn push can pin in memory; queue depth is bounded separately in
  // `enqueueMidTurnMessage`.
  const MID_TURN_MESSAGE_MAX_LENGTH = 16 * 1024;
  const isMidTurnMessageId = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 128;
  app.post(
    '/session/:id/mid-turn-message',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/mid-turn-message',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const eventDetailMode = parseReplayMode(body, res, 'eventDetailMode');
        if (eventDetailMode === null) return;
        const message = body['message'];
        const messageId = body['messageId'];
        // Validate (and length-check, and enqueue) the TRIMMED value — the bridge
        // stores the trimmed string, so checking the raw length would reject input
        // whose real content fits but is padded with whitespace.
        const trimmed = typeof message === 'string' ? message.trim() : '';
        // Optional image blocks injected mid-turn alongside the
        // text. Validate strictly here — the ACP child silently drops blocks
        // that fail its own `isContentBlock` check, so a malformed block would
        // vanish from the turn without any error. Media size is bounded by the
        // global request body limit.
        const rawContent = body['content'];
        let mediaBlocks: BridgePromptContentBlock[] | undefined;
        if (rawContent !== undefined) {
          if (!Array.isArray(rawContent) || rawContent.length === 0) {
            res.status(400).json({
              error: '`content` must be a non-empty array of media blocks',
            });
            return;
          }
          if (rawContent.length > MEDIA_CONTENT_MAX_BLOCKS) {
            res.status(400).json({
              error: `\`content\` must carry at most ${MEDIA_CONTENT_MAX_BLOCKS} media blocks`,
            });
            return;
          }
          mediaBlocks = [];
          for (const block of rawContent) {
            const parsed = parseMediaContentBlock(block);
            if (!parsed.valid) {
              res.status(400).json({
                error: mediaBlockParseError(parsed.code, '`content` entry'),
              });
              return;
            }
            mediaBlocks.push(parsed.block);
          }
        }
        if (trimmed.length === 0 && mediaBlocks === undefined) {
          res.status(400).json({
            error:
              '`message` must be a non-empty string, or `content` must carry at least one media block',
          });
          return;
        }
        if (trimmed.length > MID_TURN_MESSAGE_MAX_LENGTH) {
          res.status(400).json({
            error: `\`message\` must be at most ${MID_TURN_MESSAGE_MAX_LENGTH} characters`,
          });
          return;
        }
        if (messageId !== undefined && !isMidTurnMessageId(messageId)) {
          res.status(400).json({
            error:
              '`messageId` must be a non-empty string of at most 128 characters',
          });
          return;
        }
        // Forward the client id so the bridge authorizes it against the session
        // (like `/prompt` and `/btw`) — a token-holding client bound to another
        // session must not push into this one — and records it as the message's
        // originator for SSE echo routing. `null` = malformed id (already answered).
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const recordPromptLinkSent = preparePromptLinkSentRecorder(
          deps.promptLinkStore,
          req,
          res,
          body,
          sessionId,
          runtime,
          (msg, detail) => daemonLog?.warn(msg, detail),
        );
        if (recordPromptLinkSent === null) return;
        let alreadyRecordedMidTurn = false;
        if (typeof messageId === 'string') {
          const previous = runtime.bridge.getMidTurnMessages(
            sessionId,
            clientId !== undefined ? { clientId } : undefined,
          );
          alreadyRecordedMidTurn =
            previous.messages.some(
              (message) => message.messageId === messageId,
            ) ||
            previous.settledMessageIds.includes(messageId) ||
            previous.promotedMessageIds.includes(messageId);
        }
        const result = runtime.bridge.enqueueMidTurnMessage(
          sessionId,
          trimmed,
          clientId !== undefined ? { clientId } : undefined,
          typeof messageId === 'string' ? messageId : undefined,
          {
            rejectIfIdle: true,
            ...(eventDetailMode !== undefined ? { eventDetailMode } : {}),
            ...(mediaBlocks ? { content: mediaBlocks } : {}),
          },
        );
        if (result.accepted && !alreadyRecordedMidTurn && !result.duplicate)
          recordPromptLinkSent(
            result.messageId,
            result.messageId ? `${sessionId}:${result.messageId}` : undefined,
          );
        if (trimmed.length > 0 && result.accepted && !alreadyRecordedMidTurn) {
          await runWithWorkspaceRuntimeStorage(runtime, () =>
            appendWorkspaceInputHistory(
              runtime.workspaceCwd,
              'prompt',
              trimmed,
            ),
          ).catch((err) => {
            daemonLog?.warn('failed to record workspace input history', {
              sessionId,
              kind: 'prompt' satisfies WorkspaceInputHistoryKind,
              workspaceCwd: runtime.workspaceCwd,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        res.status(200).json(result);
      },
    ),
  );

  // Send now cuts a streaming foreground response or ends its tool-calling
  // turn. Queued messages follow the prompt FIFO when a turn ends.
  app.post(
    '/session/:id/mid-turn-messages/send-now',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/mid-turn-messages/send-now',
      (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const result = runtime.bridge.sendMidTurnMessagesNow(
          sessionId,
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(result);
      },
    ),
  );

  app.post(
    '/session/:id/mid-turn-messages/reorder',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/mid-turn-messages/reorder',
      (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const { messageId, targetId, position } = safeBody(req);
        if (
          !isMidTurnMessageId(messageId) ||
          !isMidTurnMessageId(targetId) ||
          messageId === targetId ||
          (position !== 'before' && position !== 'after')
        ) {
          res.status(400).json({
            error: 'Invalid `messageId`, `targetId` or `position`',
          });
          return;
        }
        const result = runtime.bridge.reorderMidTurnMessages(
          sessionId,
          messageId,
          targetId,
          position,
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(result);
      },
    ),
  );

  app.delete(
    '/session/:id/mid-turn-messages/:messageId',
    mutate(),
    withOwnerMutableSession(
      'DELETE /session/:id/mid-turn-messages/:messageId',
      (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const messageId = req.params['messageId'];
        if (!messageId) {
          res
            .status(400)
            .json({ error: '`messageId` route parameter is required' });
          return;
        }
        const result = runtime.bridge.removeMidTurnMessage(
          sessionId,
          messageId,
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(result);
      },
    ),
  );

  // Session-owned mid-turn snapshot: messages still waiting plus bounded
  // terminal id rings. Query-capable clients project it after refresh,
  // session switches, or missed events. Older daemons lack this route and
  // retain the legacy client-side fallback.
  app.get(
    '/session/:id/mid-turn-messages',
    withOwnerReadSession(
      'GET /session/:id/mid-turn-messages',
      (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const snapshot = runtime.bridge.getMidTurnMessages(
          sessionId,
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(snapshot);
      },
    ),
  );

  // Pending prompt queue: list and remove.
  app.get(
    '/session/:id/pending-prompts',
    withOwnerReadSession(
      'GET /session/:id/pending-prompts',
      (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const pendingPrompts = runtime.bridge.getPendingPrompts(
          sessionId,
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json({ pendingPrompts });
      },
    ),
  );

  app.delete(
    '/session/:id/pending-prompts/:promptId',
    mutate(),
    withOwnerMutableSession(
      'DELETE /session/:id/pending-prompts/:promptId',
      (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const promptId = req.params['promptId'];
        if (!promptId) {
          res
            .status(400)
            .json({ error: '`promptId` route parameter is required' });
          return;
        }
        const result = runtime.bridge.removePendingPrompt(
          sessionId,
          promptId,
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(result);
      },
    ),
  );

  // Register `current` before the parameter route so it is not a promptId.
  app.get(
    '/session/:id/turns/current',
    withOwnerReadSession(
      'GET /session/:id/turns/current',
      async (req, res, sessionId, runtime) => {
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const status = await runtime.bridge.getSessionTurnStatus(
          sessionId,
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(status);
      },
    ),
  );

  app.get(
    '/session/:id/turns/:promptId',
    ...(deps.handleFusedAttemptTurnLookup
      ? [deps.handleFusedAttemptTurnLookup]
      : []),
    withOwnerReadSession(
      'GET /session/:id/turns/:promptId',
      async (req, res, sessionId, runtime) => {
        const promptId = req.params['promptId'];
        if (!promptId) {
          res
            .status(400)
            .json({ error: '`promptId` route parameter is required' });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const status = await runtime.bridge.getSessionTurnStatus(
          sessionId,
          clientId !== undefined ? { clientId } : undefined,
          promptId,
        );
        if (!status) {
          res.status(404).json({
            error: `Prompt ${promptId} not found in session ${sessionId}`,
            code: 'prompt_not_found',
            sessionId,
            promptId,
          });
          return;
        }
        res.status(200).json(status);
      },
    ),
  );

  app.post(
    '/session/:id/shell',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/shell',
      async (req, res, sessionId, runtime) => {
        if (!sessionShellCommandEnabled) {
          sendBridgeError(res, new SessionShellDisabledError(), {
            route: 'POST /session/:id/shell',
            sessionId,
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) {
          return;
        }
        if (clientId === undefined) {
          sendBridgeError(res, new SessionShellClientRequiredError(), {
            route: 'POST /session/:id/shell',
            sessionId,
          });
          return;
        }
        const body = safeBody(req);
        const command = body['command'];
        if (typeof command !== 'string' || command.trim().length === 0) {
          res.status(400).json({
            error: '`command` is required and must be a non-empty string',
          });
          return;
        }
        const trimmedCommand = command.trim();
        const rawExecutionId = body['executionId'];
        let executionId: string | undefined;
        if (rawExecutionId !== undefined) {
          if (
            typeof rawExecutionId !== 'string' ||
            !/^[A-Za-z0-9_-]{8,128}$/.test(rawExecutionId)
          ) {
            res.status(400).json({
              error: '`executionId` must be 8-128 URL-safe characters',
            });
            return;
          }
          executionId = rawExecutionId;
        }
        void runWithWorkspaceRuntimeStorage(runtime, () =>
          appendWorkspaceInputHistory(
            runtime.workspaceCwd,
            'shell',
            trimmedCommand,
          ),
        ).catch((err) => {
          daemonLog?.warn('failed to record workspace input history', {
            sessionId,
            kind: 'shell' satisfies WorkspaceInputHistoryKind,
            workspaceCwd: runtime.workspaceCwd,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        const abort = new AbortController();
        const onResClose = () => {
          if (!res.writableEnded) abort.abort();
        };
        res.once('close', onResClose);
        try {
          const result = await runtime.bridge.executeShellCommand(
            sessionId,
            trimmedCommand,
            abort.signal,
            {
              clientId,
              ...(executionId ? { shellExecutionId: executionId } : {}),
            },
          );
          if (daemonLog) {
            daemonLog.info('shell command completed', {
              sessionId,
              clientId,
              exitCode: result.exitCode,
              workspaceId: runtime.workspaceId,
              workspaceCwd: runtime.workspaceCwd,
            });
          }
          res.status(200).json(result);
        } catch (err) {
          if (
            err instanceof DOMException &&
            err.name === 'AbortError' &&
            abort.signal.aborted
          ) {
            return;
          }
          sendBridgeError(res, err, {
            route: 'POST /session/:id/shell',
            sessionId,
          });
        } finally {
          res.off('close', onResClose);
        }
      },
      { cwdBound: 'always' },
    ),
  );

  app.get(
    '/session/:id/message-groups',
    withOwnerReadSession(
      'GET /session/:id/message-groups',
      async (_req, res, sessionId, runtime) => {
        res
          .status(200)
          .json(await sessionStatus(runtime).messageGroups(sessionId));
      },
    ),
  );

  app.post(
    '/session/:id/messages/delete',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/messages/delete',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const snapshot = body['snapshot'];
        const groupIds = body['groupIds'];
        if (
          typeof snapshot !== 'string' ||
          snapshot.length === 0 ||
          !Array.isArray(groupIds) ||
          groupIds.length === 0 ||
          !groupIds.every((id) => typeof id === 'string' && id.length > 0) ||
          new Set(groupIds).size !== groupIds.length
        ) {
          res.status(400).json({
            error: 'A snapshot and distinct non-empty groupIds are required',
            code: 'invalid_message_groups',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        res
          .status(200)
          .json(
            await runtime.bridge.deleteMessageGroups(
              sessionId,
              { snapshot, groupIds },
              clientId !== undefined ? { clientId } : undefined,
            ),
          );
      },
    ),
  );

  app.get(
    '/session/:id/rewind/snapshots',
    withOwnerReadSession(
      'GET /session/:id/rewind/snapshots',
      async (_req, res, sessionId, runtime) => {
        const response =
          await sessionStatus(runtime).rewindSnapshots(sessionId);
        if (daemonLog) {
          daemonLog.info('rewind snapshots loaded', {
            sessionId,
            snapshotCount: response.snapshots.length,
            workspaceId: runtime.workspaceId,
            workspaceCwd: runtime.workspaceCwd,
          });
        }
        res.status(200).json(response);
      },
    ),
  );

  app.post(
    '/session/:id/rewind',
    mutate({ strict: true }),
    withOwnerMutableSession(
      'POST /session/:id/rewind',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const promptId = body['promptId'];
        if (typeof promptId !== 'string' || promptId.length === 0) {
          res.status(400).json({
            error: '`promptId` is required and must be a non-empty string',
            code: 'missing_prompt_id',
          });
          return;
        }
        const rewindFiles = body['rewindFiles'];
        if (rewindFiles !== undefined && typeof rewindFiles !== 'boolean') {
          res.status(400).json({
            error: '`rewindFiles` must be a boolean when provided',
            code: 'invalid_rewind_files_flag',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const response = await runtime.bridge.rewindSession(
          sessionId,
          { promptId, rewindFiles: rewindFiles !== false },
          clientId !== undefined ? { clientId } : undefined,
        );
        if (daemonLog) {
          daemonLog.info('session rewind completed', {
            sessionId,
            promptId,
            rewindFiles: rewindFiles !== false,
            rewound: response.rewound,
            filesChangedCount: response.filesChanged.length,
            filesFailedCount: response.filesFailed.length,
            workspaceId: runtime.workspaceId,
            workspaceCwd: runtime.workspaceCwd,
          });
        }
        res.status(200).json(response);
      },
      { cwdBound: 'rewind-files' },
    ),
  );

  app.post(
    '/session/:id/approval-mode',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/approval-mode',
      async (req, res, sessionId, runtime) => {
        // Validates `mode` against `APPROVAL_MODES` and an optional
        // `persist: boolean` flag.
        const body = safeBody(req);
        const mode = body['mode'];
        const persist = body['persist'];
        const planMode = body['planMode'];
        if (
          typeof mode !== 'string' ||
          !APPROVAL_MODES.includes(mode as ApprovalMode)
        ) {
          res.status(400).json({
            error: '`mode` is required and must be one of the allowed values',
            code: 'invalid_approval_mode',
            allowed: APPROVAL_MODES,
          });
          return;
        }
        if (persist !== undefined && typeof persist !== 'boolean') {
          res.status(400).json({
            error: '`persist` must be a boolean when provided',
            code: 'invalid_persist_flag',
          });
          return;
        }
        if (
          planMode !== undefined &&
          (typeof planMode !== 'boolean' || mode === 'plan')
        ) {
          res.status(400).json({
            error:
              '`planMode` must be a boolean with a non-plan execution mode',
            code: 'invalid_plan_mode',
          });
          return;
        }
        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;
        const response = await runtime.bridge.setSessionApprovalMode(
          sessionId,
          mode as ApprovalMode,
          {
            persist: persist === true,
            ...(typeof planMode === 'boolean' ? { planMode } : {}),
          },
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(response);
      },
    ),
  );

  app.post(
    '/session/:id/language',
    mutate(),
    withOwnerMutableSession(
      'POST /session/:id/language',
      async (req, res, sessionId, runtime) => {
        const body = safeBody(req);
        const language = body['language'];
        const syncOutputLanguage = body['syncOutputLanguage'];

        if (
          typeof language !== 'string' ||
          !LANGUAGE_CODES.includes(language)
        ) {
          res.status(400).json({
            error:
              '`language` is required and must be one of: ' +
              LANGUAGE_CODES.join(', '),
            code: 'invalid_language',
            allowed: LANGUAGE_CODES,
          });
          return;
        }

        if (
          syncOutputLanguage !== undefined &&
          typeof syncOutputLanguage !== 'boolean'
        ) {
          res.status(400).json({
            error: '`syncOutputLanguage` must be a boolean when provided',
            code: 'invalid_sync_flag',
          });
          return;
        }

        const clientId = parseClientIdHeader(req, res);
        if (clientId === null) return;

        const response = await runtime.bridge.setSessionLanguage(
          sessionId,
          {
            language,
            syncOutputLanguage: syncOutputLanguage === true,
          },
          clientId !== undefined ? { clientId } : undefined,
        );
        res.status(200).json(response);
      },
      { cwdBound: 'sync-output-language' },
    ),
  );
  registerSessionExternalRecordsRoute(app, {
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    daemonLog,
    conversationRuntimeActivity: deps.conversationRuntimeActivity,
    standaloneSessionService: deps.standaloneSessionService,
  });
  return { resolveSubagentSessionRuntime };
}
