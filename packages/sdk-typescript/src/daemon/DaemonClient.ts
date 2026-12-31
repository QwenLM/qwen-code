/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonModelHealthResponse,
  DaemonProviderModelHealthInput,
  DaemonProviderModelHealthPushResponse,
} from './model-health-types.js';
import type {
  ManagedPackagePreparationRequest,
  ManagedPackagePreparation,
} from './managed-extension-package-types.js';
import {
  validateStartupConfigRequest,
  assertStartupConfigApplied,
} from './session-startup-config.js';
import {
  MCP_RESTART_SERVER_DEADLINE_MS,
  MCP_RESTART_CLIENT_HEADROOM_MS,
} from '@qwen-code/acp-bridge/mcpTimeouts';
import { CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS } from '@qwen-code/acp-bridge/channelControlTimeouts';
import {
  MODEL_SWITCH_GUARD_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { DaemonAuthFlow } from './DaemonAuthFlow.js';
import { DaemonEtagCache } from './etag-cache.js';
import { WorkspacePrViewedNodeIdStore } from './workspace-pr-viewed-node-id.js';
import { normalizePendingPromptLimit } from './pending-prompt-limit.js';
export { normalizePendingPromptLimit } from './pending-prompt-limit.js';
import { postDaemonJsonNoTimeout } from './restJson.js';
import { turnBookmarkRequest } from './session-turn-bookmarks.js';
import { WorkspaceSessionHistory } from './session-portability/workspace-session-history.js';
import {
  requestWorkspaceGitHubPrFileViewed,
  resolveWorkspacePrFileViewedRepo,
  type DaemonWorkspacePrFileViewedOptions,
  type DaemonWorkspacePrFileViewedRequest,
  type DaemonWorkspacePrFileViewedResult,
} from './workspace-pr-viewed-files.js';
import { parseSessionGenerationEvent } from './sessionGenerationEvent.js';
import * as modelConfigRequests from './model-configuration-requests.js';
import type * as Cleanup from './cleanup-types.js';
import type * as Logs from './logs-types.js';
import * as Inbox from './inbox-agent.js';
import { makeInboxLearning } from './inbox-learning-requests.js';
import { makeSessionReport } from './report-draft.js';
import { makeSessionSwarmRequests } from './session-swarm-requests.js';
import * as Scheduler from './inbox-scheduler-requests.js';
import * as PromptLinks from './prompt-links.js';
import * as ConflictPreflight from './git-conflict-preflight.js';
import * as Compact from './session-compact.js';
import * as Supervisor from './session-supervisor.js';
import type {
  DaemonSessionTitleSuggestionOptions,
  DaemonSessionTitleSuggestionResult,
} from './titleSuggestionTypes.js';
import {
  disableWorkspaceSessionPrAutoMerge as disablePrAutoMerge,
  dismissWorkspaceSessionPrReview as dismissPrReview,
  enableWorkspaceSessionPrAutoMerge as enablePrAutoMerge,
  getWorkspaceSessionPrMergeInfo as getPrMergeInfo,
  isDaemonSessionPrInfo,
  listWorkspaceSessionPrBlockingReviews as listPrBlockingReviews,
  mergeWorkspaceSessionPr as mergePr,
  refreshWorkspaceSessionPr as refreshPr,
  updateWorkspaceSessionMetadata,
  updateWorkspaceSessionPrBranch as updatePrBranch,
  type DaemonSessionPrArgs,
} from './session-pr.js';
import {
  fetchWorkspaceGitHubPullRequestDiscussionSummary,
  type DaemonGitHubPullRequestDiscussionOptions,
  type DaemonGitHubPullRequestDiscussionResult,
} from './github-pr-discussion-summary.js';
import {
  buildSessionArtifactsPath,
  type DaemonSessionArtifactListFilter,
} from './session-artifacts.js';
import {
  channelEventsQuerySuffix,
  daemonLogsQuerySuffix,
  daemonStatusQuerySuffix,
  sessionListPageSuffix,
  sessionSortCapability,
  sessionTasksSuffix,
  transcriptPageSuffix,
  turnIndexPageSuffix,
  type DaemonSessionTasksOptions,
} from './query-suffixes.js';
import type { DaemonStatusRequestOptions } from './query-suffixes.js';
import type { DaemonSessionTaskRuntimeOptions } from './task-runtime-types.js';
import { DaemonHttpError } from './DaemonHttpError.js';
import {
  abortTimeout,
  composeAbortSignals,
  decodeAttachmentResponse,
  discardResponseBody,
  matchTurnEvent,
  parseAttachmentListResponse,
  waitForAttachmentRequest,
} from './client-utils.js';
import type {
  DaemonHooksStateUpdateRequest,
  DaemonHooksStateUpdateResult,
  DaemonHookDeleteRequest,
  DaemonHookDeleteResult,
} from './hooks-management-types.js';
import { DaemonSkillInstallError } from './DaemonSkillInstallError.js';
import {
  addAttachmentProxyLimitHint,
  DaemonAttachmentUploadError,
} from './DaemonAttachmentUploadError.js';
import type {
  DaemonSseConnectReason,
  DaemonTransport,
} from './DaemonTransport.js';
export type { DaemonSseConnectReason } from './DaemonTransport.js';
import type {
  RestoreSessionRequest,
  RestoreWorktreeSessionRequest,
  ResumeSessionRequest,
} from './restore-session-request.js';
export type {
  RestoreSessionRequest,
  RestoreWorktreeSessionRequest,
  ResumeSessionRequest,
} from './restore-session-request.js';
import { RestSseTransport } from './RestSseTransport.js';
import {
  applyCapabilitiesCacheUpdate,
  bindTransportMultiplexCapability,
  createCapabilitiesCacheState,
  normalizeCapabilityFeatures,
  normalizeDaemonCapabilities,
  normalizeWorkspaceCwd,
  parseAttachmentChunkCapability,
  resetCapabilitiesCache,
  seedCapabilitiesCache,
} from './capabilities-cache.js';
import { DaemonCapabilityMissingError } from './types.js';
import type {
  DaemonAgentMutationResult,
  DaemonMemoryImportPreview,
  DaemonMemoryImportRequest,
  DaemonMemoryImportSection,
  DaemonMemoryImportSource,
  DaemonMemoryImportTask,
  DaemonMcpAppToolCall,
  DaemonGeneratedUiState,
  DaemonGeneratedUiStateWriteResult,
  DaemonMcpAppToolResult,
  DaemonAuthProviderId,
  DaemonAuthProviderCatalog,
  DaemonAuthProviderInstallRequest,
  DaemonAuthProviderInstallResult,
  DaemonAuthStatusSnapshot,
  DaemonSubscriptionActivation,
  DaemonSubscriptionConfig,
  DaemonSubscriptionUserInfo,
  DaemonSubscriptionFlow,
  DaemonBrand,
  DaemonCapabilities,
  DaemonCreateAgentRequest,
  DaemonArchiveSessionsResult,
  DaemonWorkspaceGenerationEvent,
  DaemonWorkspaceGenerationOptions,
  DaemonGeneratedAgentContent,
  DaemonDeviceFlowStartResult,
  DaemonDeviceFlowState,
  DaemonEvent,
  DaemonSessionAgentsStatus,
  DaemonAgentTrace,
  DaemonSessionContextStatus,
  DaemonWorkspaceSessionContext,
  DaemonWorkspaceSessionGoal,
  DaemonArtifactLibrarySessionEnvelope,
  DaemonContinueSessionResult,
  DaemonSessionContextUsageStatus,
  DaemonSessionConfigOptionResult,
  ReasoningSelection,
  ReasoningSelectionOptions,
  SessionStartupConfig,
  BranchSessionRequest,
  DaemonBranchSessionRequest,
  DaemonBranchSessionResult,
  DaemonBranchedSession,
  HistoricalBranchSessionRequest,
  WorktreeBranchSessionRequest,
  DaemonPersistedBranchedSession,
  DaemonSideTaskSession,
  DaemonForkSessionResult,
  DaemonRestoredSession,
  DaemonSession,
  DaemonWorktreeBranchResult,
  DaemonWorktreeHandoffResult,
  DaemonSessionMoveResult,
  DaemonSessionArchiveState,
  DaemonSessionExportFormat,
  DaemonSessionExportResult,
  DaemonSessionToolCalls,
  DaemonSessionTranscriptPage,
  DaemonSessionTranscriptPageOptions,
  DaemonSessionTurnBookmarksResult,
  DaemonSessionTurnChapterTitleRequest,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
  DaemonSessionTurnHooksPageOptions,
  DaemonSessionTurnHooksPage,
  SideTaskSessionRequest,
  DaemonSubagentSessionResolution,
  DaemonSessionGroup,
  DaemonSessionGroupCatalog,
  DaemonSessionGroupInput,
  DaemonSessionGroupUpdate,
  DaemonSessionLspStatus,
  DaemonSessionResourcesStatus,
  DaemonSessionSavedWorkflowStatus,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionCatalogRequest,
  DaemonSessionCatalogResult,
  DaemonSessionLiveStateBatchRequest,
  DaemonSessionLiveStateBatchResult,
  DaemonRestartRecoveryBatchRequest,
  DaemonRestartRecoveryBatchResult,
  DaemonRestartRecoveryContinueRequest,
  DaemonRestartRecoveryContinueBatchResult,
  DaemonRestartRecoveryDismissRequest,
  DaemonRestartRecoveryDismissBatchResult,
  DaemonSessionSearchOptions,
  DaemonSessionSearchResult,
  DaemonWorkspaceSessionInfo,
  DaemonWorkspaceSessionLiveState,
  DaemonSessionOrganizationResult,
  DaemonSessionOrganizationUpdate,
  DaemonSessionSummary,
  DaemonSessionSupportedCommandsStatus,
  DaemonSessionStatsStatus,
  DaemonUsageDashboard,
  DaemonUsageDashboardProgressResponse,
  DaemonUsageRange,
  DaemonStatusReport,
  DaemonStatusHealthReport,
  DaemonUpdateStatus,
  DaemonStatusReportDetail,
  DaemonSessionCancelableTaskKind,
  DaemonSessionTaskRuntimeStatus,
  DaemonSessionTasksStatus,
  DaemonSessionWorkflowTaskStatus,
  DaemonWorkflowActionInput,
  DaemonSessionWorkflowTasksStatus,
  DaemonUpdateAgentRequest,
  DaemonWorkspaceFile,
  DaemonWorkspaceFileBytes,
  DaemonWorkspaceFileEditRequest,
  DaemonWorkspaceFileEditResult,
  DaemonWorkspaceFileUploadRequest,
  DaemonWorkspaceFileUploadResult,
  DaemonWorkspaceFileWriteRequest,
  DaemonWorkspaceFileWriteResult,
  DaemonWorkspaceAgentDetail,
  DaemonWorkspaceAgentsStatus,
  DaemonWorkspaceEnvStatus,
  DaemonWorkspaceGitStatus,
  DaemonWorkspaceGitIgnoredPaths,
  DaemonWorkspaceGitDiff,
  DaemonWorkspaceGitDiffHunks,
  DaemonGitLog,
  DaemonGitLogOptions,
  DaemonGitCommitDetail,
  DaemonGitBranchesResult,
  DaemonGitCheckoutResult,
  DaemonGitWorktreesResult,
  DaemonGitWorktreeStatus,
  DaemonGitWorktreeArtifactReleasePreviewResult,
  DaemonGitWorktreeArtifactReleaseResult,
  DaemonGitWorktreeHibernatePreviewResult,
  DaemonGitWorktreeStatusesResult,
  DaemonGitWorktreeRemoveResult,
  DaemonGitPushResult,
  DaemonGitPullResult,
  DaemonGitCommitResult,
  DaemonGitRemotesResult,
  DaemonGitRemoteMutationResult,
  DaemonGitHubPullRequestList,
  DaemonGitHubPullRequestsQuery,
  DaemonGitHubPullRequestFiles,
  DaemonGitHubPullRequestCreateResult,
  DaemonGitHubPullRequestTemplate,
  DaemonGitHubPullRequestResolution,
  DaemonWorkspaceMcpStatus,
  DaemonWorkspaceDirectories,
  DaemonWorkspaceDirectoriesMutation,
  DaemonWorkspaceMcpConfigStatus,
  DaemonMcpConfigMutationResult,
  DaemonWorkspaceMcpInitializeResult,
  DaemonWorkspaceMcpReloadResult,
  DaemonWorkspaceMcpReloadOptions,
  DaemonWorkspaceMcpToolsStatus,
  DaemonWorkspaceMcpResourcesStatus,
  DaemonWorkspaceMemoryStatus,
  DaemonAutoMemoryScope,
  DaemonAutoMemoryFileContent,
  DaemonWorkspaceAutoMemoryStatus,
  DaemonWorkspacePreflightStatus,
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceAcpStatusResult,
  DaemonWorkspaceAcpPreheatResult,
  DaemonWorkspaceRuntimeStatus,
  DaemonRuntimeStopRequest,
  DaemonRuntimeStopOptions,
  DaemonWorkspaceRuntimeStopResult,
  DaemonWorkspaceSkillsStatus,
  DaemonWorkspaceSkillsSnapshot,
  DaemonWorkspaceToolsStatus,
  DaemonWriteMemoryRequest,
  DaemonWriteMemoryResult,
  DaemonWorkspaceMemoryDreamOptions,
  DaemonWorkspaceMemoryDreamTask,
  DaemonWorkspaceMemoryForgetOptions,
  DaemonWorkspaceMemoryForgetTask,
  DaemonWorkspaceMemoryRememberOptions,
  DaemonWorkspaceMemoryRememberTask,
  DaemonWorkspaceCapability,
  DaemonWorkspaceRemovalResult,
  DaemonWorkspaceUpdate,
  DaemonGitCloneJob,
  HeartbeatResult,
  GoalControlRequest,
  GoalStateResponse,
  DaemonSessionGoalStageAckRequest,
  DaemonSessionGoalStagesResponse,
  DaemonSessionTeamQuery,
  DaemonSessionTeamResponse,
  PermissionResponse,
  PromptContentBlock,
  PromptResult,
  RateSessionTurnResult,
  SetModelResult,
  SetSessionLanguageResult,
  SetUserLanguageResult,
  SessionMetadataResult,
  DaemonApprovalMode,
  DaemonApprovalModeResult,
  DaemonGithubSetupRequest,
  DaemonGithubSetupResult,
  DaemonInitWorkspaceResult,
  DaemonMcpRestartResult,
  DaemonReloadResponse,
  DaemonChannelDelivery,
  DaemonChannelNotifyRequest,
  DaemonChannelNotifyResult,
  DaemonChannelReloadResult,
  DaemonChannelManagementOptions,
  DaemonChannelMutationResult,
  DaemonChannelPairingApprovalRequest,
  DaemonChannelPairingApprovalResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingRequestsSnapshot,
  DaemonChannelQrLoginStartResult,
  DaemonChannelQrLoginView,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
  DaemonChannelEventsQuery,
  DaemonChannelEventsSnapshot,
  DaemonChannelsSnapshot,
  DaemonChannelStartupRequest,
  DaemonChannelTypeCatalog,
  DaemonChannelUpsertRequest,
  DaemonRevisionRequest,
  DaemonChannelControlState,
  DaemonChannelSelection,
  DaemonChannelSetResult,
  DaemonChannelStopResult,
  DaemonMcpManageAction,
  DaemonMcpManageResult,
  DaemonSessionBtwResult,
  DaemonSessionBtwStreamEvent,
  DaemonSessionAttachmentData,
  DaemonSessionAttachmentReference,
  DaemonSessionGenerationEvent,
  DaemonMidTurnMessageResult,
  DaemonMidTurnMessagesResult,
  DaemonRemoveMidTurnMessageResult,
  DaemonReorderMidTurnMessagesResult,
  DaemonSendMidTurnMessagesNowResult,
  DaemonPendingPromptsResult,
  DaemonRemovePendingPromptResult,
  DaemonSessionRecapResult,
  DaemonModRow,
  DaemonModRowAnswer,
  DaemonShellCommandResult,
  DaemonRuntimeMcpAddRequest,
  DaemonRuntimeMcpAddResult,
  DaemonRuntimeMcpRemoveResult,
  DaemonToolToggleResult,
  DaemonSkillBatchToggleResult,
  DaemonUserSkillActivation,
  DaemonUserSkillsActivationResult,
  DaemonSkillToggleResult,
  DaemonSkillRefreshResult,
  DaemonSkillInstallRequest,
  DaemonSkillConfigInstallRequest,
  DaemonSkillArchiveInstallRequest,
  DaemonSkillArchiveInstallResult,
  DaemonSkillInstallAttempt,
  DaemonSkillInstallOptions,
  DaemonSkillMutationResult,
  DaemonSkillScope,
  DaemonSessionArtifactInput,
  DaemonSessionArtifactMutationResult,
  DaemonSessionArtifactsEnvelope,
  DaemonWorkspaceArtifactLibraryResult,
  DaemonWorkspaceArtifactLibraryStreamEvent,
  SessionSourceInput,
  SessionSourcesResult,
  SessionSourceUpsertResult,
  SessionSourceRemoveResult,
  DaemonRewindSnapshotInfo,
  DaemonMessageGroupsSnapshot,
  DaemonDeleteMessageGroupsResult,
  DaemonRewindResult,
  ForkSessionRequest,
  SendToSubSessionRequest,
  DaemonSubSessionSendResult,
  DaemonSessionHooksStatus,
  DaemonWorkspaceExtensionsStatus,
  DaemonWorkspaceExtensionSummaries,
  DaemonExtensionEntry,
  ExtensionMutationResponse,
  ExtensionInstallRequest,
  ExtensionArchiveInstallRequest,
  ExtensionManagementInstallRequest,
  ExtensionActivationState,
  ExtensionWorkspaceBatchActivationState,
  ExtensionCatalog,
  ExtensionInstallResponse,
  ExtensionInteractionResponse,
  ExtensionInteractionResponseResult,
  ExtensionActiveOperations,
  ExtensionOperationStatus,
  ExtensionScopeRequest,
  ExtensionRefreshResponse,
  ExtensionUpdateCheckResponse,
  WorkspaceExtensionProjection,
  WorkspaceExtensionState,
  ExtensionStateUpdate,
  DaemonWorkspaceHooksStatus,
  DaemonPermissionRuleType,
  DaemonPermissionScope,
  DaemonWorkspaceSettingsStatus,
  DaemonWorkspaceSettingWriteOptions,
  DaemonWorkspacePermissionsStatus,
  DaemonSettingUpdateResult,
  DaemonModelCatalog,
  LocalFileActionRequest,
  LocalFileActionResult,
  DaemonModelConfigurationPatch,
  DaemonModelPreferences,
  DaemonModelPreferencesPatch,
  DaemonModelProviderRuntimeSyncResult,
  DaemonModelDeleteRequest,
  DaemonVoiceAudioInput,
  DaemonWorkspaceVoiceStatus,
  DaemonWorkspaceVoiceTranscribeOptions,
  DaemonWorkspaceVoiceTranscriptionResult,
  DaemonWorkspaceVoiceUpdate,
  DaemonLiveMuteUpdate,
  DaemonLiveSetupStatus,
  DaemonLiveSetupUpdate,
  DaemonLiveStatus,
  DaemonWorkspaceTrustChangeRequest,
  DaemonWorkspaceTrustChangeResult,
  DaemonWorkspaceTrustStatus,
  DaemonWorkspaceTrustStatusResponse,
  DaemonWorkspaceTrustStatusV2,
  DaemonUnarchiveSessionsResult,
} from './types.js';
import { parseNamedSseStream, parseSseStream, SseFramingError } from './sse.js';
import {
  parseArtifactLibraryStreamEvent,
  parseSessionSearchStreamEvent,
} from './stream-event-parsers.js';
import type {
  DaemonSessionSearchStreamEvent,
  DaemonSessionSearchStreamRequest,
} from './stream-event-parsers.js';
import {
  DaemonStandaloneCreationOutcomeUnknownError,
  STANDALONE_SESSION_OPTIONS_CAPABILITY,
  STANDALONE_SESSIONS_CAPABILITY,
  isStandaloneCreationOutcomeUnknown,
  isStandaloneSessionNotFoundError,
  parseArchiveStandaloneSessionsResult,
  parseDeleteStandaloneSessionsResult,
  parseRestoredStandaloneSession,
  parseStandaloneDirectoryResult,
  parseStandaloneListPage,
  parseStandaloneLookup,
  parseStandaloneMetadataResult,
  parseStandaloneSession,
  parseStandaloneSessionOptions,
  parseUnarchiveStandaloneSessionsResult,
  type CreateStandaloneSessionOptions,
  type DaemonArchiveStandaloneSessionsResult,
  type DaemonDeleteStandaloneSessionsResult,
  type DaemonRestoredStandaloneSession,
  type DaemonStandaloneCreationRecovery,
  type DaemonStandaloneDirectoryResult,
  type DaemonStandaloneMetadataResult,
  type DaemonStandaloneSession,
  type DaemonStandaloneSessionOptions,
  type DaemonStandaloneSessionListOptions,
  type DaemonStandaloneSessionListPage,
  type DaemonStandaloneSessionLookup,
  type DaemonStandaloneSessionSummary,
  type DaemonUnarchiveStandaloneSessionsResult,
  type RestoreStandaloneSessionRequest,
} from './standalone-sessions.js';

const WORKSPACE_MEMORY_REMEMBER_PATH = '/workspace/memory/remember';
const WORKSPACE_MEMORY_FORGET_PATH = '/workspace/memory/forget';
const WORKSPACE_MEMORY_DREAM_PATH = '/workspace/memory/dream';

/**
 * SDK-side HTTP client for the `qwen serve` daemon. Sibling to
 * `ProcessTransport`: ProcessTransport drives a stdio child running
 * `qwen --input-format stream-json`; DaemonClient hits the daemon's HTTP
 * routes (POST /session, POST /session/:id/prompt, GET /session/:id/events,
 * etc.) and yields ACP-flavored events.
 *
 * The two surfaces are NOT interchangeable — they speak different protocols
 * (stream-json vs ACP NDJSON). DaemonClient lives alongside ProcessTransport
 * so applications that want daemon-mode (cross-client attach, shared MCP
 * pool, network reachability) can opt in without disturbing the existing
 * `query()` flow that subprocess-mode users rely on.
 */
export interface DaemonClientOptions {
  /** Defaults to sdk. Explicit qwen.clientType prompt metadata takes precedence. */
  clientType?: 'cli' | 'vscode' | 'desktop' | 'web' | 'sdk' | 'unknown';
  /** Daemon base URL (e.g. `http://127.0.0.1:4170`). Trailing slash is stripped. */
  baseUrl: string;
  /** Bearer token; required for non-loopback daemon binds. */
  token?: string;
  /** Attribution for Qwen subscription browser links. Defaults to desktop on the daemon. */
  subscriptionPaywallScene?: 'cli' | 'desktop' | 'plugin';
  /**
   * Override the global `fetch` for tests. Defaults to `globalThis.fetch`.
   * Note: AbortController/AbortSignal must be Node-native for the default
   * to work (jsdom's polyfill is incompatible with undici).
   */
  fetch?: typeof globalThis.fetch;
  /**
   * Per-call request timeout in milliseconds. Applied to short-lived
   * methods (`health`, `capabilities`, `listWorkspaceSessions`, read-only
   * status routes, `setSessionModel`, `cancel`, `respondToPermission`) so an
   * unresponsive daemon doesn't block callers indefinitely. **NOT** applied
   * to `prompt()` — model + tool turns can take minutes, so prompt explicitly
   * bypasses `fetchTimeoutMs`; cancellation is via the optional `signal` arg.
   * Streaming (`subscribeEvents`) is similarly excluded for the
   * long-lived SSE body, though it does apply `fetchTimeoutMs` to the
   * initial connect phase (request → headers received).
   * Routes that wait on an ACP child handshake (`createOrAttachSession`,
   * `resetWorktreeSession`, session restore) size themselves from the
   * daemon's advertised session budget instead, and use this value only when
   * it is set explicitly.
   * Defaults to 30s. Set to `0` or `Infinity` to disable.
   */
  fetchTimeoutMs?: number;
  /**
   * Per-session cap on local `prompt()` calls that have been admitted but
   * not completed. For 202 daemons the slot is held until the temporary
   * SSE wait finishes. Defaults to 5. Set to `0` or `Infinity` to
   * disable; `null` is accepted for direct
   * `/capabilities.limits` passthrough.
   */
  maxPendingPromptsPerSession?: number | null;
  /**
   * Pluggable transport. When omitted, a `RestSseTransport` is created
   * automatically — this preserves the existing REST+SSE behavior with
   * zero caller-side changes. Pass an `AcpWsTransport` or
   * `AcpHttpTransport` to use JSON-RPC over WebSocket or HTTP. Rewind APIs
   * intentionally use direct REST even when an ACP transport is configured so
   * owner routing and strict mutation authentication remain authoritative.
   */
  transport?: DaemonTransport;
  /**
   * Optional pre-fetched `/capabilities` snapshot used to seed initial
   * capability preflight and session-restore timeout caches without blocking
   * construction or preventing subsequent live `capabilities()` reads.
   * A feature absent from the snapshot is checked against the live daemon.
   */
  initialCapabilities?: DaemonCapabilities;
}

const DEFAULT_SESSION_LIST_PAGE_SIZE = 20;

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
// Provider mutations persist before their bounded runtime sync. A default
// client deadline could report failure while the daemon still completes it.
const DEFAULT_PROVIDER_MUTATION_TIMEOUT_MS = 0;
const SUBSCRIPTION_ACTIVATION_TIMEOUT_MS = 65_000;
const DEFAULT_SESSION_RESTORE_TIMEOUT_MS = 70_000;
const SESSION_RESTORE_TIMEOUT_HEADROOM_MS = 10_000;
const VOICE_TRANSCRIPTION_DEFAULT_TIMEOUT_MS = 65_000;
const GITHUB_SETUP_DEFAULT_TIMEOUT_MS = 90_000;
const CHANNEL_NOTIFY_DEFAULT_TIMEOUT_MS = 35_000;
// Keep in sync with DEFAULT_ENSURE_TIMEOUT_MS in
// packages/serve/src/workspace-runtime-coordinator.ts.
const WORKSPACE_RUNTIME_ENSURE_SERVER_DEADLINE_MS = 60_000;
const WORKSPACE_RUNTIME_ENSURE_CLIENT_HEADROOM_MS = 2_000;
const WORKSPACE_RUNTIME_ENSURE_TIMEOUT_MS =
  WORKSPACE_RUNTIME_ENSURE_SERVER_DEADLINE_MS +
  WORKSPACE_RUNTIME_ENSURE_CLIENT_HEADROOM_MS;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// Server deadline + headroom so the client never races the daemon's own budget.
const MCP_RESTART_DEFAULT_TIMEOUT_MS =
  MCP_RESTART_SERVER_DEADLINE_MS + MCP_RESTART_CLIENT_HEADROOM_MS;
const CLIENT_ID_HEADER = 'X-Qwen-Client-Id';
const urlEncode = encodeURIComponent;

function normalizePermissionRuleInput(rule: string): string {
  const trimmed = rule.trim();
  if (!trimmed) {
    throw new Error('rule must be a non-empty string');
  }
  return trimmed;
}

/**
 * Strip any trailing slashes from a base URL via plain string ops. The
 * obvious `replace(/\/+$/, '')` is technically linear here (the regex is
 * end-anchored), but CodeQL's ReDoS detector flags any `\/+$` pattern as a
 * polynomial-regex risk on attacker-controlled input. Hand-rolling the loop
 * sidesteps the rule entirely.
 */
function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 0x2f /* '/' */) end--;
  return end === url.length ? url : url.slice(0, end);
}

function createDaemonRequestId(): string {
  if (typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  // HTTP origins can expose getRandomValues without the secure-context-only randomUUID.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const SKILL_ARCHIVE_INSTALL_TIMEOUT_MS = 130_000;

function parseSkillArchiveResult(
  body: unknown,
  attemptId: string,
): DaemonSkillArchiveInstallResult {
  const result = body as Partial<DaemonSkillArchiveInstallResult> | undefined;
  if (
    !result ||
    typeof result !== 'object' ||
    result.attemptId !== attemptId ||
    typeof result.archiveSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(result.archiveSha256) ||
    typeof result.skillName !== 'string' ||
    (result.scope !== 'workspace' && result.scope !== 'global')
  ) {
    throw new Error('Skill archive installation returned an invalid result');
  }
  return result as DaemonSkillArchiveInstallResult;
}

/**
 * SDK env fallback for the daemon bearer token. Mirrors the daemon-side
 * `--token` CLI fallback to `QWEN_SERVER_TOKEN` so a developer with
 * `export QWEN_SERVER_TOKEN=...` in their shell never has to thread the
 * value through every `DaemonClient` construction.
 *
 * Defensive on three axes:
 *   1. **Browser-safe**: `globalThis.process` indirection. The SDK is
 *      imported by `@qwen-code/web-shell`; a literal
 *      `process.env[...]` would explode at module load on browser
 *      bundles. Browser globals don't expose `process` so this returns
 *      `undefined` cleanly there.
 *   2. **Whitespace stripped**: matches the daemon-side trim behavior
 *      documented in the `qwen-serve` user guide under the CLI flags
 *      section — handy for `$(cat token.txt)` that produces a trailing
 *      newline.
 *   3. **Empty / whitespace-only treated as unset**: a stale
 *      `export QWEN_SERVER_TOKEN=""` would otherwise let the
 *      Authorization header through as `Bearer ` (no token), which
 *      the daemon rejects but is confusing to debug. Returning
 *      `undefined` here means the constructor's `?? readTokenFromEnv()`
 *      fallback chain treats both "unset" and "set-but-empty"
 *      identically — no header sent.
 */
function readTokenFromEnv(): string | undefined {
  try {
    const proc = (
      globalThis as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process;
    const raw = proc?.env?.['QWEN_SERVER_TOKEN'];
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  } catch {
    return undefined;
  }
}

// Re-export DaemonHttpError from its dedicated module so existing
// `import { DaemonHttpError } from './DaemonClient.js'` continues to
// work. The class itself lives in DaemonHttpError.ts to break the
// import chain from RestSseTransport → DaemonClient (browser bundle).
export { DaemonHttpError } from './DaemonHttpError.js';

/**
 * SDK-side representation of the daemon's `prompt_queue_full` condition.
 * Mirrors the bridge-side `PromptQueueFullError` wire data.
 */
export class DaemonPendingPromptLimitError extends Error {
  declare readonly sessionId: string;
  declare readonly limit: number;
  declare readonly pendingCount: number;

  constructor(sessionId: string, limit: number, pendingCount: number) {
    super(`Pending prompts full: "${sessionId}" (${pendingCount}/${limit})`);
    this.name = 'DaemonPendingPromptLimitError';
    this.sessionId = sessionId;
    this.limit = limit;
    this.pendingCount = pendingCount;
  }
}

export class DaemonSessionIdProtocolError extends Error {
  constructor(
    readonly requestedSessionId: string,
    readonly actualSessionId: string,
  ) {
    super(
      `Daemon returned session "${actualSessionId}" instead of requested session "${requestedSessionId}".`,
    );
    this.name = 'DaemonSessionIdProtocolError';
  }
}

export interface DaemonTurnError extends DaemonHttpError {
  _daemonTurnError: true;
}

export const EXTENSION_ARCHIVE_UPLOAD_TIMEOUT_MS = 120_000;

export function isDaemonTurnError(error: unknown): error is DaemonTurnError {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { _daemonTurnError?: unknown })._daemonTurnError === true
  );
}

export { isDaemonSessionPrInfo } from './session-pr.js';

/**
 * The daemon rejected a session branch because the requested checkpoint is
 * no longer on the session's active history path. Daemon action layers and
 * UI shells both recover from this contract, so the predicate lives here to
 * keep the copies from drifting.
 */
export function isStaleBranchPointError(
  error: unknown,
): error is DaemonHttpError {
  return (
    error instanceof DaemonHttpError &&
    error.status === 409 &&
    (error.body as { code?: unknown } | null)?.code === 'branch_point_invalid'
  );
}

export interface CreateSessionRequest {
  startupConfig?: SessionStartupConfig;
  /** Persist `startupConfig.reasoningEffort` as that model's default preference (best-effort). */
  persistReasoningPreference?: boolean;
  /**
   * Workspace path the daemon must have registered. When
   * omitted, the SDK sends no `cwd` field and the daemon route falls
   * back to its primary workspace. Pass `caps.workspaceCwd` to be
   * explicit, pass a trusted `caps.workspaces[].cwd` when
   * `multi_workspace_sessions` is advertised, or omit it for the
   * daemon-knows-best path. A non-empty `workspaceCwd` that doesn't
   * canonicalize to a registered workspace yields a
   * `400 workspace_mismatch` `DaemonHttpError`.
   */
  workspaceCwd?: string;
  /**
   * UUID v1-v5 to assign to a new thread session. This is creation, not an
   * idempotent attach; use load/resume after an ambiguous response.
   */
  sessionId?: string;
  modelServiceId?: string;
  /**
   * Per-request session-scope override. The production daemon defaults
   * to `'single'`, which coalesces same-workspace `POST /session` calls
   * into one shared session; passing `sessionScope: 'thread'` here
   * forces a distinct session for this call. The reverse override
   * (per-request `'single'` against a daemon defaulting to `'thread'`)
   * is also supported, though the daemon's default is hardcoded to
   * `'single'` today. Omit
   * to inherit the daemon-wide default.
   *
   * Only `'single'` and `'thread'` are accepted; anything else yields
   * `400 invalid_session_scope`. Old daemons silently
   * ignore the field — clients should pre-flight
   * `caps.features.session_scope_override` before sending.
   */
  sessionScope?: 'single' | 'thread';
  approvalMode?: string;
  /** Enter plan mode while preserving `approvalMode` as the plan execution policy. */
  planMode?: boolean;
  /** Per-session automatic memory policy ('default' or 'off'). */
  automaticMemory?: 'default' | 'off';
  /** Immutable creator attribution stored with a newly created session. */
  sourceType?: string;
  /** Optional source-specific identifier. Requires `sourceType`. */
  sourceId?: string;
  /** Optional initial display title applied atomically on fresh spawns (`attached: false`). */
  displayName?: string;
  /** Optional provenance paired with `displayName` (`'auto'` by default). */
  titleSource?: 'manual' | 'auto';
  /**
   * Create the session in an isolated git worktree. The daemon creates
   * a worktree under `<repoRoot>/.qwen/worktrees/<slug>` and relocates
   * the session's working directory into it. Pass `{}` for an
   * auto-generated slug, or `{ slug: 'my-task' }` for a named one.
   * Requires the workspace to be a git repository. Worktree sessions
   * are always created with `sessionScope: 'thread'`.
   */
  worktree?: {
    slug?: string;
    /** Optional branch, tag, or commit SHA. With both fields omitted, a clean, behind default checkout may use the newer origin default instead of HEAD. */
    baseRef?: string;
    /** Optional new branch name; defaults to a detached checkout. */
    branch?: string;
    /** Internal hint to defer checkout for eligible default Web Shell sessions. */
    lazy?: boolean;
  };
  /**
   * Create a new git branch and check it out before starting the
   * session. The session runs in the same working directory but on
   * the new branch. Mutually exclusive with `worktree`. Branch
   * sessions are always created with `sessionScope: 'thread'`.
   */
  branch?: { name: string };
}

export interface WorktreeResetSessionRequest {
  /**
   * Workspace path the daemon must have registered. Omit to let the daemon use
   * its advertised primary workspace, mirroring restores — pass the session's
   * workspace path for sessions on other workspaces.
   */
  workspaceCwd?: string;
  modelServiceId?: string;
  approvalMode?: string;
  /** Attribution stamped on the replacement session. */
  sourceType?: string;
  /** Optional source-specific identifier. Requires `sourceType`. */
  sourceId?: string;
}

interface SessionAttachmentUploadOptions {
  signal?: AbortSignal;
  clientId?: string;
  onProgress?: (acknowledgedBytes: number) => void;
}

export interface PromptRequest {
  /** Per-prompt projection for all subscribers and ring replay; defaults to full. */
  eventDetailMode?: 'full' | 'summary';
  prompt: PromptContentBlock[];
  pinExtensions?: boolean;
  expectedExtensionGeneration?: number;
  /** Deliver the successful final answer directly through a channel worker. */
  delivery?: DaemonChannelDelivery;
  /** Optional ACP _meta passthrough. */
  _meta?: Record<string, unknown> | null;
  /**
   * Per-prompt wallclock cap (positive integer ms).
   * The effective deadline is `min(server flag, this)` — the request
   * can shorten, never extend. When omitted, the server's
   * `--prompt-deadline-ms` flag governs alone (unlimited when both
   * are unset). On expiry the daemon returns 504 +
   * `errorKind: 'prompt_deadline_exceeded'`.
   *
   * Daemons without `prompt_absolute_deadline` capability
   * tag) silently ignore the field — pre-flight
   * `caps.features.includes('prompt_absolute_deadline')` before
   * relying on it.
   */
  deadlineMs?: number;
  /**
   * Caller-supplied deduplication key (1–200 chars). Retries with the same
   * key after an uncertain admission return the original prompt admission
   * instead of enqueueing a duplicate turn.
   */
  idempotencyKey?: string;
  /** Lowercase UUID v4. Requires caller_prompt_id. Also serves as the idempotency key. */
  promptId?: string;
  promptLinkId?: string;
  promptLinkEdited?: boolean;
  [key: string]: unknown;
}

/**
 * 202 Accepted envelope returned by non-blocking
 * `POST /session/:id/prompt`.
 */
export interface NonBlockingPromptAccepted {
  promptId: string;
  extensionGeneration?: number;
  lastEventId: number;
  /**
   * Epoch token of the bus that produced `lastEventId`. Clients that seed
   * an SSE resume cursor from this envelope should pass it back via
   * {@link SubscribeOptions.epoch} so a daemon restart in between is
   * detected (`state_resync_required` reason `epoch_reset`). Absent on
   * older daemons.
   */
  eventEpoch?: string;
  /** True when the daemon deduplicated this request via `idempotencyKey`. */
  deduplicated?: boolean;
}

export interface SubscribeOptions {
  /** Resume from after this event id (`Last-Event-ID` header). */
  lastEventId?: number;
  /**
   * Epoch token of the bus that produced {@link lastEventId}, learned from
   * a load/resume response (`eventEpoch`), a 202 prompt envelope, or a
   * previous subscription's `X-Qwen-Event-Epoch` response header. Sent
   * alongside `Last-Event-ID`; a daemon whose bus epoch differs forces a
   * resync instead of guessing from event-id arithmetic. Ignored without
   * {@link lastEventId}; old daemons ignore the header entirely.
   */
  epoch?: string;
  /**
   * Receives the daemon's current bus epoch when the subscription learns
   * it from the `X-Qwen-Event-Epoch` response header. Persist it and pass
   * it back via {@link epoch} on reconnect.
   */
  onEpoch?: (epoch: string) => void;
  /** Aborts the subscription cleanly. */
  signal?: AbortSignal;
  /**
   * Per-subscriber backlog cap requested from the daemon. Forwarded as
   * `?maxQueued=N` on `GET /session/:id/events`. Daemon-side range is
   * `[16, 2048]` (default 256); out-of-range or non-decimal values get
   * a `400 invalid_max_queued` response. Old daemons without the
   * `slow_client_warning` capability silently ignore the param — SDK
   * clients should pre-flight `caps.features.slow_client_warning`
   * before opting in. Useful for cold reconnects with a large
   * `Last-Event-ID: 0` replay backlog so the force-pushed replay
   * frames don't trip the warn / eviction path on the first publish.
   */
  maxQueued?: number;
  workspaceCwd?: string;
  /** Client identity forwarded on REST/SSE subscriptions. */
  clientId?: string;
  /** Diagnostic-only reason for opening this REST/SSE connection. */
  sseConnectReason?: DaemonSseConnectReason;
  /** Diagnostic-only predecessor of this REST/SSE connection. */
  previousSseStreamId?: string;
  /**
   * Called after a REST/SSE handshake is accepted. The id is undefined when
   * an older daemon or intermediary omits a valid stream-id response header.
   */
  onSseStreamAccepted?: (streamId: string | undefined) => void;
  /** Called when the subscription is ready to receive session events. */
  onEventStreamReady?: () => void;
  sseReadIdleTimeoutMs?: number;
  onActivity?: () => void;
  minStreamActivityAt?: number;
}

function buildWorkspaceVoiceQuery(options?: {
  refreshModels?: boolean;
  includeModels?: boolean;
}): string {
  if (options?.refreshModels && options.includeModels === false) {
    throw new Error(
      '`refreshModels=true` cannot be combined with `includeModels=false`',
    );
  }
  const params = new URLSearchParams();
  if (options?.refreshModels) params.set('refreshModels', 'true');
  if (options?.includeModels === false) params.set('includeModels', 'false');
  return params.toString();
}

export class DaemonClient {
  private readonly clientType: NonNullable<DaemonClientOptions['clientType']>;
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly _fetch: typeof globalThis.fetch;
  private readonly fetchTimeoutMs: number;
  private readonly hasExplicitFetchTimeout: boolean;
  private readonly capabilitiesCache = createCapabilitiesCacheState();
  private activeAttachmentUploads = 0;
  private readonly attachmentUploadQueue: Array<() => void> = [];
  private readonly etagCache = new DaemonEtagCache();
  // In-flight dedup for workspace-providers reads, keyed on the
  // fully-resolved request URL so root and per-workspace scopes never alias
  // (#11604). Entries exist only while a request is pending: this is not a
  // cache, and once the shared promise settles the next caller issues a
  // fresh request. A caller arriving while one is still pending shares that
  // read, so a reload racing an in-flight request is not authoritative.
  private readonly workspaceProvidersInFlight = new Map<
    string,
    Promise<DaemonWorkspaceProvidersStatus>
  >();
  private readonly promptLimit: number;
  private readonly subscriptionPaywallQuery: string;
  private readonly promptCounts: Record<string, number> = Object.create(null);
  /**
   * Pluggable transport layer. Defaults to `RestSseTransport` when
   * no explicit transport is supplied — preserving the pre-abstraction
   * REST+SSE behavior with zero breaking changes.
   */
  readonly transport: DaemonTransport;
  /** Older SDKs drop `daemon` when sending. The server is checked separately. */
  readonly supportsLinkedSubSessionSend = true;
  // Lazy singleton so clients that never touch auth pay no allocation cost.
  // Exposed via the readonly `auth` accessor below.
  private _authFlow?: DaemonAuthFlow;

  /**
   * High-level auth helper. Wraps the four
   * `*DeviceFlow*` methods with a `start(...).awaitCompletion()` shape
   * for the common "log in remotely" UX. Lazy-constructed.
   */
  get auth(): DaemonAuthFlow {
    if (!this._authFlow) {
      this._authFlow = new DaemonAuthFlow(this);
    }
    return this._authFlow;
  }

  constructor(opts: DaemonClientOptions) {
    this.clientType = opts.clientType ?? 'sdk';
    this.baseUrl = stripTrailingSlashes(opts.baseUrl);
    this.subscriptionPaywallQuery = opts.subscriptionPaywallScene
      ? `?paywallScene=${encodeURIComponent(opts.subscriptionPaywallScene)}`
      : '';
    // When no explicit token is passed, fall back to
    // QWEN_SERVER_TOKEN env var so clients with
    // `export QWEN_SERVER_TOKEN=...` in their shell don't have to
    // thread the value through every construction. See
    // `readTokenFromEnv` above for browser-safety + trim semantics.
    this.token = opts.token ?? readTokenFromEnv();
    this._fetch =
      opts.fetch ??
      opts.transport?.restFetch ??
      globalThis.fetch.bind(globalThis);
    // Coerce non-positive / non-finite to 0 (= disabled). Without this
    // a caller passing `-1` or `NaN` would slip past the
    // `Number.isFinite` check inside `fetchWithTimeout` (NaN fails
    // isFinite, negatives pass) and either short-circuit timeout entirely
    // or fire `setTimeout(-1)` → immediate abort, killing every request
    // before it could complete. The `0` sentinel is the documented
    // disable value, so we collapse all "doesn't make sense" inputs onto
    // it instead of defending the math at every call site.
    this.hasExplicitFetchTimeout = opts.fetchTimeoutMs !== undefined;
    const raw = opts.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.fetchTimeoutMs = Number.isFinite(raw) && raw > 0 ? raw : 0;
    this.promptLimit = normalizePendingPromptLimit(
      opts.maxPendingPromptsPerSession,
    );
    this.transport =
      opts.transport ??
      new RestSseTransport(this.baseUrl, this.token, this._fetch);
    bindTransportMultiplexCapability(this.capabilitiesCache, this.transport);
    if (opts.initialCapabilities)
      this.seedCapabilities(opts.initialCapabilities);
  }

  get maxPendingPromptsPerSession(): number {
    return this.promptLimit;
  }

  /** @internal */
  reservePromptSlot(sessionId: string, limit = this.promptLimit): () => void {
    if (limit === Infinity) return () => {};
    const promptCounts = this.promptCounts;
    const pendingCount = promptCounts[sessionId] ?? 0;
    if (pendingCount >= limit) {
      throw new DaemonPendingPromptLimitError(sessionId, limit, pendingCount);
    }
    promptCounts[sessionId] = pendingCount + 1;
    let released: boolean | undefined;
    return () => {
      if (released) return;
      released = true;
      if ((promptCounts[sessionId] ?? 0) <= 1) {
        delete promptCounts[sessionId];
      } else {
        --promptCounts[sessionId]!;
      }
    };
  }

  /**
   * Wrap a fetch call with the per-client `fetchTimeoutMs`. If the caller
   * passes their own `signal`, both signals abort the request via
   * `AbortSignal.any`, so caller cancellation and the per-call timeout
   * compose. Streaming endpoints (subscribeEvents) call `_fetch` directly
   * to skip the timeout — long-lived SSE connections must not be killed
   * by it.
   */
  private async fetchWithTimeout<T = Response>(
    url: string,
    init: RequestInit = {},
    consume?: (res: Response) => Promise<T>,
    perCallTimeoutMs?: number,
    mode: 'transport' | 'rest' = 'transport',
  ): Promise<T> {
    // When `consume` is provided, the timer must remain
    // armed through the entire callback (body read + parse). The
    // previous `Response`-returning shape cleared the timer the
    // moment headers arrived, so `await res.json()` against a
    // proxy that stalled mid-body could hang indefinitely past
    // `fetchTimeoutMs`. Pass the body-reading code as a callback
    // so its execution is included in the timer scope; the
    // composed abort signal still flows through to fetch's body
    // stream, so an in-progress `res.json()` rejects cleanly when
    // the timer fires.
    //
    // `perCallTimeoutMs` lets a single call (e.g. `restartMcpServer`,
    // where the daemon waits up to 300s for MCP rediscovery) override
    // the client-wide default.
    //
    // Accept finite, non-negative values -- including `0`, which the
    // `restartMcpServer` JSDoc documents as "disable the timeout
    // entirely". Zero falls through to the no-timeout branch below
    // via the `!effectiveTimeoutMs` truthiness check. NaN / negative
    // inputs still coerce back to the client-wide default so callers
    // can pass a derived expression without defending the math at
    // every site.
    let effectiveTimeoutMs = this.fetchTimeoutMs;
    if (
      perCallTimeoutMs !== undefined &&
      Number.isFinite(perCallTimeoutMs) &&
      perCallTimeoutMs >= 0
    ) {
      effectiveTimeoutMs = perCallTimeoutMs;
    }
    if (!effectiveTimeoutMs || !Number.isFinite(effectiveTimeoutMs)) {
      const res =
        mode === 'rest'
          ? await this._fetch(url, init)
          : await this.transport.fetch(url, init);
      if (consume) return consume(res);
      return res as unknown as T;
    }
    // Use AbortController + cancellable setTimeout instead of
    // `AbortSignal.timeout()` (the polyfill `abortTimeout` is the
    // same shape — fires once, never disarms). On a fast-resolving
    // request with a long `fetchTimeoutMs` (e.g. 30s default), the
    // pending timer keeps the event loop registration alive even
    // after the fetch already returned. High request volume × long
    // timeout = accumulating timers + retained closures. Clearing
    // in `finally` releases each timer the moment its fetch (and
    // body consume callback, if any) settles.
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      ctrl.abort(new DOMException('timeout', 'TimeoutError'));
    }, effectiveTimeoutMs);
    if (typeof timer === 'object' && timer && 'unref' in timer) {
      (timer as { unref: () => void }).unref();
    }
    const callerSignal = init.signal ?? undefined;
    const signal = callerSignal
      ? composeAbortSignals([callerSignal, ctrl.signal])
      : ctrl.signal;
    try {
      const res =
        mode === 'rest'
          ? await this._fetch(url, { ...init, signal })
          : await this.transport.fetch(url, { ...init, signal });
      if (consume) return await consume(res);
      return res as unknown as T;
    } finally {
      clearTimeout(timer as Parameters<typeof clearTimeout>[0]);
    }
  }

  // -- Plumbing -----------------------------------------------------------

  private headers(
    extra: Record<string, string> = {},
    clientId?: string,
  ): Record<string, string> {
    const out: Record<string, string> = { ...extra };
    if (this.token) out['Authorization'] = `Bearer ${this.token}`;
    if (clientId) out[CLIENT_ID_HEADER] = clientId;
    return out;
  }

  private async failOnError(
    res: Response,
    label: string,
  ): Promise<DaemonHttpError>;
  private async failOnError(
    res: Response,
    label: string,
    sessionId: string,
  ): Promise<DaemonHttpError | DaemonPendingPromptLimitError>;
  private async failOnError(
    res: Response,
    label: string,
    sessionId?: string,
  ): Promise<DaemonHttpError | DaemonPendingPromptLimitError> {
    // Read the body exactly once. `res.json()` consumes the stream even on
    // parse-failure, leaving a subsequent `res.text()` empty — so go via
    // text() and attempt JSON parsing ourselves; raw text is a useful
    // fallback (the daemon may surface text/plain on upstream errors).
    let body: unknown = undefined;
    try {
      const text = await res.text();
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
    } catch {
      /* body unreadable */
    }
    const errorBody =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : undefined;
    let detail =
      errorBody && 'error' in errorBody
        ? String(errorBody['error'])
        : `HTTP ${res.status}`;
    // Only unwrap opaque JSON-RPC 5xx responses. Specific top-level errors may
    // intentionally hide diagnostic data that should not become display text.
    if (
      res.status >= 500 &&
      errorBody?.['error'] === 'Internal error' &&
      typeof errorBody['code'] === 'number'
    ) {
      const data = errorBody['data'];
      if (typeof data === 'string' && data.length > 0) {
        detail = data;
      } else if (data && typeof data === 'object' && !Array.isArray(data)) {
        const record = data as Record<string, unknown>;
        const details = record['details'];
        const message = record['message'];
        if (typeof details === 'string' && details.length > 0) {
          detail = details;
        } else if (typeof message === 'string' && message.length > 0) {
          detail = message;
        }
      }
    }
    if (sessionId && res.status === 503 && body && typeof body === 'object') {
      const data = body as {
        code?: unknown;
        limit?: unknown;
        pendingCount?: unknown;
        sessionId?: unknown;
      };
      if (data.code === 'prompt_queue_full') {
        return new DaemonPendingPromptLimitError(
          typeof data.sessionId === 'string' ? data.sessionId : sessionId,
          typeof data.limit === 'number' ? data.limit : 0,
          typeof data.pendingCount === 'number' ? data.pendingCount : 0,
        );
      }
    }
    return new DaemonHttpError(
      res.status,
      body,
      `${label}: ${detail}`,
      res.headers.get('Retry-After') ?? undefined,
    );
  }

  private async fetchConditionalJson<T>(
    url: string,
    label: string,
    opts: {
      clientId?: string;
      timeoutMs?: number;
      mode?: 'transport' | 'rest';
      signal?: AbortSignal;
      validate?: (value: unknown) => T;
    } = {},
  ): Promise<T> {
    const mode = opts.mode ?? 'transport';
    const effectiveMode =
      mode === 'rest' || this.transport.type === 'rest' ? 'rest' : 'transport';
    const prepared = this.etagCache.prepare(`${effectiveMode}:${url}`);
    return await this.fetchWithTimeout(
      url,
      {
        headers: this.headers(prepared.extraHeaders, opts.clientId),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (res) =>
        this.etagCache.handleResponse(
          res,
          prepared,
          (errRes) => this.failOnError(errRes, label),
          opts.validate,
        ),
      opts.timeoutMs,
      mode,
    );
  }

  private async jsonRequest<T>(
    path: string,
    label: string,
    opts: {
      method?: string;
      body?: unknown;
      clientId?: string;
      timeoutMs?: number;
      mode?: 'transport' | 'rest';
      signal?: AbortSignal;
      conditionalGet?: boolean;
      validate?: (value: unknown) => T;
    } = {},
  ): Promise<T> {
    const hasBody = opts.body !== undefined;
    if (
      opts.conditionalGet &&
      !hasBody &&
      (!opts.method || opts.method.toUpperCase() === 'GET')
    ) {
      return await this.fetchConditionalJson<T>(
        `${this.baseUrl}${path}`,
        label,
        {
          clientId: opts.clientId,
          timeoutMs: opts.timeoutMs,
          mode: opts.mode,
          signal: opts.signal,
          ...(opts.validate ? { validate: opts.validate } : {}),
        },
      );
    }
    return await this.fetchWithTimeout(
      `${this.baseUrl}${path}`,
      {
        ...(opts.method ? { method: opts.method } : {}),
        headers: this.headers(
          hasBody ? { 'Content-Type': 'application/json' } : {},
          opts.clientId,
        ),
        ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, label);
        const value: unknown = await res.json();
        return opts.validate ? opts.validate(value) : (value as T);
      },
      opts.timeoutMs,
      opts.mode,
    );
  }

  /** @internal */
  async workspaceJsonRequest<T>(
    workspaceSelector: string,
    path: string,
    label: string,
    opts: {
      method?: string;
      body?: unknown;
      clientId?: string;
      timeoutMs?: number;
      mode?: 'transport' | 'rest';
      signal?: AbortSignal;
      conditionalGet?: boolean;
    } = {},
  ): Promise<T> {
    return await this.jsonRequest<T>(
      `/workspaces/${workspaceSelector}${path}`,
      label,
      opts,
    );
  }

  /** @internal */
  async *workspaceArtifactLibraryStream(
    workspaceSelector: string,
    opts: { signal?: AbortSignal; clientId?: string } = {},
  ): AsyncGenerator<DaemonWorkspaceArtifactLibraryStreamEvent> {
    const label = 'GET /workspaces/:workspace/artifact-library';
    const res = await this._fetch(
      `${this.baseUrl}/workspaces/${workspaceSelector}/artifact-library`,
      {
        headers: this.headers({ Accept: 'text/event-stream' }, opts.clientId),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    );
    if (!res.ok) throw await this.failOnError(res, label);
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      void discardResponseBody(res);
      throw new SseFramingError(
        `${label}: expected text/event-stream response, got ${res.headers.get('content-type') ?? '(missing)'}`,
      );
    }
    if (!res.body) {
      throw new SseFramingError(`${label}: response body is missing`);
    }
    for await (const frame of parseNamedSseStream(res.body, opts.signal)) {
      const event = parseArtifactLibraryStreamEvent(frame.event, frame.data);
      if (event) yield event;
    }
  }

  /** @internal */
  async sessionExportRequest(
    path: string,
    label: string,
    opts: {
      format?: DaemonSessionExportFormat;
      clientId?: string;
    } = {},
  ): Promise<DaemonSessionExportResult> {
    const format = opts.format ?? 'html';
    const query = opts.format ? `?format=${urlEncode(opts.format)}` : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}${path}${query}`,
      { headers: this.headers({}, opts.clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, label);
        }
        const content = await res.text();
        const mimeType = res.headers.get('content-type') ?? '';
        const filename =
          /filename="([^"]+)"/i.exec(
            res.headers.get('content-disposition') ?? '',
          )?.[1] ?? `export.${format}`;
        return {
          content,
          filename,
          mimeType,
          format,
        };
      },
      undefined,
      'rest',
    );
  }

  /** @internal */
  async workspaceNoContentRequest(
    workspaceSelector: string,
    path: string,
    label: string,
    opts: {
      method?: string;
      clientId?: string;
      timeoutMs?: number;
      okNotFoundCode?: string;
    } = {},
  ): Promise<void> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspaces/${workspaceSelector}${path}`,
      {
        ...(opts.method ? { method: opts.method } : {}),
        headers: this.headers({}, opts.clientId),
      },
      async (res) => {
        if (res.status === 204) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body */
          }
          return;
        }
        if (res.status === 404 && opts.okNotFoundCode) {
          const err = await this.failOnError(res, label);
          const body = err.body as { code?: unknown } | undefined;
          if (body?.code === opts.okNotFoundCode) return;
          throw err;
        }
        throw await this.failOnError(res, label);
      },
      opts.timeoutMs,
    );
  }

  /** @internal */
  sessionHistoryCapabilities(signal?: AbortSignal) {
    return this.fetchConditionalJson<DaemonCapabilities>(
      `${this.baseUrl}/capabilities`,
      'GET /capabilities',
      { mode: 'rest', signal },
    ).then((capabilities) => normalizeDaemonCapabilities(capabilities));
  }

  /** @internal Session portability requests use native REST and the transfer timeout. */
  workspaceSessionRequest<T>(
    selector: string,
    path: string,
    opts: {
      headers: Record<string, string>;
      body?: FormData | string;
      signal?: AbortSignal;
    },
    consume: (response: Response) => Promise<T>,
  ): Promise<T> {
    const method = opts.body === undefined ? 'GET' : 'POST';
    return this.fetchWithTimeout(
      `${this.baseUrl}/workspaces/${selector}${path}`,
      { ...opts, method, headers: this.headers(opts.headers) },
      async (response) => {
        if (!response.ok) {
          throw await this.failOnError(
            response,
            method === 'GET'
              ? 'GET /workspaces/:workspace/session/:id/bundle'
              : `POST /workspaces/:workspace${path}`,
          );
        }
        return consume(response);
      },
      this.hasExplicitFetchTimeout ? undefined : 300_000,
      'rest',
    );
  }

  workspaceById(workspaceId: string): WorkspaceDaemonClient {
    return new WorkspaceDaemonClient(this, urlEncode(workspaceId));
  }

  workspaceByCwd(workspaceCwd: string): WorkspaceDaemonClient {
    return new WorkspaceDaemonClient(this, urlEncode(workspaceCwd));
  }

  /**
   * Issue a native REST request for a daemon route without ACP translation.
   * HTTP status and response-body handling belong to the caller. The timeout
   * covers the connection through response headers, not a streaming body;
   * pass a signal to cancel body consumption, or `0` to disable the timer.
   */
  async requestRest(
    path: string,
    init: RequestInit = {},
    timeoutMs?: number,
  ): Promise<Response> {
    if (
      !/^\/(?![/\\\t\r\n])/.test(path) ||
      new URL(path, 'http://daemon.invalid').origin !== 'http://daemon.invalid'
    ) {
      throw new Error('Daemon REST requests require an absolute route path');
    }
    const base = new URL(`${this.baseUrl}/`, 'http://daemon.invalid');
    if (
      !new URL(
        `${this.baseUrl}${path}`,
        'http://daemon.invalid',
      ).pathname.startsWith(base.pathname)
    ) {
      throw new Error('Daemon REST requests must stay within the base path');
    }
    const headers = new Headers(this.headers());
    new Headers(init.headers).forEach((value, name) =>
      headers.set(name, value),
    );
    return this.fetchWithTimeout(
      `${this.baseUrl}${path}`,
      { ...init, headers },
      undefined,
      timeoutMs,
      'rest',
    );
  }

  // -- Lifecycle / discovery ---------------------------------------------

  async health(): Promise<{ status: string }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/health`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /health');
        return (await res.json()) as { status: string };
      },
    );
  }

  /** @internal Recovery probes pass live data, while host snapshots seed a hint. */
  seedCapabilities(
    capabilities: DaemonCapabilities,
    source: 'live' | 'snapshot' = 'snapshot',
  ): void {
    seedCapabilitiesCache(this.capabilitiesCache, capabilities, source);
  }

  async capabilities(): Promise<DaemonCapabilities> {
    const cache = this.capabilitiesCache;
    const generation = ++cache.capabilitiesGeneration;
    const attachmentGeneration = ++cache.attachmentCapabilitiesGeneration;
    cache.capabilityFeatures = undefined;
    const request = this.fetchConditionalJson<DaemonCapabilities>(
      `${this.baseUrl}/capabilities`,
      'GET /capabilities',
    ).then((raw) => normalizeDaemonCapabilities(raw));
    if (generation === cache.capabilitiesGeneration) {
      cache.capabilitiesRequest = request;
    }
    try {
      const capabilities = await request;
      applyCapabilitiesCacheUpdate(
        cache,
        capabilities,
        generation,
        attachmentGeneration,
      );
      return capabilities;
    } finally {
      if (generation === cache.capabilitiesGeneration) {
        cache.capabilitiesRequest = undefined;
      }
    }
  }

  /**
   * The Web Shell's product name and logo, resolved by the daemon from the
   * operator settings scopes (system defaults, user, system). Workspace
   * settings never contribute. An empty object means the client should use its
   * built-in brand.
   *
   * Separate from `capabilities()` because that envelope's contract is that
   * clients probe by connecting rather than reading ambient settings into it.
   * A daemon that supports it advertises the `web_shell_brand` feature tag, so
   * callers can preflight instead of relying on the 404 an older daemon returns;
   * either way, treat branding as optional and fall back rather than fail.
   */
  async brand(): Promise<DaemonBrand> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/brand`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /brand');
        return (await res.json()) as DaemonBrand;
      },
    );
  }

  /**
   * Send text directly through the primary workspace's channel worker.
   * This does not create or prompt an Agent session. Pre-flight the
   * `channel_delivery` capability before calling across mixed daemon versions.
   * A successful capability check does not guarantee worker liveness; callers
   * must treat 503 `channel_worker_unavailable` as an expected outcome.
   */
  async notify(
    req: DaemonChannelNotifyRequest,
    opts?: { timeoutMs?: number },
  ): Promise<DaemonChannelNotifyResult> {
    return await this.jsonRequest<DaemonChannelNotifyResult>(
      '/workspace/notify',
      'POST /workspace/notify',
      {
        method: 'POST',
        body: req,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_NOTIFY_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  async requireCapability(capability: string): Promise<void> {
    let supported: boolean;
    if (
      capability === 'session_source_metadata' ||
      capability === 'session_last_user_prompt_sort' ||
      capability === 'session_created_at_sort' ||
      capability === 'session_recency_sort' ||
      capability === 'session_parent_activity_sort' ||
      capability === 'session_archived_at_sort'
    ) {
      const cache = this.capabilitiesCache;
      while (
        cache.capabilitiesRequest ||
        !cache.capabilityFeatures ||
        cache.capabilityFeatures.expiresAt <= Date.now() ||
        (cache.capabilityFeatures.fromSnapshot &&
          !cache.capabilityFeatures.features.has(capability))
      ) {
        const pending = cache.capabilitiesRequest;
        // A new request advances the generation before invoking the fetch hook.
        const generation = cache.capabilitiesGeneration + (pending ? 0 : 1);
        const request = pending ?? this.capabilities();
        try {
          await request;
        } catch (error) {
          if (cache.capabilitiesGeneration <= generation) throw error;
        }
      }
      supported = cache.capabilityFeatures.features.has(capability);
    } else {
      // Scope-sensitive writes rely on a fresh check to reject older daemons
      // that silently ignore unsupported options (for example memory scope).
      const caps = await this.capabilities();
      const features = normalizeCapabilityFeatures(caps.features);
      supported = features !== undefined && features.includes(capability);
    }
    if (!supported) {
      throw new DaemonCapabilityMissingError(
        capability,
        `daemon does not advertise the ${capability} feature`,
      );
    }
  }

  /** Consolidated daemon status report (`GET /daemon/status`). */
  async daemonStatus(
    detail: 'health',
    options?: DaemonStatusRequestOptions,
  ): Promise<DaemonStatusHealthReport>;
  async daemonStatus(
    detail?: DaemonStatusReportDetail,
    options?: DaemonStatusRequestOptions,
  ): Promise<DaemonStatusReport>;
  async daemonStatus(
    detail: DaemonStatusReportDetail = 'summary',
    options?: DaemonStatusRequestOptions,
  ): Promise<DaemonStatusReport | DaemonStatusHealthReport> {
    return await this.jsonRequest<
      DaemonStatusReport | DaemonStatusHealthReport
    >(
      `/daemon/status${daemonStatusQuerySuffix(detail, options)}`,
      'GET /daemon/status',
    );
  }

  /** Check the daemon installation; refresh bypasses its cached release check. */
  async daemonUpdateStatus(refresh = false): Promise<DaemonUpdateStatus> {
    return await this.jsonRequest<DaemonUpdateStatus>(
      `/daemon/update${refresh ? '?refresh=true' : ''}`,
      'GET /daemon/update',
      { mode: 'rest' },
    );
  }

  async daemonModelHealth(options?: {
    refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<DaemonModelHealthResponse> {
    const q = options?.refresh ? '?refresh=1' : '';
    return this.jsonRequest<DaemonModelHealthResponse>(
      `/daemon/model-health${q}`,
      'GET /daemon/model-health',
      { mode: 'rest', ...(options?.signal ? { signal: options.signal } : {}) },
    );
  }

  async reportProviderModelHealth(
    payload:
      | DaemonProviderModelHealthInput
      | { routes: readonly DaemonProviderModelHealthInput[] },
  ): Promise<DaemonProviderModelHealthPushResponse> {
    return this.jsonRequest<DaemonProviderModelHealthPushResponse>(
      '/daemon/model-health/provider',
      'POST /daemon/model-health/provider',
      { method: 'POST', body: payload, mode: 'rest' },
    );
  }

  /** Download and verify the checked release without activating it. */
  async prepareDaemonUpdate(options?: {
    adoptRuntime: true;
  }): Promise<DaemonUpdateStatus> {
    return await this.jsonRequest<DaemonUpdateStatus>(
      '/daemon/update/prepare',
      'POST /daemon/update/prepare',
      { method: 'POST', body: options ?? {}, mode: 'rest' },
    );
  }

  /** Activate a prepared release and restart the daemon after responding. */
  async restartDaemonForUpdate(): Promise<DaemonUpdateStatus> {
    return await this.jsonRequest<DaemonUpdateStatus>(
      '/daemon/update/restart',
      'POST /daemon/update/restart',
      { method: 'POST', body: {}, mode: 'rest' },
    );
  }

  triageSessions(
    workspaceId: string,
    req: Supervisor.SessionSupervisorRequest,
    signal?: AbortSignal,
  ) {
    const send = this.jsonRequest.bind(this);
    return Supervisor.triageSessions(send, workspaceId, req, signal);
  }

  followUpSession(
    workspaceId: string,
    req: Supervisor.SessionSupervisorFollowUpRequest,
    signal?: AbortSignal,
  ): Promise<'sent' | 'stale'> {
    const send = this.jsonRequest.bind(this);
    const is409 = (e: unknown) =>
      e instanceof DaemonHttpError && e.status === 409;
    return Supervisor.followUpSession(send, is409, workspaceId, req, signal);
  }

  readonly inboxLearning = makeInboxLearning(this.jsonRequest.bind(this));
  getInboxAgentSettings(signal?: AbortSignal) {
    return Scheduler.getSettings(this.jsonRequest.bind(this), signal);
  }

  updateInboxAgentSettings(
    request: Scheduler.DaemonInboxSettingsUpdate,
    signal?: AbortSignal,
  ) {
    return Scheduler.saveSettings(this.jsonRequest.bind(this), request, signal);
  }

  getInboxAgentStatus(signal?: AbortSignal) {
    return Scheduler.getStatus(this.jsonRequest.bind(this), signal);
  }

  listInboxCases(query?: Scheduler.DaemonInboxCaseQuery, signal?: AbortSignal) {
    return Scheduler.listCases(this.jsonRequest.bind(this), query, signal);
  }

  getInboxCase(id: string, signal?: AbortSignal) {
    return Scheduler.getCase(this.jsonRequest.bind(this), id, signal);
  }

  decideInboxCase(
    id: string,
    request: Scheduler.DaemonInboxCaseChoice,
    signal?: AbortSignal,
  ) {
    return Scheduler.decide(this.jsonRequest.bind(this), id, request, signal);
  }

  previewInboxAgent(
    request: Scheduler.DaemonInboxPreviewRequest,
    signal?: AbortSignal,
  ) {
    return Scheduler.previewAgent(this.jsonRequest.bind(this), request, signal);
  }

  async getInboxEvent(eventNumber: number, signal?: AbortSignal) {
    return this.jsonRequest(...Inbox.getInboxEventRequest(eventNumber, signal));
  }

  getInboxAgent(signal?: AbortSignal) {
    return this.jsonRequest(...Inbox.getInboxAgentRequest(signal));
  }

  analyzeInbox(
    request: { modelServiceId: string; question?: string },
    signal?: AbortSignal,
  ) {
    return this.jsonRequest(...Inbox.analyzeInboxRequest(request, signal));
  }

  executeInboxActions(
    request: { actionIds: string[]; confirmed: true; modelServiceId?: string },
    signal?: AbortSignal,
  ) {
    return this.jsonRequest(
      ...Inbox.executeInboxActionsRequest(request, signal),
    );
  }

  undoInboxAction(request: { executionId: string }, signal?: AbortSignal) {
    return this.jsonRequest(...Inbox.undoInboxActionRequest(request, signal));
  }

  /** Read a bounded, redacted tail of the active daemon log file. */
  async getDaemonLogs(
    query?: Logs.DaemonLogsQuery,
    signal?: AbortSignal,
  ): Promise<Logs.DaemonLogsResponse> {
    return await this.jsonRequest<Logs.DaemonLogsResponse>(
      `/daemon/logs${daemonLogsQuerySuffix(query)}`,
      'GET /daemon/logs',
      { mode: 'rest', ...(signal ? { signal } : {}) },
    );
  }

  promptLinks(): PromptLinks.DaemonPromptLinksClient {
    return PromptLinks.createDaemonPromptLinksClient((path, label, opts) =>
      this.jsonRequest(path, label, opts),
    );
  }

  setInboxAutopilot(request: { enabled: boolean }, signal?: AbortSignal) {
    return this.jsonRequest(...Inbox.setInboxAutopilotRequest(request, signal));
  }

  /** Read the daemon cleanup controller status and supported categories. */
  async getDaemonCleanupStatus(
    signal?: AbortSignal,
  ): Promise<Cleanup.DaemonCleanupStatusResponse> {
    return await this.jsonRequest<Cleanup.DaemonCleanupStatusResponse>(
      '/daemon/cleanup',
      'GET /daemon/cleanup',
      { mode: 'rest', ...(signal ? { signal } : {}) },
    );
  }

  /** Run a manual cleanup pass or dry-run preview. */
  async runDaemonCleanup(
    request: Cleanup.DaemonCleanupRunRequest = {},
    signal?: AbortSignal,
  ): Promise<Cleanup.DaemonCleanupRunResponse> {
    return await this.jsonRequest<Cleanup.DaemonCleanupRunResponse>(
      '/daemon/cleanup',
      'POST /daemon/cleanup',
      {
        method: 'POST',
        body: request,
        mode: 'rest',
        ...(signal ? { signal } : {}),
      },
    );
  }

  /**
   * Aggregate local token-usage dashboard (`GET /usage/dashboard`): the
   * selected range's flattened totals plus a trailing per-day heatmap, read
   * from the durable local usage history (global, cross-project). `range`
   * scopes the summary (default `today`); `heatmapDays` sets the heatmap
   * window (default ~6 months, server-clamped to 1..366).
   */
  async usageDashboard(
    opts: {
      range?: DaemonUsageRange;
      /** Daemon-local YYYY-MM-DD in the last 366 days or 'yesterday'. Omit range or use today. */
      date?: string;
      heatmapDays?: number;
      refresh?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<DaemonUsageDashboard> {
    const params = new URLSearchParams();
    if (opts.range !== undefined) params.set('range', opts.range);
    if (opts.date !== undefined) params.set('date', opts.date);
    if (opts.heatmapDays !== undefined) {
      params.set('heatmapDays', String(opts.heatmapDays));
    }
    if (opts.refresh) params.set('refresh', '1');
    const query = params.toString();
    const timeoutOpt =
      opts.timeoutMs !== undefined
        ? { timeoutMs: opts.timeoutMs }
        : this.hasExplicitFetchTimeout
          ? {}
          : { timeoutMs: 60_000 };
    const result = await this.jsonRequest<DaemonUsageDashboard>(
      `/usage/dashboard${query ? `?${query}` : ''}`,
      'GET /usage/dashboard',
      timeoutOpt,
    );
    if (
      opts.date !== undefined &&
      (!result.date ||
        result.date !==
          (opts.date === 'yesterday'
            ? result.recentDaily?.at(-2)?.date
            : opts.date))
    ) {
      throw new Error('Daemon did not return the requested usage date');
    }
    return result;
  }

  /** Poll in-flight usage-dashboard loading progress (`GET /usage/dashboard/progress`). */
  async usageDashboardProgress(
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<DaemonUsageDashboardProgressResponse> {
    return await this.jsonRequest<DaemonUsageDashboardProgressResponse>(
      '/usage/dashboard/progress',
      'GET /usage/dashboard/progress',
      {
        timeoutMs: opts.timeoutMs ?? 5_000,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    );
  }

  async workspaceMcp(): Promise<DaemonWorkspaceMcpStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /workspace/mcp');
        return (await res.json()) as DaemonWorkspaceMcpStatus;
      },
    );
  }

  async setUserMcpServer(
    name: string,
    config: Record<string, unknown>,
  ): Promise<DaemonMcpConfigMutationResult> {
    return await this.jsonRequest<DaemonMcpConfigMutationResult>(
      `/workspace/config/mcp/servers/${urlEncode(name)}`,
      'PUT /workspace/config/mcp/servers/:name',
      {
        method: 'PUT',
        body: { scope: 'user', config },
        mode: 'rest',
      },
    );
  }

  async removeUserMcpServer(
    name: string,
  ): Promise<DaemonMcpConfigMutationResult> {
    return await this.jsonRequest<DaemonMcpConfigMutationResult>(
      `/workspace/config/mcp/servers/${urlEncode(name)}?scope=user`,
      'DELETE /workspace/config/mcp/servers/:name',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  async setUserMcpServerEnabled(
    name: string,
    enabled: boolean,
  ): Promise<DaemonMcpConfigMutationResult> {
    return await this.jsonRequest<DaemonMcpConfigMutationResult>(
      `/workspace/config/mcp/${urlEncode(name)}/${enabled ? 'enable' : 'disable'}`,
      'POST /workspace/config/mcp/:server/:action',
      { method: 'POST', body: {}, mode: 'rest' },
    );
  }

  async initializeWorkspaceMcp(): Promise<DaemonWorkspaceMcpInitializeResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/initialize`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/mcp/initialize');
        }
        return (await res.json()) as DaemonWorkspaceMcpInitializeResult;
      },
    );
  }

  async reloadWorkspaceMcp(
    options: DaemonWorkspaceMcpReloadOptions = {},
  ): Promise<DaemonWorkspaceMcpInitializeResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/reload`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(options),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/mcp/reload');
        }
        return (await res.json()) as DaemonWorkspaceMcpInitializeResult;
      },
    );
  }

  async workspaceGit(opts?: {
    wait?: boolean;
  }): Promise<DaemonWorkspaceGitStatus> {
    return await this.jsonRequest<DaemonWorkspaceGitStatus>(
      `/workspace/git${opts?.wait ? '?wait=1' : ''}`,
      'GET /workspace/git',
      { mode: 'rest' },
    );
  }

  async workspaceGitDiff(): Promise<DaemonWorkspaceGitDiff> {
    return await this.jsonRequest<DaemonWorkspaceGitDiff>(
      '/workspace/git/diff',
      'GET /workspace/git/diff',
      { mode: 'rest' },
    );
  }

  async workspaceGitDiffFile(
    path: string,
    oldPath?: string,
  ): Promise<DaemonWorkspaceGitDiffHunks> {
    const query =
      `/workspace/git/diff/file?path=${urlEncode(path)}` +
      (oldPath != null ? `&oldPath=${urlEncode(oldPath)}` : '');
    return await this.jsonRequest<DaemonWorkspaceGitDiffHunks>(
      query,
      'GET /workspace/git/diff/file',
      { mode: 'rest' },
    );
  }

  async workspaceGitLog(
    limit?: number,
    skip?: number,
    range?: string,
    options?: DaemonGitLogOptions,
  ): Promise<DaemonGitLog> {
    const params = new URLSearchParams();
    if (limit != null) params.set('limit', String(limit));
    if (skip != null) params.set('skip', String(skip));
    if (range) params.set('range', range);
    if (options?.all) params.set('all', '1');
    if (options?.search) params.set('search', options.search);
    if (options?.excludeRefs?.length)
      params.set('exclude', options.excludeRefs.join(','));
    const qs = params.toString();
    return await this.jsonRequest<DaemonGitLog>(
      `/workspace/git/log${qs ? `?${qs}` : ''}`,
      'GET /workspace/git/log',
      { mode: 'rest' },
    );
  }

  async workspaceGitCommitDetail(sha: string): Promise<DaemonGitCommitDetail> {
    return await this.jsonRequest<DaemonGitCommitDetail>(
      `/workspace/git/log/commit?sha=${urlEncode(sha)}`,
      'GET /workspace/git/log/commit',
      { mode: 'rest' },
    );
  }

  async workspaceGitBranches(): Promise<DaemonGitBranchesResult> {
    return await this.jsonRequest<DaemonGitBranchesResult>(
      '/workspace/git/branches',
      'GET /workspace/git/branches',
      { mode: 'rest' },
    );
  }

  async workspaceGitCheckout(
    ref: string,
    opts?: { stash?: boolean; force?: boolean },
    // The stash/force flows chain several git commands server-side, each
    // with its own budget, so callers can outsize the client's default
    // fetch timeout instead of aborting mid-flow while the daemon runs on.
    timeoutMs?: number,
  ): Promise<DaemonGitCheckoutResult> {
    return await this.jsonRequest<DaemonGitCheckoutResult>(
      '/workspace/git/checkout',
      'POST /workspace/git/checkout',
      { method: 'POST', body: { ref, ...opts }, mode: 'rest', timeoutMs },
    );
  }

  async workspaceGitCreateBranch(
    name: string,
    startPoint?: string,
  ): Promise<DaemonGitCheckoutResult> {
    return await this.jsonRequest<DaemonGitCheckoutResult>(
      '/workspace/git/branch',
      'POST /workspace/git/branch',
      { method: 'POST', body: { name, startPoint }, mode: 'rest' },
    );
  }

  async workspaceGitPush(opts?: {
    setUpstream?: boolean;
    force?: boolean;
  }): Promise<DaemonGitPushResult> {
    return await this.jsonRequest<DaemonGitPushResult>(
      '/workspace/git/push',
      'POST /workspace/git/push',
      { method: 'POST', body: opts ?? {}, mode: 'rest' },
    );
  }

  async workspaceGitPull(
    opts?: {
      rebase?: boolean;
      fetchOnly?: boolean;
      stash?: boolean;
      force?: boolean;
    },
    // The stash/force flows chain several git commands server-side, each
    // with its own budget, so callers can outsize the client's default
    // fetch timeout instead of aborting mid-flow while the daemon runs on.
    timeoutMs?: number,
  ): Promise<DaemonGitPullResult> {
    return await this.jsonRequest<DaemonGitPullResult>(
      '/workspace/git/pull',
      'POST /workspace/git/pull',
      { method: 'POST', body: opts ?? {}, mode: 'rest', timeoutMs },
    );
  }

  async workspaceGitCommit(
    message: string,
    opts?: { all?: boolean },
  ): Promise<DaemonGitCommitResult> {
    return await this.jsonRequest<DaemonGitCommitResult>(
      '/workspace/git/commit',
      'POST /workspace/git/commit',
      { method: 'POST', body: { message, ...opts }, mode: 'rest' },
    );
  }

  async workspaceMcpTools(
    serverName: string,
  ): Promise<DaemonWorkspaceMcpToolsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/${urlEncode(serverName)}/tools`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/mcp/:server/tools');
        }
        return (await res.json()) as DaemonWorkspaceMcpToolsStatus;
      },
    );
  }

  async workspaceMcpResources(
    serverName: string,
  ): Promise<DaemonWorkspaceMcpResourcesStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/${urlEncode(serverName)}/resources`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /workspace/mcp/:server/resources',
          );
        }
        return (await res.json()) as DaemonWorkspaceMcpResourcesStatus;
      },
    );
  }

  async workspaceSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/skills`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/skills');
        }
        return (await res.json()) as DaemonWorkspaceSkillsStatus;
      },
    );
  }

  workspaceConfigSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return this.jsonRequest('/workspace/config/skills', 'Skills config', {
      mode: 'rest',
    });
  }

  workspaceRuntimeSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return this.jsonRequest('/workspace/runtime/skills', 'Skills runtime', {
      mode: 'rest',
    });
  }

  async workspaceAcpPreheat(
    timeoutMs?: number,
  ): Promise<DaemonWorkspaceAcpPreheatResult> {
    const serverBudgetMs = timeoutMs ?? 5_000;
    const suffix =
      timeoutMs !== undefined
        ? `?timeoutMs=${encodeURIComponent(timeoutMs)}`
        : '';
    return await this.jsonRequest<DaemonWorkspaceAcpPreheatResult>(
      `/workspace/acp/preheat${suffix}`,
      'POST /workspace/acp/preheat',
      {
        method: 'POST',
        timeoutMs: serverBudgetMs + 2_000,
        mode: 'rest',
      },
    );
  }

  async workspaceAcpStatus(): Promise<DaemonWorkspaceAcpStatusResult> {
    return await this.jsonRequest<DaemonWorkspaceAcpStatusResult>(
      '/workspace/acp/status',
      'GET /workspace/acp/status',
      { mode: 'rest' },
    );
  }

  runtimeStopOptions(): Promise<DaemonRuntimeStopOptions> {
    return this.jsonRequest<DaemonRuntimeStopOptions>(
      '/workspaces/runtime-stop-options',
      'GET /workspaces/runtime-stop-options',
      { mode: 'rest' },
    );
  }

  async ensureWorkspaceRuntime(): Promise<DaemonWorkspaceRuntimeStatus> {
    return await this.jsonRequest<DaemonWorkspaceRuntimeStatus>(
      '/workspace/runtime/ensure',
      'POST /workspace/runtime/ensure',
      {
        method: 'POST',
        timeoutMs: WORKSPACE_RUNTIME_ENSURE_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  async workspaceRuntimeStatus(): Promise<DaemonWorkspaceRuntimeStatus> {
    return await this.jsonRequest<DaemonWorkspaceRuntimeStatus>(
      '/workspace/runtime/status',
      'GET /workspace/runtime/status',
      { mode: 'rest' },
    );
  }

  async workspaceProviders(): Promise<DaemonWorkspaceProvidersStatus> {
    return await this.requestWorkspaceProviders(
      '/workspace/providers',
      'GET /workspace/providers',
    );
  }

  /**
   * @internal
   * Idempotent workspace-providers GET deduped per resolved URL while a
   * request is pending. Concurrent callers of the same resource share one
   * request and observe the same value (or the same rejection); a caller
   * arriving after the shared promise settles always triggers a fresh
   * fetch, while a caller arriving while one is pending shares that read
   * (a reload racing an in-flight request is not authoritative). Dedup is
   * skipped entirely when the fetch timeout is disabled, because a
   * consumer-supplied fetch that never settles would otherwise pin the
   * URL to a dead promise for this client's lifetime.
   */
  requestWorkspaceProviders(
    path: string,
    label: string,
  ): Promise<DaemonWorkspaceProvidersStatus> {
    const url = `${this.baseUrl}${path}`;
    const pending = this.workspaceProvidersInFlight.get(url);
    if (pending) return pending;
    const request = this.fetchWithTimeout(
      url,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, label);
        }
        return (await res.json()) as DaemonWorkspaceProvidersStatus;
      },
    );
    // `fetchTimeoutMs: 0` (or Infinity) is the documented "no request
    // deadline" sentinel: with no bound on the request, an entry whose
    // promise never settles could never be reclaimed, so fall back to one
    // request per caller.
    if (!this.fetchTimeoutMs) return request;
    this.workspaceProvidersInFlight.set(url, request);
    // Drop the entry on settle (single microtask, both outcomes) so a
    // settled request never poisons or delays the next caller. The cleanup
    // handler swallows the rejection for this chain only — every real
    // caller still observes it.
    const forget = () => {
      if (this.workspaceProvidersInFlight.get(url) === request) {
        this.workspaceProvidersInFlight.delete(url);
      }
    };
    // Safety net for a transport that ignores the abort signal: the armed
    // timeout aborts the fetch but cannot force the promise to settle, so
    // drop a still-pending entry once the deadline has clearly passed
    // instead of letting a dead request shadow later callers. Identity-
    // guarded and never aborts anything on its own.
    const watchdog = setTimeout(forget, this.fetchTimeoutMs + 1_000);
    if (typeof watchdog === 'object' && watchdog && 'unref' in watchdog) {
      (watchdog as { unref: () => void }).unref();
    }
    request.then(
      () => {
        clearTimeout(watchdog);
        forget();
      },
      () => {
        clearTimeout(watchdog);
        forget();
      },
    );
    return request;
  }

  async workspaceHooks(options?: {
    includeHealth?: boolean;
  }): Promise<DaemonWorkspaceHooksStatus> {
    const query = options?.includeHealth ? '?includeHealth=true' : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/hooks${query}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /workspace/hooks');
        return (await res.json()) as DaemonWorkspaceHooksStatus;
      },
    );
  }

  async approveWorkspaceHooks(
    decision: 'approve' | 'reject',
    hash?: string,
  ): Promise<{ decision: 'approve' | 'reject'; reloaded: boolean }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/hooks/approve`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(
          hash === undefined ? { decision } : { decision, hash },
        ),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/hooks/approve');
        }
        return (await res.json()) as {
          decision: 'approve' | 'reject';
          reloaded: boolean;
        };
      },
    );
  }

  /** PATCH /workspace/hooks/state: disableAllHooks and/or hookKey disable/enable. */
  async updateWorkspaceHooksState(
    req: DaemonHooksStateUpdateRequest,
    clientId?: string,
  ): Promise<DaemonHooksStateUpdateResult> {
    return await this.jsonRequest<DaemonHooksStateUpdateResult>(
      '/workspace/hooks/state',
      'PATCH /workspace/hooks/state',
      { method: 'PATCH', body: req, clientId, mode: 'rest' },
    );
  }

  /** DELETE /workspace/hooks: remove exactly one hook config by key. */
  async deleteWorkspaceHook(
    req: DaemonHookDeleteRequest,
    clientId?: string,
  ): Promise<DaemonHookDeleteResult> {
    return await this.jsonRequest<DaemonHookDeleteResult>(
      '/workspace/hooks',
      'DELETE /workspace/hooks',
      { method: 'DELETE', body: req, clientId, mode: 'rest' },
    );
  }

  async sessionHooks(
    sessionId: string,
    options?: { includeHealth?: boolean },
  ): Promise<DaemonSessionHooksStatus> {
    const query = options?.includeHealth ? '?includeHealth=true' : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/hooks${query}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'GET /session/:id/hooks');
        return (await res.json()) as DaemonSessionHooksStatus;
      },
    );
  }

  async sessionResources(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionResourcesStatus> {
    return await this.jsonRequest<DaemonSessionResourcesStatus>(
      `/session/${urlEncode(sessionId)}/resources`,
      'GET /session/:id/resources',
      { clientId, mode: 'rest' },
    );
  }

  async prepareManagedPackage(
    request: ManagedPackagePreparationRequest,
    options?: { clientId?: string; signal?: AbortSignal },
  ): Promise<ManagedPackagePreparation> {
    return this.jsonRequest(
      '/workspace/extensions/managed-packages/prepare',
      'Prepare Managed extension package',
      {
        method: 'POST',
        body: request,
        clientId: options?.clientId,
        signal: options?.signal,
        timeoutMs: 10 * 60_000,
        mode: 'rest',
      },
    );
  }

  async readPreparedManagedPackage(
    archiveUrl: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    if (
      !/^\/workspace\/extensions\/managed-packages\/[0-9a-f-]{36}\/archive$/.test(
        archiveUrl,
      )
    )
      throw new Error('Invalid Managed package preparation reference');
    return this.fetchWithTimeout(
      `${this.baseUrl}${archiveUrl}`,
      { method: 'GET', headers: this.headers({}), signal },
      async (response) => {
        if (!response.ok)
          throw await this.failOnError(
            response,
            'Read prepared Managed package',
          );
        const limit = 100 * 1024 * 1024;
        const reader = response.body?.getReader();
        if (!reader) throw new Error('Managed package stream is missing');
        const chunks: Array<Uint8Array<ArrayBuffer>> = [];
        let length = 0;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            length += value.length;
            if (length > limit)
              throw new Error('Managed package exceeds 100 MiB');
            chunks.push(new Uint8Array(value));
          }
        } finally {
          await reader.cancel();
        }
        return new Blob(chunks, { type: 'application/octet-stream' });
      },
      undefined,
      'rest',
    );
  }

  async workspaceExtensions(): Promise<DaemonWorkspaceExtensionsStatus> {
    return await this.jsonRequest<DaemonWorkspaceExtensionsStatus>(
      '/workspace/extensions',
      'GET /workspace/extensions',
      { mode: 'rest' },
    );
  }

  async workspaceExtensionSummaries(): Promise<DaemonWorkspaceExtensionSummaries> {
    return await this.jsonRequest<DaemonWorkspaceExtensionSummaries>(
      '/workspace/extensions/summary',
      'GET /workspace/extensions/summary',
      { mode: 'rest' },
    );
  }

  async workspaceExtensionDetails(name: string): Promise<DaemonExtensionEntry> {
    return await this.jsonRequest<DaemonExtensionEntry>(
      `/workspace/extensions/${urlEncode(name)}/details`,
      'GET /workspace/extensions/:name/details',
      { mode: 'rest' },
    );
  }

  async installExtension(
    params: ExtensionInstallRequest,
    clientId?: string,
  ): Promise<ExtensionInstallResponse> {
    return await this.jsonRequest<ExtensionInstallResponse>(
      '/workspace/extensions/install',
      'POST /workspace/extensions/install',
      { method: 'POST', body: params, clientId, mode: 'rest' },
    );
  }

  async installExtensionArchive(
    params: ExtensionArchiveInstallRequest,
    clientId?: string,
  ): Promise<ExtensionInstallResponse> {
    const query = new URLSearchParams({
      filename: params.filename,
      consent: String(params.consent === true),
    });
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/extensions/install-archive?${query}`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/octet-stream' },
          clientId,
        ),
        body: params.archive,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/extensions/install-archive',
          );
        }
        return (await res.json()) as ExtensionInstallResponse;
      },
      EXTENSION_ARCHIVE_UPLOAD_TIMEOUT_MS,
      'rest',
    );
  }

  async extensionOperationStatus(
    operationId: string,
  ): Promise<ExtensionOperationStatus> {
    return await this.jsonRequest<ExtensionOperationStatus>(
      `/workspace/extensions/operations/${urlEncode(operationId)}`,
      'GET /workspace/extensions/operations/:operationId',
      { mode: 'rest' },
    );
  }

  async activeExtensionOperations(): Promise<ExtensionActiveOperations> {
    return await this.jsonRequest<ExtensionActiveOperations>(
      '/workspace/extensions/operations',
      'GET /workspace/extensions/operations',
      { mode: 'rest' },
    );
  }

  async respondToExtensionInteraction(
    operationId: string,
    interactionId: string,
    response: ExtensionInteractionResponse,
    clientId?: string,
  ): Promise<ExtensionInteractionResponseResult> {
    return await this.jsonRequest<ExtensionInteractionResponseResult>(
      `/workspace/extensions/operations/${urlEncode(operationId)}/interactions/${urlEncode(interactionId)}`,
      'POST /workspace/extensions/operations/:operationId/interactions/:interactionId',
      { method: 'POST', body: response, clientId, mode: 'rest' },
    );
  }

  async checkExtensionUpdates(
    clientId?: string,
  ): Promise<ExtensionUpdateCheckResponse> {
    return await this.jsonRequest<ExtensionUpdateCheckResponse>(
      '/workspace/extensions/check-updates',
      'POST /workspace/extensions/check-updates',
      { method: 'POST', body: {}, clientId, mode: 'rest' },
    );
  }

  async refreshExtensions(
    clientId?: string,
    options?: { sessionIds?: string[] },
  ): Promise<ExtensionRefreshResponse> {
    if (options?.sessionIds !== undefined) {
      await this.requireCapability('workspace_session_refresh');
    }
    return await this.jsonRequest<ExtensionRefreshResponse>(
      '/workspace/extensions/refresh',
      'POST /workspace/extensions/refresh',
      { method: 'POST', body: options ?? {}, clientId, mode: 'rest' },
    );
  }

  async enableExtension(
    name: string,
    params: ExtensionScopeRequest,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/workspace/extensions/${urlEncode(name)}/enable`,
      'POST /workspace/extensions/:name/enable',
      { method: 'POST', body: params, clientId, mode: 'rest' },
    );
  }

  async disableExtension(
    name: string,
    params: ExtensionScopeRequest,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/workspace/extensions/${urlEncode(name)}/disable`,
      'POST /workspace/extensions/:name/disable',
      { method: 'POST', body: params, clientId, mode: 'rest' },
    );
  }

  async updateExtension(
    name: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/workspace/extensions/${urlEncode(name)}/update`,
      'POST /workspace/extensions/:name/update',
      { method: 'POST', body: {}, clientId, mode: 'rest' },
    );
  }

  async uninstallExtension(
    name: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/workspace/extensions/${urlEncode(name)}`,
      'DELETE /workspace/extensions/:name',
      { method: 'DELETE', clientId, mode: 'rest' },
    );
  }

  async extensionCatalog(): Promise<ExtensionCatalog> {
    return await this.jsonRequest<ExtensionCatalog>(
      '/extensions',
      'GET /extensions',
      { mode: 'rest' },
    );
  }

  async installUserExtension(
    params: ExtensionManagementInstallRequest,
    clientId?: string,
  ): Promise<ExtensionInstallResponse> {
    return await this.jsonRequest<ExtensionInstallResponse>(
      '/extensions/install',
      'POST /extensions/install',
      { method: 'POST', body: params, clientId, mode: 'rest' },
    );
  }

  async checkUserExtensionUpdates(
    clientId?: string,
  ): Promise<ExtensionInstallResponse> {
    return await this.jsonRequest<ExtensionInstallResponse>(
      '/extensions/check-updates',
      'POST /extensions/check-updates',
      { method: 'POST', body: {}, clientId, mode: 'rest' },
    );
  }

  async updateUserExtension(
    extensionId: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/extensions/${urlEncode(extensionId)}/update`,
      'POST /extensions/:extensionId/update',
      { method: 'POST', body: {}, clientId, mode: 'rest' },
    );
  }

  async uninstallUserExtension(
    extensionId: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse | undefined> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/extensions/${urlEncode(extensionId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, clientId),
      },
      async (res) => {
        if (res.status === 204) {
          await res.body?.cancel().catch(() => undefined);
          return undefined;
        }
        if (!res.ok) {
          throw await this.failOnError(res, 'DELETE /extensions/:extensionId');
        }
        return (await res.json()) as ExtensionMutationResponse;
      },
      undefined,
      'rest',
    );
  }

  async setExtensionDefaultActivation(
    extensionId: string,
    state: ExtensionActivationState,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      `/extensions/${urlEncode(extensionId)}/activation`,
      'PUT /extensions/:extensionId/activation',
      { method: 'PUT', body: { state }, clientId, mode: 'rest' },
    );
  }

  async setExtensionDefaultActivations(
    extensionNames: readonly string[],
    state: ExtensionActivationState,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return await this.jsonRequest<ExtensionMutationResponse>(
      '/extensions/activation',
      'PUT /extensions/activation',
      {
        method: 'PUT',
        body: { extensionNames: [...extensionNames], state },
        clientId,
        mode: 'rest',
      },
    );
  }

  async extensionOperation(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<ExtensionOperationStatus> {
    return await this.jsonRequest<ExtensionOperationStatus>(
      `/extensions/operations/${urlEncode(operationId)}`,
      'GET /extensions/operations/:operationId',
      signal ? { signal, mode: 'rest' } : { mode: 'rest' },
    );
  }

  async waitForExtensionOperation(
    handle: ExtensionInstallResponse,
    options: {
      pollIntervalMs?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<ExtensionOperationStatus> {
    const pollIntervalMs = options.pollIntervalMs ?? 1_000;
    const timeoutMs = options.timeoutMs ?? 10 * 60_000;
    const hasDeadline = timeoutMs !== Number.POSITIVE_INFINITY;
    const deadline = Date.now() + timeoutMs;
    const timeoutError = () =>
      new Error(
        `Timed out waiting for extension operation ${handle.operationId}. The server operation was not cancelled.`,
      );
    for (;;) {
      options.signal?.throwIfAborted();
      const pollBudgetMs = deadline - Date.now();
      if (pollBudgetMs <= 0 || Number.isNaN(pollBudgetMs)) {
        throw timeoutError();
      }
      let operation: ExtensionOperationStatus;
      if (!hasDeadline) {
        operation = await this.extensionOperation(
          handle.operationId,
          options.signal,
        );
      } else {
        const deadlineController = new AbortController();
        const pollSignal = options.signal
          ? composeAbortSignals([options.signal, deadlineController.signal])
          : deadlineController.signal;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        const deadlinePromise = new Promise<never>((_, reject) => {
          const expire = () => {
            const error = timeoutError();
            reject(error);
            deadlineController.abort(error);
          };
          const schedule = () => {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
              expire();
              return;
            }
            deadlineTimer = setTimeout(
              () => {
                if (Date.now() >= deadline) {
                  expire();
                } else {
                  schedule();
                }
              },
              Math.min(remainingMs, MAX_TIMER_DELAY_MS),
            );
          };
          schedule();
        });
        try {
          operation = await Promise.race([
            this.extensionOperation(handle.operationId, pollSignal),
            deadlinePromise,
          ]);
        } finally {
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
          deadlineController.abort();
        }
      }
      if (operation.status !== 'queued' && operation.status !== 'running') {
        return operation;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw timeoutError();
      }
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          options.signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const timer = setTimeout(
          finish,
          Math.min(pollIntervalMs, remainingMs, MAX_TIMER_DELAY_MS),
        );
        const onAbort = () => {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          reject(
            options.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
          );
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
        if (options.signal?.aborted) onAbort();
      });
    }
  }

  // -- Workspace files (workspace files) -------------------------------

  async readWorkspaceFile(
    filePath: string,
    opts: {
      maxBytes?: number;
      line?: number;
      limit?: number;
      cursor?: string;
    } = {},
    clientId?: string,
  ): Promise<DaemonWorkspaceFile> {
    const query = new URLSearchParams({ path: filePath });
    if (opts.maxBytes !== undefined) {
      query.set('maxBytes', String(opts.maxBytes));
    }
    if (opts.line !== undefined) {
      query.set('line', String(opts.line));
    }
    if (opts.limit !== undefined) {
      query.set('limit', String(opts.limit));
    }
    if (opts.cursor !== undefined) {
      query.set('cursor', opts.cursor);
    }
    return await this.fetchWithTimeout(
      `${this.baseUrl}/file?${query.toString()}`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /file');
        return (await res.json()) as DaemonWorkspaceFile;
      },
    );
  }

  async readWorkspaceFileBytes(
    filePath: string,
    opts: { offset?: number; maxBytes?: number } = {},
    clientId?: string,
  ): Promise<DaemonWorkspaceFileBytes> {
    const query = new URLSearchParams({ path: filePath });
    if (opts.offset !== undefined) {
      query.set('offset', String(opts.offset));
    }
    if (opts.maxBytes !== undefined) {
      query.set('maxBytes', String(opts.maxBytes));
    }
    return await this.fetchWithTimeout(
      `${this.baseUrl}/file/bytes?${query.toString()}`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /file/bytes');
        return (await res.json()) as DaemonWorkspaceFileBytes;
      },
    );
  }

  async fileStat(filePath: string): Promise<unknown> {
    const query = new URLSearchParams({ path: filePath });
    return await this.fetchWithTimeout(
      `${this.baseUrl}/stat?${query.toString()}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /stat');
        return (await res.json()) as unknown;
      },
    );
  }

  async dirList(dirPath: string): Promise<unknown> {
    const query = new URLSearchParams({ path: dirPath });
    return await this.fetchWithTimeout(
      `${this.baseUrl}/list?${query.toString()}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /list');
        return (await res.json()) as unknown;
      },
    );
  }

  /**
   * Directory-name suggestions for an absolute path prefix, for flows that
   * pick a path outside any registered workspace (e.g. "Add workspace").
   */
  async workspacePathSuggestions(prefix: string): Promise<unknown> {
    const query = new URLSearchParams({ prefix });
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace-path-suggestions?${query.toString()}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace-path-suggestions');
        }
        return (await res.json()) as unknown;
      },
    );
  }

  async workspaceDirectoryPicker(): Promise<unknown> {
    return await this.jsonRequest<unknown>(
      '/workspace-directory-picker',
      'POST /workspace-directory-picker',
      {
        method: 'POST',
        body: {},
        timeoutMs: 310_000,
        mode: 'rest',
      },
    );
  }

  async glob(pattern: string): Promise<unknown> {
    const query = new URLSearchParams({ pattern });
    return await this.fetchWithTimeout(
      `${this.baseUrl}/glob?${query.toString()}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /glob');
        return (await res.json()) as unknown;
      },
    );
  }

  async writeWorkspaceFile(
    req: DaemonWorkspaceFileWriteRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileWriteResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/file/write`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'POST /file/write');
        return (await res.json()) as DaemonWorkspaceFileWriteResult;
      },
    );
  }

  async editWorkspaceFile(
    req: DaemonWorkspaceFileEditRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileEditResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/file/edit`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'POST /file/edit');
        return (await res.json()) as DaemonWorkspaceFileEditResult;
      },
    );
  }

  /**
   * Upload binary bytes to the workspace. Shared raw-POST core used by both
   * the legacy-primary `uploadWorkspaceFile` and the workspace-qualified
   * variant, parameterized by URL path + route label. Keeps auth headers,
   * timeout/abort composition, progress transport, and `DaemonHttpError`
   * construction in one place.
   *
   * Uses `XMLHttpRequest` when `req.onProgress` is provided (`fetch` exposes
   * no upload progress); plain `fetch` otherwise. Progress is browser-only:
   * requesting it where `XMLHttpRequest` is unavailable fails before sending.
   *
   * @internal
   */
  async uploadFileToPath(
    uploadPath: string,
    label: string,
    req: DaemonWorkspaceFileUploadRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileUploadResult> {
    const query = new URLSearchParams({ path: req.path });
    return this.binaryPost(
      `${uploadPath}?${query.toString()}`,
      label,
      req,
      (body) => {
        if (!body || typeof body !== 'object' || !('path' in body)) {
          throw new Error(`${label}: invalid upload response body`);
        }
        return body as DaemonWorkspaceFileUploadResult;
      },
      clientId,
    );
  }

  private async binaryPost<T>(
    uploadPath: string,
    label: string,
    req: Omit<DaemonWorkspaceFileUploadRequest, 'path'>,
    parse: (body: unknown) => T,
    clientId?: string,
  ): Promise<T> {
    const url = `${this.baseUrl}${uploadPath}`;
    const headers = this.headers(
      { 'Content-Type': 'application/octet-stream' },
      clientId,
    );
    if (req.onProgress) {
      return await this.uploadWithProgress(url, label, req, headers, parse);
    }
    return await this.fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers,
        body: req.data as BodyInit,
        ...(req.signal ? { signal: req.signal } : {}),
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, label);
        const text = await res.text();
        let body: unknown;
        try {
          body = text ? JSON.parse(text) : undefined;
        } catch {
          body = text;
        }
        // Match the XHR path's parse-then-shape-check so the two transports
        // fail identically on malformed 2xx bodies.
        return parse(body);
      },
      req.timeoutMs,
      'rest',
    );
  }

  private async uploadWithProgress<T>(
    url: string,
    label: string,
    req: Omit<DaemonWorkspaceFileUploadRequest, 'path'>,
    headers: Record<string, string>,
    parse: (body: unknown) => T,
  ): Promise<T> {
    if (typeof XMLHttpRequest === 'undefined') {
      throw new Error(
        `${label}: upload progress requires XMLHttpRequest (browser only)`,
      );
    }
    let effectiveTimeoutMs = this.fetchTimeoutMs;
    if (
      req.timeoutMs !== undefined &&
      Number.isFinite(req.timeoutMs) &&
      req.timeoutMs >= 0
    ) {
      effectiveTimeoutMs = req.timeoutMs;
    }
    const onProgress = req.onProgress;
    return await new Promise<T>((resolve, reject) => {
      if (req.signal?.aborted) {
        reject(
          req.signal.reason ??
            new DOMException('The operation was aborted.', 'AbortError'),
        );
        return;
      }
      const xhr = new XMLHttpRequest();
      let abortListener: (() => void) | undefined;
      // Detach the abort listener once the request settles so a long-lived
      // signal does not retain a reference to this XHR after completion.
      const cleanup = () => {
        if (abortListener && req.signal) {
          req.signal.removeEventListener('abort', abortListener);
        }
      };
      xhr.open('POST', url);
      for (const [name, value] of Object.entries(headers)) {
        xhr.setRequestHeader(name, value);
      }
      if (effectiveTimeoutMs > 0) xhr.timeout = effectiveTimeoutMs;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && onProgress) {
          onProgress({ loaded: event.loaded, total: event.total });
        }
      };
      xhr.onload = () => {
        cleanup();
        let body: unknown;
        try {
          body = xhr.responseText ? JSON.parse(xhr.responseText) : undefined;
        } catch {
          body = xhr.responseText;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          // Validate successful bodies consistently with fetch.
          try {
            resolve(parse(body));
          } catch (error) {
            reject(error);
          }
          return;
        }
        const detail =
          body && typeof body === 'object' && 'error' in body
            ? String((body as { error: unknown }).error)
            : `HTTP ${xhr.status}`;
        reject(new DaemonHttpError(xhr.status, body, `${label}: ${detail}`));
      };
      xhr.onerror = () => {
        cleanup();
        reject(new Error(`${label}: network request failed`));
      };
      xhr.ontimeout = () => {
        cleanup();
        reject(new DOMException('timeout', 'TimeoutError'));
      };
      xhr.onabort = () => {
        cleanup();
        reject(
          req.signal?.reason ??
            new DOMException('The operation was aborted.', 'AbortError'),
        );
      };
      if (req.signal) {
        abortListener = () => xhr.abort();
        req.signal.addEventListener('abort', abortListener, { once: true });
      }
      try {
        xhr.send(req.data as XMLHttpRequestBodyInit);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  async uploadWorkspaceFile(
    req: DaemonWorkspaceFileUploadRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileUploadResult> {
    return await this.uploadFileToPath(
      '/file/upload',
      'POST /file/upload',
      req,
      clientId,
    );
  }

  // -- Workspace memory (workspace memory/agents) ------------------------------

  /**
   * Fetch the daemon's `QWEN.md` / `AGENTS.md` snapshot. Read-only;
   * pre-flight `caps.features.workspace_memory` before calling
   * against an unknown daemon. Returns `initialized: false` and an
   * empty `files` array when no memory files exist at the bound
   * workspace root or `~/.qwen`.
   *
   * v1 discovers files at the bound workspace ROOT only, plus the
   * user's global `~/.qwen` directory — it does NOT walk parent
   * directories or recurse into the workspace tree. The route's
   * companion helper `walkWorkspaceForMemory` keeps a guarded
   * upward-walk loop body for a future hierarchical mode but breaks
   * after iteration 1 in this release.
   *
   * `includeContent` also returns each file's text. It is the only way
   * to read the global file, which sits outside the bound workspace and
   * so is refused by `readWorkspaceFile`. Daemons that predate it ignore
   * the flag and return metadata only.
   */
  async workspaceMemory(options?: {
    includeContent?: boolean;
  }): Promise<DaemonWorkspaceMemoryStatus> {
    const query = options?.includeContent ? '?content=true' : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/memory${query}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/memory');
        }
        return (await res.json()) as DaemonWorkspaceMemoryStatus;
      },
    );
  }

  /**
   * Append to or replace `QWEN.md` at workspace or global scope.
   * The strict mutation gate accepts trusted-loopback callers without a token;
   * older daemons and non-trusted embeds can still return `token_required`.
   * When the daemon advertises `workspace_memory`, expect 200 with
   * `{ ok, filePath, bytesWritten, mode }`; older daemons without the
   * capability return 404.
   */
  async writeWorkspaceMemory(
    req: DaemonWriteMemoryRequest,
    clientId?: string,
  ): Promise<DaemonWriteMemoryResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/memory`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/memory');
        }
        return (await res.json()) as DaemonWriteMemoryResult;
      },
    );
  }

  /**
   * List the daemon's managed auto-memory entries for its PRIMARY
   * workspace: the project memory roots plus the shared user memory
   * root. Read-only; the roots live outside the bound workspace, so this
   * route — not `readWorkspaceFile` — is the only way to browse them.
   * Returns `initialized: false` with empty `entries` when no directory
   * has been created yet. For another registered workspace use
   * `workspaceByCwd(cwd).workspaceAutoMemory()`.
   */
  async workspaceAutoMemory(): Promise<DaemonWorkspaceAutoMemoryStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auto-memory`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/auto-memory');
        }
        return (await res.json()) as DaemonWorkspaceAutoMemoryStatus;
      },
    );
  }

  /**
   * Read one managed auto-memory entry of the primary workspace by
   * absolute path. The path must resolve inside one of the daemon's
   * auto-memory roots — the daemon re-validates server-side. Non-2xx
   * answers: 400 `outside` / `not_a_file` / `missing_path`; 404
   * `not_found`; 403 `untrusted_workspace`; 409
   * `auto_memory_env_override_unsupported`; 500 `read_failed` (an admitted
   * file the daemon cannot open) and `auto_memory_read_failed` (daemon
   * fault); retryable 503 when the workspace runtime generation closed
   * mid-read (`Retry-After: 1`).
   */
  async workspaceAutoMemoryFile(
    filePath: string,
  ): Promise<DaemonAutoMemoryFileContent> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auto-memory/file?path=${encodeURIComponent(
        filePath,
      )}`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/auto-memory/file');
        }
        return (await res.json()) as DaemonAutoMemoryFileContent;
      },
    );
  }

  /**
   * Queue a hidden managed-memory remember task for the daemon's bound
   * workspace. This does not require an existing session; callers should
   * poll `getWorkspaceMemoryRememberTask()` until the task is terminal.
   */
  async rememberWorkspaceMemory(
    content: string,
    opts: DaemonWorkspaceMemoryRememberOptions = {},
  ): Promise<DaemonWorkspaceMemoryRememberTask> {
    if (opts.scope) {
      // An old daemon silently ignores `scope` and auto-routes the write;
      // pre-flight so the degradation is a loud capability error instead.
      await this.requireCapability(
        opts.scope === 'project'
          ? 'workspace_memory_remember_project_scope'
          : 'workspace_memory_remember_user_scope',
      );
    }
    return await this.jsonRequest<DaemonWorkspaceMemoryRememberTask>(
      WORKSPACE_MEMORY_REMEMBER_PATH,
      `POST ${WORKSPACE_MEMORY_REMEMBER_PATH}`,
      {
        method: 'POST',
        body: {
          content,
          contextMode: opts.contextMode ?? 'workspace',
          ...(opts.scope ? { scope: opts.scope } : {}),
        },
        clientId: opts.clientId,
      },
    );
  }

  async getWorkspaceMemoryRememberTask(
    taskId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspaceMemoryRememberTask> {
    return await this.jsonRequest(
      `${WORKSPACE_MEMORY_REMEMBER_PATH}/${urlEncode(taskId)}`,
      `GET ${WORKSPACE_MEMORY_REMEMBER_PATH}/:taskId`,
      { clientId: opts?.clientId },
    );
  }

  async forgetWorkspaceMemory(
    query: string,
    opts: DaemonWorkspaceMemoryForgetOptions = {},
  ): Promise<DaemonWorkspaceMemoryForgetTask> {
    if (opts.scope) {
      // Without the tag an old daemon runs an UNSCOPED forget that can
      // delete entries from both stores — pre-flight instead of degrading.
      await this.requireCapability('workspace_memory_forget_scope');
    }
    return await this.jsonRequest<DaemonWorkspaceMemoryForgetTask>(
      WORKSPACE_MEMORY_FORGET_PATH,
      `POST ${WORKSPACE_MEMORY_FORGET_PATH}`,
      {
        method: 'POST',
        body: {
          query,
          ...(opts.scope ? { scope: opts.scope } : {}),
        },
        clientId: opts.clientId,
      },
    );
  }

  async getWorkspaceMemoryForgetTask(
    taskId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspaceMemoryForgetTask> {
    return await this.jsonRequest(
      `${WORKSPACE_MEMORY_FORGET_PATH}/${urlEncode(taskId)}`,
      `GET ${WORKSPACE_MEMORY_FORGET_PATH}/:taskId`,
      { clientId: opts?.clientId },
    );
  }

  async dreamWorkspaceMemory(
    opts: DaemonWorkspaceMemoryDreamOptions = {},
  ): Promise<DaemonWorkspaceMemoryDreamTask> {
    return await this.jsonRequest<DaemonWorkspaceMemoryDreamTask>(
      WORKSPACE_MEMORY_DREAM_PATH,
      `POST ${WORKSPACE_MEMORY_DREAM_PATH}`,
      {
        method: 'POST',
        body: {},
        clientId: opts.clientId,
      },
    );
  }

  async getWorkspaceMemoryDreamTask(
    taskId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspaceMemoryDreamTask> {
    return await this.jsonRequest(
      `${WORKSPACE_MEMORY_DREAM_PATH}/${urlEncode(taskId)}`,
      `GET ${WORKSPACE_MEMORY_DREAM_PATH}/:taskId`,
      { clientId: opts?.clientId },
    );
  }

  // -- Workspace agents (workspace memory/agents) ------------------------------

  async listWorkspaceAgents(): Promise<DaemonWorkspaceAgentsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/agents`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/agents');
        }
        return (await res.json()) as DaemonWorkspaceAgentsStatus;
      },
    );
  }

  /**
   * Create a project- or user-level subagent. 409 `agent_already_exists`
   * when a same-name agent is already registered at the chosen level;
   * 422 `invalid_config` for validation failures.
   */
  async createWorkspaceAgent(
    req: DaemonCreateAgentRequest,
    clientId?: string,
  ): Promise<DaemonAgentMutationResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/agents`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/agents');
        }
        return (await res.json()) as DaemonAgentMutationResult;
      },
    );
  }

  async generateWorkspaceAgent(
    description: string,
    clientId?: string,
  ): Promise<DaemonGeneratedAgentContent> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/agents/generate`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({ description }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/agents/generate');
        }
        return (await res.json()) as DaemonGeneratedAgentContent;
      },
      MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  private async *generateContentEvents<T extends { type: string }>(
    path: string,
    label: string,
    body: Record<string, string>,
    opts: { signal?: AbortSignal; clientId?: string } | undefined,
    parse: (value: unknown) => T | undefined,
    requireTerminal: boolean,
  ): AsyncGenerator<T> {
    const res = await this.transport.fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: this.headers(
        {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        opts?.clientId,
      ),
      body: JSON.stringify(body),
      signal: opts?.signal,
    });
    if (!res.ok) throw await this.failOnError(res, label);
    if (!res.body) throw new Error('Generation response body is missing');
    let sawTerminal = false;
    for await (const event of parseSseStream(res.body, opts?.signal)) {
      const generationEvent = parse(event);
      if (!generationEvent) continue;
      sawTerminal =
        generationEvent.type === 'done' || generationEvent.type === 'error';
      yield generationEvent;
      if (requireTerminal && sawTerminal) return;
    }
    if (requireTerminal && !opts?.signal?.aborted && !sawTerminal) {
      throw new Error('Stream ended without terminal event');
    }
  }

  /** Explicit generation options require the workspace_generation_options feature. */
  async *generateWorkspaceContent(
    prompt: string,
    opts?: DaemonWorkspaceGenerationOptions,
  ): AsyncGenerator<DaemonWorkspaceGenerationEvent> {
    const { workspaceId, modelPolicy, reasoningEffort, signal } = opts ?? {};
    signal?.throwIfAborted();
    if (
      workspaceId !== undefined ||
      modelPolicy !== undefined ||
      reasoningEffort !== undefined
    ) {
      await this.requireCapability('workspace_generation_options');
      signal?.throwIfAborted();
    }
    yield* this.generateContentEvents(
      '/workspace/generate',
      'POST /workspace/generate',
      {
        prompt,
        ...(workspaceId !== undefined && { workspaceId }),
        ...(modelPolicy !== undefined && { modelPolicy }),
        ...(reasoningEffort !== undefined && { reasoningEffort }),
      },
      opts,
      parseSessionGenerationEvent,
      true,
    );
  }

  async getWorkspaceAgent(
    agentType: string,
    opts: { scope?: 'workspace' | 'global' } = {},
  ): Promise<DaemonWorkspaceAgentDetail> {
    const url = opts.scope
      ? `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}?scope=${urlEncode(opts.scope)}`
      : `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}`;
    return await this.fetchWithTimeout(
      url,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/agents/:agentType');
        }
        return (await res.json()) as DaemonWorkspaceAgentDetail;
      },
    );
  }

  /**
   * Update a project- or user-level subagent definition. Built-in /
   * extension / session-level agents are read-only and return 403
   * `agent_readonly`; missing agents return 404 `agent_not_found`.
   *
   * Optional `scope` mirrors the delete helper: when a project agent
   * shadows a user-level agent of the same name, pass
   * `{ scope: 'global' }` to update the user-level definition
   * specifically. Without the scope the daemon resolves through the
   * default precedence (project > user) and updates the project entry.
   */
  async updateWorkspaceAgent(
    agentType: string,
    req: DaemonUpdateAgentRequest,
    opts: { scope?: 'workspace' | 'global' } = {},
    clientId?: string,
  ): Promise<DaemonAgentMutationResult> {
    const url = opts.scope
      ? `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}?scope=${urlEncode(opts.scope)}`
      : `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}`;
    return await this.fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/agents/:agentType',
          );
        }
        return (await res.json()) as DaemonAgentMutationResult;
      },
    );
  }

  /**
   * Delete a project- or user-level subagent definition. Optional
   * `scope` query narrows deletion to one level when the same name
   * exists at both. Idempotent for SDK callers — both 204 (deleted)
   * and 404 (already gone) resolve successfully.
   */
  async deleteWorkspaceAgent(
    agentType: string,
    opts: { scope?: 'workspace' | 'global' } = {},
    clientId?: string,
  ): Promise<void> {
    const url = opts.scope
      ? `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}?scope=${urlEncode(opts.scope)}`
      : `${this.baseUrl}/workspace/agents/${urlEncode(agentType)}`;
    return await this.fetchWithTimeout(
      url,
      {
        method: 'DELETE',
        headers: this.headers({}, clientId),
      },
      async (res) => {
        if (res.status === 204) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body */
          }
          return;
        }
        // Treat as idempotent ONLY when the daemon explicitly says
        // `agent_not_found`. A bare 404 (e.g. an HTTP proxy returning
        // a generic page, an older daemon that doesn't know the
        // route, a misrouted load balancer) would otherwise be
        // silently swallowed and the SDK caller would believe the
        // agent was deleted when the request never reached a route
        // that understands workspace agents. Failing on non-
        // structured 404s makes routing errors visible.
        if (res.status === 404) {
          const err = await this.failOnError(
            res,
            'DELETE /workspace/agents/:agentType',
          );
          const body = err.body as { code?: unknown } | undefined;
          if (body && body.code === 'agent_not_found') return;
          throw err;
        }
        throw await this.failOnError(
          res,
          'DELETE /workspace/agents/:agentType',
        );
      },
    );
  }

  async workspaceEnv(): Promise<DaemonWorkspaceEnvStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/env`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'GET /workspace/env');
        return (await res.json()) as DaemonWorkspaceEnvStatus;
      },
    );
  }

  async workspacePreflight(): Promise<DaemonWorkspacePreflightStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/preflight`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/preflight');
        }
        return (await res.json()) as DaemonWorkspacePreflightStatus;
      },
    );
  }

  async workspaceTools(): Promise<DaemonWorkspaceToolsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/tools`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/tools');
        }
        return (await res.json()) as DaemonWorkspaceToolsStatus;
      },
    );
  }

  // -- Sessions ----------------------------------------------------------

  async getStandaloneSessionOptions(): Promise<DaemonStandaloneSessionOptions> {
    await this.requireCapability(STANDALONE_SESSION_OPTIONS_CAPABILITY);
    const route = 'GET /standalone/session-options';
    const response = await this.jsonRequest<unknown>(
      '/standalone/session-options',
      route,
      { mode: 'rest' },
    );
    return parseStandaloneSessionOptions(response, route);
  }

  async createStandaloneSession(
    options: CreateStandaloneSessionOptions = {},
  ): Promise<DaemonStandaloneSession> {
    validateStartupConfigRequest(options);
    await this.requireCapability(STANDALONE_SESSIONS_CAPABILITY);
    if (options.startupConfig !== undefined) {
      await this.requireCapability('session_startup_config');
    }
    const { sessionId: requestedSessionId, ...request } = options;
    const sessionId = (
      requestedSessionId ?? createDaemonRequestId()
    ).toLowerCase();
    let session: DaemonStandaloneSession;
    try {
      const response = await this.jsonRequest<unknown>(
        '/standalone/sessions',
        'POST /standalone/sessions',
        {
          method: 'POST',
          body: { sessionId, ...request },
          mode: 'rest',
        },
      );
      session = parseStandaloneSession(
        response,
        'POST /standalone/sessions',
        sessionId,
      );
    } catch (error) {
      if (
        error instanceof DaemonHttpError &&
        !isStandaloneCreationOutcomeUnknown(error)
      ) {
        throw error;
      }
      const recovery = await this.recoverStandaloneCreation(sessionId);
      throw new DaemonStandaloneCreationOutcomeUnknownError(
        sessionId,
        recovery,
        error,
      );
    }
    assertStartupConfigApplied(session, options.startupConfig);
    return session;
  }

  async listStandaloneSessions(
    options: DaemonStandaloneSessionListOptions = {},
  ): Promise<DaemonStandaloneSessionSummary[]> {
    return (await this.listStandaloneSessionsPage(options)).sessions;
  }

  async listStandaloneSessionsPage(
    options: DaemonStandaloneSessionListOptions = {},
    opts: { signal?: AbortSignal } = {},
  ): Promise<DaemonStandaloneSessionListPage> {
    if (options?.sortBy !== undefined)
      await this.requireCapability(sessionSortCapability(options.sortBy));
    const query = new URLSearchParams();
    if (options?.sortBy !== undefined) query.set('sortBy', options.sortBy);
    if (options.cursor !== undefined) query.set('cursor', options.cursor);
    if (options.pageSize !== undefined) {
      query.set('size', String(options.pageSize));
    }
    if (options.archiveState !== undefined) {
      query.set('archiveState', options.archiveState);
    }
    const queryString = query.toString();
    const suffix = queryString ? `?${queryString}` : '';
    return await this.standaloneJsonRequest(
      `/standalone/sessions${suffix}`,
      'GET /standalone/sessions',
      parseStandaloneListPage,
      {
        conditionalGet: true,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    );
  }

  async getStandaloneSession(
    sessionId: string,
  ): Promise<DaemonStandaloneSessionLookup> {
    await this.requireCapability(STANDALONE_SESSIONS_CAPABILITY);
    return await this.getStandaloneSessionUnchecked(sessionId.toLowerCase());
  }

  async loadStandaloneSession(
    sessionId: string,
    request: RestoreStandaloneSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredStandaloneSession> {
    return await this.restoreStandaloneSession(
      'load',
      sessionId,
      request,
      clientId,
    );
  }

  async resumeStandaloneSession(
    sessionId: string,
    request: RestoreStandaloneSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredStandaloneSession> {
    return await this.restoreStandaloneSession(
      'resume',
      sessionId,
      request,
      clientId,
    );
  }

  async repairStandaloneSessionDirectory(
    sessionId: string,
  ): Promise<DaemonStandaloneDirectoryResult> {
    const normalized = sessionId.toLowerCase();
    const route = 'POST /standalone/sessions/:id/repair-directory';
    return await this.standaloneJsonRequest(
      `/standalone/sessions/${urlEncode(normalized)}/repair-directory`,
      route,
      (response) => parseStandaloneDirectoryResult(response, route, normalized),
      { method: 'POST', body: {} },
    );
  }

  async renameStandaloneSession(
    sessionId: string,
    displayName: string,
    clientId?: string,
  ): Promise<DaemonStandaloneMetadataResult> {
    const normalized = sessionId.toLowerCase();
    const route = 'PATCH /standalone/sessions/:id/metadata';
    return await this.standaloneJsonRequest(
      `/standalone/sessions/${urlEncode(normalized)}/metadata`,
      route,
      (response) => parseStandaloneMetadataResult(response, route, normalized),
      {
        method: 'PATCH',
        body: { displayName },
        clientId,
      },
    );
  }

  async exportStandaloneSession(
    sessionId: string,
    options: { format?: DaemonSessionExportFormat } = {},
  ): Promise<DaemonSessionExportResult> {
    await this.requireCapability(STANDALONE_SESSIONS_CAPABILITY);
    return await this.sessionExportRequest(
      `/standalone/sessions/${urlEncode(sessionId.toLowerCase())}/export`,
      'GET /standalone/sessions/:id/export',
      options,
    );
  }

  async archiveStandaloneSessions(
    sessionIds: string[],
  ): Promise<DaemonArchiveStandaloneSessionsResult> {
    return await this.standaloneBatchRequest(
      'archive',
      sessionIds,
      parseArchiveStandaloneSessionsResult,
    );
  }

  async unarchiveStandaloneSessions(
    sessionIds: string[],
  ): Promise<DaemonUnarchiveStandaloneSessionsResult> {
    return await this.standaloneBatchRequest(
      'unarchive',
      sessionIds,
      parseUnarchiveStandaloneSessionsResult,
    );
  }

  async deleteStandaloneSessions(
    sessionIds: string[],
  ): Promise<DaemonDeleteStandaloneSessionsResult> {
    return await this.standaloneBatchRequest(
      'delete',
      sessionIds,
      parseDeleteStandaloneSessionsResult,
    );
  }

  private async standaloneJsonRequest<T>(
    path: string,
    route: string,
    parse: (value: unknown, route: string) => T,
    options: {
      method?: string;
      body?: unknown;
      clientId?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      conditionalGet?: boolean;
    } = {},
  ): Promise<T> {
    await this.requireCapability(STANDALONE_SESSIONS_CAPABILITY);
    return await this.jsonRequest<T>(path, route, {
      ...options,
      mode: 'rest',
      validate: (value) => parse(value, route),
    });
  }

  private async standaloneBatchRequest<T>(
    action: 'archive' | 'unarchive' | 'delete',
    sessionIds: string[],
    parse: (value: unknown, route: string) => T,
  ): Promise<T> {
    const route = `POST /standalone/sessions/${action}`;
    return await this.standaloneJsonRequest(
      `/standalone/sessions/${action}`,
      route,
      parse,
      {
        method: 'POST',
        body: {
          sessionIds: sessionIds.map((sessionId) => sessionId.toLowerCase()),
        },
      },
    );
  }

  private async restoreStandaloneSession(
    action: 'load' | 'resume',
    sessionId: string,
    request: RestoreStandaloneSessionRequest,
    clientId?: string,
  ): Promise<DaemonRestoredStandaloneSession> {
    const normalized = sessionId.toLowerCase();
    const route = `POST /standalone/sessions/:id/${action}`;
    const { timeoutMs, ...body } = request;
    return await this.standaloneJsonRequest(
      `/standalone/sessions/${urlEncode(normalized)}/${action}`,
      route,
      (response) => parseRestoredStandaloneSession(response, route, normalized),
      {
        method: 'POST',
        body,
        clientId,
        timeoutMs: this.resolveRestoreTimeoutMs(timeoutMs),
      },
    );
  }

  private async getStandaloneSessionUnchecked(
    sessionId: string,
  ): Promise<DaemonStandaloneSessionLookup> {
    const route = 'GET /standalone/sessions/:id';
    const response = await this.jsonRequest<unknown>(
      `/standalone/sessions/${urlEncode(sessionId)}`,
      route,
      { mode: 'rest' },
    );
    return parseStandaloneLookup(response, route, sessionId);
  }

  private async recoverStandaloneCreation(
    sessionId: string,
  ): Promise<DaemonStandaloneCreationRecovery> {
    try {
      const lookup = await this.getStandaloneSessionUnchecked(sessionId);
      return 'state' in lookup
        ? { state: 'creating', sessionId }
        : { state: 'existing', session: lookup };
    } catch (error) {
      return isStandaloneSessionNotFoundError(error)
        ? { state: 'absent', sessionId }
        : { state: 'unknown', sessionId, error };
    }
  }

  async createOrAttachSession(
    req: CreateSessionRequest,
    clientId?: string,
  ): Promise<DaemonSession> {
    validateStartupConfigRequest(req);
    if (req.startupConfig !== undefined) {
      await this.requireCapability('session_startup_config');
    }
    if (req.sessionId !== undefined && req.sessionId !== null) {
      await this.requireCapability('session_id_override');
    }
    if (req.sourceType !== undefined || req.sourceId !== undefined) {
      await this.requireCapability('session_source_metadata');
    }
    if (req.automaticMemory !== undefined) {
      await this.requireCapability('session_automatic_memory_opt_out');
    }
    // Omitting `cwd` lets the daemon fall back to its
    // primary workspace. JSON.stringify strips `undefined` values, so
    // `cwd: undefined` becomes "no `cwd` key" on the wire — and the
    // server then takes the documented fallback path.
    //
    // Send EVERY defined `workspaceCwd` value through as-is, including
    // the empty string. A truthy guard would silently swallow
    // `workspaceCwd: ""` (a likely client-side bug) and let the server
    // fall back instead of returning a clear 400 for the malformed
    // input. The SDK should be a transparent layer here: passing the
    // caller's value verbatim lets the server's validation surface
    // bugs that would otherwise hide as "wrong workspace bound".
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          cwd: req.workspaceCwd,
          ...(req.startupConfig !== undefined
            ? { startupConfig: req.startupConfig }
            : {}),
          ...(req.persistReasoningPreference === true
            ? { persistReasoningPreference: true }
            : {}),
          ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
          ...(req.modelServiceId ? { modelServiceId: req.modelServiceId } : {}),
          // `!== undefined` (not truthy) so a buggy caller passing
          // `sessionScope: '' | null` doesn't get the field silently
          // erased on the wire — let the daemon's `400
          // invalid_session_scope` surface the bug. Same shape the
          // bridge's own validation uses (`httpAcpBridge.ts:
          // spawnOrAttach`); SDK should be a transparent layer here.
          ...(req.sessionScope !== undefined
            ? { sessionScope: req.sessionScope }
            : {}),
          ...(req.approvalMode !== undefined
            ? { approvalMode: req.approvalMode }
            : {}),
          ...(req.planMode !== undefined ? { planMode: req.planMode } : {}),
          ...(req.automaticMemory !== undefined
            ? { automaticMemory: req.automaticMemory }
            : {}),
          ...(req.sourceType !== undefined
            ? { sourceType: req.sourceType }
            : {}),
          ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
          ...(req.displayName !== undefined
            ? { displayName: req.displayName }
            : {}),
          ...(req.titleSource !== undefined
            ? { titleSource: req.titleSource }
            : {}),
          ...(req.worktree !== undefined ? { worktree: req.worktree } : {}),
          ...(req.branch !== undefined ? { branch: req.branch } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, 'POST /session');
        const session = (await res.json()) as DaemonSession;
        assertStartupConfigApplied(session, req.startupConfig);
        if (
          typeof req.sessionId === 'string' &&
          session.sessionId !== req.sessionId.toLowerCase()
        ) {
          throw new DaemonSessionIdProtocolError(
            req.sessionId.toLowerCase(),
            session.sessionId,
          );
        }
        return session;
      },
      // Creating a session waits for the ACP child handshake: charging it to
      // the generic request deadline abandons a spawn the daemon still
      // completes. Floored, unlike a restore, whose budget an operator may
      // deliberately pin below the spawn cost.
      this.resolveSessionSpawnTimeoutMs(),
    );
  }

  /**
   * Enumerate the session catalog for a workspace. Used by session-picker UIs.
   * Returns an empty list (not 404) when the workspace has no sessions.
   */
  async listWorkspaceSessions(
    workspaceCwd: string,
    options?: {
      sortBy?: DaemonSessionListPageOptions['sortBy'];
      groupByParent?: boolean;
      pageSize?: number;
      archiveState?: DaemonSessionArchiveState;
      parentSessionId?: string;
      sourceType?: string;
      sourceId?: string;
    },
  ): Promise<DaemonSessionSummary[]> {
    const page = await this.listWorkspaceSessionsPage(workspaceCwd, options);
    return page.sessions;
  }

  async listWorkspaceSessionsPage(
    workspaceCwd: string,
    options?: DaemonSessionListPageOptions,
    opts: { signal?: AbortSignal } = {},
  ): Promise<DaemonSessionListPage> {
    if (options?.sortBy !== undefined)
      await this.requireCapability(sessionSortCapability(options.sortBy));
    if (options?.groupByParent)
      await this.requireCapability('session_parent_activity_sort');
    if (options?.sourceType !== undefined || options?.sourceId !== undefined) {
      await this.requireCapability('session_source_metadata');
    }
    const suffix = sessionListPageSuffix(
      options,
      DEFAULT_SESSION_LIST_PAGE_SIZE,
    );
    const useQualifiedRoute =
      this.transport.type === 'rest' &&
      this.capabilitiesCache.capabilityFeatures?.features.has(
        'workspace_qualified_rest_core',
      ) === true &&
      // The plural route enforces workspace trust; untrusted (or unlisted)
      // workspaces keep the singular route's historical read semantics.
      this.capabilitiesCache.trustedWorkspaceCwds?.has(
        normalizeWorkspaceCwd(workspaceCwd),
      ) === true;
    // ACP session/list cannot express live-only or custom ordering.
    return await this.jsonRequest<DaemonSessionListPage>(
      useQualifiedRoute
        ? `/workspaces/${urlEncode(workspaceCwd)}/sessions${suffix}`
        : `/workspace/${urlEncode(workspaceCwd)}/sessions${suffix}`,
      useQualifiedRoute
        ? 'GET /workspaces/:workspace/sessions'
        : 'GET /workspace/sessions',
      {
        ...(options?.liveOnly ||
        options?.groupByParent ||
        options?.sortBy !== undefined
          ? { mode: 'rest' as const }
          : {}),
        conditionalGet: true,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    );
  }

  /**
   * Read independent workspace pages in one native REST request. Callers
   * pre-flight `session_catalog_batch` once and use qualified session lists
   * on older daemons. Continue each workspace with its own returned cursor;
   * default batch cursors differ from legacy numeric list cursors.
   */
  async listSessionsCatalog(
    request: DaemonSessionCatalogRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DaemonSessionCatalogResult> {
    if (request.options?.sortBy !== undefined)
      await this.requireCapability(
        sessionSortCapability(request.options.sortBy),
      );
    if (request.options?.groupByParent)
      await this.requireCapability('session_parent_activity_sort');
    const { pageSize, ...options } = request.options ?? {};
    return await this.jsonRequest<DaemonSessionCatalogResult>(
      '/sessions/catalog',
      'POST /sessions/catalog',
      {
        method: 'POST',
        body: {
          ...request,
          options:
            request.options === undefined
              ? undefined
              : { ...options, size: pageSize },
        },
        mode: 'rest',
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      },
    );
  }

  /**
   * Search persisted user/assistant messages via the trust-checked workspace
   * route. Returns one summary and snippet per session, most recently modified
   * first. Older daemons without the workspace-qualified route return 404.
   */
  async searchWorkspaceSessions(
    workspaceCwd: string,
    queryText: string,
    options: DaemonSessionSearchOptions = {},
  ): Promise<DaemonSessionSearchResult> {
    const query = new URLSearchParams({ q: queryText });
    if (options.maxResults !== undefined) {
      query.set('maxResults', String(options.maxResults));
    }
    return await this.jsonRequest<DaemonSessionSearchResult>(
      `/workspaces/${urlEncode(workspaceCwd)}/sessions/search?${query.toString()}`,
      'GET /workspaces/:workspace/sessions/search',
      { ...(options.signal ? { signal: options.signal } : {}) },
    );
  }

  /**
   * Cross-workspace session search over one streaming connection
   * (`POST /sessions/search/stream`). The daemon matches session metadata
   * server-side first, then scans transcript content with bounded concurrency,
   * emitting hits and progress as they arrive. Callers pre-flight
   * `session_search_stream` once and fall back to per-workspace pagination plus
   * `searchWorkspaceSessions` on older daemons.
   *
   * Aborting `signal` closes the connection, which is what makes the daemon
   * kill its in-flight native helpers.
   */
  async *searchSessionsStream(
    request: DaemonSessionSearchStreamRequest,
    opts: { signal?: AbortSignal; clientId?: string } = {},
  ): AsyncGenerator<DaemonSessionSearchStreamEvent> {
    const label = 'POST /sessions/search/stream';
    const res = await this._fetch(`${this.baseUrl}/sessions/search/stream`, {
      method: 'POST',
      headers: this.headers(
        { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        opts.clientId,
      ),
      body: JSON.stringify(request),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) throw await this.failOnError(res, label);
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      void discardResponseBody(res);
      throw new SseFramingError(
        `${label}: expected text/event-stream response, got ${res.headers.get('content-type') ?? '(missing)'}`,
      );
    }
    if (!res.body) {
      throw new SseFramingError(`${label}: response body is missing`);
    }
    for await (const frame of parseNamedSseStream(res.body, opts.signal)) {
      const event = parseSessionSearchStreamEvent(frame.event, frame.data);
      if (event) yield event;
    }
  }

  /**
   * Read the memory-only live-state snapshot for a workspace via
   * `GET /workspaces/:workspace/sessions/live-state`: the complete set of
   * live sessions with volatile state plus the in-memory catalog version
   * equality token. Always uses native REST transport (never the pluggable
   * ACP transport).
   *
   * This method deliberately does not pre-flight
   * `requireCapability('workspace_session_live_state')` — a capability
   * probe on every poll would double request volume. Consumers preflight
   * the capability once from their already-loaded capabilities and fall
   * back to the full session catalog when it is absent.
   */
  getWorkspaceSessionLiveState(
    workspaceCwd: string,
    opts: { clientId?: string; timeoutMs?: number } = {},
  ): Promise<DaemonWorkspaceSessionLiveState> {
    return this.workspaceByCwd(workspaceCwd).getSessionLiveState(opts);
  }

  /**
   * Read complete memory-only snapshots for selected workspaces in one native
   * REST request. Callers pre-flight `workspace_session_live_state_batch` once
   * and use the single-workspace route on older daemons.
   */
  getSessionsLiveState(
    request: DaemonSessionLiveStateBatchRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DaemonSessionLiveStateBatchResult> {
    return this.jsonRequest<DaemonSessionLiveStateBatchResult>(
      '/sessions/live-state',
      'POST /sessions/live-state',
      {
        method: 'POST',
        body: request,
        mode: 'rest',
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      },
    );
  }

  /** Deadline for the whole recovery batch. Explicit per-request/global values
   * win. Otherwise each member gets the restore budget, capped by the platform
   * timer limit; zero means no deadline.
   */
  private resolveRestartRecoveryTimeoutMs(
    perRequestTimeoutMs: number | undefined,
    memberCount: number,
  ): number {
    if (perRequestTimeoutMs !== undefined || this.hasExplicitFetchTimeout) {
      return this.resolveRestoreTimeoutMs(perRequestTimeoutMs);
    }
    const perMember = this.resolveRestoreTimeoutMs(undefined);
    if (perMember === 0) return 0;
    const deadline = perMember * Math.max(1, memberCount);
    return Math.min(MAX_TIMER_DELAY_MS, deadline);
  }

  /**
   * List sessions whose recovery classification is interrupted (an
   * undismissed prompt is still in_flight and unsuperseded, or no such
   * in_flight remains and the newest undismissed terminal is a lifecycle
   * interruption), via `POST /sessions/recovery`. Read-only: no session is
   * loaded and the response carries no prompt content. Requires a daemon new
   * enough to serve the route.
   */
  getRestartRecoveries(
    request: DaemonRestartRecoveryBatchRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DaemonRestartRecoveryBatchResult> {
    return this.jsonRequest<DaemonRestartRecoveryBatchResult>(
      '/sessions/recovery',
      'POST /sessions/recovery',
      {
        method: 'POST',
        body: request,
        mode: 'rest',
        signal: opts?.signal,
        timeoutMs: this.resolveRestartRecoveryTimeoutMs(
          opts?.timeoutMs,
          request.workspaces.length,
        ),
      },
    );
  }

  /**
   * Continue selected restart-interrupted sessions via
   * `POST /sessions/recovery/continue`. The daemon serializes the batch,
   * loads each session when needed, and returns one result per session.
   */
  continueRestartRecoveries(
    request: DaemonRestartRecoveryContinueRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DaemonRestartRecoveryContinueBatchResult> {
    return this.jsonRequest<DaemonRestartRecoveryContinueBatchResult>(
      '/sessions/recovery/continue',
      'POST /sessions/recovery/continue',
      {
        method: 'POST',
        body: request,
        mode: 'rest',
        signal: opts?.signal,
        timeoutMs: this.resolveRestartRecoveryTimeoutMs(
          opts?.timeoutMs,
          request.sessions.length,
        ),
      },
    );
  }

  /**
   * Persist dismissal of selected restart-recovery entries via
   * `POST /sessions/recovery/dismiss` without loading or continuing them.
   * Requires `restart_recovery_dismiss` in daemon capabilities.
   */
  dismissRestartRecoveries(
    request: DaemonRestartRecoveryDismissRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DaemonRestartRecoveryDismissBatchResult> {
    return this.jsonRequest<DaemonRestartRecoveryDismissBatchResult>(
      '/sessions/recovery/dismiss',
      'POST /sessions/recovery/dismiss',
      {
        method: 'POST',
        body: request,
        mode: 'rest',
        signal: opts?.signal,
        timeoutMs: this.resolveRestartRecoveryTimeoutMs(
          opts?.timeoutMs,
          request.sessions.length,
        ),
      },
    );
  }

  async listSessionGroups(
    workspaceCwd: string,
  ): Promise<DaemonSessionGroupCatalog> {
    return await this.jsonRequest<DaemonSessionGroupCatalog>(
      `/workspace/${urlEncode(workspaceCwd)}/session-groups`,
      'GET /workspace/session-groups',
    );
  }

  async createSessionGroup(
    workspaceCwd: string,
    input: DaemonSessionGroupInput,
  ): Promise<DaemonSessionGroup> {
    const body = await this.jsonRequest<{ group: DaemonSessionGroup }>(
      `/workspace/${urlEncode(workspaceCwd)}/session-groups`,
      'POST /workspace/session-groups',
      { method: 'POST', body: input },
    );
    return body.group;
  }

  async updateSessionGroup(
    workspaceCwd: string,
    groupId: string,
    update: DaemonSessionGroupUpdate,
  ): Promise<DaemonSessionGroup> {
    const body = await this.jsonRequest<{ group: DaemonSessionGroup }>(
      `/workspace/${urlEncode(workspaceCwd)}/session-groups/${urlEncode(groupId)}`,
      'PATCH /workspace/session-groups/:groupId',
      { method: 'PATCH', body: update },
    );
    return body.group;
  }

  async deleteSessionGroup(
    workspaceCwd: string,
    groupId: string,
  ): Promise<{ deleted: boolean }> {
    return await this.jsonRequest<{ deleted: boolean }>(
      `/workspace/${urlEncode(workspaceCwd)}/session-groups/${urlEncode(groupId)}`,
      'DELETE /workspace/session-groups/:groupId',
      { method: 'DELETE' },
    );
  }

  async updateSessionOrganization(
    sessionId: string,
    update: DaemonSessionOrganizationUpdate,
    clientId?: string,
  ): Promise<DaemonSessionOrganizationResult> {
    return await this.jsonRequest<DaemonSessionOrganizationResult>(
      `/session/${urlEncode(sessionId)}/organization`,
      'PATCH /session/:id/organization',
      { method: 'PATCH', body: update, clientId },
    );
  }

  async loadSession(
    sessionId: string,
    req: RestoreSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredSession> {
    return this.restoreSession('load', sessionId, req, clientId);
  }

  async exportSession(
    sessionId: string,
    opts: {
      format?: DaemonSessionExportFormat;
      clientId?: string;
    } = {},
  ): Promise<DaemonSessionExportResult> {
    return await this.sessionExportRequest(
      `/session/${urlEncode(sessionId)}/export`,
      'GET /session/:id/export',
      opts,
    );
  }

  async getSessionTranscriptPage(
    sessionId: string,
    opts: DaemonSessionTranscriptPageOptions = {},
  ): Promise<DaemonSessionTranscriptPage> {
    return await this.jsonRequest<DaemonSessionTranscriptPage>(
      `/session/${urlEncode(sessionId)}/transcript${transcriptPageSuffix(opts)}`,
      'GET /session/:id/transcript',
      {
        clientId: opts.clientId,
        mode: 'rest',
        conditionalGet: true,
      },
    );
  }

  async getSessionTurnHooksPage(
    sessionId: string,
    promptId: string,
    opts: DaemonSessionTurnHooksPageOptions = {},
  ): Promise<DaemonSessionTurnHooksPage> {
    return this.jsonRequest<DaemonSessionTurnHooksPage>(
      `/session/${urlEncode(sessionId)}/turns/${urlEncode(promptId)}/hooks${turnIndexPageSuffix(opts)}`,
      'GET /session/:id/turns/:promptId/hooks',
      { clientId: opts.clientId, mode: 'rest' },
    );
  }

  async getSessionTurnIndexPage(
    sessionId: string,
    opts: DaemonSessionTurnIndexPageOptions = {},
  ): Promise<DaemonSessionTurnIndexPage> {
    return await this.jsonRequest<DaemonSessionTurnIndexPage>(
      `/session/${urlEncode(sessionId)}/turn-index${turnIndexPageSuffix(opts)}`,
      'GET /session/:id/turn-index',
      { clientId: opts.clientId, mode: 'rest', conditionalGet: true },
    );
  }

  getSessionTurnChapterTitle(
    sessionId: string,
    chapter: DaemonSessionTurnChapterTitleRequest,
    clientId?: string,
  ): Promise<{ title: string | null }> {
    return this.jsonRequest(
      `/session/${urlEncode(sessionId)}/turn-chapter-title`,
      'POST /session/:id/turn-chapter-title',
      { method: 'POST', body: chapter, clientId, mode: 'rest' },
    );
  }

  addSessionTurnBookmark(id: string, turnId: string, clientId?: string) {
    return this.jsonRequest<DaemonSessionTurnBookmarksResult>(
      ...turnBookmarkRequest('PUT', id, turnId, clientId),
    );
  }

  removeSessionTurnBookmark(id: string, turnId: string, clientId?: string) {
    return this.jsonRequest<DaemonSessionTurnBookmarksResult>(
      ...turnBookmarkRequest('DELETE', id, turnId, clientId),
    );
  }

  async resolveSubagentSession(
    sessionId: string,
    subagentRef: string,
    clientId?: string,
  ): Promise<DaemonSubagentSessionResolution> {
    return await this.jsonRequest<DaemonSubagentSessionResolution>(
      `/session/${urlEncode(sessionId)}/subagents/${urlEncode(subagentRef)}`,
      'GET /session/:id/subagents/:subagentRef',
      { clientId, mode: 'rest' },
    );
  }

  async cancelSubagentSession(
    sessionId: string,
    subagentRef: string,
    clientId?: string,
  ): Promise<{ cancelled: boolean }> {
    return await this.jsonRequest<{ cancelled: boolean }>(
      `/session/${urlEncode(sessionId)}/subagents/${urlEncode(subagentRef)}/cancel`,
      'POST /session/:id/subagents/:subagentRef/cancel',
      { clientId, mode: 'rest', method: 'POST' },
    );
  }

  /** Admit an interrupted turn without adding a user message. */
  async continueSession(
    sessionId: string,
    opts: {
      clientId?: string;
      signal?: AbortSignal;
      confirmCancellation?: string;
    } = {},
  ): Promise<DaemonContinueSessionResult> {
    opts.signal?.throwIfAborted();
    return await this.jsonRequest<DaemonContinueSessionResult>(
      `/session/${urlEncode(sessionId)}/continue`,
      'POST /session/:id/continue',
      {
        method: 'POST',
        ...(typeof opts.confirmCancellation === 'string'
          ? { body: { confirmCancellation: opts.confirmCancellation } }
          : {}),
        clientId: opts.clientId,
        signal: opts.signal,
        mode: 'rest',
      },
    );
  }

  async resumeSession(
    sessionId: string,
    req: ResumeSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredSession> {
    return this.restoreSession('resume', sessionId, req, clientId);
  }

  compactSession(
    id: string,
    opts?: Compact.DaemonSessionCompactOptions,
  ): Promise<Compact.DaemonSessionCompactResult> {
    return this.jsonRequest(...Compact.buildSessionCompactRequest(id, opts));
  }

  /**
   * Transfer a worktree session's checkout ownership to a fresh replacement
   * session (`POST /session/:id/worktree-reset`, capability
   * `session_worktree_reset_v1`). Resolves 200 with the replacement
   * session's create-shape response. The route accepts an optional
   * `X-Qwen-Client-Id` client-id hint; the hint is not registered itself. A
   * fresh transfer always mints an owner-style `clientId` for the replacement
   * and returns that minted id in the body (an idempotent resume of a
   * committed transfer returns none). Pass a `qwen-channel-worker:<pid>` hint
   * to mark the minted registration with the channel-worker role, and set
   * `sourceType: "channel"` in `req` as well — source metadata is not
   * inherited from the superseded session — for the replacement to be treated
   * as a channel session and qualify for worker-only capacity eviction and
   * idle-TTL reaping. The minted registration is not an
   * attachment (the replacement's attach count is unaffected), but it holds
   * immediate idle cleanup off: detach the response's minted `clientId` if
   * you do not keep using it (detaching the hint is a no-op). A channel
   * replacement may still be reclaimed at the idle TTL even with its pump
   * attached. Typed 409 bodies carry the reset
   * taxonomy: `worktree_reset_unsupported` (not a worktree session),
   * `worktree_reset_active` (a session involved is busy), and
   * `worktree_reset_invalid_state` (corrupt or ambiguous ownership state; a
   * partial transfer this request started is rolled back, while a
   * pre-existing interrupted state is left untouched for operator repair).
   * A crashed transfer whose sidecar links agree is self-healed here: a
   * pre-commit one (the marker still names this session, or is absent while
   * the replacement is dormant) is rolled back and re-run in the same
   * request, and a committed one (the marker names the replacement) is
   * finished idempotently. Every other interrupted shape — disagreeing links,
   * an invalid marker, a marker naming a third session, a replacement still
   * live with no marker — is reported as `worktree_reset_invalid_state` (or
   * `worktree_reset_active` when the committed replacement is busy) and left
   * untouched: a retry re-reads the same state and returns the same 409, so
   * it does not converge and needs operator repair rather than a retry loop.
   * `worktree_reset_interrupted`, `worktree_session_superseded`, and
   * `worktree_marker_missing` belong to the restore surface (`loadSession` /
   * `resumeSession`) instead; for `worktree_reset_interrupted` — the
   * agreeing-links shape — retrying this reset against the superseded session
   * is the repair.
   */
  async resetWorktreeSession(
    sessionId: string,
    req: WorktreeResetSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSession> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/worktree-reset`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          ...(req.workspaceCwd !== undefined ? { cwd: req.workspaceCwd } : {}),
          ...(req.modelServiceId !== undefined
            ? { modelServiceId: req.modelServiceId }
            : {}),
          ...(req.approvalMode !== undefined
            ? { approvalMode: req.approvalMode }
            : {}),
          ...(req.sourceType !== undefined
            ? { sourceType: req.sourceType }
            : {}),
          ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/worktree-reset');
        }
        return (await res.json()) as DaemonSession;
      },
      this.resolveSessionSpawnTimeoutMs(),
    );
  }

  /**
   * Reconstruct a registered worktree from its managed snapshot. The server
   * owns archive selection; callers provide the owning workspace, never a
   * raw archive path or restore target. Secondary workspaces require cwd.
   */
  async restoreWorktreeSession(
    sessionId: string,
    req: RestoreWorktreeSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredSession> {
    const timeoutMs = this.resolveRestoreTimeoutMs(req.timeoutMs);
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/worktree-restore`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          ...(req.workspaceCwd !== undefined ? { cwd: req.workspaceCwd } : {}),
          ...(req.approvalMode !== undefined
            ? { approvalMode: req.approvalMode }
            : {}),
          ...(req.historyPageSize !== undefined
            ? { historyPageSize: req.historyPageSize }
            : {}),
          ...(req.compactedReplayMode !== undefined
            ? { compactedReplayMode: req.compactedReplayMode }
            : {}),
          ...(req.liveReplayMode !== undefined
            ? { liveReplayMode: req.liveReplayMode }
            : {}),
          ...(req.sourceType !== undefined
            ? { sourceType: req.sourceType }
            : {}),
          ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
        }),
        signal: req.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /session/:id/worktree-restore',
          );
        }
        return (await res.json()) as DaemonRestoredSession;
      },
      timeoutMs,
    );
  }

  /**
   * Turn a detached managed worktree into a named branch at its current HEAD
   * ("Create branch here", `POST /session/:id/worktree-branch`, capability
   * `session_worktree_branch_v1`). The session, checkout, and marker owner
   * stay; only the branch metadata changes. Typed 409 bodies:
   * `worktree_branch_unsupported` (not a managed worktree session),
   * `worktree_already_branched` (the worktree already has a branch), and
   * `branch_already_exists` (the requested name is taken).
   */
  async createWorktreeBranch(
    sessionId: string,
    name: string,
    req: { workspaceCwd?: string } = {},
  ): Promise<DaemonWorktreeBranchResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/worktree-branch`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name,
          ...(req.workspaceCwd !== undefined ? { cwd: req.workspaceCwd } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /session/:id/worktree-branch',
          );
        }
        return (await res.json()) as DaemonWorktreeBranchResult;
      },
      this.resolveSessionSpawnTimeoutMs(),
    );
  }

  /**
   * Move the same session between its managed worktree and the local
   * checkout, carrying the work ("Hand off",
   * `POST /session/:id/worktree-handoff`, capability
   * `session_worktree_handoff_v1`). `to: 'local'` checks the worktree's
   * branch out in the local checkout (creating one first for a detached
   * worktree with commits; `name` overrides the auto-name) and applies its
   * tracked dirty changes; the local checkout must be clean
   * (`local_checkout_dirty`). `to: 'worktree'` creates a detached managed
   * worktree from the session's current checkout with its dirty state.
   * Refuses while a prompt is active.
   */
  async handoffWorktreeSession(
    sessionId: string,
    to: 'local' | 'worktree',
    req: { name?: string; workspaceCwd?: string } = {},
  ): Promise<DaemonWorktreeHandoffResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/worktree-handoff`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          to,
          ...(req.name !== undefined ? { name: req.name } : {}),
          ...(req.workspaceCwd !== undefined ? { cwd: req.workspaceCwd } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /session/:id/worktree-handoff',
          );
        }
        return (await res.json()) as DaemonWorktreeHandoffResult;
      },
      this.resolveSessionSpawnTimeoutMs(),
    );
  }

  /**
   * Move an idle session into another registered workspace
   * (`POST /session/:id/move`, capability `session_move_v1`; worktree-bound
   * sessions also require `session_move_worktree_v1`). `workspaceCwd` names
   * the source workspace of a persisted session, as for `loadSession`.
   * When descendants move with the session, `movedSessionIds` lists all moved
   * IDs, including the requested session. Older daemons move only that session.
   * Live sessions are closed before moving and can then be loaded in
   * `targetCwd`. Worktree migrations may return `worktree`, `worktreeOutcome`
   * (`migrated`, `detached_cleaned_source`, `detached_kept_source`, or
   * `detached_missing_source`), and `preservedWorktreePath` when a dirty,
   * locked, or protected source checkout was kept. Refuses a busy session
   * (`session_busy`), archived/managed/channel/scheduled-task sessions, and
   * worktree-bound sessions on daemons without `session_move_worktree_v1`,
   * with an unreadable worktree binding, a missing registered branch, or a
   * target worktree creation failure (`session_move_unsupported`, including
   * reason `worktree`), plus worktree
   * conflicts or occupied checkouts (`session_move_conflict` with reason
   * `worktree_conflict` or `worktree_occupied`).
   */
  async moveSession(
    sessionId: string,
    req: { targetCwd: string; workspaceCwd?: string },
  ): Promise<DaemonSessionMoveResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/move`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          targetCwd: req.targetCwd,
          ...(req.workspaceCwd !== undefined ? { cwd: req.workspaceCwd } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/move');
        }
        return (await res.json()) as DaemonSessionMoveResult;
      },
      this.resolveSessionSpawnTimeoutMs(),
      'rest',
    );
  }

  async branchSession(
    sessionId: string,
    req: WorktreeBranchSessionRequest,
    clientId?: string,
  ): Promise<DaemonBranchedSession>;
  async branchSession(
    sessionId: string,
    req: HistoricalBranchSessionRequest,
    clientId?: string,
  ): Promise<DaemonPersistedBranchedSession>;
  async branchSession(
    sessionId: string,
    req?: BranchSessionRequest,
    clientId?: string,
  ): Promise<DaemonBranchedSession>;
  async branchSession(
    sessionId: string,
    req: DaemonBranchSessionRequest,
    clientId?: string,
  ): Promise<DaemonBranchSessionResult>;
  async branchSession(
    sessionId: string,
    req: DaemonBranchSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonBranchSessionResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/branch`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          name: req.name,
          ...('atRecordId' in req ? { atRecordId: req.atRecordId } : {}),
          ...('worktree' in req && req.worktree !== undefined
            ? { worktree: req.worktree }
            : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/branch');
        }
        return (await res.json()) as DaemonBranchSessionResult;
      },
      120_000,
    );
  }

  async createSideTaskSession(
    sessionId: string,
    req: SideTaskSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSideTaskSession> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/side-task`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          ...(req.name !== undefined ? { name: req.name } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/side-task');
        }
        return (await res.json()) as DaemonSideTaskSession;
      },
    );
  }

  async forkSession(
    sessionId: string,
    req: ForkSessionRequest,
    clientId?: string,
  ): Promise<DaemonForkSessionResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/fork`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({ directive: req.directive }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/fork');
        }
        return (await res.json()) as DaemonForkSessionResult;
      },
    );
  }

  /**
   * Send a prompt from `sessionId` to another session: a new one, in its own
   * workspace or another registered one, or any other active session there.
   * The target reports back to `sessionId` when its turn finishes.
   */
  async sendToSubSession(
    sessionId: string,
    req: SendToSubSessionRequest,
    clientId?: string,
  ): Promise<DaemonSubSessionSendResult> {
    const { prompt, daemon, workspace, targetSessionId } = req;
    if (daemon !== undefined) {
      if (typeof daemon !== 'string' || !daemon.trim()) {
        throw new TypeError('daemon must be a non-empty link name');
      }
      if (typeof workspace !== 'string' || !workspace.trim()) {
        throw new TypeError('A linked send requires a workspace');
      }
      await this.requireCapability('session_sub_session_send_daemon');
    }
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/sub-sessions`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({ prompt, daemon, workspace, targetSessionId }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/sub-sessions');
        }
        return (await res.json()) as DaemonSubSessionSendResult;
      },
      // The daemon may spawn or restore the session before answering.
      this.resolveSessionSpawnTimeoutMs(),
    );
  }

  async sessionContext(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionContextStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/context`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/context');
        }
        return (await res.json()) as DaemonSessionContextStatus;
      },
    );
  }

  /**
   * Read one live session's runtime status and optional persisted
   * summary metadata.
   */
  async sessionStatus(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionSummary> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/status`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/status');
        }
        return (await res.json()) as DaemonSessionSummary;
      },
    );
  }

  async sessionContextUsage(
    sessionId: string,
    opts: { detail?: boolean } = {},
    clientId?: string,
  ): Promise<DaemonSessionContextUsageStatus> {
    const params = new URLSearchParams();
    if (opts.detail === true) params.set('detail', 'true');
    const query = params.toString();
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/context-usage${
        query ? `?${query}` : ''
      }`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/context-usage');
        }
        return (await res.json()) as DaemonSessionContextUsageStatus;
      },
    );
  }

  async sessionSupportedCommands(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionSupportedCommandsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/supported-commands`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/supported-commands',
          );
        }
        return (await res.json()) as DaemonSessionSupportedCommandsStatus;
      },
    );
  }

  async sessionTasks(
    sessionId: string,
    clientId?: string,
    opts: DaemonSessionTasksOptions = {},
  ): Promise<DaemonSessionTasksStatus> {
    return await this.jsonRequest<DaemonSessionTasksStatus>(
      `/session/${urlEncode(sessionId)}/tasks${sessionTasksSuffix(opts)}`,
      'GET /session/:id/tasks',
      { clientId, conditionalGet: true },
    );
  }

  async sessionTaskRuntime(
    sessionId: string,
    taskId: string,
    clientId?: string,
    options?: DaemonSessionTaskRuntimeOptions,
  ): Promise<DaemonSessionTaskRuntimeStatus> {
    const query =
      options?.tailBytes !== undefined
        ? `?tailBytes=${encodeURIComponent(String(options.tailBytes))}`
        : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/tasks/${urlEncode(taskId)}/runtime${query}`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/tasks/:taskId/runtime',
          );
        }
        return (await res.json()) as DaemonSessionTaskRuntimeStatus;
      },
    );
  }

  async sessionAgents(
    sessionId: string,
    clientId?: string,
    signal?: AbortSignal,
  ): Promise<DaemonSessionAgentsStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/agents`,
      { headers: this.headers({}, clientId), signal },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/agents');
        }
        return (await res.json()) as DaemonSessionAgentsStatus;
      },
    );
  }

  async sessionAgentTrace(
    sessionId: string,
    opts: {
      rootAgentId?: string;
      clientId?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<DaemonAgentTrace> {
    const query = new URLSearchParams();
    if (opts.rootAgentId) {
      query.set('rootAgentId', opts.rootAgentId);
    }
    const suffix = query.size > 0 ? `?${query}` : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/agent-trace${suffix}`,
      { headers: this.headers({}, opts.clientId), signal: opts.signal },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/agent-trace');
        }
        return (await res.json()) as DaemonAgentTrace;
      },
    );
  }

  async sessionWorkflowTasks(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionWorkflowTasksStatus> {
    return await this.jsonRequest<DaemonSessionWorkflowTasksStatus>(
      `/session/${urlEncode(sessionId)}/tasks?includeWorkflows=true`,
      'GET /session/:id/tasks',
      { clientId, conditionalGet: true },
    );
  }

  async sessionSavedWorkflow(
    sessionId: string,
    name: string,
    clientId?: string,
  ): Promise<DaemonSessionSavedWorkflowStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/saved-workflows/${urlEncode(name)}`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/saved-workflows/:name',
          );
        }
        return (await res.json()) as DaemonSessionSavedWorkflowStatus;
      },
    );
  }

  async sessionLspStatus(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionLspStatus> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/lsp`,
      { headers: this.headers({}, clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/lsp');
        }
        return (await res.json()) as DaemonSessionLspStatus;
      },
    );
  }

  async retryVideoDownload(
    sessionId: string,
    taskId: string,
    clientId?: string,
  ): Promise<{ retried: boolean }> {
    return this.sessionTaskMutation(
      sessionId,
      taskId,
      'retry-download',
      {},
      clientId,
    );
  }

  async sessionTaskCancel(
    sessionId: string,
    taskId: string,
    kind: DaemonSessionCancelableTaskKind,
    clientId?: string,
    source?: 'cron' | 'wakeup',
  ): Promise<{ cancelled: boolean }> {
    return await this.sessionTaskMutation<{ cancelled: boolean }>(
      sessionId,
      taskId,
      'cancel',
      { kind, ...(source ? { source } : {}) },
      clientId,
    );
  }

  /**
   * Control a workflow run, or start a new one. `taskId` is the run id for the
   * control actions, the definition name for `run-saved`, and the caller's own
   * start key for `run-script` — two concurrent starts under one key start one
   * run. `input` is read by the two start actions only.
   */
  async sessionWorkflowTaskAction(
    sessionId: string,
    taskId: string,
    action:
      | 'pause'
      | 'resume'
      | 'retry'
      | 'rerun'
      | 'delete-history'
      | 'run-saved'
      | 'run-script',
    clientId?: string,
    input?: DaemonWorkflowActionInput,
  ): Promise<{
    changed: boolean;
    status?: DaemonSessionWorkflowTaskStatus['status'];
    taskId?: string;
  }> {
    return await this.sessionTaskMutation<{
      changed: boolean;
      status?: DaemonSessionWorkflowTaskStatus['status'];
      taskId?: string;
    }>(
      sessionId,
      taskId,
      'workflow-action',
      {
        action,
        // Sent only when supplied, so a control action's body is what it was
        // before start input existed.
        ...(input?.args !== undefined ? { args: input.args } : {}),
        ...(input?.sourceRef !== undefined
          ? { sourceRef: input.sourceRef }
          : {}),
        ...(input?.script !== undefined ? { script: input.script } : {}),
      },
      clientId,
    );
  }

  private async sessionTaskMutation<T>(
    sessionId: string,
    taskId: string,
    route: 'cancel' | 'workflow-action' | 'retry-download',
    body: object,
    clientId?: string,
  ): Promise<T> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/tasks/${urlEncode(taskId)}/${route}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(body),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            `POST /session/:id/tasks/:taskId/${route}`,
          );
        }
        return (await res.json()) as T;
      },
    );
  }

  sessionGoalClear(
    sessionId: string,
    clientId?: string,
  ): Promise<{ cleared: boolean; condition?: string }> {
    return this.jsonRequest<{ cleared: boolean; condition?: string }>(
      `/session/${urlEncode(sessionId)}/goal/clear`,
      'POST /session/:id/goal/clear',
      { method: 'POST', body: {}, clientId },
    );
  }

  sessionGoal(
    sessionId: string,
    clientId?: string,
  ): Promise<GoalStateResponse> {
    return this.jsonRequest<GoalStateResponse>(
      `/session/${urlEncode(sessionId)}/goal`,
      'GET /session/:id/goal',
      { clientId },
    );
  }

  sessionGoalStages(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionGoalStagesResponse> {
    return this.jsonRequest<DaemonSessionGoalStagesResponse>(
      `/session/${urlEncode(sessionId)}/goal-stages`,
      'GET /session/:id/goal-stages',
      { clientId },
    );
  }

  sessionTeam(
    sessionId: string,
    query?: DaemonSessionTeamQuery,
    clientId?: string,
  ): Promise<DaemonSessionTeamResponse> {
    const params = new URLSearchParams();
    if (query?.teamName) {
      params.set('teamName', query.teamName);
    }
    if (query?.createdAt !== undefined) {
      params.set('createdAt', String(query.createdAt));
    }
    const qs = params.toString();
    return this.jsonRequest<DaemonSessionTeamResponse>(
      `/session/${urlEncode(sessionId)}/team${qs ? `?${qs}` : ''}`,
      'GET /session/:id/team',
      { clientId },
    );
  }

  private readonly swarmRequests = makeSessionSwarmRequests(
    this.jsonRequest.bind(this),
    async (path, label, opts) => {
      const res = await this._fetch(this.baseUrl + path, {
        headers: this.headers({ Accept: 'text/event-stream' }, opts.clientId),
        signal: opts.signal,
      });
      if (!res.ok) throw await this.failOnError(res, label);
      return res;
    },
  );
  readonly sessionSwarm = this.swarmRequests.sessionSwarm;
  readonly activateSessionSwarm = this.swarmRequests.activateSessionSwarm;
  readonly stopSessionSwarm = this.swarmRequests.stopSessionSwarm;
  readonly postSessionSwarmMessage = this.swarmRequests.postSessionSwarmMessage;
  readonly sendSessionSwarmDirectMessage =
    this.swarmRequests.sendSessionSwarmDirectMessage;
  readonly sessionSwarmEvents = this.swarmRequests.sessionSwarmEvents;

  acknowledgeSessionGoalStage(
    sessionId: string,
    request: DaemonSessionGoalStageAckRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionGoalStagesResponse> {
    return this.jsonRequest<DaemonSessionGoalStagesResponse>(
      `/session/${urlEncode(sessionId)}/goal-stages/ack`,
      'POST /session/:id/goal-stages/ack',
      { method: 'POST', body: request, clientId },
    );
  }

  sessionGoalControl(
    sessionId: string,
    request: GoalControlRequest,
    clientId?: string,
  ): Promise<GoalStateResponse> {
    return this.jsonRequest<GoalStateResponse>(
      `/session/${urlEncode(sessionId)}/goal`,
      'POST /session/:id/goal',
      { method: 'POST', body: request, clientId },
    );
  }

  async sessionStats(
    sessionId: string,
    clientId?: string,
  ): Promise<DaemonSessionStatsStatus> {
    return await this.jsonRequest<DaemonSessionStatsStatus>(
      `/session/${urlEncode(sessionId)}/stats`,
      'GET /session/:id/stats',
      { clientId, conditionalGet: true },
    );
  }

  /**
   * Shared transport for `loadSession` / `resumeSession`. Both routes
   * share an identical wire shape (POST /session/:id/{load|resume}
   * with optional `cwd` body) and identical error envelopes from the
   * daemon, so they collapse into a single fetch path that only
   * differs in the URL suffix and the route name reported on errors.
   */
  private async restoreSession(
    action: 'load' | 'resume',
    sessionId: string,
    req: RestoreSessionRequest,
    clientId?: string,
  ): Promise<DaemonRestoredSession> {
    let sourceType = req.sourceType;
    let sourceId = req.sourceId;
    if (req.sourceType !== undefined || req.sourceId !== undefined) {
      try {
        await this.requireCapability('session_source_metadata');
      } catch (error) {
        if (!(error instanceof DaemonCapabilityMissingError)) {
          throw error;
        }
        sourceType = undefined;
        sourceId = undefined;
      }
    }
    const timeoutMs = this.resolveRestoreTimeoutMs(req.timeoutMs);
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/${action}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          cwd: req.workspaceCwd,
          ...(req.approvalMode !== undefined
            ? { approvalMode: req.approvalMode }
            : {}),
          ...(action === 'load' && req.historyPageSize !== undefined
            ? { historyPageSize: req.historyPageSize }
            : {}),
          ...(action === 'load' && req.compactedReplayMode !== undefined
            ? { compactedReplayMode: req.compactedReplayMode }
            : {}),
          ...(action === 'load' && req.liveReplayMode !== undefined
            ? { liveReplayMode: req.liveReplayMode }
            : {}),
          ...(sourceType !== undefined ? { sourceType } : {}),
          ...(sourceId !== undefined ? { sourceId } : {}),
          workspaceGeneration: req.workspaceGeneration,
        }),
        signal: req.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, `POST /session/:id/${action}`);
        }
        return (await res.json()) as DaemonRestoredSession;
      },
      timeoutMs,
    );
  }

  private resolveRestoreTimeoutMs(
    perRequestTimeoutMs: number | undefined,
  ): number {
    if (perRequestTimeoutMs !== undefined) {
      if (
        !Number.isFinite(perRequestTimeoutMs) ||
        !Number.isInteger(perRequestTimeoutMs) ||
        perRequestTimeoutMs < 0
      ) {
        throw new TypeError(
          'RestoreSessionRequest.timeoutMs must be a non-negative integer',
        );
      }
      return perRequestTimeoutMs > MAX_TIMER_DELAY_MS ? 0 : perRequestTimeoutMs;
    }
    return this.resolveSessionOperationTimeoutMs();
  }

  /**
   * Deadline for a request the daemon answers only after an ACP child
   * handshake, sized from `limits.sessionRestoreTimeoutMs`. That field is the
   * restore knob: the daemon derives it from its initialize timeout, but an
   * operator may pin it lower, so for a spawn it hints at the handshake cost
   * rather than bounding it. A client that creates before ever reading
   * capabilities has no advertised value to size from and falls back to
   * `DEFAULT_SESSION_RESTORE_TIMEOUT_MS`. Restore uses the result as-is;
   * create and worktree reset go through `resolveSessionSpawnTimeoutMs`, which
   * floors it.
   */
  private resolveSessionOperationTimeoutMs(): number {
    if (this.hasExplicitFetchTimeout) {
      return this.fetchTimeoutMs > MAX_TIMER_DELAY_MS ? 0 : this.fetchTimeoutMs;
    }
    const derived = this.capabilitiesCache.cachedSessionRestoreTimeoutMs
      ? this.capabilitiesCache.cachedSessionRestoreTimeoutMs +
        SESSION_RESTORE_TIMEOUT_HEADROOM_MS
      : DEFAULT_SESSION_RESTORE_TIMEOUT_MS;
    return derived > MAX_TIMER_DELAY_MS ? 0 : derived;
  }

  /**
   * Deadline for the two routes that spawn an ACP child: create and worktree
   * reset. An operator may pin `--session-restore-timeout-ms` well below the
   * spawn cost `--initialize-timeout-ms` allows, and that restore knob measures
   * different work, so floor the derived budget at the generic request deadline
   * these routes used before: a short restore budget must not shorten a create.
   * Restore keeps the unfloored budget, where pinning it low is deliberate.
   *
   * An explicit client deadline is returned verbatim, so the operator's own
   * value reaches `fetchWithTimeout` unchanged — an explicit `0` asks for no
   * deadline. (`resolveSessionOperationTimeoutMs` also maps an explicit value
   * above `MAX_TIMER_DELAY_MS` onto `0`, so that over-ceiling case stays
   * unbounded; it is pre-existing and out of scope here.) A *derived* `0`
   * means something else:
   * `resolveSessionOperationTimeoutMs` returns it when the advertised budget
   * plus headroom overflowed `MAX_TIMER_DELAY_MS`, and `fetchWithTimeout` reads
   * it as the same "no deadline", so the spawn would arm no timer and attach no
   * AbortSignal, leaving a stalled daemon free to retain the create or worktree
   * reset for the process lifetime. Clamp that overflow to `MAX_TIMER_DELAY_MS`
   * — the largest delay a timer can express — so a derived deadline is bounded
   * on these two routes. Restore is deliberately exempt: `resolveRestoreTimeoutMs`
   * forwards the same derived `0` into `fetchWithTimeout`, so `loadSession` and
   * `resumeSession` stay unbounded under an over-ceiling
   * `--session-restore-timeout-ms`, which #14622 requires ("Restore must keep
   * its `0` pass-through"). The bound below covers the spawn routes only.
   */
  private resolveSessionSpawnTimeoutMs(): number {
    const timeoutMs = this.resolveSessionOperationTimeoutMs();
    if (this.hasExplicitFetchTimeout) {
      return timeoutMs;
    }
    if (timeoutMs === 0) {
      return MAX_TIMER_DELAY_MS;
    }
    return Math.max(timeoutMs, DEFAULT_FETCH_TIMEOUT_MS);
  }

  /**
   * Change the approval mode of a live session.
   * The daemon applies the change in the ACP child's per-session
   * `Config` and publishes an `approval_mode_changed` event. Pass
   * `opts.persist: true` to also write `tools.approvalMode` to the
   * workspace settings file. Without it, the change remains session-local
   * and is restored from that session's transcript when recording is
   * available, without polluting the user's host settings.
   *
   * Pre-flight `caps.features.session_approval_mode_control` before
   * calling — older daemons reject the route with 404.
   *
   * The trust-folder gate inside core's `setApprovalMode` rejects
   * privileged modes in untrusted folders; the route surfaces that
   * with HTTP 403 + `errorKind: 'auth_env_error'`.
   */
  async setSessionApprovalMode(
    sessionId: string,
    mode: DaemonApprovalMode,
    opts?: { persist?: boolean; clientId?: string; planMode?: boolean },
  ): Promise<DaemonApprovalModeResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/approval-mode`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({
          mode,
          ...(opts?.planMode !== undefined ? { planMode: opts.planMode } : {}),
          ...(opts?.persist === true ? { persist: true } : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/approval-mode');
        }
        return (await res.json()) as DaemonApprovalModeResult;
      },
    );
  }

  async getMessageGroups(
    sessionId: string,
  ): Promise<DaemonMessageGroupsSnapshot> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/message-groups`,
      { method: 'GET', headers: this.headers() },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'GET /session/:id/message-groups');
        return (await res.json()) as DaemonMessageGroupsSnapshot;
      },
      undefined,
      'rest',
    );
  }

  async deleteMessageGroups(
    sessionId: string,
    snapshot: string,
    groupIds: string[],
    clientId?: string,
  ): Promise<DaemonDeleteMessageGroupsResult> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/messages/delete`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({ snapshot, groupIds }),
      },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(
            res,
            'POST /session/:id/messages/delete',
          );
        return (await res.json()) as DaemonDeleteMessageGroupsResult;
      },
      undefined,
      'rest',
    );
  }

  async getRewindSnapshots(
    sessionId: string,
  ): Promise<{ snapshots: DaemonRewindSnapshotInfo[] }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/rewind/snapshots`,
      { method: 'GET', headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/rewind/snapshots',
          );
        }
        return (await res.json()) as { snapshots: DaemonRewindSnapshotInfo[] };
      },
      undefined,
      'rest',
    );
  }

  async rewindSession(
    sessionId: string,
    promptId: string,
    opts?: { clientId?: string; rewindFiles?: boolean },
  ): Promise<DaemonRewindResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/rewind`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({
          promptId,
          ...(opts?.rewindFiles !== undefined
            ? { rewindFiles: opts.rewindFiles }
            : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/rewind');
        }
        return (await res.json()) as DaemonRewindResult;
      },
      undefined,
      'rest',
    );
  }

  /**
   * Generate a one-sentence "where did I leave off"
   * recap of the session. Wraps `SessionRecapGenerator` (core/services/
   * sessionRecap.ts) via an ACP control-channel ext-method, so the
   * summary is computed against the active LlmClient chat history
   * inside the daemon's ACP child.
   *
   * Non-strict mutation gate — posture matches `/session/:id/prompt`
   * (the route costs tokens but mutates no state). Calls `_fetch`
   * directly without the per-call `fetchTimeoutMs` wrapper because the
   * underlying side-query can take longer than the default 30s under
   * a slow model. Older daemons (pre-recap support) return 404 —
   * pre-flight `caps.features.session_recap` before calling.
   *
   * Cancellation: the optional `signal` aborts only the LOCAL HTTP
   * fetch. It does NOT propagate to the daemon — the bridge-side wait
   * continues until the 60s `SESSION_RECAP_TIMEOUT_MS` backstop, and
   * shared work in the ACP child has its own deadline. Only pass
   * `trigger: 'automatic'` with `session_recap_cached` to reuse completed
   * results. Omitting it requests a refresh.
   *
   * `recap` may be `null` on too-short histories or transient model
   * failures (a 200 response with `recap: null`), per the best-effort
   * contract of the core helper.
   */
  async recapSession(
    sessionId: string,
    opts?: { signal?: AbortSignal; clientId?: string; trigger?: 'automatic' },
  ): Promise<DaemonSessionRecapResult> {
    const res = await this.transport.fetch(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/recap`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ trigger: opts?.trigger }),
        signal: opts?.signal,
      },
    );
    if (!res.ok) throw await this.failOnError(res, 'POST /session/:id/recap');
    return (await res.json()) as DaemonSessionRecapResult;
  }

  readonly sessionReport = makeSessionReport(this.jsonRequest.bind(this));

  suggestSessionTitle(
    sessionId: string,
    opts?: DaemonSessionTitleSuggestionOptions,
  ): Promise<DaemonSessionTitleSuggestionResult> {
    return postDaemonJsonNoTimeout(
      this.restPostContext(),
      `/session/${urlEncode(sessionId)}/title/suggest`,
      'POST /session/:id/title/suggest',
      opts,
    );
  }

  async suggestStandaloneSessionTitle(
    sessionId: string,
    opts?: DaemonSessionTitleSuggestionOptions,
  ): Promise<DaemonSessionTitleSuggestionResult> {
    await this.requireCapability(STANDALONE_SESSIONS_CAPABILITY);
    return postDaemonJsonNoTimeout(
      this.restPostContext(),
      `/standalone/sessions/${urlEncode(sessionId)}/title/suggest`,
      'POST /standalone/sessions/:id/title/suggest',
      opts,
    );
  }

  /** @internal */
  restPostContext() {
    return {
      baseUrl: this.baseUrl,
      fetch: this._fetch,
      headers: this.headers.bind(this),
      failOnError: this.failOnError.bind(this),
    };
  }

  /**
   * Ask a live session's Mods for a transcript row over REST. Check for
   * `session_mod_rows` in `capabilities.features` before calling. The daemon
   * waits for the row's `ui.render` hooks, which can take as long as a model
   * call. `signal` aborts only the local fetch.
   */
  async askSessionModRow(
    sessionId: string,
    row: DaemonModRow,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonModRowAnswer> {
    const res = await this._fetch(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/mod-row`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify(row),
        signal: opts?.signal,
      },
    );
    if (!res.ok) throw await this.failOnError(res, 'POST /session/:id/mod-row');
    return (await res.json()) as DaemonModRowAnswer;
  }

  async *generateSessionContent(
    sessionId: string,
    prompt: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): AsyncGenerator<DaemonSessionGenerationEvent> {
    yield* this.generateContentEvents(
      `/session/${urlEncode(sessionId)}/generate`,
      'POST /session/:id/generate',
      { prompt },
      opts,
      parseSessionGenerationEvent,
      false,
    );
  }

  /**
   * Stream answer snapshots; reconnects resume the same model request.
   * Callers must preflight `capabilities.features` for `session_btw_stream`.
   */
  async *streamSessionBtw(
    sessionId: string,
    question: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): AsyncGenerator<DaemonSessionBtwStreamEvent> {
    opts?.signal?.throwIfAborted();
    const requestId = createDaemonRequestId();
    const url = `${this.baseUrl}/session/${urlEncode(sessionId)}/btw/stream`;
    let resume = false;
    let terminal = false;
    let retryDelay = 1_000;
    let reconnectDeadline: number | undefined;
    let lastReconnectError: unknown;
    try {
      while (true) {
        opts?.signal?.throwIfAborted();
        if (reconnectDeadline !== undefined && Date.now() >= reconnectDeadline)
          throw lastReconnectError;
        const connection = new AbortController();
        const signal = opts?.signal
          ? composeAbortSignals([opts.signal, connection.signal])
          : connection.signal;
        let timer: ReturnType<typeof setTimeout>;
        const armTimeout = () => {
          clearTimeout(timer);
          timer = setTimeout(
            () => {
              connection.abort(
                new DOMException('BTW connection timed out', 'TimeoutError'),
              );
            },
            Math.min(
              45_000,
              reconnectDeadline === undefined
                ? 45_000
                : Math.max(1, reconnectDeadline - Date.now()),
            ),
          );
        };
        armTimeout();
        try {
          const res = await this._fetch(url, {
            method: 'POST',
            headers: this.headers(
              {
                'Content-Type': 'application/json',
                Accept: 'text/event-stream',
              },
              opts?.clientId,
            ),
            body: JSON.stringify({
              question,
              requestId,
              ...(resume ? { resume: true } : {}),
            }),
            signal,
          });
          if (!res.ok)
            throw await this.failOnError(res, 'POST /session/:id/btw/stream');
          resume = true;
          if (!res.body)
            throw new SseFramingError('BTW response body is missing');
          const body = res.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                armTimeout();
                controller.enqueue(chunk);
              },
            }),
          );
          for await (const raw of parseSseStream(body, signal)) {
            const event = raw as unknown as Record<string, unknown>;
            if (
              !event ||
              typeof event !== 'object' ||
              Array.isArray(event) ||
              event['v'] !== 1 ||
              event['requestId'] !== requestId ||
              !(
                ((event['type'] === 'answer' || event['type'] === 'done') &&
                  typeof event['answer'] === 'string') ||
                (event['type'] === 'error' &&
                  typeof event['code'] === 'string' &&
                  typeof event['message'] === 'string')
              )
            ) {
              throw new SseFramingError('Invalid BTW stream event');
            }
            reconnectDeadline = undefined;
            armTimeout();
            retryDelay = 1_000;
            terminal = event['type'] === 'done' || event['type'] === 'error';
            yield event as unknown as DaemonSessionBtwStreamEvent;
            if (terminal) return;
          }
          throw new Error('BTW stream ended before completion');
        } catch (error) {
          opts?.signal?.throwIfAborted();
          if (
            error instanceof SseFramingError ||
            (error instanceof DaemonHttpError &&
              error.status !== 408 &&
              error.status !== 429 &&
              error.status < 500) ||
            (reconnectDeadline !== undefined && Date.now() >= reconnectDeadline)
          )
            throw error;
          lastReconnectError = error;
          reconnectDeadline ??= Date.now() + 60_000;
        } finally {
          clearTimeout(timer!);
          connection.abort();
        }
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            reject(opts?.signal?.reason);
          };
          const timer = setTimeout(
            () => {
              opts?.signal?.removeEventListener('abort', onAbort);
              resolve();
            },
            Math.min(retryDelay, Math.max(0, reconnectDeadline! - Date.now())),
          );
          opts?.signal?.addEventListener('abort', onAbort, { once: true });
          if (opts?.signal?.aborted) onAbort();
        });
        retryDelay = Math.min(retryDelay * 2, 5_000);
      }
    } finally {
      if (!terminal) {
        void this._fetch(`${url}/${urlEncode(requestId)}`, {
          method: 'DELETE',
          headers: this.headers({}, opts?.clientId),
          signal: abortTimeout(5_000),
        }).catch(() => undefined);
      }
    }
  }

  async btwSession(
    sessionId: string,
    question: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionBtwResult> {
    const res = await this.transport.fetch(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/btw`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ question }),
        signal: opts?.signal,
      },
    );
    if (!res.ok) throw await this.failOnError(res, 'POST /session/:id/btw');
    return (await res.json()) as DaemonSessionBtwResult;
  }

  async uploadSessionAttachment(
    sessionId: string,
    data: Blob,
    name: string,
    mimeType: string,
    opts?: SessionAttachmentUploadOptions,
  ): Promise<DaemonSessionAttachmentReference> {
    opts?.signal?.throwIfAborted();
    const maxMiB = /^image\/(bmp|gif|jpeg|png|webp)$/i.test(mimeType.trim())
      ? 8
      : 50;
    if (data.size > maxMiB * 1024 * 1024) {
      throw new RangeError(`Session attachments must not exceed ${maxMiB} MiB`);
    }
    if (data.size > 512 * 1024) {
      let chunked: boolean;
      try {
        chunked = await this.supportsAttachmentChunks(opts?.signal);
      } catch (error) {
        opts?.signal?.throwIfAborted();
        throw new DaemonAttachmentUploadError(error);
      }
      if (chunked)
        return this.uploadAttachmentChunks(
          sessionId,
          data,
          name,
          mimeType,
          opts,
        );
      if (data.size > 8 * 1024 * 1024) {
        throw new RangeError(
          'Files over 8 MiB require chunked attachment uploads',
        );
      }
    }
    opts?.signal?.throwIfAborted();
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/attachments?name=${urlEncode(name)}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': mimeType }, opts?.clientId),
        body: data,
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          const error = await this.failOnError(
            res,
            'POST /session/:id/attachments',
          );
          addAttachmentProxyLimitHint(error);
          throw error;
        }
        return (await res.json()) as DaemonSessionAttachmentReference;
      },
      undefined,
      'rest',
    );
  }

  private async supportsAttachmentChunks(
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    const cache = this.capabilitiesCache;
    if (
      cache.attachmentCapabilities &&
      cache.attachmentCapabilities.expiresAt > Date.now()
    ) {
      return cache.attachmentCapabilities.chunked;
    }
    if (cache.attachmentCapabilitiesRequest) {
      return waitForAttachmentRequest(
        cache.attachmentCapabilitiesRequest,
        signal,
      );
    }
    const generation = ++cache.attachmentCapabilitiesGeneration;
    // Keep the shared ETag cache entry in the raw /capabilities JSON shape:
    // capabilities() reuses the same URL entry, and a 304 must revalidate the
    // original payload rather than a preflight-only projection of it.
    const request = this.fetchConditionalJson<DaemonCapabilities>(
      `${this.baseUrl}/capabilities`,
      'GET /capabilities',
      {
        mode: 'rest',
        validate: (body) => {
          parseAttachmentChunkCapability(body);
          return body as DaemonCapabilities;
        },
      },
    ).then((body) => {
      const parsed = parseAttachmentChunkCapability(body);
      if (generation === cache.attachmentCapabilitiesGeneration) {
        cache.attachmentCapabilities = parsed;
      }
      return parsed.chunked;
    });
    if (generation === cache.attachmentCapabilitiesGeneration) {
      cache.attachmentCapabilitiesRequest = request;
    }
    const clearRequest = () => {
      if (cache.attachmentCapabilitiesRequest === request) {
        cache.attachmentCapabilitiesRequest = undefined;
      }
    };
    void request.then(clearRequest, clearRequest);
    return waitForAttachmentRequest(request, signal);
  }

  private async acquireAttachmentUpload(
    signal?: AbortSignal,
  ): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.activeAttachmentUploads >= 2) {
      let enter!: () => void;
      const ready = new Promise<void>((resolve) => {
        enter = resolve;
      });
      this.attachmentUploadQueue.push(enter);
      try {
        await waitForAttachmentRequest(ready, signal);
      } catch (error) {
        const index = this.attachmentUploadQueue.indexOf(enter);
        if (index >= 0) this.attachmentUploadQueue.splice(index, 1);
        else this.releaseAttachmentUpload();
        throw error;
      }
    } else {
      this.activeAttachmentUploads++;
    }
    return () => this.releaseAttachmentUpload();
  }

  private releaseAttachmentUpload(): void {
    const next = this.attachmentUploadQueue.shift();
    if (next) next();
    else this.activeAttachmentUploads--;
  }

  private async uploadAttachmentChunks(
    sessionId: string,
    data: Blob,
    name: string,
    mimeType: string,
    opts?: SessionAttachmentUploadOptions,
  ): Promise<DaemonSessionAttachmentReference> {
    let release: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let uploadId: string | undefined;
    let expiresAt = 0;
    const base = `${this.baseUrl}/session/${urlEncode(sessionId)}/attachment-uploads`;
    const deadline = new AbortController();
    const signal = opts?.signal
      ? composeAbortSignals([opts.signal, deadline.signal])
      : deadline.signal;
    const request = async (
      url: string,
      body?: BodyInit,
      create = false,
    ): Promise<unknown> => {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        let retryAfter: number | undefined;
        try {
          return await this.fetchWithTimeout(
            url,
            {
              method: 'POST',
              headers: this.headers(
                {
                  'Content-Type': create
                    ? 'application/json'
                    : 'application/octet-stream',
                },
                opts?.clientId,
              ),
              body,
              signal,
            },
            async (res) => {
              if (!res.ok) {
                const error = await this.failOnError(
                  res,
                  'POST attachment upload',
                );
                addAttachmentProxyLimitHint(error);
                if (
                  error.status === 429 &&
                  !(
                    error.body &&
                    typeof error.body === 'object' &&
                    'code' in error.body &&
                    error.body.code === 'attachment_upload_capacity_exceeded'
                  )
                ) {
                  const value = res.headers.get('Retry-After');
                  if (value !== null && value.trim()) {
                    const delay = /^\d+(?:\.\d+)?$/.test(value.trim())
                      ? Number(value) * 1000
                      : Date.parse(value) - Date.now();
                    if (Number.isFinite(delay) && delay >= 0)
                      retryAfter = delay;
                  }
                }
                throw error;
              }
              return res.json();
            },
            undefined,
            'rest',
          );
        } catch (error) {
          signal.throwIfAborted();
          const transient =
            error instanceof DaemonHttpError
              ? [502, 503, 504].includes(error.status)
              : error instanceof TypeError ||
                (error instanceof Error &&
                  ['TimeoutError', 'AbortError'].includes(error.name));
          if (
            attempt >= 2 ||
            (retryAfter === undefined && (create || !transient))
          )
            throw error;
          const delay = retryAfter ?? 200 * (attempt + 1);
          if (delay >= expiresAt - Date.now()) throw error;
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(wait);
              reject(signal.reason);
            };
            const wait = setTimeout(() => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            }, delay);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) {
              signal.removeEventListener('abort', onAbort);
              onAbort();
            }
          });
        }
      }
    };
    try {
      release = await this.acquireAttachmentUpload(opts?.signal);
      signal.throwIfAborted();
      expiresAt = Date.now() + 5 * 60 * 1000;
      timer = setTimeout(
        () =>
          deadline.abort(
            new DOMException(
              'Attachment upload deadline exceeded',
              'TimeoutError',
            ),
          ),
        5 * 60 * 1000,
      );
      const created = await request(
        base,
        JSON.stringify({ name, mimeType, size: data.size }),
        true,
      );
      if (
        !created ||
        typeof created !== 'object' ||
        !('uploadId' in created) ||
        typeof created.uploadId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          created.uploadId,
        )
      ) {
        throw new Error('Invalid attachment upload ID');
      }
      uploadId = created.uploadId;
      const url = `${base}/${urlEncode(uploadId)}`;
      for (let offset = 0; offset < data.size; offset += 512 * 1024) {
        const end = Math.min(offset + 512 * 1024, data.size);
        const acknowledged = await request(
          `${url}/chunks?offset=${offset}`,
          data.slice(offset, end),
        );
        if (
          !acknowledged ||
          typeof acknowledged !== 'object' ||
          !('offset' in acknowledged) ||
          acknowledged.offset !== end
        ) {
          throw new Error('Invalid attachment upload offset');
        }
        opts?.onProgress?.(end);
      }
      const reference = await request(`${url}/complete`);
      if (
        !reference ||
        typeof reference !== 'object' ||
        !('size' in reference) ||
        reference.size !== data.size ||
        !('attachmentId' in reference) ||
        typeof reference.attachmentId !== 'string' ||
        !reference.attachmentId ||
        !('type' in reference) ||
        (reference.type !== 'image' && reference.type !== 'resource') ||
        !('mimeType' in reference) ||
        typeof reference.mimeType !== 'string'
      ) {
        throw new Error('Invalid completed attachment reference');
      }
      return reference as DaemonSessionAttachmentReference;
    } catch (error) {
      if (uploadId) {
        try {
          await this.fetchWithTimeout(
            `${base}/${urlEncode(uploadId)}`,
            {
              method: 'DELETE',
              headers: this.headers({}, opts?.clientId),
            },
            async (res) => {
              await res.body?.cancel();
            },
            2000,
            'rest',
          );
        } catch {
          /* Expiry cleans up when the daemon is unreachable. */
        }
      }
      opts?.signal?.throwIfAborted();
      if (
        !uploadId &&
        error instanceof DaemonHttpError &&
        error.status === 400 &&
        error.body &&
        typeof error.body === 'object' &&
        'code' in error.body &&
        error.body.code === 'invalid_client_id'
      ) {
        throw error;
      }
      throw new DaemonAttachmentUploadError(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      release?.();
    }
  }

  async readSessionArtifactContent(
    sessionId: string,
    artifactId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<string> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/artifacts/${urlEncode(artifactId)}/content`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/artifacts/:artifactId/content',
          );
        }
        return await res.text();
      },
    );
  }

  /** @internal */
  readAttachmentRequest(
    path: string,
    label: string,
    opts?: { signal?: AbortSignal; clientId?: string },
    mode: 'transport' | 'rest' = 'transport',
  ): Promise<DaemonSessionAttachmentData> {
    const init = {
      method: 'GET',
      headers: this.headers({}, opts?.clientId),
      signal: opts?.signal,
    };
    return this.fetchWithTimeout(
      `${this.baseUrl}${path}`,
      init,
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, label);
        return decodeAttachmentResponse(res);
      },
      undefined,
      mode,
    );
  }

  readSessionAttachment(
    sessionId: string,
    attachmentId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionAttachmentData> {
    return this.readAttachmentRequest(
      `/session/${urlEncode(sessionId)}/attachments/${urlEncode(attachmentId)}`,
      'GET /session/:id/attachments/:attachmentId',
      opts,
    );
  }

  listSessionAttachments(
    sessionId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionAttachmentReference[]> {
    return this.jsonRequest<unknown>(
      `/session/${urlEncode(sessionId)}/attachments`,
      'GET /session/:id/attachments',
      { signal: opts?.signal, clientId: opts?.clientId },
    ).then(parseAttachmentListResponse);
  }

  async removeSessionAttachment(
    sessionId: string,
    attachmentId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<boolean> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/attachments/${urlEncode(attachmentId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts?.clientId),
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'DELETE /session/:id/attachments/:attachmentId',
          );
        }
        return ((await res.json()) as { removed?: unknown }).removed === true;
      },
    );
  }

  /**
   * Queue a user message typed while the session's turn is still running. The
   * ACP child drains it between tool batches so the model sees it before the
   * turn ends. Every accepted request is daemon-owned; a caller-supplied id
   * makes ambiguous retries idempotent. `opts.content` carries media content
   * image blocks alongside the text — pre-flight the
   * `session_attachments` capability; older daemons ignore the
   * field and drop the media.
   */
  async enqueueMidTurnMessage(
    sessionId: string,
    message: string,
    opts?: {
      signal?: AbortSignal;
      eventDetailMode?: 'full' | 'summary';
      clientId?: string;
      messageId?: string;
      content?: PromptContentBlock[];
      promptLinkId?: string;
      promptLinkEdited?: boolean;
    },
  ): Promise<DaemonMidTurnMessageResult> {
    // Route through `fetchWithTimeout` like every other method so a hung daemon
    // can't wedge this promise forever (the caller in `actions.ts` awaits it).
    // The helper composes any caller signal with its timeout controller. Legacy
    // callers use this to cancel a push when the active turn settles.
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/mid-turn-message`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({
          message,
          messageId: opts?.messageId,
          ...(opts?.eventDetailMode !== undefined
            ? { eventDetailMode: opts.eventDetailMode }
            : {}),
          ...(opts?.content && opts.content.length > 0
            ? { content: opts.content }
            : {}),
          ...(opts?.promptLinkId ? { promptLinkId: opts.promptLinkId } : {}),
          ...(opts?.promptLinkEdited !== undefined
            ? { promptLinkEdited: opts.promptLinkEdited }
            : {}),
        }),
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /session/:id/mid-turn-message',
          );
        }
        return (await res.json()) as DaemonMidTurnMessageResult;
      },
    );
  }

  /**
   * Ask the daemon to deliver the session's queued mid-turn messages now
   * instead of at the agent's next tool boundary: a model response that a
   * foreground turn is streaming is cut short, and once that response has
   * started a tool call, or while its tools run, the turn ends as `cancelled`
   * and the daemon promotes the messages when the prompt FIFO permits it.
   * An earlier queued prompt can take the messages at a tool boundary, or
   * they can be promoted when that prompt settles. Otherwise, as in a channel,
   * cron or background turn, the messages are delivered as without the
   * request, at a tool boundary or by promotion when the turn ends; the
   * protocol reference lists the narrow windows where neither happens.
   * `requested: true` means user messages were waiting and the agent was
   * asked, not that a response was cut. Only available when the daemon
   * advertises `session_mid_turn_send_now`.
   */
  async sendMidTurnMessagesNow(
    sessionId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonSendMidTurnMessagesNowResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/mid-turn-messages/send-now`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /session/:id/mid-turn-messages/send-now',
          );
        }
        return (await res.json()) as DaemonSendMidTurnMessagesNowResult;
      },
    );
  }

  /**
   * Move a queued message before or after a target. A move is stale if
   * the message is already on the requested side or either ID has left.
   * Requires the daemon's `session_mid_turn_reorder` capability.
   */
  async reorderMidTurnMessages(
    sessionId: string,
    messageId: string,
    targetId: string,
    position: 'before' | 'after',
    opts?: { clientId?: string },
  ): Promise<DaemonReorderMidTurnMessagesResult> {
    return await this.jsonRequest<DaemonReorderMidTurnMessagesResult>(
      `/session/${urlEncode(sessionId)}/mid-turn-messages/reorder`,
      'POST /session/:id/mid-turn-messages/reorder',
      {
        method: 'POST',
        clientId: opts?.clientId,
        body: { messageId, targetId, position },
      },
    );
  }

  async removeMidTurnMessage(
    sessionId: string,
    messageId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonRemoveMidTurnMessageResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/mid-turn-messages/${urlEncode(messageId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'DELETE /session/:id/mid-turn-messages/:messageId',
          );
        }
        return (await res.json()) as DaemonRemoveMidTurnMessageResult;
      },
    );
  }

  /**
   * Fetch the mid-turn reconciliation snapshot for a session: messages still
   * waiting in the daemon queue plus bounded terminal id rings.
   * Callers reconcile against this
   * instead of resending accepted messages at the idle boundary. Only available
   * when the daemon advertises `session_mid_turn_message_query` — older
   * daemons answer 404 and callers keep the legacy behavior.
   */
  async getMidTurnMessages(
    sessionId: string,
    opts?: { clientId?: string; signal?: AbortSignal },
  ): Promise<DaemonMidTurnMessagesResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/mid-turn-messages`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
        signal: opts?.signal,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /session/:id/mid-turn-messages',
          );
        }
        return (await res.json()) as DaemonMidTurnMessagesResult;
      },
    );
  }

  /**
   * List prompts in the daemon's per-session pending queue. Includes the
   * currently running prompt (`state: 'running'`) and any FIFO-waiting
   * prompts (`state: 'queued'`). Returns an empty array when no prompts
   * are pending.
   */
  async getPendingPrompts(
    sessionId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonPendingPromptsResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/pending-prompts`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /session/:id/pending-prompts');
        }
        return (await res.json()) as DaemonPendingPromptsResult;
      },
    );
  }

  /**
   * Remove a specific prompt from the daemon's pending queue. For queued
   * prompts this aborts them so the FIFO skips dispatch; for the running
   * prompt this triggers a cancel. Returns `{ removed: false }` when the
   * promptId is not found.
   */
  async removePendingPrompt(
    sessionId: string,
    promptId: string,
    opts?: { clientId?: string },
  ): Promise<DaemonRemovePendingPromptResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/pending-prompts/${urlEncode(promptId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'DELETE /session/:id/pending-prompts/:promptId',
          );
        }
        return (await res.json()) as DaemonRemovePendingPromptResult;
      },
    );
  }

  /**
   * Execute a direct daemon-side shell command for a session. The daemon must
   * be started with direct session shell enabled and either bearer auth or
   * trusted-loopback operator authority; callers must also provide a client id
   * already bound to this session.
   * Prefer `DaemonSessionClient.shellCommand()` when available because it
   * forwards the session-bound client id automatically.
   */
  async shellCommand(
    sessionId: string,
    command: string,
    opts?: {
      signal?: AbortSignal;
      clientId?: string;
      executionId?: string;
    },
  ): Promise<DaemonShellCommandResult> {
    const res = await this.transport.fetch(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/shell`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({
          command,
          ...(opts?.executionId ? { executionId: opts.executionId } : {}),
        }),
        signal: opts?.signal,
      },
    );
    if (!res.ok) throw await this.failOnError(res, 'POST /session/:id/shell');
    return (await res.json()) as DaemonShellCommandResult;
  }

  /**
   * Toggle a tool name in the workspace's
   * `tools.disabled` settings list. The strict mutation gate accepts
   * trusted-loopback operator authority or listener credentials. The daemon
   * writes the settings file directly and fan-outs a `tool_toggled` event to
   * every live session SSE bus.
   *
   * Already-registered tools in active sessions are NOT retroactively
   * unregistered. The toggle takes effect on the next ACP child spawn
   * — listeners that need the live tool list to reflect the change
   * should also `POST /workspace/mcp/:server/restart` (when the tool
   * is MCP-discovered) or open a new session.
   *
   * Pre-flight `caps.features.workspace_tool_toggle` before calling.
   */
  async setWorkspaceToolEnabled(
    toolName: string,
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonToolToggleResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/tools/${urlEncode(toolName)}/enable`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ enabled }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/tools/:name/enable',
          );
        }
        return (await res.json()) as DaemonToolToggleResult;
      },
    );
  }

  async refreshWorkspaceSkills(
    options?: { sessionIds?: string[] },
    clientId?: string,
  ): Promise<DaemonSkillRefreshResult> {
    await this.requireCapability('workspace_session_refresh');
    return this.jsonRequest<DaemonSkillRefreshResult>(
      '/workspace/skills/refresh',
      'POST /workspace/skills/refresh',
      { method: 'POST', body: options ?? {}, clientId, mode: 'rest' },
    );
  }

  /**
   * Update workspace Skill settings by name without requiring a loaded Skill.
   * Active ACP sessions refresh their skill validation and command lists before
   * the response returns; `activation` reports deferred or partial refreshes.
   *
   * Pre-flight
   * `caps.features.includes('workspace_skill_settings_toggle')` before calling.
   */
  async setWorkspaceSkillEnabled(
    skillName: string,
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonSkillToggleResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/skills/${urlEncode(skillName)}/enable`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ enabled }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/skills/:name/enable',
          );
        }
        return (await res.json()) as DaemonSkillToggleResult;
      },
      undefined,
      'rest',
    );
  }

  /**
   * Update workspace Skill settings for up to 100 names in one write.
   *
   * Pre-flight
   * `caps.features.includes('workspace_skill_settings_batch_toggle')` before
   * calling.
   */
  async setWorkspaceSkillsEnabled(
    skillNames: readonly string[],
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonSkillBatchToggleResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/skills/enable`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ skillNames, enabled }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/skills/enable');
        }
        return (await res.json()) as DaemonSkillBatchToggleResult;
      },
      undefined,
      'rest',
    );
  }

  /** Save User Skill preferences by exact name; runtime propagation is asynchronous. */
  setUserSkillsActivation(
    skillNames: readonly string[],
    activation: DaemonUserSkillActivation,
    opts?: { clientId?: string },
  ): Promise<DaemonUserSkillsActivationResult> {
    return this.jsonRequest('/skills/activation', 'PUT /skills/activation', {
      method: 'PUT',
      body: { skillNames, ...activation },
      clientId: opts?.clientId,
      mode: 'rest',
    });
  }

  installWorkspaceSkill(
    request: DaemonSkillInstallRequest,
  ): Promise<DaemonSkillMutationResult> {
    return this.jsonRequest('/workspace/skills/install', 'Skill', {
      method: 'POST',
      body: request,
      mode: 'rest',
    });
  }

  deleteWorkspaceSkill(
    skillName: string,
    scope: DaemonSkillScope,
  ): Promise<DaemonSkillMutationResult> {
    return this.jsonRequest(
      `/workspace/skills/${urlEncode(skillName)}?scope=${scope}`,
      'Skill',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  installWorkspaceConfigSkill(
    request: DaemonSkillConfigInstallRequest & { scope: 'global' },
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillMutationResult> {
    return this.installConfigSkillToPath(
      '/workspace/config/skills/install',
      request,
      options,
    );
  }

  installWorkspaceConfigSkillArchive(
    request: DaemonSkillArchiveInstallRequest,
  ): Promise<DaemonSkillArchiveInstallResult> {
    return this.installSkillArchiveToPath(
      '/workspace/config/skills/install-archive',
      request,
    );
  }

  getWorkspaceSkillInstallAttempt(
    attemptId: string,
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillInstallAttempt | undefined> {
    return this.skillInstallAttemptAtPath(
      `/workspace/config/skills/install-attempts/${urlEncode(attemptId)}`,
      options,
    );
  }

  /** @internal */
  async installConfigSkillToPath(
    path: string,
    request: DaemonSkillConfigInstallRequest,
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillMutationResult> {
    if (request.source.type !== 'zip-file') {
      return this.jsonRequest(path, 'Skill', {
        ...options,
        method: 'POST',
        body: request,
        mode: 'rest',
      });
    }
    const attemptId = (
      ('attemptId' in request ? request.attemptId : undefined) ??
      createDaemonRequestId()
    ).toLowerCase();
    try {
      const body = await this.jsonRequest(path, 'Skill archive', {
        ...options,
        timeoutMs: options?.timeoutMs ?? SKILL_ARCHIVE_INSTALL_TIMEOUT_MS,
        method: 'POST',
        body: { ...request, attemptId },
        mode: 'rest',
      });
      return parseSkillArchiveResult(body, attemptId);
    } catch (error) {
      throw new DaemonSkillInstallError(attemptId, error);
    }
  }

  /** @internal */
  async installSkillArchiveToPath(
    path: string,
    request: DaemonSkillArchiveInstallRequest,
  ): Promise<DaemonSkillArchiveInstallResult> {
    const attemptId = (
      request.attemptId ?? createDaemonRequestId()
    ).toLowerCase();
    const query = new URLSearchParams({ name: request.name, attemptId });
    try {
      return await this.binaryPost(
        `${path}?${query}`,
        `POST ${path}`,
        {
          ...request,
          timeoutMs: request.timeoutMs ?? SKILL_ARCHIVE_INSTALL_TIMEOUT_MS,
        },
        (body) => parseSkillArchiveResult(body, attemptId),
      );
    } catch (error) {
      throw new DaemonSkillInstallError(attemptId, error);
    }
  }

  /** @internal */
  async skillInstallAttemptAtPath(
    path: string,
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillInstallAttempt | undefined> {
    try {
      return await this.jsonRequest(path, 'Skill installation receipt', {
        ...options,
        mode: 'rest',
      });
    } catch (error) {
      if (
        error instanceof DaemonHttpError &&
        error.status === 404 &&
        error.body &&
        typeof error.body === 'object' &&
        'code' in error.body &&
        error.body.code === 'skill_install_attempt_unknown'
      )
        return undefined;
      throw error;
    }
  }

  deleteWorkspaceConfigSkill(
    skillName: string,
    scope: 'global',
  ): Promise<DaemonSkillMutationResult> {
    return this.jsonRequest(
      `/workspace/config/skills/${urlEncode(skillName)}?scope=${scope}`,
      'Skill',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  workspaceSettings(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspaceSettingsStatus> {
    return this.jsonRequest('/workspace/settings', 'GET /workspace/settings', {
      clientId: opts?.clientId,
    });
  }

  setWorkspaceSetting(
    scope: 'workspace' | 'user',
    key: string,
    value: unknown,
    opts?: DaemonWorkspaceSettingWriteOptions,
  ): Promise<DaemonSettingUpdateResult> {
    const body = opts?.mcpServerMutation
      ? { scope, key, value, mcpServerMutation: opts.mcpServerMutation }
      : { scope, key, value };
    return this.jsonRequest('/workspace/settings', 'POST /workspace/settings', {
      method: 'POST',
      body,
      clientId: opts?.clientId,
    });
  }

  unsetWorkspaceSetting(
    scope: 'workspace' | 'user',
    key: string,
    opts?: { clientId?: string },
  ): Promise<DaemonSettingUpdateResult> {
    const query = new URLSearchParams({ scope, key });
    return this.jsonRequest(
      `/workspace/settings?${query}`,
      'DELETE /workspace/settings',
      { method: 'DELETE', clientId: opts?.clientId },
    );
  }

  async imageModelConfigurations(): Promise<DaemonModelCatalog> {
    return this.jsonRequest(
      '/workspace/image-models',
      'GET /workspace/image-models',
    );
  }

  modelPreferences(): Promise<DaemonModelPreferences> {
    return this.jsonRequest(
      '/workspace/model-preferences',
      'GET /workspace/model-preferences',
      { mode: 'rest' },
    );
  }

  updateModelPreferences(patch: DaemonModelPreferencesPatch) {
    return modelConfigRequests.updatePrimaryModelPrefs(this, patch);
  }

  async modelConfigurations(scene?: 'video'): Promise<DaemonModelCatalog> {
    return this.jsonRequest(
      scene === 'video' ? '/workspace/models?scene=video' : '/workspace/models',
      'GET /workspace/models',
    );
  }

  /** @internal */
  sendModelMutation<T>(
    req: modelConfigRequests.ModelMutationRequest,
  ): Promise<T> {
    const timeoutMs =
      req.providerTimeout === false || this.hasExplicitFetchTimeout
        ? undefined
        : DEFAULT_PROVIDER_MUTATION_TIMEOUT_MS;
    return this.jsonRequest(req.path, req.label, { ...req, timeoutMs });
  }

  updateModelConfiguration(
    key: string,
    patch: DaemonModelConfigurationPatch,
    opts?: { clientId?: string },
  ) {
    return modelConfigRequests.updatePrimaryModelConfig(this, key, patch, opts);
  }

  updateModelContextWindow(
    key: string,
    contextWindowSize: number | null,
    opts?: { clientId?: string },
  ) {
    return this.updateModelConfiguration(key, { contextWindowSize }, opts);
  }

  testModelConnection(key: string, opts?: { clientId?: string }) {
    return modelConfigRequests.testPrimaryModelConn(this, key, opts);
  }

  deleteModel(target: DaemonModelDeleteRequest, opts?: { clientId?: string }) {
    return modelConfigRequests.deletePrimaryModel(this, target, opts);
  }

  async workspaceVoice(
    clientId?: string,
    options?: { refreshModels?: boolean; includeModels?: boolean },
  ): Promise<DaemonWorkspaceVoiceStatus> {
    const qs = buildWorkspaceVoiceQuery(options);
    return await this.jsonRequest<DaemonWorkspaceVoiceStatus>(
      qs ? `/workspace/voice?${qs}` : '/workspace/voice',
      'GET /workspace/voice',
      { clientId },
    );
  }

  async setWorkspaceVoice(
    update: DaemonWorkspaceVoiceUpdate,
    clientId?: string,
  ): Promise<DaemonWorkspaceVoiceStatus> {
    return await this.jsonRequest<DaemonWorkspaceVoiceStatus>(
      '/workspace/voice',
      'POST /workspace/voice',
      { method: 'POST', body: update, clientId },
    );
  }

  async transcribeWorkspaceVoice(
    audio: DaemonVoiceAudioInput,
    opts: DaemonWorkspaceVoiceTranscribeOptions,
  ): Promise<DaemonWorkspaceVoiceTranscriptionResult> {
    return await this.voiceTranscriptionRequest(
      '/workspace/voice/transcribe',
      'POST /workspace/voice/transcribe',
      audio,
      opts,
    );
  }

  async liveStatus(clientId?: string): Promise<DaemonLiveStatus> {
    return await this.jsonRequest<DaemonLiveStatus>(
      '/live/status',
      'GET /live/status',
      {
        clientId,
      },
    );
  }

  async liveSetupStatus(clientId?: string): Promise<DaemonLiveSetupStatus> {
    return await this.jsonRequest<DaemonLiveSetupStatus>(
      '/live/setup',
      'GET /live/setup',
      { clientId },
    );
  }

  async updateLiveSetup(
    update: DaemonLiveSetupUpdate,
    clientId?: string,
  ): Promise<DaemonLiveSetupStatus> {
    return await this.jsonRequest<DaemonLiveSetupStatus>(
      '/live/setup',
      'POST /live/setup',
      { method: 'POST', body: update, clientId },
    );
  }

  async retryLiveHostInstall(
    clientId?: string,
  ): Promise<DaemonLiveSetupStatus> {
    return await this.jsonRequest<DaemonLiveSetupStatus>(
      '/live/setup/install',
      'POST /live/setup/install',
      { method: 'POST', body: {}, clientId },
    );
  }

  async launchLiveHost(clientId?: string): Promise<DaemonLiveSetupStatus> {
    return await this.jsonRequest<DaemonLiveSetupStatus>(
      '/live/setup/launch',
      'POST /live/setup/launch',
      { method: 'POST', body: {}, clientId },
    );
  }

  async startLive(
    mode: 'resume' | 'new' = 'resume',
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    const path = mode === 'new' ? '/live/new' : '/live/start';
    return await this.jsonRequest<DaemonLiveStatus>(
      path,
      mode === 'new' ? 'POST /live/new' : 'POST /live/start',
      { method: 'POST', body: {}, clientId },
    );
  }

  async stopLive(clientId?: string): Promise<DaemonLiveStatus> {
    return await this.jsonRequest<DaemonLiveStatus>(
      '/live/stop',
      'POST /live/stop',
      { method: 'POST', body: {}, clientId },
    );
  }

  async setLiveMute(
    update: DaemonLiveMuteUpdate,
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    return await this.jsonRequest<DaemonLiveStatus>(
      '/live/mute',
      'POST /live/mute',
      { method: 'POST', body: update, clientId },
    );
  }

  async setLiveShortcut(
    shortcut: string,
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    return await this.jsonRequest<DaemonLiveStatus>(
      '/live/shortcut',
      'POST /live/shortcut',
      { method: 'POST', body: { shortcut }, clientId },
    );
  }

  /** @internal */
  async workspaceVoiceTranscriptionRequest(
    workspaceSelector: string,
    audio: DaemonVoiceAudioInput,
    opts: DaemonWorkspaceVoiceTranscribeOptions,
  ): Promise<DaemonWorkspaceVoiceTranscriptionResult> {
    return await this.voiceTranscriptionRequest(
      `/workspaces/${workspaceSelector}/voice/transcribe`,
      'POST /workspaces/:workspace/voice/transcribe',
      audio,
      opts,
    );
  }

  private async voiceTranscriptionRequest(
    path: string,
    label: string,
    audio: DaemonVoiceAudioInput,
    opts: DaemonWorkspaceVoiceTranscribeOptions,
  ): Promise<DaemonWorkspaceVoiceTranscriptionResult> {
    const query = opts.voiceModel
      ? `?${new URLSearchParams({ voiceModel: opts.voiceModel }).toString()}`
      : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}${path}${query}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': opts.mimeType }, opts.clientId),
        body: audio as BodyInit,
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, label);
        }
        return (await res.json()) as DaemonWorkspaceVoiceTranscriptionResult;
      },
      opts.timeoutMs ?? VOICE_TRANSCRIPTION_DEFAULT_TIMEOUT_MS,
      'rest',
    );
  }

  async workspaceTrust(opts?: {
    clientId?: string;
    statusVersion?: 1;
  }): Promise<DaemonWorkspaceTrustStatus>;
  async workspaceTrust(opts: {
    clientId?: string;
    statusVersion: 2;
  }): Promise<DaemonWorkspaceTrustStatus | DaemonWorkspaceTrustStatusV2>;
  async workspaceTrust(opts?: {
    clientId?: string;
    statusVersion?: 1 | 2;
  }): Promise<DaemonWorkspaceTrustStatusResponse> {
    const query = opts?.statusVersion === 2 ? '?statusVersion=2' : '';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/trust${query}`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/trust');
        }
        return (await res.json()) as DaemonWorkspaceTrustStatusResponse;
      },
    );
  }

  async requestWorkspaceTrustChange(
    request: DaemonWorkspaceTrustChangeRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceTrustChangeResult> {
    return await this.jsonRequest<DaemonWorkspaceTrustChangeResult>(
      '/workspace/trust/request',
      'POST /workspace/trust/request',
      { method: 'POST', body: request, clientId },
    );
  }

  /**
   * Record the primary workspace as trusted in the daemon host's
   * trusted-folders file. Requires operator authority over the daemon (the
   * loopback primary listener or a real bearer credential).
   */
  async grantWorkspaceTrust(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspaceTrustStatus> {
    return await this.jsonRequest<DaemonWorkspaceTrustStatus>(
      '/workspace/trust/grant',
      'POST /workspace/trust/grant',
      { method: 'POST', clientId: opts?.clientId },
    );
  }

  async workspacePermissions(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspacePermissionsStatus> {
    return await this.jsonRequest<DaemonWorkspacePermissionsStatus>(
      '/workspace/permissions',
      'GET /workspace/permissions',
      { clientId: opts?.clientId },
    );
  }

  /**
   * Replace one permission rule list.
   *
   * `capabilities.features` including `workspace_permissions` means the
   * daemon exposes the permissions surface. A write still needs a live ACP
   * session so the active child can receive the update; without one the
   * daemon rejects the request with `permission_session_required`.
   */
  async setWorkspacePermissionRules(
    scope: DaemonPermissionScope,
    ruleType: DaemonPermissionRuleType,
    rules: readonly string[],
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspacePermissionsStatus> {
    return await this.jsonRequest<DaemonWorkspacePermissionsStatus>(
      '/workspace/permissions',
      'POST /workspace/permissions',
      {
        method: 'POST',
        body: { scope, ruleType, rules: [...rules] },
        clientId: opts?.clientId,
      },
    );
  }

  /**
   * Convenience helper that appends a single rule to the specified scope/type
   * list. Performs a non-atomic read-modify-write: GETs the current rules,
   * appends the new rule locally, then POSTs the full replacement list.
   *
   * @remarks Not safe for concurrent use — a concurrent modification between
   * the GET and POST will be silently overwritten (lost-update / TOCTOU).
   */
  async addWorkspacePermissionRule(
    scope: DaemonPermissionScope,
    ruleType: DaemonPermissionRuleType,
    rule: string,
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspacePermissionsStatus> {
    const normalized = normalizePermissionRuleInput(rule);
    const current = await this.workspacePermissions(opts);
    const rules = current[scope].rules[ruleType];
    if (rules.includes(normalized)) return current;
    return await this.setWorkspacePermissionRules(
      scope,
      ruleType,
      [...rules, normalized],
      opts,
    );
  }

  /**
   * Convenience helper that removes a single rule from the specified scope/type
   * list. Performs a non-atomic read-modify-write: GETs the current rules,
   * removes the rule locally, then POSTs the full replacement list.
   *
   * @remarks Not safe for concurrent use — a concurrent modification between
   * the GET and POST will be silently overwritten (lost-update / TOCTOU).
   */
  async removeWorkspacePermissionRule(
    scope: DaemonPermissionScope,
    ruleType: DaemonPermissionRuleType,
    rule: string,
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspacePermissionsStatus> {
    const normalized = normalizePermissionRuleInput(rule);
    const current = await this.workspacePermissions(opts);
    const rules = current[scope].rules[ruleType];
    if (!rules.includes(normalized)) return current;
    return await this.setWorkspacePermissionRules(
      scope,
      ruleType,
      rules.filter((item) => item !== normalized),
      opts,
    );
  }

  /**
   * Restart a configured MCP server through the ACP child's
   * `McpClientManager`. The daemon pre-checks the live budget
   * snapshot; soft refusals (in-flight discovery,
   * disabled server, budget would exceed under `enforce` mode) come
   * back as 200 OK with `{restarted: false, skipped: true, reason}`.
   * Only hard errors (unknown server name, no live ACP channel)
   * surface as non-2xx.
   *
   * The daemon-side restart waits up to 5 minutes for stdio MCP
   * discovery; the SDK default allows that budget plus 30s headroom
   * so a slow but valid restart isn't
   * aborted client-side while the daemon continues working. Callers can pass a custom
   * `timeoutMs` when their threat model needs a tighter cap, or `0`
   * to disable the timeout entirely.
   *
   * `entryIndex` targets one pooled entry by index. Use `'*'` to
   * restart all entries for a pooled server.
   *
   * Pre-flight `caps.features.workspace_mcp_restart` before calling.
   */
  async restartMcpServer(
    serverName: string,
    opts?: { clientId?: string; entryIndex?: number | '*'; timeoutMs?: number },
  ): Promise<DaemonMcpRestartResult> {
    const query =
      opts?.entryIndex === undefined
        ? ''
        : `?entryIndex=${urlEncode(String(opts.entryIndex))}`;
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/${urlEncode(serverName)}/restart${query}`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/mcp/:server/restart',
          );
        }
        return (await res.json()) as DaemonMcpRestartResult;
      },
      opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  async reload(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<DaemonReloadResponse> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/reload`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/reload');
        }
        return (await res.json()) as DaemonReloadResponse;
      },
      opts?.timeoutMs,
    );
  }

  /**
   * Reload the daemon-managed channel worker: the daemon stops and relaunches
   * it so it re-reads settings.json (channels / proxy / per-channel model).
   * Requires an enabled runtime selection; otherwise the route responds 409.
   * Pre-flight the dynamic `channel_reload` capability.
   */
  async reloadChannelWorker(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<DaemonChannelReloadResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/channel/reload`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/channel/reload');
        }
        return (await res.json()) as DaemonChannelReloadResult;
      },
      opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
    );
  }

  async getChannelWorkerControl(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<DaemonChannelControlState> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/channel`,
      {
        method: 'GET',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/channel');
        }
        return (await res.json()) as DaemonChannelControlState;
      },
      opts?.timeoutMs,
    );
  }

  async setChannelWorkerSelection(
    selection: DaemonChannelSelection,
    opts?: { clientId?: string; timeoutMs?: number },
  ): Promise<DaemonChannelSetResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/channel`,
      {
        method: 'PUT',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({ selection }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'PUT /workspace/channel');
        }
        return (await res.json()) as DaemonChannelSetResult;
      },
      opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
    );
  }

  async stopChannelWorker(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<DaemonChannelStopResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/channel`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'DELETE /workspace/channel');
        }
        return (await res.json()) as DaemonChannelStopResult;
      },
      opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
    );
  }

  workspaceChannelTypes(
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelTypeCatalog> {
    return this.jsonRequest<DaemonChannelTypeCatalog>(
      '/workspace/channel-types',
      'GET /workspace/channel-types',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  workspaceChannels(
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelsSnapshot> {
    return this.jsonRequest<DaemonChannelsSnapshot>(
      '/workspace/channels',
      'GET /workspace/channels',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  workspaceChannelEvents(
    query?: DaemonChannelEventsQuery,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelEventsSnapshot> {
    return this.jsonRequest<DaemonChannelEventsSnapshot>(
      `/workspace/channels/events${channelEventsQuerySuffix(query)}`,
      'GET /workspace/channels/events',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  upsertWorkspaceChannel(
    name: string,
    request: DaemonChannelUpsertRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.jsonRequest<DaemonChannelMutationResult>(
      `/workspace/channels/${urlEncode(name)}`,
      'PUT /workspace/channels/:name',
      {
        method: 'PUT',
        body: request,
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  deleteWorkspaceChannel(
    name: string,
    request: DaemonRevisionRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.jsonRequest<DaemonChannelMutationResult>(
      `/workspace/channels/${urlEncode(name)}`,
      'DELETE /workspace/channels/:name',
      {
        method: 'DELETE',
        body: request,
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  setWorkspaceChannelStartup(
    name: string,
    request: DaemonChannelStartupRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.jsonRequest<DaemonChannelMutationResult>(
      `/workspace/channels/${urlEncode(name)}/startup`,
      'PUT /workspace/channels/:name/startup',
      {
        method: 'PUT',
        body: request,
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  startWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.workspaceChannelAction(name, 'start', opts);
  }

  stopWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.workspaceChannelAction(name, 'stop', opts);
  }

  restartWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.workspaceChannelAction(name, 'restart', opts);
  }

  workspaceChannelPairingRequests(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingRequestsSnapshot> {
    return this.jsonRequest<DaemonChannelPairingRequestsSnapshot>(
      `/workspace/channels/${urlEncode(name)}/pairing-requests`,
      'GET /workspace/channels/:name/pairing-requests',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  approveWorkspaceChannelPairing(
    name: string,
    request: DaemonChannelPairingApprovalRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingApprovalResult> {
    return this.jsonRequest<DaemonChannelPairingApprovalResult>(
      `/workspace/channels/${urlEncode(name)}/pairing-requests/approve`,
      'POST /workspace/channels/:name/pairing-requests/approve',
      {
        method: 'POST',
        body: request,
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  workspaceChannelPairingApprovals(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingApprovalsSnapshot> {
    return this.jsonRequest<DaemonChannelPairingApprovalsSnapshot>(
      `/workspace/channels/${urlEncode(name)}/pairing-approvals`,
      'GET /workspace/channels/:name/pairing-approvals',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  revokeWorkspaceChannelPairingApproval(
    name: string,
    request: DaemonChannelPairingRevocationRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingRevocationResult> {
    return this.jsonRequest<DaemonChannelPairingRevocationResult>(
      `/workspace/channels/${urlEncode(name)}/pairing-approvals`,
      'DELETE /workspace/channels/:name/pairing-approvals',
      {
        method: 'DELETE',
        body: request,
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  startWorkspaceChannelQrLogin(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginStartResult> {
    return this.jsonRequest<DaemonChannelQrLoginStartResult>(
      `/workspace/channels/${urlEncode(name)}/qr-login`,
      'POST /workspace/channels/:name/qr-login',
      {
        method: 'POST',
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  workspaceChannelQrLogin(
    loginId: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginView> {
    return this.jsonRequest<DaemonChannelQrLoginView>(
      `/workspace/channel-qr-logins/${urlEncode(loginId)}`,
      'GET /workspace/channel-qr-logins/:loginId',
      { clientId: opts?.clientId, timeoutMs: opts?.timeoutMs, mode: 'rest' },
    );
  }

  cancelWorkspaceChannelQrLogin(
    loginId: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginView> {
    return this.jsonRequest<DaemonChannelQrLoginView>(
      `/workspace/channel-qr-logins/${urlEncode(loginId)}`,
      'DELETE /workspace/channel-qr-logins/:loginId',
      {
        method: 'DELETE',
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  private workspaceChannelAction(
    name: string,
    action: 'start' | 'stop' | 'restart',
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.jsonRequest<DaemonChannelMutationResult>(
      `/workspace/channels/${urlEncode(name)}/${action}`,
      `POST /workspace/channels/:name/${action}`,
      {
        method: 'POST',
        body: {},
        clientId: opts?.clientId,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  async manageMcpServer(
    serverName: string,
    action: DaemonMcpManageAction,
    opts?: { clientId?: string; timeoutMs?: number },
  ): Promise<DaemonMcpManageResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/${urlEncode(serverName)}/${urlEncode(action)}`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'POST /workspace/mcp/:server/:action',
          );
        }
        return (await res.json()) as DaemonMcpManageResult;
      },
      opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  /**
   * Add (or replace) a runtime MCP server. The daemon
   * validates the config, starts the server, and emits an
   * `mcp_server_added` SSE event to all live sessions. Callers
   * pre-flight `caps.features.mcp_server_runtime_mutation` before
   * calling — older daemons return 404.
   */
  async addRuntimeMcpServer(
    request: DaemonRuntimeMcpAddRequest,
    opts?: { clientId?: string; timeoutMs?: number },
  ): Promise<DaemonRuntimeMcpAddResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/servers`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify(request),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/mcp/servers');
        }
        return (await res.json()) as DaemonRuntimeMcpAddResult;
      },
      opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  /**
   * Remove a runtime MCP server by name. The daemon
   * tears down the server process, removes it from the runtime
   * overlay, and emits an `mcp_server_removed` SSE event. Idempotent
   * at the HTTP level: if the server was never present the daemon
   * returns 200 with `{ skipped: true, reason: 'not_present' }`.
   * Pre-flight `caps.features.mcp_server_runtime_mutation` before
   * calling.
   */
  async removeRuntimeMcpServer(
    name: string,
    opts?: { clientId?: string; timeoutMs?: number },
  ): Promise<DaemonRuntimeMcpRemoveResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/mcp/servers/${urlEncode(name)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts?.clientId),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'DELETE /workspace/mcp/servers/:name',
          );
        }
        return (await res.json()) as DaemonRuntimeMcpRemoveResult;
      },
      opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  /**
   * Scaffold a `QWEN.md` at the daemon's bound
   * workspace root. Mechanical only — does NOT invoke the LLM. The
   * daemon writes an empty file; clients that want AI-driven content
   * fill should follow up with `POST /session/:id/prompt`.
   *
   * Default refuses to overwrite — when the file exists with non-
   * whitespace content the daemon returns 409
   * `workspace_init_conflict` with the existing path and size in the
   * body. Pass `opts.force: true` to overwrite unconditionally.
   *
   * Pre-flight `caps.features.workspace_init` before calling.
   */
  async initWorkspace(opts?: {
    force?: boolean;
    clientId?: string;
  }): Promise<DaemonInitWorkspaceResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/init`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify(opts?.force === true ? { force: true } : {}),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/init');
        }
        return (await res.json()) as DaemonInitWorkspaceResult;
      },
    );
  }

  async setupGithub(
    params: DaemonGithubSetupRequest,
    clientId?: string,
  ): Promise<DaemonGithubSetupResult> {
    return await this.jsonRequest<DaemonGithubSetupResult>(
      '/workspace/setup-github',
      'POST /workspace/setup-github',
      {
        method: 'POST',
        body: params,
        clientId,
        timeoutMs: GITHUB_SETUP_DEFAULT_TIMEOUT_MS,
      },
    );
  }

  /**
   * Switch the active model for a session. Backed by ACP's currently-unstable
   * `unstable_setSessionModel`; the daemon also publishes a `model_switched`
   * event so cross-client UIs can update.
   */
  async setSessionModel(
    sessionId: string,
    modelId: string,
    clientId?: string,
    options?: { persistDefault: false; modelSwitchGuard?: string },
  ): Promise<SetModelResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/model`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({
          modelId,
          ...(options?.persistDefault === false
            ? {
                _meta: {
                  [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
                  [MODEL_SWITCH_GUARD_META_KEY]: options.modelSwitchGuard,
                },
              }
            : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/model');
        }
        return (await res.json()) as SetModelResult;
      },
    );
  }

  /**
   * Record a per-turn satisfied/not-satisfied mark into the session's
   * telemetry pipeline as a `user_feedback` event. The daemon fills model
   * and approval mode from the live session Config; the caller supplies
   * only the turn's admitted prompt id and the mark direction. Clearing a
   * mark is client-local and has no wire call.
   */
  async rateSessionTurn(
    sessionId: string,
    promptId: string,
    rating: 'up' | 'down',
    clientId?: string,
  ): Promise<RateSessionTurnResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/feedback`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify({ promptId, rating }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/feedback');
        }
        return (await res.json()) as RateSessionTurnResult;
      },
    );
  }

  setSessionConfigOption(
    sessionId: string,
    configId: 'reasoning_effort',
    value: ReasoningSelection,
    clientOrOptions?:
      | string
      | (ReasoningSelectionOptions & { clientId?: string }),
  ): Promise<DaemonSessionConfigOptionResult>;
  setSessionConfigOption(
    sessionId: string,
    configId: 'workflow_mode',
    value: 'on' | 'off',
    clientOrOptions?: string | { clientId?: string },
  ): Promise<DaemonSessionConfigOptionResult>;
  async setSessionConfigOption(
    sessionId: string,
    configId: 'reasoning_effort' | 'workflow_mode',
    value: ReasoningSelection | 'on' | 'off',
    clientOrOptions?:
      | string
      | (ReasoningSelectionOptions & { clientId?: string }),
  ): Promise<DaemonSessionConfigOptionResult> {
    const options =
      typeof clientOrOptions === 'string'
        ? { clientId: clientOrOptions }
        : clientOrOptions;
    if (
      configId === 'workflow_mode' &&
      ((value !== 'on' && value !== 'off') ||
        options?.persist !== undefined ||
        options?.persistIfUnset !== undefined ||
        options?.persistModelPreference !== undefined)
    ) {
      throw new Error(
        'Workflow mode requires on/off and does not accept persist',
      );
    }
    const result = await this.jsonRequest<DaemonSessionConfigOptionResult>(
      `/session/${urlEncode(sessionId)}/config-option`,
      'POST /session/:id/config-option',
      {
        method: 'POST',
        body: {
          configId,
          value,
          ...(options?.persist !== undefined
            ? { persist: options.persist }
            : {}),
          ...(options?.persistIfUnset === true ? { persistIfUnset: true } : {}),
          ...(options?.persistModelPreference === true
            ? { persistModelPreference: true }
            : {}),
        },
        clientId: options?.clientId,
      },
    );
    // ACP returns configOptions only; a successful Workflow mode write has
    // already committed the session state before acknowledging the request.
    return configId === 'workflow_mode' && this.transport.type !== 'rest'
      ? { ...result, persisted: result.persisted ?? true }
      : result;
  }

  async setSessionLanguage(
    sessionId: string,
    language: string,
    opts?: { syncOutputLanguage?: boolean; clientId?: string },
  ): Promise<SetSessionLanguageResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/language`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts?.clientId,
        ),
        body: JSON.stringify({
          language,
          syncOutputLanguage: opts?.syncOutputLanguage ?? false,
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/language');
        }
        return (await res.json()) as SetSessionLanguageResult;
      },
    );
  }

  /**
   * Sessionless user-level language sync (`POST /language`). Succeeds with
   * zero sessions, so hosts can switch language before creating one.
   * Pre-flight `caps.features.includes('user_language_sync')` — daemons that
   * predate the route or were built without settings persistence 404.
   */
  async setUserLanguage(
    language: string,
    opts?: { syncOutputLanguage?: boolean; clientId?: string },
  ): Promise<SetUserLanguageResult> {
    return await this.jsonRequest<SetUserLanguageResult>(
      '/language',
      'POST /language',
      {
        method: 'POST',
        mode: 'rest',
        body: {
          language,
          syncOutputLanguage: opts?.syncOutputLanguage ?? false,
        },
        clientId: opts?.clientId,
      },
    );
  }

  /**
   * Send a prompt to the agent. Supports both blocking (legacy 200)
   * and non-blocking (202 + SSE `turn_complete`) daemon responses.
   *
   * For 202 daemons this opens a **temporary** SSE subscription to
   * await the matching `turn_complete`/`turn_error`. Callers that
   * already manage a long-lived SSE subscription (e.g.
   * `DaemonSessionClient`) should prefer {@link promptNonBlocking}
   * and correlate via their existing event stream to avoid the extra
   * connection.
   */
  async prompt(
    sessionId: string,
    req: PromptRequest,
    signal?: AbortSignal,
    clientId?: string,
  ): Promise<PromptResult> {
    const capabilityCheck = this.requirePromptCapabilities(req, signal);
    if (capabilityCheck) await capabilityCheck;
    const releasePromptSlot = this.reservePromptSlot(sessionId);
    let releaseOnExit = true;
    try {
      const res = await this.transport.fetch(
        `${this.baseUrl}/session/${urlEncode(sessionId)}/prompt`,
        {
          method: 'POST',
          headers: this.headers(
            { 'Content-Type': 'application/json' },
            clientId,
          ),
          body: this.promptBody(req),
          signal,
        },
      );

      if (res.status === 202) {
        const accept = await this.readPromptAcceptance(res, req);
        releaseOnExit = false;
        try {
          return await this._awaitTurnComplete(
            sessionId,
            accept.promptId,
            accept.lastEventId,
            signal,
            clientId,
            accept.eventEpoch,
          );
        } finally {
          releasePromptSlot();
        }
      }

      if (!res.ok) {
        throw await this.failOnError(
          res,
          'POST /session/:id/prompt',
          sessionId,
        );
      }
      if (req.pinExtensions || req.promptId !== undefined) {
        void discardResponseBody(res);
        throw new Error(
          req.pinExtensions
            ? 'Expected an extension generation admission receipt'
            : 'Expected a prompt ID admission receipt',
        );
      }
      return (await res.json()) as PromptResult;
    } finally {
      if (releaseOnExit) releasePromptSlot();
    }
  }

  /**
   * Fire-and-forget prompt trigger. Returns the 202 acceptance
   * envelope (`{ promptId, lastEventId }`) without waiting for the
   * turn to complete. The caller is responsible for observing
   * `turn_complete` / `turn_error` on the session's SSE stream,
   * matching by `promptId`.
   *
   * This is the recommended path for callers that already maintain a
   * long-lived SSE subscription (like `DaemonSessionClient`) —
   * avoids the extra SSE connection that {@link prompt} opens for
   * the temporary 202 fallback.
   *
   * Falls back to `prompt()` for legacy 200 daemons.
   *
   * Note: this method does not enforce the local pending-prompt cap.
   * Callers that need early-fail behavior should use {@link prompt} or
   * reserve a slot before calling this method.
   */
  async promptNonBlocking(
    sessionId: string,
    req: PromptRequest,
    signal?: AbortSignal,
    clientId?: string,
  ): Promise<NonBlockingPromptAccepted | PromptResult> {
    const capabilityCheck = this.requirePromptCapabilities(req, signal);
    if (capabilityCheck) await capabilityCheck;
    const res = await this.transport.fetch(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/prompt`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: this.promptBody(req),
        signal,
      },
    );

    if (res.status === 202) {
      return this.readPromptAcceptance(res, req);
    }

    if (!res.ok) {
      throw await this.failOnError(res, 'POST /session/:id/prompt', sessionId);
    }
    if (req.pinExtensions || req.promptId !== undefined) {
      void discardResponseBody(res);
      throw new Error(
        req.pinExtensions
          ? 'Expected an extension generation admission receipt'
          : 'Expected a prompt ID admission receipt',
      );
    }
    return (await res.json()) as PromptResult;
  }

  private promptBody(req: PromptRequest): string {
    if (req._meta?.['qwen.clientType'] !== undefined) {
      return JSON.stringify(req);
    }
    return JSON.stringify({
      ...req,
      _meta: { ...req._meta, 'qwen.clientType': this.clientType },
    });
  }

  private requirePromptCapabilities(
    req: PromptRequest,
    signal?: AbortSignal,
  ): Promise<void> | undefined {
    signal?.throwIfAborted();
    // JavaScript and structurally typed callers can still pass removed options.
    for (const field of [
      'pinSkills',
      'requireSessionSkillEffects',
      'expectedSkillDigest',
    ] as const) {
      const value: unknown = Reflect.get(req, field);
      if (
        value !== undefined &&
        (field === 'expectedSkillDigest' || value !== false)
      ) {
        throw new Error(
          'Skill snapshots are no longer supported. Remove ' + field,
        );
      }
    }
    const generation = req.expectedExtensionGeneration;
    if (
      req.pinExtensions
        ? typeof generation !== 'number' ||
          !Number.isSafeInteger(generation) ||
          generation < 0
        : generation !== undefined
    )
      throw new Error(
        'pinExtensions requires a nonnegative safe expectedExtensionGeneration',
      );
    if (!req.pinExtensions && req.promptId === undefined) return undefined;
    const features = req.pinExtensions
      ? ['turn_extension_lease_only', 'turn_extension_store_lease']
      : [];
    if (req.promptId !== undefined) features.push('caller_prompt_id');

    return this.capabilities().then((caps) => {
      signal?.throwIfAborted();
      const advertised = normalizeCapabilityFeatures(caps.features);
      for (const feature of features) {
        if (!advertised || !advertised.includes(feature)) {
          throw new DaemonCapabilityMissingError(
            feature,
            `daemon does not advertise the ${feature} feature`,
          );
        }
      }
    });
  }

  private async readPromptAcceptance(
    res: Response,
    req: PromptRequest,
  ): Promise<NonBlockingPromptAccepted> {
    const accepted = (await res.json()) as NonBlockingPromptAccepted;
    if (req.promptId !== undefined && accepted?.promptId !== req.promptId) {
      throw new Error('Daemon did not confirm the requested promptId');
    }
    if (
      req.pinExtensions &&
      (!accepted ||
        typeof accepted.promptId !== 'string' ||
        !accepted.promptId ||
        !Number.isSafeInteger(accepted.lastEventId) ||
        accepted.lastEventId < 0)
    )
      throw new Error('Daemon did not return a usable pinned prompt receipt');
    if (
      req.pinExtensions &&
      (req.expectedExtensionGeneration === undefined ||
        accepted.extensionGeneration !== req.expectedExtensionGeneration)
    )
      throw new Error(
        'Daemon did not confirm the requested extension generation',
      );
    return accepted;
  }

  private async _awaitTurnComplete(
    sessionId: string,
    promptId: string,
    lastEventId: number,
    signal?: AbortSignal,
    clientId?: string,
    eventEpoch?: string,
  ): Promise<PromptResult> {
    const sseAbort = new AbortController();
    const composedSignal = signal
      ? composeAbortSignals([signal, sseAbort.signal])
      : sseAbort.signal;

    try {
      const events = this.subscribeEvents(sessionId, {
        lastEventId,
        // Cursor and epoch both come from the 202 envelope: a daemon
        // restart between the 202 and this subscribe is detected as an
        // epoch mismatch instead of silently mis-resuming (DAEMON-001).
        ...(eventEpoch !== undefined ? { epoch: eventEpoch } : {}),
        signal: composedSignal,
      });
      for await (const event of events) {
        const result = matchTurnEvent(event, promptId);
        if (result !== undefined) return result;
      }
      signal?.throwIfAborted();
      throw new Error('SSE stream ended');
    } catch (err) {
      if (
        signal?.aborted &&
        (err === signal.reason ||
          (err instanceof DOMException && err.name === 'AbortError'))
      ) {
        this.cancel(sessionId, clientId, {
          cancelReason: 'interrupted',
        }).catch(() => {});
        throw err instanceof Error
          ? err
          : new DOMException('The operation was aborted.', 'AbortError');
      }
      throw err;
    } finally {
      if (!sseAbort.signal.aborted) sseAbort.abort();
    }
  }

  /**
   * Bump the daemon's last-seen bookkeeping for this session. The
   * route is short-lived — drives diagnostics and future revocation
   * policy -- so it goes through the standard
   * `fetchTimeoutMs`. Older daemons return 404 for
   * `/heartbeat`; clients should pre-flight
   * `caps.features.client_heartbeat` before calling.
   */
  async heartbeat(
    sessionId: string,
    clientId?: string,
  ): Promise<HeartbeatResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/heartbeat`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/heartbeat');
        }
        return (await res.json()) as HeartbeatResult;
      },
    );
  }

  async cancel(
    sessionId: string,
    clientId?: string,
    options?: { cancelReason?: 'user' | 'interrupted' },
  ): Promise<void> {
    await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/cancel`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(
          options?.cancelReason
            ? { _meta: { 'qwen.cancelReason': options.cancelReason } }
            : {},
        ),
      },
      async (res) => {
        if (!res.ok && res.status !== 204) {
          throw await this.failOnError(res, 'POST /session/:id/cancel');
        }
        // Drain so undici doesn't keep the socket pinned waiting for
        // the consumer (matches the respondToPermission rationale).
        try {
          await res.body?.cancel();
        } catch {
          /* body already consumed or no body */
        }
      },
    );
  }

  async retryNow(
    sessionId: string,
    clientId?: string,
  ): Promise<{ skipped: boolean }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/retry-now`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: '{}',
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /session/:id/retry-now');
        }
        return (await res.json()) as { skipped: boolean };
      },
    );
  }

  // -- Events stream -----------------------------------------------------

  async *subscribeEvents(
    sessionId: string,
    opts: SubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent> {
    yield* this.transport.subscribeEvents(sessionId, {
      workspaceCwd: opts.workspaceCwd,
      lastEventId: opts.lastEventId,
      epoch: opts.epoch,
      onEpoch: opts.onEpoch,
      maxQueued: opts.maxQueued,
      clientId: opts.clientId,
      sseConnectReason: opts.sseConnectReason,
      previousSseStreamId: opts.previousSseStreamId,
      onSseStreamAccepted: opts.onSseStreamAccepted,
      onEventStreamReady: opts.onEventStreamReady,
      signal: opts.signal,
      connectTimeoutMs: this.fetchTimeoutMs || undefined,
      sseReadIdleTimeoutMs: opts.sseReadIdleTimeoutMs,
      onActivity: opts.onActivity,
      minStreamActivityAt: opts.minStreamActivityAt,
    });
  }

  // -- Permissions -------------------------------------------------------

  /**
   * Cast a permission vote. Returns true when the daemon accepted the vote,
   * false on 404 (request unknown or already resolved by another client —
   * the typical "lost the race" outcome under multi-client fan-out).
   */
  async respondToPermission(
    requestId: string,
    response: PermissionResponse,
    clientId?: string,
  ): Promise<boolean> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/permission/${urlEncode(requestId)}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(response),
      },
      async (res) => {
        if (res.status === 200) {
          // Drain the body so undici doesn't keep the underlying socket
          // pinned waiting for the consumer. On long-running clients with
          // frequent permission votes this would exhaust the connection
          // pool. Use `res.body?.cancel()` rather than `await res.json()`
          // because the daemon returns `{}` (no useful payload here) and
          // cancel is cheaper than a parse round-trip.
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body */
          }
          return true;
        }
        if (res.status === 404) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body */
          }
          return false;
        }
        throw await this.failOnError(res, 'POST /permission/:requestId');
      },
    );
  }

  /**
   * Cast a permission vote against an explicit daemon session. New clients
   * should prefer this once `capabilities.features` includes
   * `session_permission_vote`; the legacy request-id-only route remains for
   * older daemons.
   */
  async respondToSessionPermission(
    sessionId: string,
    requestId: string,
    response: PermissionResponse,
    clientId?: string,
  ): Promise<boolean> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/permission/${urlEncode(requestId)}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(response),
      },
      async (res) => {
        if (res.status === 200) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body */
          }
          return true;
        }
        if (res.status === 404) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body */
          }
          return false;
        }
        throw await this.failOnError(
          res,
          'POST /session/:id/permission/:requestId',
        );
      },
    );
  }

  // -- Session lifecycle ---------------------------------------------------

  /**
   * Close a daemon session. The daemon treats DELETE as idempotent for SDK
   * callers: both 204 (closed) and 404 (already gone) resolve successfully.
   */
  async closeSession(
    sessionId: string,
    clientId?: string,
    options?: { requireIdle?: boolean },
  ): Promise<void> {
    const requestedRequireIdle: unknown = options?.requireIdle;
    if (
      requestedRequireIdle !== undefined &&
      typeof requestedRequireIdle !== 'boolean'
    ) {
      throw new TypeError('`requireIdle` must be a boolean');
    }
    const requireIdle = requestedRequireIdle === true;
    if (requireIdle) {
      const caps = await this.capabilities();
      if (caps.sessionCloseRequireIdle !== true) {
        throw new DaemonCapabilityMissingError(
          'sessionCloseRequireIdle',
          'daemon cannot guarantee idle-only session close; omit requireIdle to force close',
        );
      }
    }
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}${requireIdle ? '?requireIdle=true' : ''}`,
      {
        method: 'DELETE',
        headers: this.headers({}, clientId),
      },
      async (res) => {
        if (res.status === 204 || res.status === 404) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body */
          }
          return;
        }
        throw await this.failOnError(res, 'DELETE /session/:id');
      },
    );
  }

  async detachSession(
    sessionId: string,
    clientId?: string,
    opts?: { keepalive?: boolean },
  ): Promise<void> {
    if (!clientId) return;
    const headers = this.headers({}, clientId);
    return this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/detach`,
      opts?.keepalive
        ? { method: 'POST', headers, keepalive: true }
        : { method: 'POST', headers },
      async (res) => {
        if (res.status !== 204 && res.status !== 404)
          throw await this.failOnError(res, 'POST /session/:id/detach');
        await res.body?.cancel().catch(() => {});
      },
      opts?.keepalive ? 0 : undefined,
    );
  }

  async deleteSessionsData(
    sessionIds: string[],
    clientIdOrOptions?:
      | string
      | { requireIdle?: boolean; includeChildren?: boolean },
    clientId?: string,
  ): Promise<{
    removed: string[];
    notFound: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }> {
    const options =
      typeof clientIdOrOptions === 'object' ? clientIdOrOptions : undefined;
    return await this.fetchWithTimeout(
      `${this.baseUrl}/sessions/delete`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          typeof clientIdOrOptions === 'string' ? clientIdOrOptions : clientId,
        ),
        body: JSON.stringify({
          sessionIds,
          ...(options?.requireIdle !== undefined
            ? { requireIdle: options.requireIdle }
            : {}),
          ...(options?.includeChildren !== undefined
            ? { includeChildren: options.includeChildren }
            : {}),
        }),
      },
      async (res) => {
        if (res.ok) {
          return (await res.json()) as {
            removed: string[];
            notFound: string[];
            errors: Array<{ sessionId: string; error: string }>;
          };
        }
        throw await this.failOnError(res, 'POST /sessions/delete');
      },
    );
  }

  async archiveSessionsData(
    sessionIds: string[],
    clientIdOrOptions?:
      | string
      | { resolveConflicts?: boolean; requireIdle?: boolean },
    clientId?: string,
  ): Promise<DaemonArchiveSessionsResult> {
    const options =
      typeof clientIdOrOptions === 'object' ? clientIdOrOptions : undefined;
    return await this.fetchWithTimeout(
      `${this.baseUrl}/sessions/archive`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          typeof clientIdOrOptions === 'string' ? clientIdOrOptions : clientId,
        ),
        body: JSON.stringify({
          sessionIds,
          ...(options?.resolveConflicts !== undefined
            ? { resolveConflicts: options.resolveConflicts }
            : {}),
          ...(options?.requireIdle !== undefined
            ? { requireIdle: options.requireIdle }
            : {}),
        }),
      },
      async (res) => {
        if (res.ok) {
          return (await res.json()) as DaemonArchiveSessionsResult;
        }
        throw await this.failOnError(res, 'POST /sessions/archive');
      },
    );
  }

  async unarchiveSessionsData(
    sessionIds: string[],
    clientIdOrOptions?: string | { resolveConflicts?: boolean },
    clientId?: string,
  ): Promise<DaemonUnarchiveSessionsResult> {
    const options =
      typeof clientIdOrOptions === 'object' ? clientIdOrOptions : undefined;
    return await this.fetchWithTimeout(
      `${this.baseUrl}/sessions/unarchive`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          typeof clientIdOrOptions === 'string' ? clientIdOrOptions : clientId,
        ),
        body: JSON.stringify({
          sessionIds,
          ...(options?.resolveConflicts !== undefined
            ? { resolveConflicts: options.resolveConflicts }
            : {}),
        }),
      },
      async (res) => {
        if (res.ok) {
          return (await res.json()) as DaemonUnarchiveSessionsResult;
        }
        throw await this.failOnError(res, 'POST /sessions/unarchive');
      },
    );
  }

  // -- Auth device-flow ---------------------------------------------------

  async getSubscriptionConfig(
    opts: { signal?: AbortSignal } = {},
  ): Promise<DaemonSubscriptionConfig> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription${this.subscriptionPaywallQuery}`,
      { headers: this.headers({}), signal: opts.signal },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'GET /auth/subscription');
        return (await res.json()) as DaemonSubscriptionConfig;
      },
    );
  }

  async startSubscriptionLogin(): Promise<DaemonSubscriptionFlow> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription/flows${this.subscriptionPaywallQuery}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: '{}',
      },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'POST /auth/subscription/flows');
        return (await res.json()) as DaemonSubscriptionFlow;
      },
    );
  }

  async getSubscriptionLogin(
    id: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<DaemonSubscriptionFlow> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription/flows/${urlEncode(id)}`,
      { headers: this.headers({}), signal: opts.signal },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'GET /auth/subscription/flows/:id');
        return (await res.json()) as DaemonSubscriptionFlow;
      },
    );
  }

  async cancelSubscriptionLogin(id: string): Promise<void> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription/flows/${urlEncode(id)}`,
      { method: 'DELETE', headers: this.headers({}) },
      async (res) => {
        if (res.status !== 204 && res.status !== 404)
          throw await this.failOnError(
            res,
            'DELETE /auth/subscription/flows/:id',
          );
        void discardResponseBody(res);
      },
    );
  }

  async getSubscriptionUserInfo(
    opts: { signal?: AbortSignal } = {},
  ): Promise<DaemonSubscriptionUserInfo | null> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription/userinfo`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: '{}',
        signal: opts.signal,
      },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'POST /auth/subscription/userinfo');
        return (await res.json()) as DaemonSubscriptionUserInfo | null;
      },
    );
  }

  async getSubscriptionDefaultModel(
    opts: { signal?: AbortSignal; settingsScope?: 'provider' } = {},
  ): Promise<{
    modelId: string;
    runtimeSync?: DaemonModelProviderRuntimeSyncResult;
  }> {
    const route = '/auth/subscription/model';
    return this.fetchWithTimeout(
      `${this.baseUrl}${route}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ settingsScope: opts.settingsScope }),
        signal: opts.signal,
      },
      async (res) => {
        if (!res.ok) throw await this.failOnError(res, `POST ${route}`);
        return (await res.json()) as {
          modelId: string;
          runtimeSync?: DaemonModelProviderRuntimeSyncResult;
        };
      },
      opts.settingsScope === 'provider' && !this.hasExplicitFetchTimeout
        ? SUBSCRIPTION_ACTIVATION_TIMEOUT_MS
        : undefined,
    );
  }

  async signOutSubscription(): Promise<void> {
    return this.fetchWithTimeout(
      `${this.baseUrl}/auth/subscription/revoke`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: '{}',
      },
      async (res) => {
        if (!res.ok)
          throw await this.failOnError(res, 'POST /auth/subscription/revoke');
      },
    );
  }

  /**
   * Start an OAuth device-flow login for the given provider. The daemon
   * polls the IdP in the background and emits typed `auth_device_flow_*`
   * SSE events; callers can also poll `getDeviceFlow(...)`.
   *
   * Per-provider singleton: a repeat call while a flow is already pending
   * for the same provider is an idempotent take-over and returns the
   * existing entry rather than starting a fresh IdP request. The
   * `attached` field on the result distinguishes the two cases.
   */
  async startDeviceFlow(opts: {
    providerId: DaemonAuthProviderId;
    clientId?: string;
  }): Promise<DaemonDeviceFlowStartResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/device-flow`,
      {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json' },
          opts.clientId,
        ),
        body: JSON.stringify({ providerId: opts.providerId }),
      },
      async (res) => {
        if (res.status !== 200 && res.status !== 201) {
          throw await this.failOnError(res, 'POST /workspace/auth/device-flow');
        }
        return (await res.json()) as DaemonDeviceFlowStartResult;
      },
    );
  }

  async getDeviceFlow(
    deviceFlowId: string,
    opts: { clientId?: string; signal?: AbortSignal } = {},
  ): Promise<DaemonDeviceFlowState> {
    // Forward `signal` into `fetchWithTimeout`, which composes it
    // with the per-request `fetchTimeoutMs` controller. Without this,
    // an `awaitCompletion` caller that aborts mid-poll could not cancel
    // the in-flight GET -- only the post-await guard would notice, but
    // that runs only after the body is already settled (or the
    // daemon-side `fetchTimeoutMs` fires, which can be 30s+).
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/device-flow/${urlEncode(deviceFlowId)}`,
      { headers: this.headers({}, opts.clientId), signal: opts.signal },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /workspace/auth/device-flow/:id',
          );
        }
        return (await res.json()) as DaemonDeviceFlowState;
      },
    );
  }

  /**
   * Cancel a pending device-flow. Idempotent: terminal entries return
   * 204 (no-op); unknown ids return 404 — both resolve here, matching
   * the SDK's `closeSession` shape.
   */
  async cancelDeviceFlow(
    deviceFlowId: string,
    opts: { clientId?: string } = {},
  ): Promise<void> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/device-flow/${urlEncode(deviceFlowId)}`,
      {
        method: 'DELETE',
        headers: this.headers({}, opts.clientId),
      },
      async (res) => {
        if (res.status === 204 || res.status === 404) {
          try {
            await res.body?.cancel();
          } catch {
            /* body already consumed or no body */
          }
          return;
        }
        throw await this.failOnError(
          res,
          'DELETE /workspace/auth/device-flow/:id',
        );
      },
    );
  }

  /** Snapshot of persisted auth credentials + currently pending device-flows. */
  async getAuthStatus(
    opts: { clientId?: string } = {},
  ): Promise<DaemonAuthStatusSnapshot> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/status`,
      { headers: this.headers({}, opts.clientId) },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/auth/status');
        }
        return (await res.json()) as DaemonAuthStatusSnapshot;
      },
    );
  }

  async getAuthProviders(): Promise<DaemonAuthProviderCatalog> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/providers`,
      { headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'GET /workspace/auth/providers');
        }
        return (await res.json()) as DaemonAuthProviderCatalog;
      },
    );
  }

  async installAuthProvider(
    req: DaemonAuthProviderInstallRequest,
  ): Promise<DaemonAuthProviderInstallResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace/auth/provider`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(req),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspace/auth/provider');
        }
        return (await res.json()) as DaemonAuthProviderInstallResult;
      },
      this.hasExplicitFetchTimeout
        ? undefined
        : DEFAULT_PROVIDER_MUTATION_TIMEOUT_MS,
    );
  }

  async addWorkspace(
    cwd: string,
    options: { persist?: boolean; displayName?: string } = {},
  ): Promise<{
    id: string;
    cwd: string;
    displayName?: string;
    primary: boolean;
    trusted: boolean;
    persisted?: boolean;
  }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspaces`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          cwd,
          ...(options.persist ? { persist: true } : {}),
          ...(options.displayName !== undefined
            ? { displayName: options.displayName }
            : {}),
        }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspaces');
        }
        return (await res.json()) as {
          id: string;
          cwd: string;
          displayName?: string;
          primary: boolean;
          trusted: boolean;
          persisted?: boolean;
        };
      },
    );
  }

  async getWorkspaceOrder(): Promise<{ cwds: string[] }> {
    return this.jsonRequest('/workspace-order', 'GET /workspace-order', {
      mode: 'rest',
    });
  }

  async setWorkspaceOrder(
    cwds: readonly string[],
  ): Promise<{ cwds: string[] }> {
    return this.jsonRequest('/workspace-order', 'POST /workspace-order', {
      method: 'POST',
      body: { cwds },
      mode: 'rest',
    });
  }

  async updateWorkspace(
    workspaceSelector: string,
    update: DaemonWorkspaceUpdate,
  ): Promise<DaemonWorkspaceCapability> {
    return await this.workspaceJsonRequest<DaemonWorkspaceCapability>(
      urlEncode(workspaceSelector),
      '',
      'PATCH /workspaces/:workspace',
      { method: 'PATCH', body: update, mode: 'rest' },
    );
  }

  /** Requests a process-local workspace in a daemon-managed empty directory. */
  async addScratchWorkspace(): Promise<{
    id: string;
    cwd: string;
    primary: boolean;
    trusted: boolean;
    persisted: false;
  }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspaces`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ kind: 'scratch' }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspaces');
        }
        return (await res.json()) as {
          id: string;
          cwd: string;
          primary: boolean;
          trusted: boolean;
          persisted: false;
        };
      },
    );
  }

  /** Starts an asynchronous clone of `url` into a new `target` directory. */
  async startGitWorkspaceClone(input: {
    url: string;
    target: string;
  }): Promise<{ jobId: string }> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspaces`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ kind: 'git', ...input }),
      },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(res, 'POST /workspaces { kind: "git" }');
        }
        return (await res.json()) as { jobId: string };
      },
    );
  }

  async getGitWorkspaceCloneJob(jobId: string): Promise<DaemonGitCloneJob> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace-git-clone-jobs/${urlEncode(jobId)}`,
      { method: 'GET', headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'GET /workspace-git-clone-jobs/:jobId',
          );
        }
        return (await res.json()) as DaemonGitCloneJob;
      },
    );
  }

  async cancelGitWorkspaceClone(jobId: string): Promise<DaemonGitCloneJob> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/workspace-git-clone-jobs/${urlEncode(jobId)}`,
      { method: 'DELETE', headers: this.headers() },
      async (res) => {
        if (!res.ok) {
          throw await this.failOnError(
            res,
            'DELETE /workspace-git-clone-jobs/:jobId',
          );
        }
        return (await res.json()) as DaemonGitCloneJob;
      },
    );
  }

  // -- Lifecycle / disposal ------------------------------------------------

  /**
   * Release transport resources (WS close, etc.). Idempotent.
   * After `dispose()`, further calls to `fetch` / `subscribeEvents`
   * on the underlying transport throw `DaemonTransportClosedError`.
   */
  dispose(): void {
    resetCapabilitiesCache(this.capabilitiesCache);
    this.etagCache.clear();
    // Dropping in-flight entries makes the next workspace-providers call
    // start a fresh request, which the disposed transport rejects with
    // DaemonTransportClosedError — matching how every other post-dispose
    // request behaves. The settle handlers' identity guard keeps a late
    // settle from deleting a newer entry after this clear.
    this.workspaceProvidersInFlight.clear();
    this.transport.dispose();
  }

  callMcpAppTool(
    sessionId: string,
    request: DaemonMcpAppToolCall,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<DaemonMcpAppToolResult> {
    return this.jsonRequest(
      `/session/${encodeURIComponent(sessionId)}/mcp-app/tools/call`,
      'MCP App tool call failed',
      {
        method: 'POST',
        body: request,
        clientId,
        signal,
        timeoutMs: 310_000,
        mode: 'rest',
      },
    );
  }

  getGeneratedUiState(
    sessionId: string,
    cardId: string,
    clientId: string,
  ): Promise<DaemonGeneratedUiState> {
    return this.jsonRequest(
      `/session/${urlEncode(sessionId)}/generated-ui/state/${urlEncode(cardId)}`,
      'GET /session/:id/generated-ui/state/:cardId',
      { clientId, mode: 'rest' },
    );
  }

  /** Stale and oversized writes resolve with their outcome; other failures throw. */
  async setGeneratedUiState(
    sessionId: string,
    cardId: string,
    write: { baseRevision: number; value: unknown },
    clientId: string,
  ): Promise<DaemonGeneratedUiStateWriteResult> {
    const label = 'PUT /session/:id/generated-ui/state/:cardId';
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/generated-ui/state/${urlEncode(cardId)}`,
      {
        method: 'PUT',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(write),
      },
      async (res) => {
        // 409 also covers the card limit, which is an error without an outcome.
        if (res.status !== 409 && res.status !== 413 && !res.ok)
          throw await this.failOnError(res, label);
        const body = (await res.json()) as {
          outcome?: unknown;
          error?: unknown;
        };
        if (
          body.outcome === 'saved' ||
          body.outcome === 'stale' ||
          body.outcome === 'too_large'
        )
          return body as DaemonGeneratedUiStateWriteResult;
        throw new DaemonHttpError(
          res.status,
          body,
          `${label}: ${typeof body.error === 'string' ? body.error : `HTTP ${res.status}`}`,
        );
      },
      undefined,
      'rest',
    );
  }

  listSessionSources(
    sessionId: string,
    clientId?: string,
    options?: { includeSessions?: boolean },
  ): Promise<SessionSourcesResult> {
    return this.jsonRequest(
      `/session/${urlEncode(sessionId)}/sources${options?.includeSessions ? '?includeSessions=true' : ''}`,
      'GET /session/:id/sources',
      { clientId, mode: 'rest' },
    );
  }

  upsertSessionSource(
    sessionId: string,
    source: SessionSourceInput,
    clientId?: string,
  ): Promise<SessionSourceUpsertResult> {
    return this.jsonRequest(
      `/session/${urlEncode(sessionId)}/sources`,
      'POST /session/:id/sources',
      { method: 'POST', body: source, clientId, mode: 'rest' },
    );
  }

  removeSessionSource(
    sessionId: string,
    sourceId: string,
    clientId?: string,
  ): Promise<SessionSourceRemoveResult> {
    return this.jsonRequest(
      `/session/${urlEncode(sessionId)}/sources/${urlEncode(sourceId)}`,
      'DELETE /session/:id/sources/:sourceId',
      { method: 'DELETE', clientId, mode: 'rest' },
    );
  }

  // -- Session artifacts ---------------------------------------------------

  async listSessionArtifacts(
    sessionId: string,
    clientId?: string,
    filter?: DaemonSessionArtifactListFilter,
  ): Promise<DaemonSessionArtifactsEnvelope> {
    return await this.jsonRequest<DaemonSessionArtifactsEnvelope>(
      buildSessionArtifactsPath(sessionId, filter),
      'GET /session/:id/artifacts',
      { clientId },
    );
  }

  async addSessionArtifact(
    sessionId: string,
    artifact: DaemonSessionArtifactInput,
    clientId?: string,
  ): Promise<DaemonSessionArtifactMutationResult> {
    return await this.jsonRequest<DaemonSessionArtifactMutationResult>(
      `/session/${urlEncode(sessionId)}/artifacts`,
      'POST /session/:id/artifacts',
      { method: 'POST', body: artifact, clientId },
    );
  }

  async removeSessionArtifact(
    sessionId: string,
    artifactId: string,
    clientId?: string,
  ): Promise<DaemonSessionArtifactMutationResult> {
    return await this.jsonRequest<DaemonSessionArtifactMutationResult>(
      `/session/${urlEncode(sessionId)}/artifacts/${urlEncode(artifactId)}`,
      'DELETE /session/:id/artifacts/:artifactId',
      { method: 'DELETE', clientId },
    );
  }

  // -- Session metadata ----------------------------------------------------

  /**
   * Patch mutable session metadata and return the effective stored metadata
   * reported by the daemon.
   */
  async updateSessionMetadata(
    sessionId: string,
    metadata: import('./session-pr.js').SessionMetadataInput,
    clientId?: string,
  ): Promise<SessionMetadataResult> {
    return await this.fetchWithTimeout(
      `${this.baseUrl}/session/${urlEncode(sessionId)}/metadata`,
      {
        method: 'PATCH',
        headers: this.headers({ 'Content-Type': 'application/json' }, clientId),
        body: JSON.stringify(metadata),
      },
      async (res) => {
        if (res.status === 200) {
          const body = (await res.json()) as {
            displayName?: unknown;
            prs?: unknown;
            unboundPr?: unknown;
          };
          const result: SessionMetadataResult = {};
          if (typeof body.displayName === 'string') {
            result.displayName = body.displayName;
          }
          if (Array.isArray(body.prs)) {
            // Per-entry gate: a buggy or hostile daemon response cannot
            // surface a non-http(s) url or malformed number downstream (the
            // tooltip renders these as links). Valid entries survive; an
            // explicit empty array (last binding removed) is preserved.
            const valid = body.prs.filter(isDaemonSessionPrInfo);
            if (valid.length > 0 || body.prs.length === 0) result.prs = valid;
          }
          if (isDaemonSessionPrInfo(body.unboundPr)) {
            result.unboundPr = body.unboundPr;
          }
          return result;
        }
        throw await this.failOnError(res, 'PATCH /session/:id/metadata');
      },
    );
  }
}

export class WorkspaceDaemonClient extends WorkspaceSessionHistory {
  private readonly prViewedNodeIds = new WorkspacePrViewedNodeIdStore();

  async restoreWorktreeSession(
    sessionId: string,
    req: RestoreWorktreeSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonRestoredSession> {
    // workspaceByCwd stores an encoded URL selector, not a filesystem path.
    const selector = decodeURIComponent(this.workspaceSelector);
    const workspaceCwd =
      req.workspaceCwd ??
      (selector.startsWith('/') ||
      /^[A-Za-z]:[\\/]/.test(selector) ||
      selector.startsWith('\\\\')
        ? selector
        : undefined);
    if (workspaceCwd === undefined) {
      throw new Error('Worktree restore requires a registered workspace cwd');
    }
    return await this.client.restoreWorktreeSession(
      sessionId,
      { ...req, workspaceCwd },
      clientId,
    );
  }

  modelPreferences(): Promise<DaemonModelPreferences> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/model-preferences',
      'GET /workspaces/:workspace/model-preferences',
      { mode: 'rest' },
    );
  }

  updateModelPreferences(
    patch: DaemonModelPreferencesPatch,
  ): Promise<DaemonModelPreferences> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/model-preferences',
      'PATCH /workspaces/:workspace/model-preferences',
      { method: 'PATCH', body: patch, mode: 'rest' },
    );
  }

  workspaceMcp(): Promise<DaemonWorkspaceMcpStatus> {
    return this.get('/mcp', 'GET /workspaces/:workspace/mcp');
  }

  directories(): Promise<DaemonWorkspaceDirectories> {
    return this.get('/directories', 'GET /workspaces/:workspace/directories');
  }

  addDirectory(path: string): Promise<DaemonWorkspaceDirectoriesMutation> {
    return this.post(
      '/directories',
      'POST /workspaces/:workspace/directories',
      { path },
    );
  }

  removeDirectory(path: string): Promise<DaemonWorkspaceDirectoriesMutation> {
    const query = new URLSearchParams({ path });
    return this.client.workspaceJsonRequest<DaemonWorkspaceDirectoriesMutation>(
      this.workspaceSelector,
      `/directories?${query.toString()}`,
      'DELETE /workspaces/:workspace/directories',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  mcpConfig(): Promise<DaemonWorkspaceMcpConfigStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceMcpConfigStatus>(
      this.workspaceSelector,
      '/config/mcp/servers',
      'GET /workspaces/:workspace/config/mcp/servers',
      { mode: 'rest' },
    );
  }

  setMcpServer(
    name: string,
    config: Record<string, unknown>,
  ): Promise<DaemonMcpConfigMutationResult> {
    return this.client.workspaceJsonRequest<DaemonMcpConfigMutationResult>(
      this.workspaceSelector,
      `/config/mcp/servers/${urlEncode(name)}`,
      'PUT /workspaces/:workspace/config/mcp/servers/:name',
      {
        method: 'PUT',
        body: { scope: 'workspace', config },
        mode: 'rest',
      },
    );
  }

  removeMcpServer(name: string): Promise<DaemonMcpConfigMutationResult> {
    return this.client.workspaceJsonRequest<DaemonMcpConfigMutationResult>(
      this.workspaceSelector,
      `/config/mcp/servers/${urlEncode(name)}?scope=workspace`,
      'DELETE /workspaces/:workspace/config/mcp/servers/:name',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  setMcpServerEnabled(
    name: string,
    enabled: boolean,
  ): Promise<DaemonMcpConfigMutationResult> {
    return this.client.workspaceJsonRequest<DaemonMcpConfigMutationResult>(
      this.workspaceSelector,
      `/config/mcp/${urlEncode(name)}/${enabled ? 'enable' : 'disable'}`,
      'POST /workspaces/:workspace/config/mcp/:server/:action',
      { method: 'POST', body: {}, mode: 'rest' },
    );
  }

  runtimeMcp(): Promise<DaemonWorkspaceMcpStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceMcpStatus>(
      this.workspaceSelector,
      '/runtime/mcp',
      'GET /workspaces/:workspace/runtime/mcp',
      { mode: 'rest' },
    );
  }

  runtimeMcpTools(serverName: string): Promise<DaemonWorkspaceMcpToolsStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceMcpToolsStatus>(
      this.workspaceSelector,
      `/runtime/mcp/${urlEncode(serverName)}/tools`,
      'GET /workspaces/:workspace/runtime/mcp/:server/tools',
      { mode: 'rest' },
    );
  }

  runtimeMcpResources(
    serverName: string,
  ): Promise<DaemonWorkspaceMcpResourcesStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceMcpResourcesStatus>(
      this.workspaceSelector,
      `/runtime/mcp/${urlEncode(serverName)}/resources`,
      'GET /workspaces/:workspace/runtime/mcp/:server/resources',
      { mode: 'rest' },
    );
  }

  reloadRuntimeMcp(
    options: DaemonWorkspaceMcpReloadOptions = {},
  ): Promise<DaemonWorkspaceMcpReloadResult> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceMcpReloadResult>(
      this.workspaceSelector,
      '/runtime/mcp/reload',
      'POST /workspaces/:workspace/runtime/mcp/reload',
      {
        method: 'POST',
        body: options,
        mode: 'rest',
        timeoutMs: MCP_RESTART_DEFAULT_TIMEOUT_MS,
      },
    );
  }

  restartRuntimeMcpServer(serverName: string): Promise<DaemonMcpRestartResult> {
    return this.client.workspaceJsonRequest<DaemonMcpRestartResult>(
      this.workspaceSelector,
      `/runtime/mcp/${urlEncode(serverName)}/restart`,
      'POST /workspaces/:workspace/runtime/mcp/:server/restart',
      {
        method: 'POST',
        body: {},
        mode: 'rest',
        timeoutMs: MCP_RESTART_DEFAULT_TIMEOUT_MS,
      },
    );
  }

  manageRuntimeMcpServer(
    serverName: string,
    action: 'approve' | 'authenticate' | 'clear-auth',
  ): Promise<DaemonMcpManageResult> {
    return this.client.workspaceJsonRequest<DaemonMcpManageResult>(
      this.workspaceSelector,
      `/runtime/mcp/${urlEncode(serverName)}/${action}`,
      'POST /workspaces/:workspace/runtime/mcp/:server/:action',
      {
        method: 'POST',
        body: {},
        mode: 'rest',
        timeoutMs: MCP_RESTART_DEFAULT_TIMEOUT_MS,
      },
    );
  }

  stopRuntime(
    confirmation: DaemonRuntimeStopRequest,
  ): Promise<DaemonWorkspaceRuntimeStopResult> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceRuntimeStopResult>(
      this.workspaceSelector,
      '/runtime/stop',
      'POST /workspaces/:workspace/runtime/stop',
      {
        method: 'POST',
        body: confirmation,
        timeoutMs: WORKSPACE_RUNTIME_ENSURE_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  ensureRuntime(): Promise<DaemonWorkspaceRuntimeStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceRuntimeStatus>(
      this.workspaceSelector,
      '/runtime/ensure',
      'POST /workspaces/:workspace/runtime/ensure',
      {
        method: 'POST',
        timeoutMs: WORKSPACE_RUNTIME_ENSURE_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  runtimeStatus(): Promise<DaemonWorkspaceRuntimeStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceRuntimeStatus>(
      this.workspaceSelector,
      '/runtime/status',
      'GET /workspaces/:workspace/runtime/status',
      { mode: 'rest' },
    );
  }

  /**
   * Ask the daemon host to open this workspace's directory in the host's OS
   * file manager (Finder/Explorer/xdg-open). Only advertised via the
   * `workspace_local_open` capability; on a headless host the daemon answers
   * 501 `local_path_open_unavailable`.
   */
  async openLocally(): Promise<void> {
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/open',
      'POST /workspaces/:workspace/open',
      { method: 'POST', body: {}, mode: 'rest' },
    );
  }

  localFileAction(
    request: LocalFileActionRequest,
  ): Promise<LocalFileActionResult> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/open-file',
      'POST /workspaces/:workspace/open-file',
      { method: 'POST', body: request, mode: 'rest' },
    );
  }

  /**
   * Ask the daemon host to open a terminal window in this workspace's
   * directory (Terminal.app/wt.exe/a Linux terminal emulator). Only
   * advertised via the `workspace_local_terminal` capability; on a headless
   * host the daemon answers 501 `local_path_open_unavailable`.
   */
  async openTerminalLocally(): Promise<void> {
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/open',
      'POST /workspaces/:workspace/open',
      { method: 'POST', body: { target: 'terminal' }, mode: 'rest' },
    );
  }

  /**
   * List this workspace's managed auto-memory entries
   * (`GET /workspaces/:workspace/auto-memory`) — the same payload as
   * `DaemonClient.workspaceAutoMemory()`, resolved for this workspace's
   * runtime instead of the primary's.
   */
  workspaceAutoMemory(): Promise<DaemonWorkspaceAutoMemoryStatus> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/auto-memory',
      'GET /workspaces/:workspace/auto-memory',
      { mode: 'rest' },
    );
  }

  /**
   * Read one of this workspace's managed auto-memory entries by absolute
   * path (`GET /workspaces/:workspace/auto-memory/file`); same answers as
   * `DaemonClient.workspaceAutoMemoryFile()`.
   */
  workspaceAutoMemoryFile(
    filePath: string,
  ): Promise<DaemonAutoMemoryFileContent> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      `/auto-memory/file?path=${encodeURIComponent(filePath)}`,
      'GET /workspaces/:workspace/auto-memory/file',
      { mode: 'rest' },
    );
  }

  /**
   * Ask the daemon host to open a managed auto-memory directory for this
   * workspace in the host's OS file manager. The daemon resolves the path
   * itself: `scope: 'user'` opens the root shared across projects under
   * the workspace runtime's memory base (`userDir` of the listing);
   * `scope: 'project'` opens one of the listing's `projectDirs` — `dir`
   * selects which (it must match one exactly, else 400
   * `auto_memory_dir_not_admitted`), defaulting to the first. 404
   * `auto_memory_dir_not_found` when the directory does not exist yet;
   * 501 `local_path_open_unavailable` on headless hosts.
   *
   * Requires the `workspace_auto_memory` capability: a daemon without it
   * predates the auto-memory target and would silently open the
   * workspace folder instead.
   */
  async openAutoMemoryFolderLocally(
    scope: DaemonAutoMemoryScope = 'project',
    dir?: string,
  ): Promise<void> {
    await this.client.requireCapability('workspace_auto_memory');
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/open',
      'POST /workspaces/:workspace/open',
      {
        method: 'POST',
        body: {
          target: 'auto-memory',
          autoMemoryScope: scope,
          ...(dir !== undefined ? { autoMemoryDir: dir } : {}),
        },
        mode: 'rest',
      },
    );
  }

  /**
   * Send text directly through this exact workspace's channel worker.
   * A successful capability pre-flight does not guarantee worker liveness;
   * callers must treat 503 `channel_worker_unavailable` as an expected outcome.
   */
  notify(
    req: DaemonChannelNotifyRequest,
    opts?: { timeoutMs?: number },
  ): Promise<DaemonChannelNotifyResult> {
    return this.client.workspaceJsonRequest<DaemonChannelNotifyResult>(
      this.workspaceSelector,
      '/notify',
      'POST /workspaces/:workspace/notify',
      {
        method: 'POST',
        body: req,
        timeoutMs: opts?.timeoutMs ?? CHANNEL_NOTIFY_DEFAULT_TIMEOUT_MS,
        mode: 'rest',
      },
    );
  }

  workspaceChannelTypes(
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelTypeCatalog> {
    return this.channelRequest(
      '/channel-types',
      'GET /workspaces/:workspace/channel-types',
      undefined,
      opts,
    );
  }

  workspaceChannels(
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelsSnapshot> {
    return this.channelRequest(
      '/channels',
      'GET /workspaces/:workspace/channels',
      undefined,
      opts,
    );
  }

  workspaceChannelEvents(
    query?: DaemonChannelEventsQuery,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelEventsSnapshot> {
    return this.channelRequest(
      `/channels/events${channelEventsQuerySuffix(query)}`,
      'GET /workspaces/:workspace/channels/events',
      undefined,
      opts,
    );
  }

  upsertWorkspaceChannel(
    name: string,
    request: DaemonChannelUpsertRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}`,
      'PUT /workspaces/:workspace/channels/:name',
      { method: 'PUT', body: request },
      opts,
    );
  }

  deleteWorkspaceChannel(
    name: string,
    request: DaemonRevisionRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}`,
      'DELETE /workspaces/:workspace/channels/:name',
      { method: 'DELETE', body: request },
      opts,
    );
  }

  setWorkspaceChannelStartup(
    name: string,
    request: DaemonChannelStartupRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/startup`,
      'PUT /workspaces/:workspace/channels/:name/startup',
      { method: 'PUT', body: request },
      opts,
    );
  }

  startWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelAction(name, 'start', opts);
  }

  stopWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelAction(name, 'stop', opts);
  }

  restartWorkspaceChannel(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelAction(name, 'restart', opts);
  }

  workspaceChannelPairingRequests(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingRequestsSnapshot> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/pairing-requests`,
      'GET /workspaces/:workspace/channels/:name/pairing-requests',
      undefined,
      opts,
    );
  }

  approveWorkspaceChannelPairing(
    name: string,
    request: DaemonChannelPairingApprovalRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingApprovalResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/pairing-requests/approve`,
      'POST /workspaces/:workspace/channels/:name/pairing-requests/approve',
      { method: 'POST', body: request },
      opts,
    );
  }

  workspaceChannelPairingApprovals(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingApprovalsSnapshot> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/pairing-approvals`,
      'GET /workspaces/:workspace/channels/:name/pairing-approvals',
      undefined,
      opts,
    );
  }

  revokeWorkspaceChannelPairingApproval(
    name: string,
    request: DaemonChannelPairingRevocationRequest,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelPairingRevocationResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/pairing-approvals`,
      'DELETE /workspaces/:workspace/channels/:name/pairing-approvals',
      { method: 'DELETE', body: request },
      opts,
    );
  }

  startWorkspaceChannelQrLogin(
    name: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginStartResult> {
    return this.channelRequest<DaemonChannelQrLoginStartResult>(
      `/channels/${urlEncode(name)}/qr-login`,
      'POST /workspaces/:workspace/channels/:name/qr-login',
      { method: 'POST', body: undefined },
      opts,
    );
  }

  workspaceChannelQrLogin(
    loginId: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginView> {
    return this.channelRequest<DaemonChannelQrLoginView>(
      `/channel-qr-logins/${urlEncode(loginId)}`,
      'GET /workspaces/:workspace/channel-qr-logins/:loginId',
      undefined,
      opts,
    );
  }

  cancelWorkspaceChannelQrLogin(
    loginId: string,
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelQrLoginView> {
    return this.channelRequest<DaemonChannelQrLoginView>(
      `/channel-qr-logins/${urlEncode(loginId)}`,
      'DELETE /workspaces/:workspace/channel-qr-logins/:loginId',
      { method: 'DELETE', body: undefined },
      opts,
    );
  }

  private channelAction(
    name: string,
    action: 'start' | 'stop' | 'restart',
    opts?: DaemonChannelManagementOptions,
  ): Promise<DaemonChannelMutationResult> {
    return this.channelRequest(
      `/channels/${urlEncode(name)}/${action}`,
      `POST /workspaces/:workspace/channels/:name/${action}`,
      { method: 'POST', body: {} },
      opts,
    );
  }

  private channelRequest<T>(
    path: string,
    label: string,
    request: { method: 'PUT' | 'POST' | 'DELETE'; body: unknown } | undefined,
    opts?: DaemonChannelManagementOptions,
  ): Promise<T> {
    return this.client.workspaceJsonRequest<T>(
      this.workspaceSelector,
      path,
      label,
      {
        ...(request ?? {}),
        clientId: opts?.clientId,
        timeoutMs:
          opts?.timeoutMs ??
          (request ? CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS : undefined),
        mode: 'rest',
      },
    );
  }

  initializeWorkspaceMcp(): Promise<DaemonWorkspaceMcpInitializeResult> {
    return this.post(
      '/mcp/initialize',
      'POST /workspaces/:workspace/mcp/initialize',
      {},
    );
  }

  reloadWorkspaceMcp(
    options: DaemonWorkspaceMcpReloadOptions = {},
  ): Promise<DaemonWorkspaceMcpInitializeResult> {
    return this.post(
      '/mcp/reload',
      'POST /workspaces/:workspace/mcp/reload',
      options,
    );
  }

  imageModelConfigurations(): Promise<DaemonModelCatalog> {
    return this.get('/image-models', 'GET /workspaces/:workspace/image-models');
  }

  modelConfigurations(scene?: 'video'): Promise<DaemonModelCatalog> {
    return this.get(
      scene === 'video' ? '/models?scene=video' : '/models',
      'GET /workspaces/:workspace/models',
    );
  }

  updateModelConfiguration(
    key: string,
    patch: DaemonModelConfigurationPatch,
    opts?: { clientId?: string },
  ) {
    const sel = this.workspaceSelector;
    return modelConfigRequests.updateWorkspaceModelConfig(
      this.client,
      sel,
      key,
      patch,
      opts,
    );
  }

  updateModelContextWindow(
    key: string,
    contextWindowSize: number | null,
    opts?: { clientId?: string },
  ) {
    return this.updateModelConfiguration(key, { contextWindowSize }, opts);
  }

  testModelConnection(key: string, opts?: { clientId?: string }) {
    return modelConfigRequests.testWorkspaceModelConn(
      this.client,
      this.workspaceSelector,
      key,
      opts,
    );
  }

  deleteModel(target: DaemonModelDeleteRequest, opts?: { clientId?: string }) {
    return modelConfigRequests.deleteWorkspaceModel(
      this.client,
      this.workspaceSelector,
      target,
      opts,
    );
  }

  async workspaceVoice(
    clientId?: string,
    options?: { refreshModels?: boolean; includeModels?: boolean },
  ): Promise<DaemonWorkspaceVoiceStatus> {
    const qs = buildWorkspaceVoiceQuery(options);
    return await this.client.workspaceJsonRequest<DaemonWorkspaceVoiceStatus>(
      this.workspaceSelector,
      qs ? `/voice?${qs}` : '/voice',
      'GET /workspaces/:workspace/voice',
      { clientId, mode: 'rest' },
    );
  }

  setWorkspaceVoice(
    update: DaemonWorkspaceVoiceUpdate,
    clientId?: string,
  ): Promise<DaemonWorkspaceVoiceStatus> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceVoiceStatus>(
      this.workspaceSelector,
      '/voice',
      'POST /workspaces/:workspace/voice',
      { method: 'POST', body: update, clientId, mode: 'rest' },
    );
  }

  transcribeWorkspaceVoice(
    audio: DaemonVoiceAudioInput,
    opts: DaemonWorkspaceVoiceTranscribeOptions,
  ): Promise<DaemonWorkspaceVoiceTranscriptionResult> {
    return this.client.workspaceVoiceTranscriptionRequest(
      this.workspaceSelector,
      audio,
      opts,
    );
  }

  liveStatus(clientId?: string): Promise<DaemonLiveStatus> {
    return this.client.liveStatus(clientId);
  }

  liveSetupStatus(clientId?: string): Promise<DaemonLiveSetupStatus> {
    return this.client.liveSetupStatus(clientId);
  }

  updateLiveSetup(
    update: DaemonLiveSetupUpdate,
    clientId?: string,
  ): Promise<DaemonLiveSetupStatus> {
    return this.client.updateLiveSetup(update, clientId);
  }

  retryLiveHostInstall(clientId?: string): Promise<DaemonLiveSetupStatus> {
    return this.client.retryLiveHostInstall(clientId);
  }

  launchLiveHost(clientId?: string): Promise<DaemonLiveSetupStatus> {
    return this.client.launchLiveHost(clientId);
  }

  startLive(
    mode: 'resume' | 'new' = 'resume',
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    return this.client.startLive(mode, clientId);
  }

  stopLive(clientId?: string): Promise<DaemonLiveStatus> {
    return this.client.stopLive(clientId);
  }

  setLiveMute(
    update: DaemonLiveMuteUpdate,
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    return this.client.setLiveMute(update, clientId);
  }

  setLiveShortcut(
    shortcut: string,
    clientId?: string,
  ): Promise<DaemonLiveStatus> {
    return this.client.setLiveShortcut(shortcut, clientId);
  }

  workspaceGit(opts?: {
    cwd?: string;
    wait?: boolean;
    sessionId?: string;
  }): Promise<DaemonWorkspaceGitStatus> {
    const params = new URLSearchParams();
    if (opts?.cwd) params.set('cwd', opts.cwd);
    if (opts?.wait) params.set('wait', '1');
    if (opts?.sessionId) params.set('sessionId', opts.sessionId);
    const query = params.toString();
    const suffix = query ? `/git?${query}` : '/git';
    return this.client.workspaceJsonRequest<DaemonWorkspaceGitStatus>(
      this.workspaceSelector,
      suffix,
      'GET /workspaces/:workspace/git',
      { mode: 'rest' },
    );
  }

  /**
   * Return confirmed Git-ignored paths for at most 256 inputs.
   * Paths are relative to cwd, or the workspace root when cwd is omitted.
   */
  workspaceGitIgnoredPaths(
    paths: readonly string[],
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonWorkspaceGitIgnoredPaths> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    return this.client.workspaceJsonRequest<DaemonWorkspaceGitIgnoredPaths>(
      this.workspaceSelector,
      `/git/check-ignore${query ? `?${query}` : ''}`,
      'POST /workspaces/:workspace/git/check-ignore',
      { method: 'POST', body: { paths }, mode: 'rest' },
    );
  }

  workspaceGitDiff(
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonWorkspaceGitDiff> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/diff${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonWorkspaceGitDiff>(
      this.workspaceSelector,
      suffix,
      'GET /workspaces/:workspace/git/diff',
      { mode: 'rest' },
    );
  }

  workspaceGitDiffFile(
    path: string,
    oldPath?: string,
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonWorkspaceGitDiffHunks> {
    const query =
      `/git/diff/file?path=${urlEncode(path)}` +
      (oldPath != null ? `&oldPath=${urlEncode(oldPath)}` : '') +
      (cwd != null ? `&cwd=${urlEncode(cwd)}` : '') +
      (sessionId != null ? `&sessionId=${urlEncode(sessionId)}` : '');
    return this.client.workspaceJsonRequest<DaemonWorkspaceGitDiffHunks>(
      this.workspaceSelector,
      query,
      'GET /workspaces/:workspace/git/diff/file',
      { mode: 'rest' },
    );
  }

  workspaceGitLog(
    limit?: number,
    skip?: number,
    cwd?: string,
    range?: string,
    options?: DaemonGitLogOptions & { sessionId?: string },
  ): Promise<DaemonGitLog> {
    const params = new URLSearchParams();
    if (limit != null) params.set('limit', String(limit));
    if (skip != null) params.set('skip', String(skip));
    if (cwd != null) params.set('cwd', cwd);
    if (range) params.set('range', range);
    if (options?.all) params.set('all', '1');
    if (options?.search) params.set('search', options.search);
    if (options?.excludeRefs?.length)
      params.set('exclude', options.excludeRefs.join(','));
    if (options?.sessionId != null) params.set('sessionId', options.sessionId);
    const qs = params.toString();
    return this.client.workspaceJsonRequest<DaemonGitLog>(
      this.workspaceSelector,
      `/git/log${qs ? `?${qs}` : ''}`,
      'GET /workspaces/:workspace/git/log',
      { mode: 'rest' },
    );
  }

  workspaceGitCommitDetail(
    sha: string,
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitCommitDetail> {
    const query =
      `/git/log/commit?sha=${urlEncode(sha)}` +
      (cwd != null ? `&cwd=${urlEncode(cwd)}` : '') +
      (sessionId != null ? `&sessionId=${urlEncode(sessionId)}` : '');
    return this.client.workspaceJsonRequest<DaemonGitCommitDetail>(
      this.workspaceSelector,
      query,
      'GET /workspaces/:workspace/git/log/commit',
      { mode: 'rest' },
    );
  }

  workspaceGitBranches(
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitBranchesResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/branches${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitBranchesResult>(
      this.workspaceSelector,
      suffix,
      'GET /workspaces/:workspace/git/branches',
      { mode: 'rest' },
    );
  }

  workspaceGitCheckout(
    ref: string,
    cwd?: string,
    sessionId?: string,
    opts?: { stash?: boolean; force?: boolean },
    // The stash/force flows chain several git commands server-side, each
    // with its own budget, so callers can outsize the client's default
    // fetch timeout instead of aborting mid-flow while the daemon runs on.
    timeoutMs?: number,
  ): Promise<DaemonGitCheckoutResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/checkout${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitCheckoutResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/checkout',
      {
        method: 'POST',
        body: { ref, ...opts },
        mode: 'rest',
        timeoutMs,
      },
    );
  }

  workspaceGitCreateBranch(
    name: string,
    startPoint?: string,
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitCheckoutResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/branch${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitCheckoutResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/branch',
      { method: 'POST', body: { name, startPoint }, mode: 'rest' },
    );
  }

  workspaceGitWorktrees(): Promise<DaemonGitWorktreesResult> {
    return this.client.workspaceJsonRequest<DaemonGitWorktreesResult>(
      this.workspaceSelector,
      '/git/worktrees',
      'GET /workspaces/:workspace/git/worktrees',
      { mode: 'rest' },
    );
  }

  workspaceGitWorktreeStatus(path: string): Promise<DaemonGitWorktreeStatus> {
    return this.client.workspaceJsonRequest<DaemonGitWorktreeStatus>(
      this.workspaceSelector,
      `/git/worktrees/status?path=${urlEncode(path)}`,
      'GET /workspaces/:workspace/git/worktrees/status',
      { mode: 'rest' },
    );
  }

  workspaceGitWorktreeArtifactReleasePreview(
    path: string,
  ): Promise<DaemonGitWorktreeArtifactReleasePreviewResult> {
    return this.client.workspaceJsonRequest<DaemonGitWorktreeArtifactReleasePreviewResult>(
      this.workspaceSelector,
      '/git/worktrees/artifacts/release/preview',
      'POST /workspaces/:workspace/git/worktrees/artifacts/release/preview',
      { method: 'POST', body: { path }, mode: 'rest' },
    );
  }

  workspaceGitWorktreeArtifactRelease(
    path: string,
    planId: string,
  ): Promise<DaemonGitWorktreeArtifactReleaseResult> {
    return this.client.workspaceJsonRequest<DaemonGitWorktreeArtifactReleaseResult>(
      this.workspaceSelector,
      '/git/worktrees/artifacts/release',
      'POST /workspaces/:workspace/git/worktrees/artifacts/release',
      { method: 'POST', body: { path, planId }, mode: 'rest' },
    );
  }

  workspaceGitWorktreeHibernatePreview(
    path: string,
  ): Promise<DaemonGitWorktreeHibernatePreviewResult> {
    return this.client.workspaceJsonRequest<DaemonGitWorktreeHibernatePreviewResult>(
      this.workspaceSelector,
      '/git/worktrees/hibernate/preview',
      'POST /workspaces/:workspace/git/worktrees/hibernate/preview',
      { method: 'POST', body: { path }, mode: 'rest' },
    );
  }
  workspaceGitWorktreeStatuses(
    paths: string[],
  ): Promise<DaemonGitWorktreeStatusesResult> {
    return this.client.workspaceJsonRequest<DaemonGitWorktreeStatusesResult>(
      this.workspaceSelector,
      '/git/worktrees/statuses',
      'POST /workspaces/:workspace/git/worktrees/statuses',
      { method: 'POST', body: { paths }, mode: 'rest' },
    );
  }

  workspaceGitRemoveWorktree(
    path: string,
    opts?: { force?: boolean },
  ): Promise<DaemonGitWorktreeRemoveResult> {
    return this.client.workspaceJsonRequest<DaemonGitWorktreeRemoveResult>(
      this.workspaceSelector,
      '/git/worktrees/remove',
      'POST /workspaces/:workspace/git/worktrees/remove',
      {
        method: 'POST',
        body: { path, force: opts?.force === true },
        mode: 'rest',
      },
    );
  }

  workspaceGitPush(
    opts?: {
      setUpstream?: boolean;
      force?: boolean;
    },
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitPushResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/push${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitPushResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/push',
      { method: 'POST', body: opts ?? {}, mode: 'rest' },
    );
  }

  workspaceGitPull(
    opts?: {
      rebase?: boolean;
      fetchOnly?: boolean;
      stash?: boolean;
      force?: boolean;
    },
    cwd?: string,
    // The stash/force flows chain several git commands server-side, each
    // with its own budget, so callers can outsize the client's default
    // fetch timeout. A string binds a managed worktree to its owning session;
    // a number preserves the existing per-call timeout position.
    sessionIdOrTimeout?: string | number,
    timeoutMs?: number,
  ): Promise<DaemonGitPullResult> {
    const sessionId =
      typeof sessionIdOrTimeout === 'string' ? sessionIdOrTimeout : undefined;
    const requestTimeoutMs =
      typeof sessionIdOrTimeout === 'number' ? sessionIdOrTimeout : timeoutMs;
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/pull${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitPullResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/pull',
      {
        method: 'POST',
        body: opts ?? {},
        mode: 'rest',
        timeoutMs: requestTimeoutMs,
      },
    );
  }

  workspaceGitCommit(
    message: string,
    opts?: { all?: boolean },
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitCommitResult> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const query = params.toString();
    const suffix = `/git/commit${query ? `?${query}` : ''}`;
    return this.client.workspaceJsonRequest<DaemonGitCommitResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/commit',
      { method: 'POST', body: { message, ...opts }, mode: 'rest' },
    );
  }

  workspaceGitRemotes(cwd?: string): Promise<DaemonGitRemotesResult> {
    const suffix =
      cwd != null ? `/git/remotes?cwd=${urlEncode(cwd)}` : '/git/remotes';
    return this.client.workspaceJsonRequest<DaemonGitRemotesResult>(
      this.workspaceSelector,
      suffix,
      'GET /workspaces/:workspace/git/remotes',
      { mode: 'rest' },
    );
  }

  workspaceGitRemoteAdd(
    name: string,
    url: string,
    cwd?: string,
    timeoutMs?: number,
  ): Promise<DaemonGitRemoteMutationResult> {
    const suffix =
      cwd != null ? `/git/remote?cwd=${urlEncode(cwd)}` : '/git/remote';
    return this.client.workspaceJsonRequest<DaemonGitRemoteMutationResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/remote',
      { method: 'POST', body: { name, url }, mode: 'rest', timeoutMs },
    );
  }

  workspaceGitRemoteRemove(
    name: string,
    cwd?: string,
    timeoutMs?: number,
  ): Promise<DaemonGitRemoteMutationResult> {
    const suffix =
      cwd != null
        ? `/git/remote/remove?cwd=${urlEncode(cwd)}`
        : '/git/remote/remove';
    return this.client.workspaceJsonRequest<DaemonGitRemoteMutationResult>(
      this.workspaceSelector,
      suffix,
      'POST /workspaces/:workspace/git/remote/remove',
      { method: 'POST', body: { name }, mode: 'rest', timeoutMs },
    );
  }

  workspaceGitHubPullRequests(
    query?: DaemonGitHubPullRequestsQuery,
  ): Promise<DaemonGitHubPullRequestList> {
    const params = new URLSearchParams();
    if (query?.state) params.set('state', query.state);
    if (query?.author) params.set('author', query.author);
    if (query?.search) params.set('search', query.search);
    if (query?.limit !== undefined) params.set('limit', String(query.limit));
    if (query?.refresh) params.set('refresh', '1');
    const qs = params.toString();
    return this.client.workspaceJsonRequest<DaemonGitHubPullRequestList>(
      this.workspaceSelector,
      qs ? `/github/prs?${qs}` : '/github/prs',
      'GET /workspaces/:workspace/github/prs',
      {
        mode: 'rest',
        conditionalGet: true,
        ...(query?.signal ? { signal: query.signal } : {}),
      },
    );
  }

  workspaceGitHubResolvePullRequest(
    ref: string,
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitHubPullRequestResolution> {
    const params = new URLSearchParams();
    params.set('ref', ref);
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    const suffix = `/github/prs/resolve?${params.toString()}`;
    return this.client.workspaceJsonRequest<DaemonGitHubPullRequestResolution>(
      this.workspaceSelector,
      suffix,
      'GET /workspaces/:workspace/github/prs/resolve',
      { mode: 'rest' },
    );
  }

  async workspaceGitHubPullRequestFiles(
    number: number,
    cwd?: string,
    sessionId?: string,
    repo?: string,
    refresh?: boolean,
  ): Promise<DaemonGitHubPullRequestFiles> {
    const params = new URLSearchParams();
    if (cwd != null) params.set('cwd', cwd);
    if (sessionId != null) params.set('sessionId', sessionId);
    // An empty repo means "not supplied" (resolve locally); omit it so the
    // route never sees a supplied-but-empty value it must reject.
    if (repo != null && repo !== '') params.set('repo', repo);
    if (refresh) params.set('refresh', '1');
    const query = params.toString();
    const suffix = `/github/prs/${number}/files${query ? `?${query}` : ''}`;
    const files =
      await this.client.workspaceJsonRequest<DaemonGitHubPullRequestFiles>(
        this.workspaceSelector,
        suffix,
        'GET /workspaces/:workspace/github/prs/:number/files',
        { mode: 'rest', conditionalGet: true },
      );
    this.prViewedNodeIds.recordFilesRead(number, cwd, sessionId, repo, files);
    return files;
  }

  getGitHubPullRequestDiscussionSummary(
    number: number,
    options?: DaemonGitHubPullRequestDiscussionOptions,
  ): Promise<DaemonGitHubPullRequestDiscussionResult> {
    return fetchWorkspaceGitHubPullRequestDiscussionSummary(
      this.client,
      this.workspaceSelector,
      number,
      options,
    );
  }

  async workspaceGitHubSetPullRequestFileViewed(
    number: number,
    request: DaemonWorkspacePrFileViewedRequest,
    options?: DaemonWorkspacePrFileViewedOptions,
  ): Promise<DaemonWorkspacePrFileViewedResult> {
    const repo = resolveWorkspacePrFileViewedRepo(request, options);
    const expectedPrNodeId =
      request.expectedPrNodeId ??
      this.prViewedNodeIds.expectedPrNodeId(number, repo);
    if (
      request.expectedPrNodeId === undefined &&
      repo === undefined &&
      this.prViewedNodeIds.hasConflict(number)
    ) {
      throw new Error(
        'Multiple pull request targets were read for this workspace; pass `repo` or `expectedPrNodeId` to choose one.',
      );
    }
    return requestWorkspaceGitHubPrFileViewed(
      this.client,
      this.workspaceSelector,
      number,
      expectedPrNodeId !== undefined
        ? { ...request, expectedPrNodeId }
        : request,
      options,
    );
  }

  private githubQuery(base: string, cwd?: string, sessionId?: string): string {
    const q = new URLSearchParams();
    if (cwd != null) q.set('cwd', cwd);
    if (sessionId != null) q.set('sessionId', sessionId);
    return String(q) ? `${base}?${q}` : base;
  }

  workspaceGitHubCreatePullRequest(
    opts: {
      title: string;
      body?: string;
      base?: string;
      head?: string;
      draft?: boolean;
    },
    cwd?: string,
    sessionId?: string,
  ): Promise<DaemonGitHubPullRequestCreateResult> {
    return this.client.workspaceJsonRequest<DaemonGitHubPullRequestCreateResult>(
      this.workspaceSelector,
      this.githubQuery('/github/prs/create', cwd, sessionId),
      'POST /workspaces/:workspace/github/prs/create',
      { method: 'POST', body: opts, mode: 'rest' },
    );
  }

  workspaceGitHubPullRequestTemplate(cwd?: string, sessionId?: string) {
    return this.client.workspaceJsonRequest<DaemonGitHubPullRequestTemplate>(
      this.workspaceSelector,
      this.githubQuery('/github/pr-template', cwd, sessionId),
      'GET /workspaces/:workspace/github/pr-template',
      { mode: 'rest' },
    );
  }

  workspaceGitHubDefaultBranch(): Promise<{ branch: string }> {
    return this.client.workspaceJsonRequest<{ branch: string }>(
      this.workspaceSelector,
      '/github/default-branch',
      'GET /workspaces/:workspace/github/default-branch',
      { mode: 'rest' },
    );
  }

  workspaceSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return this.get('/skills', 'GET /workspaces/:workspace/skills');
  }

  async refreshSkillRuntime(
    options?: { sessionIds?: string[] },
    clientId?: string,
  ): Promise<DaemonSkillRefreshResult> {
    await this.client.requireCapability('workspace_session_refresh');
    return this.client.workspaceJsonRequest<DaemonSkillRefreshResult>(
      this.workspaceSelector,
      '/skills/refresh',
      'POST /workspaces/:workspace/skills/refresh',
      { method: 'POST', body: options ?? {}, clientId, mode: 'rest' },
    );
  }

  workspaceSkillsSnapshot(
    signal?: AbortSignal,
  ): Promise<DaemonWorkspaceSkillsSnapshot> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/config/skills/snapshot',
      'GET /workspaces/:workspace/config/skills/snapshot',
      { mode: 'rest', signal },
    );
  }

  workspaceConfigSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/config/skills',
      'GET /workspaces/:workspace/config/skills',
      { mode: 'rest' },
    );
  }

  workspaceRuntimeSkills(): Promise<DaemonWorkspaceSkillsStatus> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/runtime/skills',
      'GET /workspaces/:workspace/runtime/skills',
      { mode: 'rest' },
    );
  }

  setWorkspaceConfigSkillEnabled(
    skillName: string,
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonSkillToggleResult> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      `/config/skills/${urlEncode(skillName)}/enable`,
      'POST /workspaces/:workspace/config/skills/:name/enable',
      {
        method: 'POST',
        body: { enabled },
        clientId: opts?.clientId,
        mode: 'rest',
      },
    );
  }

  installWorkspaceConfigSkill(
    request: DaemonSkillConfigInstallRequest & { scope: 'workspace' },
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillMutationResult> {
    return this.client.installConfigSkillToPath(
      `/workspaces/${this.workspaceSelector}/config/skills/install`,
      request,
      options,
    );
  }

  installWorkspaceConfigSkillArchive(
    request: DaemonSkillArchiveInstallRequest,
  ): Promise<DaemonSkillArchiveInstallResult> {
    return this.client.installSkillArchiveToPath(
      `/workspaces/${this.workspaceSelector}/config/skills/install-archive`,
      request,
    );
  }

  getWorkspaceSkillInstallAttempt(
    attemptId: string,
    options?: DaemonSkillInstallOptions,
  ): Promise<DaemonSkillInstallAttempt | undefined> {
    return this.client.skillInstallAttemptAtPath(
      `/workspaces/${this.workspaceSelector}/config/skills/install-attempts/${urlEncode(attemptId)}`,
      options,
    );
  }

  deleteWorkspaceConfigSkill(
    skillName: string,
    scope: 'workspace',
  ): Promise<DaemonSkillMutationResult> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      `/config/skills/${urlEncode(skillName)}?scope=${scope}`,
      'DELETE /workspaces/:workspace/config/skills/:name',
      { method: 'DELETE', mode: 'rest' },
    );
  }

  workspaceProviders(): Promise<DaemonWorkspaceProvidersStatus> {
    return this.client.requestWorkspaceProviders(
      `/workspaces/${this.workspaceSelector}/providers`,
      'GET /workspaces/:workspace/providers',
    );
  }

  workspaceHooks(options?: {
    includeHealth?: boolean;
  }): Promise<DaemonWorkspaceHooksStatus> {
    const query = options?.includeHealth ? '?includeHealth=true' : '';
    return this.get(`/hooks${query}`, 'GET /workspaces/:workspace/hooks');
  }

  approveWorkspaceHooks(
    decision: 'approve' | 'reject',
    hash?: string,
  ): Promise<{ decision: 'approve' | 'reject'; reloaded: boolean }> {
    return this.post(
      '/hooks/approve',
      'POST /workspaces/:workspace/hooks/approve',
      hash === undefined ? { decision } : { decision, hash },
    );
  }

  updateWorkspaceHooksState(
    req: DaemonHooksStateUpdateRequest,
    clientId?: string,
  ): Promise<DaemonHooksStateUpdateResult> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/hooks/state',
      'PATCH /workspaces/:workspace/hooks/state',
      { method: 'PATCH', body: req, clientId, mode: 'rest' },
    );
  }

  deleteWorkspaceHook(
    req: DaemonHookDeleteRequest,
    clientId?: string,
  ): Promise<DaemonHookDeleteResult> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/hooks',
      'DELETE /workspaces/:workspace/hooks',
      { method: 'DELETE', body: req, clientId, mode: 'rest' },
    );
  }

  workspaceEnv(): Promise<DaemonWorkspaceEnvStatus> {
    return this.get('/env', 'GET /workspaces/:workspace/env');
  }

  workspacePreflight(): Promise<DaemonWorkspacePreflightStatus> {
    return this.get('/preflight', 'GET /workspaces/:workspace/preflight');
  }

  workspaceTools(): Promise<DaemonWorkspaceToolsStatus> {
    return this.get('/tools', 'GET /workspaces/:workspace/tools');
  }

  workspaceMemory(options?: {
    includeContent?: boolean;
  }): Promise<DaemonWorkspaceMemoryStatus> {
    const query = options?.includeContent ? '?content=true' : '';
    return this.get(`/memory${query}`, 'GET /workspaces/:workspace/memory');
  }

  previewMemoryImport(
    source: DaemonMemoryImportSource,
    clientId?: string,
  ): Promise<DaemonMemoryImportPreview> {
    return this.memoryImportRequest('/preview', 'POST', source, clientId);
  }

  /** A successful submission is a durable receipt, not a completed import. */
  submitMemoryImport(
    request: DaemonMemoryImportRequest,
    clientId?: string,
  ): Promise<DaemonMemoryImportTask> {
    return this.memoryImportRequest('/batches', 'POST', request, clientId);
  }

  listMemoryImports(): Promise<DaemonMemoryImportTask[]> {
    return this.memoryImportRequest('/batches', 'GET');
  }

  getMemoryImport(batchId: string): Promise<DaemonMemoryImportTask> {
    return this.memoryImportRequest(`/batches/${urlEncode(batchId)}`, 'GET');
  }

  getMemoryImportSource(
    batchId: string,
    sectionId: string,
  ): Promise<DaemonMemoryImportSection> {
    return this.memoryImportRequest(
      `/batches/${urlEncode(batchId)}/sources/${urlEncode(sectionId)}`,
      'GET',
    );
  }

  cancelMemoryImport(
    batchId: string,
    clientId?: string,
  ): Promise<DaemonMemoryImportTask> {
    return this.memoryImportRequest(
      `/batches/${urlEncode(batchId)}/cancel`,
      'POST',
      undefined,
      clientId,
    );
  }

  retryMemoryImport(
    batchId: string,
    clientId?: string,
  ): Promise<DaemonMemoryImportTask> {
    return this.memoryImportRequest(
      `/batches/${urlEncode(batchId)}/retry`,
      'POST',
      undefined,
      clientId,
    );
  }

  private async memoryImportRequest<T>(
    path: string,
    method: 'GET' | 'POST',
    body?: unknown,
    clientId?: string,
  ): Promise<T> {
    await this.client.requireCapability('memory_import_v1');
    return this.client.workspaceJsonRequest<T>(
      this.workspaceSelector,
      `/memory/import${path}`,
      `${method} /workspaces/:workspace/memory/import${path}`,
      { method, body, clientId, mode: 'rest' },
    );
  }

  remove(options?: {
    force?: boolean;
    timeoutMs?: number;
  }): Promise<DaemonWorkspaceRemovalResult> {
    const body =
      options?.force === undefined
        ? undefined
        : {
            force: options.force,
          };
    return this.client.workspaceJsonRequest<DaemonWorkspaceRemovalResult>(
      this.workspaceSelector,
      '',
      'DELETE /workspaces/:workspace',
      {
        method: 'DELETE',
        ...(body ? { body } : {}),
        ...(options?.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
        mode: 'rest',
      },
    );
  }

  writeWorkspaceMemory(
    req: Omit<DaemonWriteMemoryRequest, 'scope'> & { scope?: 'workspace' },
    clientId?: string,
  ): Promise<DaemonWriteMemoryResult> {
    return this.post(
      '/memory',
      'POST /workspaces/:workspace/memory',
      { ...req, scope: 'workspace' },
      clientId,
    );
  }

  setUiLanguage(
    language: string,
    clientId?: string,
  ): Promise<SetUserLanguageResult> {
    return this.client.workspaceJsonRequest<SetUserLanguageResult>(
      this.workspaceSelector,
      '/language',
      'POST /workspaces/:workspace/language',
      { method: 'POST', body: { language }, clientId, mode: 'rest' },
    );
  }

  listWorkspaceAgents(): Promise<DaemonWorkspaceAgentsStatus> {
    return this.get('/agents', 'GET /workspaces/:workspace/agents');
  }

  createWorkspaceAgent(
    req: Omit<DaemonCreateAgentRequest, 'scope'> & {
      scope?: 'workspace' | 'project';
    },
    clientId?: string,
  ): Promise<DaemonAgentMutationResult> {
    return this.post(
      '/agents',
      'POST /workspaces/:workspace/agents',
      { ...req, scope: req.scope ?? 'workspace' },
      clientId,
    );
  }

  getWorkspaceAgent(agentType: string): Promise<DaemonWorkspaceAgentDetail> {
    return this.get(
      `/agents/${urlEncode(agentType)}`,
      'GET /workspaces/:workspace/agents/:agentType',
    );
  }

  updateWorkspaceAgent(
    agentType: string,
    req: DaemonUpdateAgentRequest,
    opts: { scope?: 'workspace' | 'project'; clientId?: string } = {},
  ): Promise<DaemonAgentMutationResult> {
    const query = opts.scope ? `?scope=${urlEncode(opts.scope)}` : '';
    return this.post(
      `/agents/${urlEncode(agentType)}${query}`,
      'POST /workspaces/:workspace/agents/:agentType',
      req,
      opts.clientId,
    );
  }

  async deleteWorkspaceAgent(
    agentType: string,
    opts: { scope?: 'workspace' | 'project'; clientId?: string } = {},
  ): Promise<void> {
    const query = opts.scope ? `?scope=${urlEncode(opts.scope)}` : '';
    return await this.client.workspaceNoContentRequest(
      this.workspaceSelector,
      `/agents/${urlEncode(agentType)}${query}`,
      'DELETE /workspaces/:workspace/agents/:agentType',
      {
        method: 'DELETE',
        clientId: opts.clientId,
        okNotFoundCode: 'agent_not_found',
      },
    );
  }

  async listWorkspaceSessionsPage(
    options?: DaemonSessionListPageOptions,
    opts: { signal?: AbortSignal } = {},
  ): Promise<DaemonSessionListPage> {
    if (options?.sortBy !== undefined)
      await this.client.requireCapability(
        sessionSortCapability(options.sortBy),
      );
    if (options?.sourceType !== undefined || options?.sourceId !== undefined) {
      await this.client.requireCapability('session_source_metadata');
    }
    if (options?.groupByParent) {
      await this.client.requireCapability('session_parent_activity_sort');
    }
    const suffix = sessionListPageSuffix(
      options,
      DEFAULT_SESSION_LIST_PAGE_SIZE,
    );
    // ACP session/list cannot express live-only or custom ordering.
    return await this.client.workspaceJsonRequest<DaemonSessionListPage>(
      this.workspaceSelector,
      `/sessions${suffix}`,
      'GET /workspaces/:workspace/sessions',
      {
        ...(options?.liveOnly ||
        options?.groupByParent ||
        options?.sortBy !== undefined
          ? { mode: 'rest' as const }
          : {}),
        conditionalGet: true,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    );
  }

  async listWorkspaceSessions(
    options?: DaemonSessionListPageOptions,
  ): Promise<DaemonSessionSummary[]> {
    const page = await this.listWorkspaceSessionsPage(options);
    return page.sessions;
  }

  getWorkspaceSessionInfo(): Promise<DaemonWorkspaceSessionInfo> {
    return this.get('/session-info', 'GET /workspaces/:workspace/session-info');
  }

  /**
   * Read the memory-only live-state snapshot for this workspace: the
   * complete set of live sessions with volatile state plus the in-memory
   * catalog version equality token. Always uses native REST transport
   * (never the pluggable ACP transport).
   *
   * This method deliberately does not pre-flight
   * `requireCapability('workspace_session_live_state')` — a capability
   * probe on every poll would double request volume. Consumers preflight
   * the capability once from their already-loaded capabilities and fall
   * back to the full session catalog when it is absent.
   */
  getSessionLiveState(
    opts: { clientId?: string; timeoutMs?: number } = {},
  ): Promise<DaemonWorkspaceSessionLiveState> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceSessionLiveState>(
      this.workspaceSelector,
      '/sessions/live-state',
      'GET /workspaces/:workspace/sessions/live-state',
      { clientId: opts.clientId, timeoutMs: opts.timeoutMs, mode: 'rest' },
    );
  }

  /**
   * Read one page from an active persisted session transcript in this
   * workspace.
   * The daemon performs replay locally without attaching to the session or
   * starting ACP. This method always uses native REST transport.
   */
  getSessionTranscriptPage(
    sessionId: string,
    opts: DaemonSessionTranscriptPageOptions = {},
  ): Promise<DaemonSessionTranscriptPage> {
    return this.client.workspaceJsonRequest<DaemonSessionTranscriptPage>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/transcript${transcriptPageSuffix(opts)}`,
      'GET /workspaces/:workspace/session/:id/transcript',
      { clientId: opts.clientId, mode: 'rest', conditionalGet: true },
    );
  }

  /** Read all persisted calls in one turn without loading or attaching a session. */
  getSessionToolCalls(
    sessionId: string,
    turnId: string,
  ): Promise<DaemonSessionToolCalls> {
    const query = new URLSearchParams({ turnId });
    return this.client.workspaceJsonRequest<DaemonSessionToolCalls>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/tool-calls?${query.toString()}`,
      'GET /workspaces/:workspace/session/:id/tool-calls',
      { mode: 'rest' },
    );
  }

  getSessionTurnHooksPage(
    sessionId: string,
    promptId: string,
    opts: DaemonSessionTurnHooksPageOptions = {},
  ): Promise<DaemonSessionTurnHooksPage> {
    return this.client.workspaceJsonRequest<DaemonSessionTurnHooksPage>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/turns/${urlEncode(promptId)}/hooks${turnIndexPageSuffix(opts)}`,
      'GET /workspaces/:workspace/session/:id/turns/:promptId/hooks',
      { clientId: opts.clientId, mode: 'rest' },
    );
  }

  /** Read one sparse page of persisted navigation turns in this workspace. */
  getSessionTurnIndexPage(
    sessionId: string,
    opts: DaemonSessionTurnIndexPageOptions = {},
  ): Promise<DaemonSessionTurnIndexPage> {
    return this.client.workspaceJsonRequest<DaemonSessionTurnIndexPage>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/turn-index${turnIndexPageSuffix(opts)}`,
      'GET /workspaces/:workspace/session/:id/turn-index',
      { clientId: opts.clientId, mode: 'rest', conditionalGet: true },
    );
  }

  addSessionTurnBookmark(id: string, turnId: string, clientId?: string) {
    return this.client.workspaceJsonRequest<DaemonSessionTurnBookmarksResult>(
      this.workspaceSelector,
      ...turnBookmarkRequest('PUT', id, turnId, clientId, true),
    );
  }

  removeSessionTurnBookmark(id: string, turnId: string, clientId?: string) {
    return this.client.workspaceJsonRequest<DaemonSessionTurnBookmarksResult>(
      this.workspaceSelector,
      ...turnBookmarkRequest('DELETE', id, turnId, clientId, true),
    );
  }

  updateSessionMetadata(
    sessionId: string,
    metadata: import('./session-pr.js').SessionMetadataInput,
    clientId?: string,
  ): Promise<SessionMetadataResult> {
    return updateWorkspaceSessionMetadata(
      this.client,
      this.workspaceSelector,
      sessionId,
      metadata,
      clientId,
    );
  }

  suggestSessionTitle(
    sessionId: string,
    opts?: DaemonSessionTitleSuggestionOptions,
  ): Promise<DaemonSessionTitleSuggestionResult> {
    return postDaemonJsonNoTimeout(
      this.client.restPostContext(),
      `/workspaces/${this.workspaceSelector}/session/${urlEncode(sessionId)}/title/suggest`,
      'POST /workspaces/:workspace/session/:id/title/suggest',
      opts,
    );
  }

  compactSession(
    id: string,
    opts?: Compact.DaemonWorkspaceSessionCompactOptions,
  ): Promise<Compact.DaemonSessionCompactResult> {
    const req = Compact.buildWorkspaceSessionCompactRequest(id, opts);
    return this.client.workspaceJsonRequest(this.workspaceSelector, ...req);
  }

  getGitConflictPreflight(
    opts?: ConflictPreflight.DaemonGitConflictPreflightOptions,
  ): Promise<ConflictPreflight.DaemonGitConflictPreflightResult> {
    const req =
      ConflictPreflight.buildWorkspaceGitConflictPreflightRequest(opts);
    return this.client.workspaceJsonRequest(this.workspaceSelector, ...req);
  }

  refreshSessionPr(...args: [sessionId: string, prNumber: number]) {
    return refreshPr(this.client, this.workspaceSelector, ...args);
  }

  updateSessionPrBranch(...args: DaemonSessionPrArgs['updateBranch']) {
    return updatePrBranch(this.client, this.workspaceSelector, ...args);
  }

  listSessionPrBlockingReviews(
    ...args: DaemonSessionPrArgs['blockingReviews']
  ) {
    return listPrBlockingReviews(this.client, this.workspaceSelector, ...args);
  }

  dismissSessionPrReview(...args: DaemonSessionPrArgs['dismissReview']) {
    return dismissPrReview(this.client, this.workspaceSelector, ...args);
  }

  getSessionPrMergeInfo(...args: DaemonSessionPrArgs['mergeInfo']) {
    return getPrMergeInfo(this.client, this.workspaceSelector, ...args);
  }

  mergeSessionPr(...args: DaemonSessionPrArgs['merge']) {
    return mergePr(this.client, this.workspaceSelector, ...args);
  }

  enableSessionPrAutoMerge(...args: DaemonSessionPrArgs['enableAutoMerge']) {
    return enablePrAutoMerge(this.client, this.workspaceSelector, ...args);
  }

  disableSessionPrAutoMerge(...args: DaemonSessionPrArgs['disableAutoMerge']) {
    return disablePrAutoMerge(this.client, this.workspaceSelector, ...args);
  }

  listSessionGroups(): Promise<DaemonSessionGroupCatalog> {
    return this.get(
      '/session-groups',
      'GET /workspaces/:workspace/session-groups',
    );
  }

  async createSessionGroup(
    input: DaemonSessionGroupInput,
  ): Promise<DaemonSessionGroup> {
    const body = await this.post<{ group: DaemonSessionGroup }>(
      '/session-groups',
      'POST /workspaces/:workspace/session-groups',
      input,
    );
    return body.group;
  }

  async updateSessionGroup(
    groupId: string,
    update: DaemonSessionGroupUpdate,
  ): Promise<DaemonSessionGroup> {
    const body = await this.client.workspaceJsonRequest<{
      group: DaemonSessionGroup;
    }>(
      this.workspaceSelector,
      `/session-groups/${urlEncode(groupId)}`,
      'PATCH /workspaces/:workspace/session-groups/:groupId',
      { method: 'PATCH', body: update },
    );
    return body.group;
  }

  deleteSessionGroup(groupId: string): Promise<{ deleted: boolean }> {
    return this.client.workspaceJsonRequest<{ deleted: boolean }>(
      this.workspaceSelector,
      `/session-groups/${urlEncode(groupId)}`,
      'DELETE /workspaces/:workspace/session-groups/:groupId',
      { method: 'DELETE' },
    );
  }

  updateSessionOrganization(
    sessionId: string,
    update: DaemonSessionOrganizationUpdate,
    clientId?: string,
  ): Promise<DaemonSessionOrganizationResult> {
    return this.client.workspaceJsonRequest<DaemonSessionOrganizationResult>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/organization`,
      'PATCH /workspaces/:workspace/session/:id/organization',
      { method: 'PATCH', body: update, clientId },
    );
  }

  deleteSessionsData(
    sessionIds: string[],
    clientIdOrOptions?:
      | string
      | { requireIdle?: boolean; includeChildren?: boolean },
    clientId?: string,
  ): Promise<{
    removed: string[];
    notFound: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }> {
    const options =
      typeof clientIdOrOptions === 'object' ? clientIdOrOptions : undefined;
    return this.post(
      '/sessions/delete',
      'POST /workspaces/:workspace/sessions/delete',
      {
        sessionIds,
        ...(options?.requireIdle !== undefined
          ? { requireIdle: options.requireIdle }
          : {}),
        ...(options?.includeChildren !== undefined
          ? { includeChildren: options.includeChildren }
          : {}),
      },
      typeof clientIdOrOptions === 'string' ? clientIdOrOptions : clientId,
    );
  }

  archiveSessionsData(
    sessionIds: string[],
    clientIdOrOptions?:
      | string
      | { resolveConflicts?: boolean; requireIdle?: boolean },
    clientId?: string,
  ): Promise<DaemonArchiveSessionsResult> {
    const options =
      typeof clientIdOrOptions === 'object' ? clientIdOrOptions : undefined;
    return this.post(
      '/sessions/archive',
      'POST /workspaces/:workspace/sessions/archive',
      {
        sessionIds,
        ...(options?.resolveConflicts !== undefined
          ? { resolveConflicts: options.resolveConflicts }
          : {}),
        ...(options?.requireIdle !== undefined
          ? { requireIdle: options.requireIdle }
          : {}),
      },
      typeof clientIdOrOptions === 'string' ? clientIdOrOptions : clientId,
    );
  }

  unarchiveSessionsData(
    sessionIds: string[],
    clientIdOrOptions?: string | { resolveConflicts?: boolean },
    clientId?: string,
  ): Promise<DaemonUnarchiveSessionsResult> {
    const options =
      typeof clientIdOrOptions === 'object' ? clientIdOrOptions : undefined;
    return this.post(
      '/sessions/unarchive',
      'POST /workspaces/:workspace/sessions/unarchive',
      {
        sessionIds,
        ...(options?.resolveConflicts !== undefined
          ? { resolveConflicts: options.resolveConflicts }
          : {}),
      },
      typeof clientIdOrOptions === 'string' ? clientIdOrOptions : clientId,
    );
  }

  readWorkspaceFile(
    filePath: string,
    opts: {
      maxBytes?: number;
      line?: number;
      limit?: number;
      cursor?: string;
    } = {},
    clientId?: string,
  ): Promise<DaemonWorkspaceFile> {
    const query = new URLSearchParams({ path: filePath });
    if (opts.maxBytes !== undefined)
      query.set('maxBytes', String(opts.maxBytes));
    if (opts.line !== undefined) query.set('line', String(opts.line));
    if (opts.limit !== undefined) query.set('limit', String(opts.limit));
    if (opts.cursor !== undefined) query.set('cursor', opts.cursor);
    return this.get(
      `/file?${query.toString()}`,
      'GET /workspaces/:workspace/file',
      clientId,
    );
  }

  readWorkspaceFileBytes(
    filePath: string,
    opts: { offset?: number; maxBytes?: number } = {},
    clientId?: string,
  ): Promise<DaemonWorkspaceFileBytes> {
    const query = new URLSearchParams({ path: filePath });
    if (opts.offset !== undefined) query.set('offset', String(opts.offset));
    if (opts.maxBytes !== undefined)
      query.set('maxBytes', String(opts.maxBytes));
    return this.get(
      `/file/bytes?${query.toString()}`,
      'GET /workspaces/:workspace/file/bytes',
      clientId,
    );
  }

  fileStat(filePath: string): Promise<unknown> {
    const query = new URLSearchParams({ path: filePath });
    return this.get(
      `/stat?${query.toString()}`,
      'GET /workspaces/:workspace/stat',
    );
  }

  dirList(dirPath: string): Promise<unknown> {
    const query = new URLSearchParams({ path: dirPath });
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      `/list?${query.toString()}`,
      'GET /workspaces/:workspace/list',
      { mode: 'rest' },
    );
  }

  async createWorkspaceDirectory(
    path: string,
    clientId?: string,
  ): Promise<void> {
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/directory/create',
      'POST /workspaces/:workspace/directory/create',
      { method: 'POST', body: { path }, clientId, mode: 'rest' },
    );
  }

  async deleteWorkspaceDirectory(
    path: string,
    clientId?: string,
  ): Promise<void> {
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/directory/delete',
      'POST /workspaces/:workspace/directory/delete',
      { method: 'POST', body: { path }, clientId, mode: 'rest' },
    );
  }

  glob(
    pattern: string,
    opts: { maxResults?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const query = new URLSearchParams({ pattern });
    if (opts.maxResults !== undefined) {
      query.set('maxResults', String(opts.maxResults));
    }
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      `/glob?${query.toString()}`,
      'GET /workspaces/:workspace/glob',
      { signal: opts.signal },
    );
  }

  writeWorkspaceFile(
    req: DaemonWorkspaceFileWriteRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileWriteResult> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/file/write',
      'POST /workspaces/:workspace/file/write',
      { method: 'POST', body: req, clientId, mode: 'rest' },
    );
  }

  editWorkspaceFile(
    req: DaemonWorkspaceFileEditRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileEditResult> {
    return this.post(
      '/file/edit',
      'POST /workspaces/:workspace/file/edit',
      req,
      clientId,
    );
  }

  uploadWorkspaceFile(
    req: DaemonWorkspaceFileUploadRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileUploadResult> {
    return this.client.uploadFileToPath(
      `/workspaces/${this.workspaceSelector}/file/upload`,
      'POST /workspaces/:workspace/file/upload',
      req,
      clientId,
    );
  }

  workspaceSettings(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspaceSettingsStatus> {
    return this.get(
      '/settings',
      'GET /workspaces/:workspace/settings',
      opts?.clientId,
    );
  }

  setWorkspaceSetting(
    // The workspace-qualified settings route is workspace-only (see
    // QUALIFIED_WRITE_SCOPES); only the primary DaemonClient writes user scope.
    scope: 'workspace',
    key: string,
    value: unknown,
    opts?: DaemonWorkspaceSettingWriteOptions,
  ): Promise<DaemonSettingUpdateResult> {
    const body = opts?.mcpServerMutation
      ? { scope, key, value, mcpServerMutation: opts.mcpServerMutation }
      : { scope, key, value };
    return this.post(
      '/settings',
      'POST /workspaces/:workspace/settings',
      body,
      opts?.clientId,
    );
  }

  unsetWorkspaceSetting(
    scope: 'workspace',
    key: string,
    opts?: { clientId?: string },
  ): Promise<DaemonSettingUpdateResult> {
    const query = new URLSearchParams({ scope, key });
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      `/settings?${query}`,
      'DELETE /workspaces/:workspace/settings',
      { method: 'DELETE', clientId: opts?.clientId },
    );
  }

  setVisionBridgeSettings(
    model: string,
    timeoutMs: number,
  ): Promise<DaemonSettingUpdateResult> {
    return this.post(
      '/settings/vision-bridge',
      'POST /workspaces/:workspace/settings/vision-bridge',
      { model, timeoutMs },
    );
  }

  workspaceTrust(opts?: {
    clientId?: string;
    statusVersion?: 1;
  }): Promise<DaemonWorkspaceTrustStatus>;
  workspaceTrust(opts: {
    clientId?: string;
    statusVersion: 2;
  }): Promise<DaemonWorkspaceTrustStatus | DaemonWorkspaceTrustStatusV2>;
  workspaceTrust(opts?: {
    clientId?: string;
    statusVersion?: 1 | 2;
  }): Promise<DaemonWorkspaceTrustStatusResponse> {
    return this.get<DaemonWorkspaceTrustStatusResponse>(
      opts?.statusVersion === 2 ? '/trust?statusVersion=2' : '/trust',
      'GET /workspaces/:workspace/trust',
      opts?.clientId,
    );
  }

  requestWorkspaceTrustChange(
    request: DaemonWorkspaceTrustChangeRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceTrustChangeResult> {
    return this.post(
      '/trust/request',
      'POST /workspaces/:workspace/trust/request',
      request,
      clientId,
    );
  }

  /**
   * Record this workspace as trusted in the daemon host's trusted-folders
   * file. Requires operator authority over the daemon.
   */
  grantWorkspaceTrust(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspaceTrustStatus> {
    return this.post(
      '/trust/grant',
      'POST /workspaces/:workspace/trust/grant',
      {},
      opts?.clientId,
    );
  }

  workspacePermissions(opts?: {
    clientId?: string;
  }): Promise<DaemonWorkspacePermissionsStatus> {
    return this.get(
      '/permissions',
      'GET /workspaces/:workspace/permissions',
      opts?.clientId,
    );
  }

  setWorkspacePermissionRules(
    ruleType: DaemonPermissionRuleType,
    rules: readonly string[],
    opts?: { clientId?: string },
  ): Promise<DaemonWorkspacePermissionsStatus> {
    return this.post(
      '/permissions',
      'POST /workspaces/:workspace/permissions',
      { scope: 'workspace', ruleType, rules: [...rules] },
      opts?.clientId,
    );
  }

  setWorkspaceToolEnabled(
    toolName: string,
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonToolToggleResult> {
    return this.post(
      `/tools/${urlEncode(toolName)}/enable`,
      'POST /workspaces/:workspace/tools/:name/enable',
      { enabled },
      opts?.clientId,
    );
  }

  setWorkspaceSkillEnabled(
    skillName: string,
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonSkillToggleResult> {
    return this.client.workspaceJsonRequest<DaemonSkillToggleResult>(
      this.workspaceSelector,
      `/skills/${urlEncode(skillName)}/enable`,
      'POST /workspaces/:workspace/skills/:name/enable',
      {
        method: 'POST',
        body: { enabled },
        clientId: opts?.clientId,
        mode: 'rest',
      },
    );
  }

  setWorkspaceSkillsEnabled(
    skillNames: readonly string[],
    enabled: boolean,
    opts?: { clientId?: string },
  ): Promise<DaemonSkillBatchToggleResult> {
    return this.client.workspaceJsonRequest<DaemonSkillBatchToggleResult>(
      this.workspaceSelector,
      '/skills/enable',
      'POST /workspaces/:workspace/skills/enable',
      {
        method: 'POST',
        body: { skillNames, enabled },
        clientId: opts?.clientId,
        mode: 'rest',
      },
    );
  }

  restartMcpServer(
    serverName: string,
    opts?: { clientId?: string; entryIndex?: number | '*'; timeoutMs?: number },
  ): Promise<DaemonMcpRestartResult> {
    const query =
      opts?.entryIndex === undefined
        ? ''
        : `?entryIndex=${urlEncode(String(opts.entryIndex))}`;
    return this.post(
      `/mcp/${urlEncode(serverName)}/restart${query}`,
      'POST /workspaces/:workspace/mcp/:server/restart',
      {},
      opts?.clientId,
      opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
    );
  }

  activateSubscription(
    opts: { signal?: AbortSignal; settingsScope?: 'provider' | 'user' } = {},
  ): Promise<DaemonSubscriptionActivation> {
    return this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/auth/subscription',
      'POST /workspaces/:workspace/auth/subscription',
      {
        method: 'POST',
        body: { settingsScope: opts.settingsScope },
        signal: opts.signal,
        mode: 'rest',
        timeoutMs: SUBSCRIPTION_ACTIVATION_TIMEOUT_MS,
      },
    );
  }

  reloadModelProviders(opts?: {
    clientId?: string;
    refreshModels?: boolean;
  }): Promise<DaemonModelProviderRuntimeSyncResult> {
    return this.post(
      '/models/reload',
      'POST /workspaces/:workspace/models/reload',
      opts?.refreshModels === true ? { refreshModels: true } : {},
      opts?.clientId,
      35_000,
    );
  }

  reload(opts?: {
    clientId?: string;
    timeoutMs?: number;
  }): Promise<DaemonReloadResponse> {
    return this.post(
      '/reload',
      'POST /workspaces/:workspace/reload',
      {},
      opts?.clientId,
      opts?.timeoutMs,
    );
  }

  initWorkspace(opts?: {
    force?: boolean;
    clientId?: string;
  }): Promise<DaemonInitWorkspaceResult> {
    return this.post(
      '/init',
      'POST /workspaces/:workspace/init',
      opts?.force === true ? { force: true } : {},
      opts?.clientId,
    );
  }

  workspaceExtensions(): Promise<WorkspaceExtensionProjection> {
    return this.client.workspaceJsonRequest<WorkspaceExtensionProjection>(
      this.workspaceSelector,
      '/extensions',
      'GET /workspaces/:workspace/extensions',
      { mode: 'rest' },
    );
  }

  extensionState(extensionId: string): Promise<WorkspaceExtensionState> {
    return this.client.workspaceJsonRequest<WorkspaceExtensionState>(
      this.workspaceSelector,
      `/extensions/${urlEncode(extensionId)}/state`,
      'GET /workspaces/:workspace/extensions/:extensionId/state',
      { mode: 'rest' },
    );
  }

  setExtensionState(
    extensionId: string,
    update: ExtensionStateUpdate,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return this.client.workspaceJsonRequest<ExtensionMutationResponse>(
      this.workspaceSelector,
      `/extensions/${urlEncode(extensionId)}/state`,
      'PUT /workspaces/:workspace/extensions/:extensionId/state',
      { method: 'PUT', body: update, clientId, mode: 'rest' },
    );
  }

  setExtensionActivation(
    extensionId: string,
    state: ExtensionActivationState,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return this.client.workspaceJsonRequest<ExtensionMutationResponse>(
      this.workspaceSelector,
      `/extensions/${urlEncode(extensionId)}/activation`,
      'PUT /workspaces/:workspace/extensions/:extensionId/activation',
      { method: 'PUT', body: { state }, clientId, mode: 'rest' },
    );
  }

  setExtensionActivations(
    extensionNames: readonly string[],
    state: ExtensionWorkspaceBatchActivationState,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return this.client.workspaceJsonRequest<ExtensionMutationResponse>(
      this.workspaceSelector,
      '/extensions/activation',
      'PUT /workspaces/:workspace/extensions/activation',
      {
        method: 'PUT',
        body: { extensionNames: [...extensionNames], state },
        clientId,
        mode: 'rest',
      },
    );
  }

  clearExtensionActivation(
    extensionId: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse> {
    return this.client.workspaceJsonRequest<ExtensionMutationResponse>(
      this.workspaceSelector,
      `/extensions/${urlEncode(extensionId)}/activation`,
      'DELETE /workspaces/:workspace/extensions/:extensionId/activation',
      { method: 'DELETE', clientId, mode: 'rest' },
    );
  }

  async refreshExtensionRuntime(
    clientId?: string,
    options?: { sessionIds?: string[] },
  ): Promise<ExtensionMutationResponse> {
    if (options?.sessionIds !== undefined) {
      await this.client.requireCapability('workspace_session_refresh');
    }
    return this.client.workspaceJsonRequest<ExtensionMutationResponse>(
      this.workspaceSelector,
      '/extensions/refresh',
      'POST /workspaces/:workspace/extensions/refresh',
      { method: 'POST', body: options ?? {}, clientId, mode: 'rest' },
    );
  }

  async deleteWorkspaceFile(
    filePath: string,
    clientId?: string,
  ): Promise<void> {
    await this.client.workspaceJsonRequest(
      this.workspaceSelector,
      '/file/delete',
      'POST /workspaces/:workspace/file/delete',
      { method: 'POST', body: { path: filePath }, clientId, mode: 'rest' },
    );
  }

  /** Reads live or historical context without loading the target session. */
  sessionContext(
    sessionId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonWorkspaceSessionContext> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceSessionContext>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/context`,
      'GET /workspaces/:workspace/session/:id/context',
      { mode: 'rest', signal: opts?.signal, clientId: opts?.clientId },
    );
  }

  /** Reads the workspace artifact library for a single live or persisted session. */
  sessionArtifactLibrary(
    sessionId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonArtifactLibrarySessionEnvelope> {
    return this.client.workspaceJsonRequest<DaemonArtifactLibrarySessionEnvelope>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/artifact-library`,
      'GET /workspaces/:workspace/session/:id/artifact-library',
      { mode: 'rest', signal: opts?.signal, clientId: opts?.clientId },
    );
  }

  sessionGoal(
    sessionId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonWorkspaceSessionGoal> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceSessionGoal>(
      this.workspaceSelector,
      `/session/${urlEncode(sessionId)}/goal`,
      'GET /workspaces/:workspace/session/:id/goal',
      { mode: 'rest', signal: opts?.signal, clientId: opts?.clientId },
    );
  }

  listSessionAttachments(
    sessionId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionAttachmentReference[]> {
    return this.client
      .workspaceJsonRequest<unknown>(
        this.workspaceSelector,
        `/session/${urlEncode(sessionId)}/attachments`,
        'GET /workspaces/:workspace/session/:id/attachments',
        { mode: 'rest', signal: opts?.signal, clientId: opts?.clientId },
      )
      .then(parseAttachmentListResponse);
  }

  readSessionAttachment(
    sessionId: string,
    attachmentId: string,
    opts?: { signal?: AbortSignal; clientId?: string },
  ): Promise<DaemonSessionAttachmentData> {
    return this.client.readAttachmentRequest(
      `/workspaces/${this.workspaceSelector}/session/${urlEncode(sessionId)}/attachments/${urlEncode(attachmentId)}`,
      'GET /workspaces/:workspace/session/:id/attachments/:attachmentId',
      opts,
      'rest',
    );
  }

  artifactLibrary(opts?: {
    signal?: AbortSignal;
    clientId?: string;
  }): Promise<DaemonWorkspaceArtifactLibraryResult> {
    return this.client.workspaceJsonRequest<DaemonWorkspaceArtifactLibraryResult>(
      this.workspaceSelector,
      '/artifact-library',
      'GET /workspaces/:workspace/artifact-library',
      { mode: 'rest', signal: opts?.signal, clientId: opts?.clientId },
    );
  }

  artifactLibraryStream(opts?: {
    signal?: AbortSignal;
    clientId?: string;
  }): AsyncGenerator<DaemonWorkspaceArtifactLibraryStreamEvent> {
    return this.client.workspaceArtifactLibraryStream(
      this.workspaceSelector,
      opts,
    );
  }

  private get<T>(path: string, label: string, clientId?: string): Promise<T> {
    return this.client.workspaceJsonRequest<T>(
      this.workspaceSelector,
      path,
      label,
      { clientId },
    );
  }

  private post<T>(
    path: string,
    label: string,
    body: unknown,
    clientId?: string,
    timeoutMs?: number,
  ): Promise<T> {
    return this.client.workspaceJsonRequest<T>(
      this.workspaceSelector,
      path,
      label,
      { method: 'POST', body, clientId, timeoutMs },
    );
  }
}

// Abort/turn/prompt helpers live in client-utils.ts (size ratchet); the
// public ones are re-exported so existing import sites keep working.
export {
  abortTimeout,
  composeAbortSignals,
  matchTurnEvent,
  isNonBlockingAccepted,
} from './client-utils.js';
